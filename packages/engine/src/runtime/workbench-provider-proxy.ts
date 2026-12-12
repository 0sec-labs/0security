import { isAdmittedSmolvmWorkbench } from "./smolvm-broker.js";
import { isWorkbenchBrokerProvider, type WorkbenchBrokerProvider } from "./workbench-provider-broker.js";

/** Non-secret local transport metadata, valid only inside an admitted guest. */
export function resolveWorkbenchProviderProxy(env: Readonly<NodeJS.ProcessEnv>): {
  url: string;
  model: string;
  models: readonly string[];
  provider: WorkbenchBrokerProvider;
} | undefined {
  const raw = env.ZERO_WORKBENCH_PROVIDER_PROXY;
  if (!raw) return undefined;
  if (!isAdmittedSmolvmWorkbench()) throw new Error("Provider proxy requires authenticated SmolVM workbench admission");
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Invalid guest provider proxy address"); }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/provider/request" ||
    url.username || url.password || url.search || url.hash) throw new Error("Provider proxy must be the fixed guest loopback route");
  const validModel = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:/-]{1,256}$/.test(value);
  const model = env.ZERO_WORKBENCH_PROVIDER_MODEL;
  if (!validModel(model)) throw new Error("Missing exact workbench provider model");
  const providerRaw = env.ZERO_WORKBENCH_PROVIDER ?? env.ZERO_PROVIDER ?? env.ZERO_SELECTED_PROVIDER ?? "chatgpt-codex";
  if (!isWorkbenchBrokerProvider(providerRaw)) {
    throw new Error("Workbench provider broker does not support this provider; no fallback is permitted");
  }
  const models: unknown = env.ZERO_WORKBENCH_PROVIDER_MODELS === undefined ? [model] : JSON.parse(env.ZERO_WORKBENCH_PROVIDER_MODELS);
  if (!Array.isArray(models) || !models.length || models.length > 32 || !models.every(validModel) || !models.includes(model)) {
    throw new Error("Invalid workbench provider model grant");
  }
  return { url: url.href, model, models, provider: providerRaw };
}
