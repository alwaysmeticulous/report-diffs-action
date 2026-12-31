import "source-map-support/register";
import { setFailed } from "@actions/core";
import * as Sentry from "@sentry/node";
import { runMeticulousMicroservicesAction } from "./actions/microservices/microservices";
import { setMeticulousClientUserAgentSuffix } from "./common/user-agent";

setMeticulousClientUserAgentSuffix("microservices");

runMeticulousMicroservicesAction().catch(async (error) => {
  Sentry.captureException(error);

  const message = error instanceof Error ? error.message : `${error}`;
  setFailed(message);

  await Sentry.flush(5_000);
  process.exit(1);
});
