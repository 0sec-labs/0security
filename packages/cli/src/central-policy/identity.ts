/**
 * Which repository a run belongs to, for scoping. The order is: ZERO_POLICY_REPOSITORY (set by the operator), then the CI system's own
 * variables (set by the runner, not by the repository), then the git remote of the scanned folder. The remote is read from the
 * repository's own git configuration, which whoever controls the repository controls, so it is the weakest source: identity is only as
 * trustworthy as the runner's environment.
 */
import { repoIdentifier } from "../scan-tiers.js";

const VALID = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)+$/;
const clean = (value: string | undefined): string | undefined => { const v = value?.trim().toLowerCase(); return v && VALID.test(v) ? v : undefined; };

/** The repository named by the CI system, or undefined outside CI or when its variables do not name one. */
export function ciRepository(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const azure = env.SYSTEM_TEAMPROJECT && env.BUILD_REPOSITORY_NAME ? `${env.SYSTEM_TEAMPROJECT.trim().replace(/\s+/g, "-")}/${env.BUILD_REPOSITORY_NAME.trim()}` : undefined;
  const circle = env.CIRCLE_PROJECT_USERNAME && env.CIRCLE_PROJECT_REPONAME ? `${env.CIRCLE_PROJECT_USERNAME}/${env.CIRCLE_PROJECT_REPONAME}` : undefined;
  return clean(env.GITHUB_REPOSITORY) ?? clean(env.CI_PROJECT_PATH) ?? clean(env.BITBUCKET_REPO_FULL_NAME) ?? clean(azure) ?? clean(circle) ?? clean(repoIdentifier(env.GIT_URL));
}
