# Meticulous Report Diffs Action

GitHub Actions for visual regression testing with [Meticulous](https://meticulous.ai). Each pull request compares screenshots of your new build against its base commit so visual regressions are caught before merge.

**[Full setup guide and documentation →](https://app.meticulous.ai/docs/github-actions-v2)**

## Available Actions

| Action                | Use Case                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| `upload-assets`       | Upload built static assets for Meticulous to host and test (recommended for SPAs/static sites)     |
| `upload-container`    | Upload a Docker image for Meticulous to host and test (recommended for SSR apps like Next.js)      |
| `ensure-base`         | Optional first step before checkout and build: dispatches a missing base build in parallel         |
| `microservices`       | Trigger and optionally wait for a Meticulous Microservices behavior diff run                       |
| `report-diffs-action` | Deprecated: runs tests inside the GitHub Actions runner. Use `upload-assets` or `upload-container` |

## Quick Start

1. In your Meticulous project settings (**Settings → API tokens**), enable **GitHub Actions OIDC** by adding a CI trust policy for this repository.
2. Add a workflow using `upload-assets` (static sites) or `upload-container` (server-rendered apps).

### Static Sites (`upload-assets`)

```yaml
name: Meticulous

on:
  push:
    branches: [main]
  pull_request: {}
  workflow_dispatch:
    inputs:
      meticulous-commit-sha:
        description: Commit Meticulous has asked this run to build. Defaults to the branch head.
        required: false

permissions:
  actions: write # Dispatch a missing base build when needed
  contents: read # Check out code and resolve the base commit
  id-token: write # Authenticate with Meticulous via GitHub Actions OIDC

env:
  # Prefer the dispatched commit when set; otherwise the PR head. On pull_request,
  # github.sha is GitHub's temporary merge commit rather than the PR head SHA.
  METICULOUS_COMMIT_SHA: ${{ github.event.inputs['meticulous-commit-sha'] || (github.event_name == 'pull_request' && github.event.pull_request.head.sha || github.sha) }}

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      # Optional: run before checkout/build so any missing base build runs in parallel.
      - uses: alwaysmeticulous/report-diffs-action/ensure-base@v1
        with:
          ref: ${{ env.METICULOUS_COMMIT_SHA }}

      - uses: actions/checkout@v4
        with:
          ref: ${{ env.METICULOUS_COMMIT_SHA }}

      # ... install dependencies and build your app into ./dist ...

      - uses: alwaysmeticulous/report-diffs-action/upload-assets@v1
        with:
          app-directory: ./dist
          # Required only when multiple Meticulous projects share this repository:
          # project: "my-org/my-project"
```

### Server-Rendered Apps (`upload-container`)

Use the same workflow triggers, `permissions`, and `ensure-base` setup above, then build a Docker image and upload it. Meticulous runs the container in its own infrastructure for the test run, so no server needs to stay alive in CI.

```yaml
- uses: docker/setup-buildx-action@v3

- uses: docker/build-push-action@v6
  with:
    context: .
    tags: my-app:${{ env.METICULOUS_COMMIT_SHA }}
    load: true
    push: false

- uses: alwaysmeticulous/report-diffs-action/upload-container@v1
  with:
    image-tag: my-app:${{ env.METICULOUS_COMMIT_SHA }}
    # Optional: set if your container does not read the PORT env var
    container-port: 3000
    # Optional: extra runtime env vars passed to the container
    container-env: |
      NODE_ENV=production
```

Your container image must:

- Be built for `linux/amd64`
- Listen on the `PORT` environment variable (or set `container-port`)
- Respond `2xx` to the health-check path (defaults to `GET /`; override with `container-health-check-endpoint`)

### Backend Services (`microservices`)

Trigger a Meticulous Microservices behavior diff run against one or more digest-pinned container images (recommended: direct pull from your container registry such as GHCR, ECR, or GAR):

```yaml
permissions:
  id-token: write # Authenticate with Meticulous via GitHub Actions OIDC
  contents: read

steps:
  - uses: alwaysmeticulous/report-diffs-action/microservices@v1
    with:
      project: "my-org/my-project"
      service-key: "api"
      image-ref: ghcr.io/${{ github.repository }}@${{ steps.build.outputs.digest }}
```

By default, the action exits immediately after launching (`wait: "false"`), and Meticulous Microservices reports results asynchronously via GitHub Check Runs and pull request comments. Pass `wait: "true"` to poll until the run completes.

If direct pull from your container registry is not configured, you can pass a local Docker image tag via `image-tag` (or `imageTag` inside each entry of `services`) to push the image to the Meticulous registry before launching the run.

## Authentication

### GitHub Actions OIDC (Default)

`upload-assets`, `upload-container`, `ensure-base`, and `microservices` authenticate automatically using GitHub Actions OIDC when your job grants `permissions: id-token: write` and your Meticulous project has a matching CI trust policy. Meticulous exchanges GitHub's OIDC JWT for a short-lived, scoped token, so no static secret needs to be stored in GitHub.

- **Single-project repositories:** No extra input is needed. Meticulous infers the project from the repository claims in the GitHub OIDC token.
- **Monorepos or custom trust policies:** Pass `project: "organization/project"` on each Meticulous step so Meticulous knows which project to authenticate against. Pass `oidc-audience` only if your trust policy configures a custom audience instead of the default `https://app.meticulous.ai`.

### Static API Token (Alternative)

If you prefer a static project API token, or if you are still on the deprecated root action (`alwaysmeticulous/report-diffs-action@v1`), pass `api-token: ${{ secrets.METICULOUS_API_TOKEN }}` or set the `METICULOUS_API_TOKEN` environment variable. When provided, an explicit API token takes precedence over OIDC.

## Base Builds (`ensure-base`)

Pull request comparisons require a test run on the PR's base commit. If the base commit has not been tested yet, `upload-assets` and `upload-container` dispatch this workflow on the base branch and wait for it to finish.

Adding `ensure-base` as the first step lets that base build start immediately while your PR job checks out code and builds your app.

- **No checkout required:** `ensure-base` resolves the base commit through the GitHub API and returns immediately after dispatching.
- **Match `ref` to checkout:** Pass the same `ref` you pass to `actions/checkout` (such as `METICULOUS_COMMIT_SHA` above) so `ensure-base` pre-warms the exact base commit the upload step will compare against. Leave `ref` unset if checkout uses `github.sha`. If the two disagree, the upload step resolves the base for itself and ignores the mismatched run rather than comparing against the wrong commit.
- **Pinned base builds (`meticulous-commit-sha`):** Declaring the `meticulous-commit-sha` input on `workflow_dispatch` lets Meticulous ask for a specific base commit even after the base branch has moved on, and for stacked PRs whose base commit no branch points to. Workflows without this input keep working on the base branch head.

### Running `ensure-base` in a Separate Job

Within the same job, `ensure-base` passes the dispatched run ID and base commit to later upload steps automatically via `METICULOUS_BASE_WORKFLOW_RUN_ID` and `METICULOUS_BASE_WORKFLOW_COMMIT_SHA`.

Across separate jobs, pass both outputs explicitly so the upload job waits on that run instead of dispatching a duplicate build:

```yaml
jobs:
  ensure-base:
    runs-on: ubuntu-latest
    outputs:
      base-workflow-run-id: ${{ steps.ensure-base.outputs.base-workflow-run-id }}
      base-commit-sha: ${{ steps.ensure-base.outputs.base-commit-sha }}
    steps:
      - uses: alwaysmeticulous/report-diffs-action/ensure-base@v1
        id: ensure-base
        with:
          ref: ${{ env.METICULOUS_COMMIT_SHA }}

  test:
    needs: ensure-base
    runs-on: ubuntu-latest
    steps:
      # ... checkout and build ...
      - uses: alwaysmeticulous/report-diffs-action/upload-assets@v1
        with:
          app-directory: ./dist
          base-workflow-run-id: ${{ needs.ensure-base.outputs.base-workflow-run-id }}
          base-commit-sha: ${{ needs.ensure-base.outputs.base-commit-sha }}
```

Always pass `base-commit-sha` alongside `base-workflow-run-id`: the upload step verifies that the recorded run is building the base commit it resolved before waiting on it. Passing only `base-workflow-run-id` waits unchecked and emits a warning.

## Configuration Reference

All inputs and outputs are documented in each action's metadata file:

- [`upload-assets/action.yaml`](./upload-assets/action.yaml)
- [`upload-container/action.yml`](./upload-container/action.yml)
- [`ensure-base/action.yml`](./ensure-base/action.yml)
- [`microservices/action.yml`](./microservices/action.yml)
- [`action.yml`](./action.yml) (deprecated)

> **Note:** The root action (`alwaysmeticulous/report-diffs-action@v1`), which runs tests inside the GitHub Actions runner, is deprecated. It still works but logs a deprecation warning on every run. Migrate to `upload-assets` or `upload-container` using the [setup guide](https://app.meticulous.ai/docs/github-actions-v2).

> **Note:** The legacy `cloud-compute` action (which tested a locally served app over a tunnel) has been removed and always fails with a migration message. Migrate to `upload-assets` or `upload-container` using the [setup guide](https://app.meticulous.ai/docs/github-actions-v2).

## Documentation

- **[Setup Guide](https://app.meticulous.ai/docs/github-actions-v2)** - Complete CI setup instructions
- **[Troubleshooting](https://app.meticulous.ai/docs/how-to/record-and-replay-on-different-environments)** - Cross-environment issues
- **[FAQ](https://app.meticulous.ai/docs/faq-and-troubleshooting)** - Common questions

## Releases

1. Create PR to merge `main` into `releases/v1` → [Create PR](https://github.com/alwaysmeticulous/report-diffs-action/compare/releases/v1...main)
2. Merge as a **merge commit** (not squash/rebase)
3. [Draft a new release](https://github.com/alwaysmeticulous/report-diffs-action/releases/new) with tag `v1.x.y` targeting `releases/v1`
4. The `@v1` tag auto-updates after build completes

## Support

- [Documentation](https://app.meticulous.ai/docs)
- [GitHub Issues](https://github.com/alwaysmeticulous/report-diffs-action/issues)
