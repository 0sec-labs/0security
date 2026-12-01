import { smolvmLinuxConfigFromEnv } from "./smolvm-linux-profile.js";
import { OciRunner } from "../verifier/docker-runner.js";
import type { ContainerRunner } from "../verifier/port.js";
import { RefusingRunner, SmolvmRunner } from "./smolvm-runner.js";

/**
 * The runner a verification step uses when the caller did not pass one. `ZERO_SANDBOX_BACKEND` is the operator's choice,
 * read from the process environment (a repository cannot set it). Unset or `docker` keeps Docker/podman; `smolvm` is the
 * Linux microVM profile; anything else is refused rather than guessed.
 */
export function defaultContainerRunner(env: NodeJS.ProcessEnv = process.env): ContainerRunner {
  const backend = env.ZERO_SANDBOX_BACKEND?.trim().toLowerCase();
  if (!backend || backend === "docker" || backend === "oci") return new OciRunner();
  if (backend === "smolvm") return new SmolvmRunner(smolvmLinuxConfigFromEnv(env));
  return new RefusingRunner(`ZERO_SANDBOX_BACKEND='${backend.slice(0, 40)}' is not a known backend (use docker or smolvm). Nothing was run.`);
}
