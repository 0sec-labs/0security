import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { homeStateDir } from "@0/engine/shared";
import { REMOVED_PROVIDER_IDS } from "../state/provider-status.js";

/** Only transport settings used by existing providers; never an arbitrary env setter. */
const BASE_URL_VARS: Readonly<Record<string, string>> = {
  deepseek: "DEEPSEEK_BASE_URL", anthropic: "ANTHROPIC_BASE_URL", azure: "AZURE_OPENAI_BASE_URL",
  openai: "OPENAI_BASE_URL", "z-ai": "Z_AI_BASE_URL", kimi: "KIMI_BASE_URL", qwen: "QWEN_BASE_URL",
  bedrock: "BEDROCK_BASE_URL", xai: "XAI_BASE_URL", opencode: "OPENCODE_BASE_URL", together: "TOGETHER_BASE_URL", gmi: "GMI_BASE_URL", "aiapi-network": "AIAPI_NETWORK_BASE_URL", voight: "VOIGHT_BASE_URL",
};
export function connectionBaseUrlVar(providerId: string): string | undefined { return BASE_URL_VARS[providerId]; }
interface ConnectionConfig { baseUrl?: string; model?: string; region?: string; profile?: string }

export function validateConnectionConfig(providerId: string, value: ConnectionConfig): ConnectionConfig {
  const result: ConnectionConfig = {};
  if (value.baseUrl !== undefined) {
    if (!BASE_URL_VARS[providerId]) throw new Error("This provider does not support a custom API endpoint.");
    const url = new URL(value.baseUrl);
    if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && (providerId === "openai" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))))) {
      throw new Error("API endpoint must be credential-free HTTPS (or HTTP for custom OpenAI-compatible endpoints and loopback), without a query or fragment.");
    }
    result.baseUrl = url.href.replace(/\/$/, "");
  }
  if (value.model !== undefined) {
    if (providerId !== "azure" && providerId !== "openai" && providerId !== "bedrock") throw new Error("Connection model configuration is supported for Azure, Bedrock and custom OpenAI-compatible providers.");
    if (!value.model.trim() || value.model.length > 256 || /[\s\x00-\x1f\x7f]/.test(value.model)) throw new Error("Invalid deployment model.");
    result.model = value.model;
  }
  if (value.region !== undefined) {
    if (providerId !== "bedrock" || !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(value.region)) throw new Error("Choose a valid AWS region for Bedrock.");
    result.region = value.region;
  }
  if (value.profile !== undefined) {
    // A profile NAME only (never a secret); the AWS SDK resolves it from the host's shared config.
    if (providerId !== "bedrock" || !/^[A-Za-z0-9_.-]{1,128}$/.test(value.profile)) throw new Error("Use an AWS profile name (letters, digits, dot, dash, underscore) for Bedrock.");
    result.profile = value.profile;
  }
  return result;
}

export function loadConnectionConfigs(homeDir?: string): Record<string, ConnectionConfig> {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(homeStateDir(homeDir), "web-connections.json"), "utf8")); } catch { return {}; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, ConnectionConfig> = {};
  for (const providerId of Object.keys(BASE_URL_VARS)) {
    const row = (raw as Record<string, unknown>)[providerId];
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const config = row as Record<string, unknown>;
    try {
      result[providerId] = validateConnectionConfig(providerId, {
        ...(typeof config.baseUrl === "string" ? { baseUrl: config.baseUrl } : {}),
        ...(typeof config.model === "string" ? { model: config.model } : {}),
        ...(typeof config.region === "string" ? { region: config.region } : {}),
        ...(typeof config.profile === "string" ? { profile: config.profile } : {}),
      });
    } catch { /* A malformed persisted endpoint cannot redirect requests. */ }
  }
  return result;
}

export function saveConnectionConfig(providerId: string, config: ConnectionConfig, homeDir?: string): void {
  const value = validateConnectionConfig(providerId, config);
  const path = join(homeStateDir(homeDir), "web-connections.json");
  // Settings saved for providers that are no longer supported are carried over
  // untouched so a later save never deletes them.
  const preserved: Record<string, unknown> = {};
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const id of REMOVED_PROVIDER_IDS) if (Object.hasOwn(raw, id)) preserved[id] = (raw as Record<string, unknown>)[id];
    }
  } catch { /* nothing to preserve */ }
  const next = { ...preserved, ...loadConnectionConfigs(homeDir), [providerId]: value };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(next) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function connectionConfigEnvPatch(env: NodeJS.ProcessEnv, homeDir?: string): Record<string, string> {
  const patch: Record<string, string> = {};
  for (const [id, config] of Object.entries(loadConnectionConfigs(homeDir))) {
    const variable = BASE_URL_VARS[id];
    if (variable && config.baseUrl && !env[variable]) patch[variable] = config.baseUrl;
    if (id === "bedrock" && config.region && !env.AWS_REGION && !env.AWS_DEFAULT_REGION) patch.AWS_REGION = config.region;
    if (id === "bedrock" && config.profile && !env.AWS_PROFILE) patch.AWS_PROFILE = config.profile;
    if (id === "bedrock" && config.model && !env.ZERO_BEDROCK_MODEL) patch.ZERO_BEDROCK_MODEL = config.model;
    if (id === "azure" && config.model && !env.AZURE_OPENAI_MODEL) patch.AZURE_OPENAI_MODEL = config.model;
    if (id === "openai" && config.model && !env.OPENAI_MODEL) patch.OPENAI_MODEL = config.model;
  }
  return patch;
}
