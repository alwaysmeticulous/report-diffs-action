import { setFailed, setOutput } from "@actions/core";
import {
  createClient,
  isMicroservicesRunPollTimeoutError,
  launchMicroservicesRun,
  LaunchMicroservicesRunBody,
  MicroservicesServiceLaunchInput,
  pollMicroservicesRun,
} from "@alwaysmeticulous/client";
import { pushContainerImage } from "@alwaysmeticulous/remote-replay-launcher";
import { initSentry } from "@alwaysmeticulous/sentry";
import * as Sentry from "@sentry/node";
import log from "loglevel";
import { initLogger } from "../../common/logger.utils";
import {
  ActionApiTokenResolver,
  createActionApiTokenResolver,
  UPLOAD_MIN_REMAINING_VALIDITY_MS,
} from "../../common/resolve-api-token";
import { enrichSentryContextWithGitHubActionsContext } from "../../common/sentry.utils";
import {
  getMicroservicesInputs,
  MicroservicesActionInputs,
  MicroservicesServiceSpec,
} from "./get-inputs";

const resolveServiceImages = async ({
  services,
  commitSha,
  baseCommitSha,
  projectId,
  tokenResolver,
  logger,
}: {
  services: MicroservicesServiceSpec[];
  commitSha: string;
  baseCommitSha?: string | undefined;
  projectId?: string | undefined;
  tokenResolver: ActionApiTokenResolver;
  logger: log.Logger;
}): Promise<MicroservicesServiceLaunchInput[]> => {
  const resolved: MicroservicesServiceLaunchInput[] = [];

  for (const spec of services) {
    let service: MicroservicesServiceLaunchInput = { ...spec.service };

    if (spec.localImageTag) {
      logger.info(
        `Pushing local Docker image "${spec.localImageTag}" for service "${service.serviceKey}" to the Meticulous registry...`
      );
      const uploadApiToken = await tokenResolver.getApiToken({
        minRemainingValidityMs: UPLOAD_MIN_REMAINING_VALIDITY_MS,
      });
      const pushResult = await pushContainerImage({
        apiToken: uploadApiToken,
        localImageTag: spec.localImageTag,
        serviceKey: service.serviceKey,
        commitSha,
        ...(projectId ? { projectId } : {}),
      });
      logger.info(
        `Pushed service "${service.serviceKey}" image as ${pushResult.digestPinnedImageReference}.`
      );
      service = {
        ...service,
        imageRef: pushResult.digestPinnedImageReference,
      };
    }

    if (spec.localBaseImageTag) {
      logger.info(
        `Pushing local base Docker image "${spec.localBaseImageTag}" for service "${service.serviceKey}" to the Meticulous registry...`
      );
      const uploadApiToken = await tokenResolver.getApiToken({
        minRemainingValidityMs: UPLOAD_MIN_REMAINING_VALIDITY_MS,
      });
      const basePushResult = await pushContainerImage({
        apiToken: uploadApiToken,
        localImageTag: spec.localBaseImageTag,
        serviceKey: service.serviceKey,
        commitSha: baseCommitSha ?? commitSha,
        ...(projectId ? { projectId } : {}),
      });
      logger.info(
        `Pushed service "${service.serviceKey}" base image as ${basePushResult.digestPinnedImageReference}.`
      );
      service = {
        ...service,
        baseImageRef: basePushResult.digestPinnedImageReference,
      };
    }

    resolved.push(service);
  }

  return resolved;
};

const buildLaunchBody = (
  inputs: MicroservicesActionInputs,
  resolvedServices: MicroservicesServiceLaunchInput[]
): LaunchMicroservicesRunBody => {
  const commonFields = {
    ...(inputs.projectId ? { projectId: inputs.projectId } : {}),
    mode: inputs.mode,
    commitSha: inputs.commitSha,
    ...(inputs.baseCommitSha ? { baseCommitSha: inputs.baseCommitSha } : {}),
    branch: inputs.branch,
    ...(inputs.prNumber !== undefined ? { prNumber: inputs.prNumber } : {}),
    ...(inputs.repoUrl ? { repoUrl: inputs.repoUrl } : {}),
    ...(inputs.isForkPr ? { isForkPr: true } : {}),
  };

  if (inputs.isMultiService) {
    return {
      ...commonFields,
      services: resolvedServices,
    };
  }

  const singleService = resolvedServices[0];
  if (!singleService) {
    throw new Error("Expected at least one service to launch.");
  }

  return {
    ...commonFields,
    ...singleService,
  };
};

export const executeMicroservicesAction = async (
  logger: log.Logger
): Promise<number> => {
  let statusOutputWritten = false;
  const writeStatusOutput = (status: string): void => {
    setOutput("status", status);
    statusOutputWritten = true;
  };

  try {
    const inputs = getMicroservicesInputs();

    if (inputs.baseApiUrl) {
      process.env["METICULOUS_API_URL"] = inputs.baseApiUrl;
    }

    const tokenResolver = createActionApiTokenResolver({
      apiToken: inputs.apiToken,
      project: inputs.project,
      oidcAudience: inputs.oidcAudience,
      persistState: false,
      logger,
    });

    const resolvedServices = await resolveServiceImages({
      services: inputs.services,
      commitSha: inputs.commitSha,
      baseCommitSha: inputs.baseCommitSha,
      projectId: inputs.projectId,
      tokenResolver,
      logger,
    });

    const body = buildLaunchBody(inputs, resolvedServices);
    const launchApiToken = await tokenResolver.getApiToken();
    const launchClient = createClient({ apiToken: launchApiToken });

    const launchResult = await launchMicroservicesRun({
      client: launchClient,
      body,
      ...(inputs.project && !inputs.projectId
        ? { project: inputs.project }
        : {}),
    });

    const serviceCount =
      launchResult.serviceCount > 0
        ? launchResult.serviceCount
        : resolvedServices.length;
    const servicesLabel = resolvedServices
      .map((svc) => svc.serviceKey)
      .join(",");

    setOutput("run-id", launchResult.runId);
    setOutput("service-count", String(serviceCount));

    if (launchResult.status === "skipped") {
      logger.info(
        `Meticulous Microservices run ${launchResult.runId} was skipped (mode=${inputs.mode}, services=${servicesLabel}, count=${serviceCount}).`
      );
      writeStatusOutput("skipped");
      setOutput("summary-url", "");
      setOutput("run-outcome", "skipped");
      return 0;
    }

    logger.info(
      `Launched Meticulous Microservices run ${launchResult.runId} (mode=${inputs.mode}, services=${servicesLabel}, count=${serviceCount}).`
    );

    if (!inputs.wait) {
      logger.info(
        'Exiting immediately (wait=false). Meticulous Microservices will post results asynchronously to GitHub Check Runs and pull request comments; pass wait: "true" to poll until completion.'
      );
      writeStatusOutput(launchResult.status);
      setOutput("summary-url", "");
      setOutput("run-outcome", "");
      return 0;
    }

    // Track whether the poll loop is invoking the client factory a second time
    // without an intervening outcome, which only happens on an HTTP 401 retry
    // inside `pollMicroservicesRun`. That lets us force a fresh OIDC exchange.
    let awaitingPollOutcome = false;

    let finalStatus;
    try {
      finalStatus = await pollMicroservicesRun({
        client: async () => {
          const isRetryAfter401 = awaitingPollOutcome;
          awaitingPollOutcome = true;
          const apiToken = await tokenResolver.getApiToken(
            isRetryAfter401 ? { forceRefresh: true } : undefined
          );
          return createClient({ apiToken });
        },
        runId: launchResult.runId,
        ...(inputs.projectId
          ? { projectId: inputs.projectId }
          : inputs.project
          ? { project: inputs.project }
          : {}),
        pollIntervalMs: inputs.pollIntervalSeconds * 1000,
        timeoutMs: inputs.timeoutSeconds * 1000,
        onPoll: (status) => {
          awaitingPollOutcome = false;
          logger.info(
            `Meticulous Microservices run ${launchResult.runId}: ${status.status}`
          );
        },
        onTransientError: (error, consecutiveErrors) => {
          awaitingPollOutcome = false;
          const detail = error instanceof Error ? error.message : String(error);
          logger.warn(
            `Transient error polling Meticulous Microservices run ${launchResult.runId} (attempt ${consecutiveErrors}): ${detail}`
          );
        },
      });
    } catch (error) {
      if (isMicroservicesRunPollTimeoutError(error)) {
        const lastStatus = error.lastStatus?.status ?? launchResult.status;
        const summaryUrl = error.lastStatus?.summaryUrl ?? "";
        const runOutcome = error.lastStatus?.runOutcome ?? "";
        writeStatusOutput(lastStatus);
        setOutput("summary-url", summaryUrl);
        setOutput("run-outcome", runOutcome);
        setFailed(
          `Timed out after ${inputs.timeoutSeconds}s waiting for Meticulous Microservices run ${launchResult.runId} (last status: ${lastStatus}).`
        );
        return 1;
      }
      throw error;
    }

    const summaryUrl = finalStatus.summaryUrl ?? "";
    const runOutcome = finalStatus.runOutcome ?? "";

    if (finalStatus.status === "succeeded") {
      writeStatusOutput("succeeded");
      setOutput("summary-url", summaryUrl);
      setOutput("run-outcome", runOutcome);
      if (summaryUrl) {
        logger.info(`Summary: ${summaryUrl}`);
      }
      return 0;
    }

    writeStatusOutput("failed");
    setOutput("summary-url", summaryUrl);
    setOutput("run-outcome", runOutcome);
    setFailed(
      `Meticulous Microservices run ${launchResult.runId} failed.${
        summaryUrl ? ` Summary: ${summaryUrl}` : ""
      }`
    );
    return 1;
  } catch (error) {
    if (!statusOutputWritten) {
      writeStatusOutput("failed");
    }
    const message = error instanceof Error ? error.message : `${error}`;
    setFailed(message);
    return 1;
  }
};

export const runMeticulousMicroservicesAction = async (): Promise<void> => {
  const logger = initLogger();
  await initSentry("report-diffs-action-microservices-v1", 1.0);
  enrichSentryContextWithGitHubActionsContext();

  const exitCode = await Sentry.startSpan(
    {
      name: "report-diffs-action.runMeticulousMicroservicesAction",
      op: "report-diffs-action.runMeticulousMicroservicesAction",
    },
    async (span) => {
      const code = await executeMicroservicesAction(logger);
      span.setStatus(
        code === 0
          ? { code: 1, message: "ok" }
          : { code: 2, message: "unknown_error" }
      );
      return code;
    }
  );

  await Sentry.getClient()?.close(5_000);
  process.exit(exitCode);
};
