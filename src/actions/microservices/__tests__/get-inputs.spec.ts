import { getInput, setSecret } from "@actions/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMicroservicesInputs } from "../get-inputs";

vi.mock("@actions/core", () => ({
  getInput: vi.fn(),
  setSecret: vi.fn(),
}));

const DIGEST =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const BASE_DIGEST =
  "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

const mockInputs = (values: Record<string, string>) => {
  vi.mocked(getInput).mockImplementation((name) => values[name] ?? "");
};

const PR_ENV: NodeJS.ProcessEnv = {
  GITHUB_SHA: "merge-sha-11111111111111111111111111111111",
  GITHUB_HEAD_REF: "feat/add-payments",
  GITHUB_REF_NAME: "42/merge",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REPOSITORY: "acme/payments",
};

const PR_EVENT: Record<string, unknown> = {
  pull_request: {
    number: 42,
    head: {
      sha: "head-sha-22222222222222222222222222222222",
      ref: "feat/add-payments",
      repo: { id: 100, full_name: "acme/payments" },
    },
    base: {
      sha: "base-sha-33333333333333333333333333333333",
      ref: "main",
      repo: { id: 100, full_name: "acme/payments" },
    },
  },
};

describe("getMicroservicesInputs", () => {
  beforeEach(() => {
    vi.mocked(getInput).mockReset().mockReturnValue("");
    vi.mocked(setSecret).mockReset();
  });

  it("parses single-service PR inputs and auto-detects GitHub Actions context", () => {
    mockInputs({
      "oidc-project": "acme/payments-backend",
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
      port: "3000",
      "health-check-path": "/healthz",
      "non-secret-env": '{"LOG_LEVEL":"info"}',
      "secret-key-names": "STRIPE_KEY, DB_PASSWORD",
      "replay-auth-headers": '{"Authorization":"Bearer secret-token"}',
      "proto-paths": '["proto/orders.proto"]',
    });

    const result = getMicroservicesInputs({
      env: PR_ENV,
      eventPayload: PR_EVENT,
    });

    expect(result).toEqual({
      project: "acme/payments-backend",
      mode: "pr",
      commitSha: "head-sha-22222222222222222222222222222222",
      baseCommitSha: "base-sha-33333333333333333333333333333333",
      branch: "feat/add-payments",
      prNumber: 42,
      repoUrl: "https://github.com/acme/payments",
      isMultiService: false,
      services: [
        {
          service: {
            serviceKey: "api",
            imageRef: `ghcr.io/acme/api@${DIGEST}`,
            port: 3000,
            healthCheckPath: "/healthz",
            nonSecretEnv: { LOG_LEVEL: "info" },
            secretKeyNames: ["STRIPE_KEY", "DB_PASSWORD"],
            replayAuthHeaders: { Authorization: "Bearer secret-token" },
            protoPaths: ["proto/orders.proto"],
          },
        },
      ],
      wait: false,
      timeoutSeconds: 1200,
      pollIntervalSeconds: 10,
    });
    expect(setSecret).toHaveBeenCalledWith("Bearer secret-token");
  });

  it("supports base mode with GITHUB_SHA and defaults baseCommitSha to commitSha", () => {
    mockInputs({
      project: "acme/payments-backend",
      mode: "base",
      "service-key": "api",
      "image-ref": "ghcr.io/acme/api",
      "image-digest": DIGEST,
      wait: "true",
      "timeout-seconds": "600",
      "poll-interval-seconds": "5",
    });

    const result = getMicroservicesInputs({
      env: {
        GITHUB_SHA: "main-sha-44444444444444444444444444444444",
        GITHUB_REF_NAME: "main",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "acme/payments",
      },
      eventPayload: {},
    });

    expect(result).toMatchObject({
      project: "acme/payments-backend",
      mode: "base",
      commitSha: "main-sha-44444444444444444444444444444444",
      baseCommitSha: "main-sha-44444444444444444444444444444444",
      branch: "main",
      repoUrl: "https://github.com/acme/payments",
      wait: true,
      timeoutSeconds: 600,
      pollIntervalSeconds: 5,
    });
    expect(result.prNumber).toBeUndefined();
    expect(result.isForkPr).toBeUndefined();
  });

  it("auto-detects fork PRs from pull_request event payload", () => {
    mockInputs({
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
    });

    const result = getMicroservicesInputs({
      env: PR_ENV,
      eventPayload: {
        pull_request: {
          number: 7,
          head: {
            sha: "fork-head-sha",
            ref: "patch-1",
            repo: { id: 999, full_name: "contributor/payments" },
          },
          base: {
            sha: "base-sha",
            ref: "main",
            repo: { id: 100, full_name: "acme/payments" },
          },
        },
      },
    });

    expect(result.isForkPr).toBe(true);
  });

  it("supports single-service local Docker image upload via image-tag and base-image-tag", () => {
    mockInputs({
      "service-key": "api",
      "image-tag": "payments-api:head",
      "base-image-tag": "payments-api:base",
    });

    const result = getMicroservicesInputs({
      env: PR_ENV,
      eventPayload: PR_EVENT,
    });

    expect(result.services).toEqual([
      {
        service: { serviceKey: "api" },
        localImageTag: "payments-api:head",
        localBaseImageTag: "payments-api:base",
      },
    ]);
  });

  it("supports multi-service JSON array with mixed direct-pull and local imageTag entries", () => {
    mockInputs({
      services: JSON.stringify([
        {
          serviceKey: "api",
          imageRef: `ghcr.io/acme/api@${DIGEST}`,
          baseImageRef: `ghcr.io/acme/api@${BASE_DIGEST}`,
          port: 8080,
          replayAuthHeaders: { "X-Api-Key": "top-secret-header" },
        },
        {
          serviceKey: "worker",
          imageTag: "acme-worker:head",
          baseImageTag: "acme-worker:base",
          enableReplaySidecar: true,
        },
      ]),
    });

    const result = getMicroservicesInputs({
      env: PR_ENV,
      eventPayload: PR_EVENT,
    });

    expect(result.isMultiService).toBe(true);
    expect(result.services).toEqual([
      {
        service: {
          serviceKey: "api",
          imageRef: `ghcr.io/acme/api@${DIGEST}`,
          baseImageRef: `ghcr.io/acme/api@${BASE_DIGEST}`,
          port: 8080,
          replayAuthHeaders: { "X-Api-Key": "top-secret-header" },
        },
      },
      {
        service: {
          serviceKey: "worker",
          enableReplaySidecar: true,
        },
        localImageTag: "acme-worker:head",
        localBaseImageTag: "acme-worker:base",
      },
    ]);
    expect(setSecret).toHaveBeenCalledWith("top-secret-header");
  });

  it("normalizes base-api-url and api-url inputs and allows localhost http", () => {
    mockInputs({
      "api-url": "https://staging.meticulous.ai",
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
    });
    expect(
      getMicroservicesInputs({ env: PR_ENV, eventPayload: PR_EVENT }).baseApiUrl
    ).toBe("https://staging.meticulous.ai/api/");

    mockInputs({
      "base-api-url": "https://staging.meticulous.ai/api",
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
    });
    expect(
      getMicroservicesInputs({ env: PR_ENV, eventPayload: PR_EVENT }).baseApiUrl
    ).toBe("https://staging.meticulous.ai/api/");

    mockInputs({
      "base-api-url": "http://127.0.0.1:4321",
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
    });
    expect(
      getMicroservicesInputs({ env: PR_ENV, eventPayload: PR_EVENT }).baseApiUrl
    ).toBe("http://127.0.0.1:4321/api/");
  });

  it("rejects non-https remote api-url", () => {
    mockInputs({
      "api-url": "http://staging.meticulous.ai",
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
    });

    expect(() =>
      getMicroservicesInputs({ env: PR_ENV, eventPayload: PR_EVENT })
    ).toThrow(/must use https:\/\//);
  });

  it("rejects conflicting project and oidc-project inputs", () => {
    mockInputs({
      project: "acme/project-a",
      "oidc-project": "acme/project-b",
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
    });

    expect(() =>
      getMicroservicesInputs({ env: PR_ENV, eventPayload: PR_EVENT })
    ).toThrow(/Conflicting 'project'.*'oidc-project'/);
  });

  it("rejects combining services with single-service inputs", () => {
    mockInputs({
      services: JSON.stringify([
        { serviceKey: "api", imageRef: `ghcr.io/acme/api@${DIGEST}` },
      ]),
      "service-key": "api",
      port: "8080",
    });

    expect(() =>
      getMicroservicesInputs({ env: PR_ENV, eventPayload: PR_EVENT })
    ).toThrow(/Cannot combine 'services' with single-service inputs/);
  });

  it("rejects combining image-tag with image-ref or image-digest", () => {
    mockInputs({
      "service-key": "api",
      "image-tag": "api:latest",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
    });

    expect(() =>
      getMicroservicesInputs({ env: PR_ENV, eventPayload: PR_EVENT })
    ).toThrow(/Cannot combine 'image-tag' with 'image-ref' or 'image-digest'/);
  });

  it("rejects base-image inputs in base mode", () => {
    mockInputs({
      mode: "base",
      "service-key": "api",
      "image-tag": "api:main",
      "base-image-tag": "api:prev",
    });

    expect(() =>
      getMicroservicesInputs({
        env: { GITHUB_SHA: "abc", GITHUB_REF_NAME: "main" },
        eventPayload: {},
      })
    ).toThrow(/only supported when mode is 'pr'/);
  });

  it("rejects duplicate serviceKey in services array", () => {
    mockInputs({
      services: JSON.stringify([
        { serviceKey: "api", imageRef: `ghcr.io/acme/api@${DIGEST}` },
        { serviceKey: "api", imageTag: "api:local" },
      ]),
    });

    expect(() =>
      getMicroservicesInputs({ env: PR_ENV, eventPayload: PR_EVENT })
    ).toThrow(/Duplicate serviceKey "api"/);
  });

  it("validates timeout-seconds and poll-interval-seconds bounds", () => {
    mockInputs({
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
      "timeout-seconds": "5",
    });
    expect(() =>
      getMicroservicesInputs({ env: PR_ENV, eventPayload: PR_EVENT })
    ).toThrow(/'timeout-seconds' must be an integer >= 10/);

    mockInputs({
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
      "poll-interval-seconds": "1",
    });
    expect(() =>
      getMicroservicesInputs({ env: PR_ENV, eventPayload: PR_EVENT })
    ).toThrow(/'poll-interval-seconds' must be an integer >= 2/);
  });

  it("requires pr-number and base-commit-sha in pr mode", () => {
    mockInputs({
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
    });

    expect(() =>
      getMicroservicesInputs({
        env: { GITHUB_SHA: "abc", GITHUB_REF_NAME: "feat/foo" },
        eventPayload: {},
      })
    ).toThrow(/'base-commit-sha' is required in 'pr' mode/);

    mockInputs({
      "service-key": "api",
      "image-ref": `ghcr.io/acme/api@${DIGEST}`,
      "base-commit-sha": "base123",
    });

    expect(() =>
      getMicroservicesInputs({
        env: { GITHUB_SHA: "abc", GITHUB_REF_NAME: "feat/foo" },
        eventPayload: {},
      })
    ).toThrow(/'pr-number' is required in 'pr' mode/);
  });
});
