import { setFailed, setOutput } from "@actions/core";
import {
  createClient,
  isMicroservicesRunPollTimeoutError,
  launchMicroservicesRun,
  MicroservicesRunPollTimeoutError,
  pollMicroservicesRun,
} from "@alwaysmeticulous/client";
import { pushContainerImage } from "@alwaysmeticulous/remote-replay-launcher";
import log from "loglevel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActionApiTokenResolver,
  createActionApiTokenResolver,
} from "../../../common/resolve-api-token";
import {
  getMicroservicesInputs,
  MicroservicesActionInputs,
} from "../get-inputs";
import { executeMicroservicesAction } from "../microservices";

vi.mock("@actions/core", () => ({
  setFailed: vi.fn(),
  setOutput: vi.fn(),
}));

vi.mock("@alwaysmeticulous/client", async () => {
  const actual = await vi.importActual<
    typeof import("@alwaysmeticulous/client")
  >("@alwaysmeticulous/client");
  return {
    ...actual,
    createClient: vi.fn(),
    launchMicroservicesRun: vi.fn(),
    pollMicroservicesRun: vi.fn(),
  };
});

vi.mock("@alwaysmeticulous/remote-replay-launcher", () => ({
  pushContainerImage: vi.fn(),
}));

vi.mock("../../../common/resolve-api-token", async () => {
  const actual = await vi.importActual<
    typeof import("../../../common/resolve-api-token")
  >("../../../common/resolve-api-token");
  return {
    ...actual,
    createActionApiTokenResolver: vi.fn(),
  };
});

vi.mock("../get-inputs", () => ({
  getMicroservicesInputs: vi.fn(),
}));

const DIGEST =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const BASE_DIGEST =
  "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

const logger = log.getLogger("microservices.spec");
logger.setLevel("silent");

const makeInputs = (
  overrides: Partial<MicroservicesActionInputs> = {}
): MicroservicesActionInputs => ({
  project: "acme/payments",
  mode: "pr",
  commitSha: "head-sha",
  baseCommitSha: "base-sha",
  branch: "feat/payments",
  prNumber: 42,
  repoUrl: "https://github.com/acme/payments",
  isMultiService: false,
  services: [
    {
      service: {
        serviceKey: "api",
        imageRef: `ghcr.io/acme/api@${DIGEST}`,
      },
    },
  ],
  wait: false,
  timeoutSeconds: 1200,
  pollIntervalSeconds: 10,
  ...overrides,
});

describe("executeMicroservicesAction", () => {
  const originalApiUrl = process.env["METICULOUS_API_URL"];
  let mockGetApiToken: ReturnType<
    typeof vi.fn<ActionApiTokenResolver["getApiToken"]>
  >;
  let mockClient: Record<string, unknown>;

  beforeEach(() => {
    delete process.env["METICULOUS_API_URL"];
    vi.mocked(setFailed).mockReset();
    vi.mocked(setOutput).mockReset();
    vi.mocked(createClient).mockReset();
    vi.mocked(launchMicroservicesRun).mockReset();
    vi.mocked(pollMicroservicesRun).mockReset();
    vi.mocked(pushContainerImage).mockReset();
    vi.mocked(getMicroservicesInputs).mockReset();

    mockClient = { get: vi.fn(), post: vi.fn() };
    vi.mocked(createClient).mockReturnValue(mockClient as any);

    mockGetApiToken = vi
      .fn<ActionApiTokenResolver["getApiToken"]>()
      .mockResolvedValue("wfat-oidc-token");
    vi.mocked(createActionApiTokenResolver).mockReturnValue({
      getApiToken: mockGetApiToken,
    });
  });

  afterEach(() => {
    if (originalApiUrl !== undefined) {
      process.env["METICULOUS_API_URL"] = originalApiUrl;
    } else {
      delete process.env["METICULOUS_API_URL"];
    }
  });

  it("launches a single-service run in fire-and-forget mode (wait=false)", async () => {
    vi.mocked(getMicroservicesInputs).mockReturnValue(
      makeInputs({ baseApiUrl: "https://staging.meticulous.ai/api/" })
    );
    vi.mocked(launchMicroservicesRun).mockResolvedValue({
      runId: "ms-run-123",
      workflowName: "ms-run-123",
      status: "pending",
      mode: "pr",
      serviceCount: 1,
      createdAt: "2026-12-31T12:00:00.000Z",
      statusUrl: "/api/microservices/runs/ms-run-123",
    });

    const exitCode = await executeMicroservicesAction(logger);

    expect(exitCode).toBe(0);
    expect(process.env["METICULOUS_API_URL"]).toBe(
      "https://staging.meticulous.ai/api/"
    );
    expect(launchMicroservicesRun).toHaveBeenCalledWith({
      client: mockClient,
      project: "acme/payments",
      body: {
        mode: "pr",
        commitSha: "head-sha",
        baseCommitSha: "base-sha",
        branch: "feat/payments",
        prNumber: 42,
        repoUrl: "https://github.com/acme/payments",
        serviceKey: "api",
        imageRef: `ghcr.io/acme/api@${DIGEST}`,
      },
    });
    expect(pollMicroservicesRun).not.toHaveBeenCalled();
    expect(setOutput).toHaveBeenCalledWith("run-id", "ms-run-123");
    expect(setOutput).toHaveBeenCalledWith("service-count", "1");
    expect(setOutput).toHaveBeenCalledWith("status", "pending");
    expect(setOutput).toHaveBeenCalledWith("summary-url", "");
    expect(setOutput).toHaveBeenCalledWith("run-outcome", "");
    expect(setFailed).not.toHaveBeenCalled();
  });

  it("does not poll when launch returns status='skipped' even if wait=true", async () => {
    vi.mocked(getMicroservicesInputs).mockReturnValue(
      makeInputs({ wait: true })
    );
    vi.mocked(launchMicroservicesRun).mockResolvedValue({
      runId: "ms-run-skip",
      workflowName: "ms-run-skip",
      status: "skipped",
      mode: "pr",
      serviceCount: 1,
      createdAt: "2026-12-31T12:00:00.000Z",
      statusUrl: "/api/microservices/runs/ms-run-skip",
    });

    const exitCode = await executeMicroservicesAction(logger);

    expect(exitCode).toBe(0);
    expect(pollMicroservicesRun).not.toHaveBeenCalled();
    expect(setOutput).toHaveBeenCalledWith("run-id", "ms-run-skip");
    expect(setOutput).toHaveBeenCalledWith("status", "skipped");
    expect(setOutput).toHaveBeenCalledWith("run-outcome", "skipped");
    expect(setFailed).not.toHaveBeenCalled();
  });

  it("pushes local Docker images via pushContainerImage with serviceKey before launching", async () => {
    vi.mocked(getMicroservicesInputs).mockReturnValue(
      makeInputs({
        isMultiService: true,
        projectId: "proj-uuid-1",
        services: [
          {
            service: { serviceKey: "api", port: 8080 },
            localImageTag: "acme-api:head",
            localBaseImageTag: "acme-api:base",
          },
          {
            service: {
              serviceKey: "worker",
              imageRef: `ghcr.io/acme/worker@${DIGEST}`,
            },
          },
        ],
      })
    );

    vi.mocked(pushContainerImage)
      .mockResolvedValueOnce({
        client: mockClient as any,
        uploadId: "up-1",
        imageReference: "registry.meticulous.ai/acme/svc-api:up-1",
        digest: DIGEST,
        digestPinnedImageReference: `registry.meticulous.ai/acme/svc-api@${DIGEST}`,
        serviceKey: "api",
        repositoryName: "svc-api",
      })
      .mockResolvedValueOnce({
        client: mockClient as any,
        uploadId: "up-2",
        imageReference: "registry.meticulous.ai/acme/svc-api:up-2",
        digest: BASE_DIGEST,
        digestPinnedImageReference: `registry.meticulous.ai/acme/svc-api@${BASE_DIGEST}`,
        serviceKey: "api",
        repositoryName: "svc-api",
      });

    vi.mocked(launchMicroservicesRun).mockResolvedValue({
      runId: "ms-run-multi",
      workflowName: "ms-run-multi",
      status: "pending",
      mode: "pr",
      serviceCount: 2,
      createdAt: "2026-12-31T12:00:00.000Z",
      statusUrl: "/api/microservices/runs/ms-run-multi",
    });

    const exitCode = await executeMicroservicesAction(logger);

    expect(exitCode).toBe(0);
    expect(pushContainerImage).toHaveBeenNthCalledWith(1, {
      apiToken: "wfat-oidc-token",
      localImageTag: "acme-api:head",
      serviceKey: "api",
      commitSha: "head-sha",
      projectId: "proj-uuid-1",
    });
    expect(pushContainerImage).toHaveBeenNthCalledWith(2, {
      apiToken: "wfat-oidc-token",
      localImageTag: "acme-api:base",
      serviceKey: "api",
      commitSha: "base-sha",
      projectId: "proj-uuid-1",
    });
    expect(launchMicroservicesRun).toHaveBeenCalledWith({
      client: mockClient,
      body: {
        projectId: "proj-uuid-1",
        mode: "pr",
        commitSha: "head-sha",
        baseCommitSha: "base-sha",
        branch: "feat/payments",
        prNumber: 42,
        repoUrl: "https://github.com/acme/payments",
        services: [
          {
            serviceKey: "api",
            port: 8080,
            imageRef: `registry.meticulous.ai/acme/svc-api@${DIGEST}`,
            baseImageRef: `registry.meticulous.ai/acme/svc-api@${BASE_DIGEST}`,
          },
          {
            serviceKey: "worker",
            imageRef: `ghcr.io/acme/worker@${DIGEST}`,
          },
        ],
      },
    });
  });

  it("polls until succeeded when wait=true and sets summary-url and run-outcome", async () => {
    vi.mocked(getMicroservicesInputs).mockReturnValue(
      makeInputs({ wait: true, timeoutSeconds: 300, pollIntervalSeconds: 5 })
    );
    vi.mocked(launchMicroservicesRun).mockResolvedValue({
      runId: "ms-run-wait",
      workflowName: "ms-run-wait",
      status: "pending",
      mode: "pr",
      serviceCount: 1,
      createdAt: "2026-12-31T12:00:00.000Z",
      statusUrl: "/api/microservices/runs/ms-run-wait",
    });
    vi.mocked(pollMicroservicesRun).mockImplementation(async (opts) => {
      const clientFactory = opts.client as () => Promise<unknown>;
      // First normal poll
      await clientFactory();
      // Immediate second call without onPoll/onTransientError simulates a 401 retry
      await clientFactory();
      opts.onPoll?.({
        runId: "ms-run-wait",
        workflowName: "ms-run-wait",
        status: "running",
        mode: "pr",
        createdAt: null,
        startedAt: null,
        finishedAt: null,
        summaryUrl: null,
        resultRunId: null,
        runOutcome: null,
      });
      // Next normal poll after onPoll reset
      await clientFactory();
      return {
        runId: "ms-run-wait",
        workflowName: "ms-run-wait",
        status: "succeeded",
        mode: "pr",
        createdAt: null,
        startedAt: null,
        finishedAt: "2026-12-31T12:05:00.000Z",
        summaryUrl: "https://app.meticulous.ai/projects/acme/payments/runs/1",
        resultRunId: "1",
        runOutcome: "passed",
      };
    });

    const exitCode = await executeMicroservicesAction(logger);

    expect(exitCode).toBe(0);
    // Call 1: launch, Call 2: poll #1 (normal), Call 3: 401 retry (forceRefresh: true), Call 4: poll #2 (normal)
    expect(mockGetApiToken).toHaveBeenNthCalledWith(1);
    expect(mockGetApiToken).toHaveBeenNthCalledWith(2, undefined);
    expect(mockGetApiToken).toHaveBeenNthCalledWith(3, { forceRefresh: true });
    expect(mockGetApiToken).toHaveBeenNthCalledWith(4, undefined);
    expect(setOutput).toHaveBeenCalledWith("status", "succeeded");
    expect(setOutput).toHaveBeenCalledWith(
      "summary-url",
      "https://app.meticulous.ai/projects/acme/payments/runs/1"
    );
    expect(setOutput).toHaveBeenCalledWith("run-outcome", "passed");
    expect(setFailed).not.toHaveBeenCalled();
  });

  it("fails the action and preserves outputs when polled run ends with status='failed'", async () => {
    vi.mocked(getMicroservicesInputs).mockReturnValue(
      makeInputs({ wait: true })
    );
    vi.mocked(launchMicroservicesRun).mockResolvedValue({
      runId: "ms-run-fail",
      workflowName: "ms-run-fail",
      status: "pending",
      mode: "pr",
      serviceCount: 1,
      createdAt: "2026-12-31T12:00:00.000Z",
      statusUrl: "/api/microservices/runs/ms-run-fail",
    });
    vi.mocked(pollMicroservicesRun).mockResolvedValue({
      runId: "ms-run-fail",
      workflowName: "ms-run-fail",
      status: "failed",
      mode: "pr",
      createdAt: null,
      startedAt: null,
      finishedAt: "2026-12-31T12:05:00.000Z",
      summaryUrl: "https://app.meticulous.ai/projects/acme/payments/runs/9",
      resultRunId: "9",
      runOutcome: "diffs_found",
    });

    const exitCode = await executeMicroservicesAction(logger);

    expect(exitCode).toBe(1);
    expect(setOutput).toHaveBeenCalledWith("status", "failed");
    expect(setOutput).toHaveBeenCalledWith(
      "summary-url",
      "https://app.meticulous.ai/projects/acme/payments/runs/9"
    );
    expect(setOutput).toHaveBeenCalledWith("run-outcome", "diffs_found");
    expect(setFailed).toHaveBeenCalledWith(
      "Meticulous Microservices run ms-run-fail failed. Summary: https://app.meticulous.ai/projects/acme/payments/runs/9"
    );
  });

  it("handles poll timeout errors with last observed status", async () => {
    vi.mocked(getMicroservicesInputs).mockReturnValue(
      makeInputs({ wait: true, timeoutSeconds: 60 })
    );
    vi.mocked(launchMicroservicesRun).mockResolvedValue({
      runId: "ms-run-slow",
      workflowName: "ms-run-slow",
      status: "pending",
      mode: "pr",
      serviceCount: 1,
      createdAt: "2026-12-31T12:00:00.000Z",
      statusUrl: "/api/microservices/runs/ms-run-slow",
    });
    const timeoutErr = new MicroservicesRunPollTimeoutError({
      runId: "ms-run-slow",
      timeoutMs: 60_000,
      lastStatus: {
        runId: "ms-run-slow",
        workflowName: "ms-run-slow",
        status: "running",
        mode: "pr",
        createdAt: null,
        startedAt: null,
        finishedAt: null,
        summaryUrl: null,
        resultRunId: null,
        runOutcome: null,
      },
    });
    expect(isMicroservicesRunPollTimeoutError(timeoutErr)).toBe(true);
    vi.mocked(pollMicroservicesRun).mockRejectedValue(timeoutErr);

    const exitCode = await executeMicroservicesAction(logger);

    expect(exitCode).toBe(1);
    expect(setOutput).toHaveBeenCalledWith("status", "running");
    expect(setFailed).toHaveBeenCalledWith(
      "Timed out after 60s waiting for Meticulous Microservices run ms-run-slow (last status: running)."
    );
  });

  it("reports validation or launch failures cleanly and sets status=failed", async () => {
    vi.mocked(getMicroservicesInputs).mockImplementation(() => {
      throw new Error("Either 'services' or 'service-key' is required.");
    });

    const exitCode = await executeMicroservicesAction(logger);

    expect(exitCode).toBe(1);
    expect(setOutput).toHaveBeenCalledWith("status", "failed");
    expect(setFailed).toHaveBeenCalledWith(
      "Either 'services' or 'service-key' is required."
    );
  });
});
