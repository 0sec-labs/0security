import type { HostedSandboxAdmission } from "./config.js";
import { createBoxdProvider, type BoxdSdk } from "./boxd.js";
import { createE2bProvider } from "./e2b.js";
import { createVercelProvider, type VercelSdk } from "./vercel.js";
import type { HostedSandboxProvider } from "./types.js";

/** Builds the admitted provider. The API key goes to the vendor's control plane only. */
export function createHostedSandboxProvider(admission: HostedSandboxAdmission, env: Readonly<NodeJS.ProcessEnv> = process.env, loadSdk?: () => Promise<VercelSdk>, loadBoxdSdk?: () => Promise<BoxdSdk>): HostedSandboxProvider {
  const { config, apiKey } = admission;
  if (config.provider === "e2b") return createE2bProvider({ apiKey, ...(config.apiUrl ? { apiUrl: config.apiUrl } : {}), ...(config.image ? { template: config.image } : {}) });
  if (config.provider === "boxd") {
    const org = env.BOXD_ORG?.trim();
    const region = env.BOXD_REGION?.trim();
    return createBoxdProvider({ apiKey, ...(org ? { org } : {}), ...(region ? { region } : {}), ...(config.image ? { snapshot: config.image } : {}), ...(loadBoxdSdk ? { loadSdk: loadBoxdSdk } : {}) });
  }
  const teamId = env.VERCEL_TEAM_ID?.trim();
  const projectId = env.VERCEL_PROJECT_ID?.trim();
  if (!teamId || !projectId) throw new Error("The Vercel provider authenticates with a token, a team ID and a project ID together. Set VERCEL_TEAM_ID and VERCEL_PROJECT_ID.");
  return createVercelProvider({ token: apiKey, teamId, projectId, ...(config.image ? { image: config.image } : {}), ...(loadSdk ? { loadSdk } : {}) });
}
