import { type SiwcConnection } from "../siwc-connection.js";
import { type RuntimeConfig } from "../types.js";
import { CODEX_API_ENDPOINT, type ApiProvider, type WireApi } from "./provider-config.js";
import { type ChatGptCodexAuthState } from "./codex-auth.js";

/** Plain-data input for the access-program route check: the fields it reads, never the runtime. */
export interface AccessProgramRouteView {
  config: RuntimeConfig;
  provider: ApiProvider;
  baseUrl: string;
  wireApi: WireApi;
  codexAuthState?: ChatGptCodexAuthState;
  siwcConnection?: SiwcConnection;
  grantedProviderTransport?: RuntimeConfig["providerTransport"];
  workbenchProviderProxy?: { url: string; model: string };
}

export function assertAccessProgramRoute(this: AccessProgramRouteView): void {
  if (this.config.cyberAccessProgram === undefined) return;
  const publicApi = this.config.provider === "openai" && this.provider === "openai" && /^https:\/\/api\.openai\.com\/v1\/?$/.test(this.baseUrl);
  const subscription = this.config.provider === "chatgpt-codex" && this.provider === "chatgpt-codex" &&
    this.baseUrl === CODEX_API_ENDPOINT && Boolean(this.codexAuthState?.accountId);
  if (!["standard", "daybreak_blue", "daybreak_red"].includes(this.config.cyberAccessProgram) ||
      (!publicApi && !subscription) || this.wireApi !== "responses" ||
      this.siwcConnection || this.grantedProviderTransport || this.workbenchProviderProxy) {
    throw new Error("Cyber access program requires explicit OpenAI provider or captured ChatGPT Codex OAuth account, canonical endpoint and Responses API.");
  }
}
