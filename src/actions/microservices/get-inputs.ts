import { getInput, setSecret } from "@actions/core";
import { context } from "@actions/github";
import type {
  MicroservicesDownstreamRouteSpec,
  MicroservicesRunMode,
  MicroservicesServiceLaunchInput,
  MicroservicesStoreSpec,
} from "@alwaysmeticulous/client";
import {
  ActionAuthInputs,
  getActionAuthInputs,
} from "../../common/resolve-api-token";

const MAX_SERVICES_PER_RUN = 16;
const MIN_TIMEOUT_SECONDS = 10;
const DEFAULT_TIMEOUT_SECONDS = 1200;
const MIN_POLL_INTERVAL_SECONDS = 2;
const DEFAULT_POLL_INTERVAL_SECONDS = 10;

interface PullRequestRepoPayload {
  id?: number;
  full_name?: string;
}

interface PullRequestEventPayload {
  number?: number;
  head?: {
    sha?: string;
    ref?: string;
    repo?: PullRequestRepoPayload | null;
  };
  base?: {
    sha?: string;
    ref?: string;
    repo?: PullRequestRepoPayload | null;
  };
}

export interface MicroservicesServiceSpec {
  service: MicroservicesServiceLaunchInput;
  localImageTag?: string | undefined;
  localBaseImageTag?: string | undefined;
}

export interface MicroservicesActionInputs extends ActionAuthInputs {
  projectId?: string | undefined;
  baseApiUrl?: string | undefined;
  mode: MicroservicesRunMode;
  commitSha: string;
  baseCommitSha?: string | undefined;
  branch: string;
  prNumber?: number | undefined;
  repoUrl?: string | undefined;
  isForkPr?: true | undefined;
  isMultiService: boolean;
  services: MicroservicesServiceSpec[];
  wait: boolean;
  timeoutSeconds: number;
  pollIntervalSeconds: number;
}

export interface GetMicroservicesInputsOptions {
  env?: NodeJS.ProcessEnv | undefined;
  eventPayload?: Record<string, unknown> | undefined;
}

const trimString = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const stripRefsHeads = (ref: string): string =>
  ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "";

const normalizeBaseApiUrl = (
  raw: string,
  inputName: "base-api-url" | "api-url"
): string => {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid '${inputName}': "${raw}"`);
  }

  const isLocal =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]");
  if (parsed.protocol !== "https:" && !isLocal) {
    throw new Error(`'${inputName}' must use https:// (got "${raw}")`);
  }

  if (parsed.search || parsed.hash) {
    throw new Error(
      `'${inputName}' must not include query parameters or fragments (got "${raw}")`
    );
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  let normalizedPath: string;
  if (trimmedPath === "") {
    normalizedPath = "/api/";
  } else if (trimmedPath.endsWith("/api")) {
    normalizedPath = `${trimmedPath}/`;
  } else if (inputName === "api-url") {
    normalizedPath = `${trimmedPath}/api/`;
  } else {
    normalizedPath = `${trimmedPath}/`;
  }

  return `${parsed.origin}${normalizedPath}`;
};

const parseJsonInput = <T>(
  raw: string,
  name: string,
  expectedType: "array" | "object"
): T | undefined => {
  if (!raw) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `'${name}' must be valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  if (expectedType === "array" && !Array.isArray(parsed)) {
    throw new Error(`'${name}' must be a JSON array.`);
  }
  if (
    expectedType === "object" &&
    (parsed == null || typeof parsed !== "object" || Array.isArray(parsed))
  ) {
    throw new Error(`'${name}' must be a JSON object.`);
  }

  return parsed as T;
};

const parseStringRecordInput = (
  raw: string,
  name: string
): Record<string, string> | undefined => {
  const parsed = parseJsonInput<Record<string, unknown>>(raw, name, "object");
  if (parsed === undefined) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      throw new Error(
        `'${name}' values must be strings (invalid value for key "${key}").`
      );
    }
    result[key] = value;
  }
  return result;
};

const parseStringListInput = (
  raw: string,
  name: string
): string[] | undefined => {
  if (!raw) {
    return undefined;
  }
  if (raw.startsWith("[")) {
    const parsed = parseJsonInput<unknown[]>(raw, name, "array") ?? [];
    if (
      !parsed.every(
        (item): item is string =>
          typeof item === "string" && item.trim().length > 0
      )
    ) {
      throw new Error(
        `'${name}' JSON array entries must be non-empty strings.`
      );
    }
    return parsed.map((item) => item.trim());
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
};

const maskReplayAuthHeaders = (headers: unknown): void => {
  if (
    headers == null ||
    typeof headers !== "object" ||
    Array.isArray(headers)
  ) {
    return;
  }
  for (const value of Object.values(headers as Record<string, unknown>)) {
    if (typeof value === "string" && value.length > 0) {
      setSecret(value);
    }
  }
};

const detectForkPr = (prEvent: PullRequestEventPayload | null): boolean => {
  const headRepo = prEvent?.head?.repo;
  const baseRepo = prEvent?.base?.repo;
  if (headRepo == null || baseRepo == null) {
    return false;
  }
  if (headRepo.id != null && baseRepo.id != null) {
    return headRepo.id !== baseRepo.id;
  }
  if (headRepo.full_name && baseRepo.full_name) {
    return (
      headRepo.full_name.toLowerCase() !== baseRepo.full_name.toLowerCase()
    );
  }
  return false;
};

const parseOptionalNonEmptyStringField = (
  obj: Record<string, unknown>,
  field: string,
  entryLabel: string
): string | undefined => {
  if (!(field in obj) || obj[field] === undefined) {
    return undefined;
  }
  const value = obj[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${entryLabel}.${field} must be a non-empty string.`);
  }
  return value.trim();
};

const parseMultiServiceInput = (
  rawServices: string,
  mode: MicroservicesRunMode
): MicroservicesServiceSpec[] => {
  const parsedServices =
    parseJsonInput<unknown[]>(rawServices, "services", "array") ?? [];

  if (
    parsedServices.length === 0 ||
    parsedServices.length > MAX_SERVICES_PER_RUN
  ) {
    throw new Error(
      `'services' must contain between 1 and ${MAX_SERVICES_PER_RUN} entries.`
    );
  }

  const seenKeys = new Set<string>();
  const specs: MicroservicesServiceSpec[] = [];

  for (let idx = 0; idx < parsedServices.length; idx += 1) {
    const rawEntry = parsedServices[idx];
    if (
      rawEntry == null ||
      typeof rawEntry !== "object" ||
      Array.isArray(rawEntry)
    ) {
      throw new Error(`services[${idx}] must be a JSON object.`);
    }

    const entry = rawEntry as Record<string, unknown>;
    const entryLabel = `services[${idx}]`;
    const serviceKey = parseOptionalNonEmptyStringField(
      entry,
      "serviceKey",
      entryLabel
    );
    if (!serviceKey) {
      throw new Error(`${entryLabel}.serviceKey is required.`);
    }
    if (seenKeys.has(serviceKey)) {
      throw new Error(`Duplicate serviceKey "${serviceKey}" in 'services'.`);
    }
    seenKeys.add(serviceKey);

    const imageRef = parseOptionalNonEmptyStringField(
      entry,
      "imageRef",
      entryLabel
    );
    const imageDigest = parseOptionalNonEmptyStringField(
      entry,
      "imageDigest",
      entryLabel
    );
    const imageTag = parseOptionalNonEmptyStringField(
      entry,
      "imageTag",
      entryLabel
    );

    const hasDirectImage = Boolean(imageRef || imageDigest);
    if (imageTag && hasDirectImage) {
      throw new Error(
        `${entryLabel} ("${serviceKey}") cannot combine 'imageTag' with 'imageRef' or 'imageDigest'.`
      );
    }
    if (!imageTag && !hasDirectImage) {
      throw new Error(
        `${entryLabel} ("${serviceKey}") requires 'imageRef'/'imageDigest' or 'imageTag'.`
      );
    }

    const baseImageRef = parseOptionalNonEmptyStringField(
      entry,
      "baseImageRef",
      entryLabel
    );
    const baseImageDigest = parseOptionalNonEmptyStringField(
      entry,
      "baseImageDigest",
      entryLabel
    );
    const baseImageTag = parseOptionalNonEmptyStringField(
      entry,
      "baseImageTag",
      entryLabel
    );

    const hasDirectBaseImage = Boolean(baseImageRef || baseImageDigest);
    if (baseImageTag && hasDirectBaseImage) {
      throw new Error(
        `${entryLabel} ("${serviceKey}") cannot combine 'baseImageTag' with 'baseImageRef' or 'baseImageDigest'.`
      );
    }

    if (
      mode !== "pr" &&
      (hasDirectBaseImage || baseImageTag || entry["baseStores"] !== undefined)
    ) {
      throw new Error(
        `${entryLabel} ("${serviceKey}"): baseImageRef, baseImageDigest, baseImageTag, and baseStores are only supported when mode is 'pr'.`
      );
    }

    maskReplayAuthHeaders(entry["replayAuthHeaders"]);

    const {
      imageTag: _droppedImageTag,
      baseImageTag: _droppedBaseImageTag,
      ...rest
    } = entry;
    void _droppedImageTag;
    void _droppedBaseImageTag;

    const service: MicroservicesServiceLaunchInput = {
      ...(rest as Omit<MicroservicesServiceLaunchInput, "serviceKey">),
      serviceKey,
      ...(imageRef !== undefined ? { imageRef } : {}),
      ...(imageDigest !== undefined ? { imageDigest } : {}),
      ...(baseImageRef !== undefined ? { baseImageRef } : {}),
      ...(baseImageDigest !== undefined ? { baseImageDigest } : {}),
    };

    specs.push({
      service,
      ...(imageTag !== undefined ? { localImageTag: imageTag } : {}),
      ...(baseImageTag !== undefined
        ? { localBaseImageTag: baseImageTag }
        : {}),
    });
  }

  return specs;
};

export const getMicroservicesInputs = (
  options: GetMicroservicesInputsOptions = {}
): MicroservicesActionInputs => {
  const env = options.env ?? process.env;
  const eventPayload =
    options.eventPayload ?? (context.payload as Record<string, unknown>);

  const authInputs = getActionAuthInputs();
  const oidcProject =
    getInput("oidc-project", { required: false }).trim() || undefined;
  if (authInputs.project && oidcProject && authInputs.project !== oidcProject) {
    throw new Error(
      `Conflicting 'project' ("${authInputs.project}") and 'oidc-project' ("${oidcProject}") inputs. Provide only one.`
    );
  }
  const project = authInputs.project ?? oidcProject;

  const projectId =
    getInput("project-id", { required: false }).trim() || undefined;

  const rawBaseApiUrl = getInput("base-api-url", { required: false }).trim();
  const rawApiUrl = getInput("api-url", { required: false }).trim();
  const normalizedBaseApiUrl = rawBaseApiUrl
    ? normalizeBaseApiUrl(rawBaseApiUrl, "base-api-url")
    : undefined;
  const normalizedApiUrl = rawApiUrl
    ? normalizeBaseApiUrl(rawApiUrl, "api-url")
    : undefined;
  if (
    normalizedBaseApiUrl &&
    normalizedApiUrl &&
    normalizedBaseApiUrl !== normalizedApiUrl
  ) {
    throw new Error(
      `Conflicting 'base-api-url' ("${rawBaseApiUrl}") and 'api-url' ("${rawApiUrl}") inputs. Provide only one.`
    );
  }
  const baseApiUrl = normalizedBaseApiUrl ?? normalizedApiUrl;

  const rawMode = getInput("mode", { required: false }).trim() || "pr";
  if (rawMode !== "pr" && rawMode !== "base") {
    throw new Error(`'mode' must be "pr" or "base" (got "${rawMode}").`);
  }
  const mode: MicroservicesRunMode = rawMode;

  const rawServices = getInput("services", { required: false }).trim();
  const serviceKey = getInput("service-key", { required: false }).trim();
  const imageRef = getInput("image-ref", { required: false }).trim();
  const imageDigest = getInput("image-digest", { required: false }).trim();
  const imageTag = getInput("image-tag", { required: false }).trim();
  const baseImageRef = getInput("base-image-ref", { required: false }).trim();
  const baseImageDigest = getInput("base-image-digest", {
    required: false,
  }).trim();
  const baseImageTag = getInput("base-image-tag", { required: false }).trim();
  const rawPort = getInput("port", { required: false }).trim();
  const healthCheckPath = getInput("health-check-path", {
    required: false,
  }).trim();
  const rawStores = getInput("stores", { required: false }).trim();
  const rawBaseStores = getInput("base-stores", { required: false }).trim();
  const rawDownstream = getInput("downstream", { required: false }).trim();
  const rawNonSecretEnv = getInput("non-secret-env", {
    required: false,
  }).trim();
  const rawSecretKeyNames = getInput("secret-key-names", {
    required: false,
  }).trim();
  const rawReplayAuthHeaders = getInput("replay-auth-headers", {
    required: false,
  }).trim();
  const rawProtoPaths = getInput("proto-paths", { required: false }).trim();

  const singleServiceInputs: Array<[string, string]> = [
    ["service-key", serviceKey],
    ["image-ref", imageRef],
    ["image-digest", imageDigest],
    ["image-tag", imageTag],
    ["base-image-ref", baseImageRef],
    ["base-image-digest", baseImageDigest],
    ["base-image-tag", baseImageTag],
    ["port", rawPort],
    ["health-check-path", healthCheckPath],
    ["stores", rawStores],
    ["base-stores", rawBaseStores],
    ["downstream", rawDownstream],
    ["non-secret-env", rawNonSecretEnv],
    ["secret-key-names", rawSecretKeyNames],
    ["replay-auth-headers", rawReplayAuthHeaders],
    ["proto-paths", rawProtoPaths],
  ];

  let isMultiService = false;
  let services: MicroservicesServiceSpec[];

  if (rawServices) {
    const conflicting = singleServiceInputs
      .filter(([, val]) => val.length > 0)
      .map(([name]) => name);
    if (conflicting.length > 0) {
      throw new Error(
        `Cannot combine 'services' with single-service inputs (${conflicting.join(
          ", "
        )}). Provide per-service fields inside each 'services' entry.`
      );
    }
    isMultiService = true;
    services = parseMultiServiceInput(rawServices, mode);
  } else {
    if (!serviceKey) {
      throw new Error("Either 'services' or 'service-key' is required.");
    }

    const hasDirectImage = Boolean(imageRef || imageDigest);
    if (imageTag && hasDirectImage) {
      throw new Error(
        "Cannot combine 'image-tag' with 'image-ref' or 'image-digest'."
      );
    }
    if (!imageTag && !hasDirectImage) {
      throw new Error(
        "Either 'image-ref'/'image-digest' (digest-pinned image reference) or 'image-tag' (local Docker image to upload) must be provided."
      );
    }

    const hasDirectBaseImage = Boolean(baseImageRef || baseImageDigest);
    if (baseImageTag && hasDirectBaseImage) {
      throw new Error(
        "Cannot combine 'base-image-tag' with 'base-image-ref' or 'base-image-digest'."
      );
    }

    let port: number | undefined;
    if (rawPort) {
      const parsedPort = Number(rawPort);
      if (!/^\d+$/.test(rawPort) || parsedPort < 1 || parsedPort > 65535) {
        throw new Error(
          `'port' must be an integer between 1 and 65535 (got "${rawPort}").`
        );
      }
      port = parsedPort;
    }

    const stores = parseJsonInput<MicroservicesStoreSpec[]>(
      rawStores,
      "stores",
      "array"
    );
    const baseStores = parseJsonInput<MicroservicesStoreSpec[]>(
      rawBaseStores,
      "base-stores",
      "array"
    );
    const downstream = parseJsonInput<MicroservicesDownstreamRouteSpec[]>(
      rawDownstream,
      "downstream",
      "array"
    );
    const nonSecretEnv = parseStringRecordInput(
      rawNonSecretEnv,
      "non-secret-env"
    );
    const secretKeyNames = parseStringListInput(
      rawSecretKeyNames,
      "secret-key-names"
    );
    const replayAuthHeaders = parseStringRecordInput(
      rawReplayAuthHeaders,
      "replay-auth-headers"
    );
    maskReplayAuthHeaders(replayAuthHeaders);
    const protoPaths = parseStringListInput(rawProtoPaths, "proto-paths");

    if (
      mode !== "pr" &&
      (hasDirectBaseImage || baseImageTag || baseStores !== undefined)
    ) {
      throw new Error(
        "'base-image-ref', 'base-image-digest', 'base-image-tag', and 'base-stores' are only supported when mode is 'pr'."
      );
    }

    const singleService: MicroservicesServiceLaunchInput = {
      serviceKey,
      ...(imageRef ? { imageRef } : {}),
      ...(imageDigest ? { imageDigest } : {}),
      ...(baseImageRef ? { baseImageRef } : {}),
      ...(baseImageDigest ? { baseImageDigest } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(healthCheckPath ? { healthCheckPath } : {}),
      ...(stores !== undefined ? { stores } : {}),
      ...(baseStores !== undefined ? { baseStores } : {}),
      ...(downstream !== undefined ? { downstream } : {}),
      ...(nonSecretEnv !== undefined ? { nonSecretEnv } : {}),
      ...(secretKeyNames !== undefined ? { secretKeyNames } : {}),
      ...(replayAuthHeaders !== undefined ? { replayAuthHeaders } : {}),
      ...(protoPaths !== undefined ? { protoPaths } : {}),
    };

    services = [
      {
        service: singleService,
        ...(imageTag ? { localImageTag: imageTag } : {}),
        ...(baseImageTag ? { localBaseImageTag: baseImageTag } : {}),
      },
    ];
  }

  const waitRaw = (
    getInput("wait", { required: false }).trim() || "false"
  ).toLowerCase();
  if (waitRaw !== "true" && waitRaw !== "false") {
    throw new Error(`'wait' must be "true" or "false" (got "${waitRaw}").`);
  }
  const wait = waitRaw === "true";

  const timeoutRaw =
    getInput("timeout-seconds", { required: false }).trim() ||
    String(DEFAULT_TIMEOUT_SECONDS);
  const timeoutSeconds = Number(timeoutRaw);
  if (
    !/^\d+$/.test(timeoutRaw) ||
    !Number.isSafeInteger(timeoutSeconds) ||
    timeoutSeconds < MIN_TIMEOUT_SECONDS
  ) {
    throw new Error(
      `'timeout-seconds' must be an integer >= ${MIN_TIMEOUT_SECONDS} (got "${timeoutRaw}").`
    );
  }

  const pollIntervalRaw =
    getInput("poll-interval-seconds", { required: false }).trim() ||
    String(DEFAULT_POLL_INTERVAL_SECONDS);
  const pollIntervalSeconds = Number(pollIntervalRaw);
  if (
    !/^\d+$/.test(pollIntervalRaw) ||
    !Number.isSafeInteger(pollIntervalSeconds) ||
    pollIntervalSeconds < MIN_POLL_INTERVAL_SECONDS
  ) {
    throw new Error(
      `'poll-interval-seconds' must be an integer >= ${MIN_POLL_INTERVAL_SECONDS} (got "${pollIntervalRaw}").`
    );
  }

  const prEvent =
    eventPayload["pull_request"] != null &&
    typeof eventPayload["pull_request"] === "object"
      ? (eventPayload["pull_request"] as PullRequestEventPayload)
      : null;

  const commitSha =
    getInput("commit-sha", { required: false }).trim() ||
    (mode === "pr" ? trimString(prEvent?.head?.sha) : "") ||
    trimString(env["GITHUB_SHA"]);
  if (!commitSha) {
    throw new Error(
      "'commit-sha' could not be determined; pass 'commit-sha' explicitly."
    );
  }

  const baseCommitSha =
    getInput("base-commit-sha", { required: false }).trim() ||
    (mode === "pr" ? trimString(prEvent?.base?.sha) : commitSha) ||
    undefined;
  if (mode === "pr" && !baseCommitSha) {
    throw new Error("'base-commit-sha' is required in 'pr' mode.");
  }

  const branch =
    getInput("branch", { required: false }).trim() ||
    (mode === "pr"
      ? trimString(env["GITHUB_HEAD_REF"]) || trimString(prEvent?.head?.ref)
      : "") ||
    trimString(env["GITHUB_REF_NAME"]) ||
    stripRefsHeads(trimString(env["GITHUB_REF"]));
  if (!branch) {
    throw new Error(
      "'branch' could not be determined; pass 'branch' explicitly."
    );
  }

  const rawPrNumber =
    getInput("pr-number", { required: false }).trim() ||
    (mode === "pr" && prEvent?.number != null ? String(prEvent.number) : "");
  let prNumber: number | undefined;
  if (rawPrNumber) {
    const parsedPrNumber = Number(rawPrNumber);
    if (
      !/^\d+$/.test(rawPrNumber) ||
      !Number.isSafeInteger(parsedPrNumber) ||
      parsedPrNumber <= 0
    ) {
      throw new Error(
        `'pr-number' must be a positive integer (got "${rawPrNumber}").`
      );
    }
    prNumber = parsedPrNumber;
  } else if (mode === "pr") {
    throw new Error("'pr-number' is required in 'pr' mode.");
  }

  const serverUrl = trimString(env["GITHUB_SERVER_URL"]);
  const repository = trimString(env["GITHUB_REPOSITORY"]);
  const repoUrl =
    getInput("repo-url", { required: false }).trim() ||
    (serverUrl && repository
      ? `${serverUrl.replace(/\/+$/, "")}/${repository}`
      : "") ||
    undefined;

  const isForkPr = mode === "pr" && detectForkPr(prEvent) ? true : undefined;

  return {
    ...(authInputs.apiToken ? { apiToken: authInputs.apiToken } : {}),
    ...(project ? { project } : {}),
    ...(authInputs.oidcAudience
      ? { oidcAudience: authInputs.oidcAudience }
      : {}),
    ...(projectId ? { projectId } : {}),
    ...(baseApiUrl ? { baseApiUrl } : {}),
    mode,
    commitSha,
    ...(baseCommitSha ? { baseCommitSha } : {}),
    branch,
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(repoUrl ? { repoUrl } : {}),
    ...(isForkPr ? { isForkPr } : {}),
    isMultiService,
    services,
    wait,
    timeoutSeconds,
    pollIntervalSeconds,
  };
};
