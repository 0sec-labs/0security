/**
 * What `0 scan` does when no model can be reached: it checks before it starts a console, and when there is none it says
 * so in one short message instead of failing a few seconds in with a list of every provider.
 *
 * The check reads the environment and the saved connections only. It makes no network call and spends nothing.
 */

/** Options the check looks at: the provider and model the scan was asked to use. */
export interface ModelCheckOptions { provider?: string | undefined; model?: string | undefined }

/** The engine pieces the check uses, injectable so a test needs no real engine. */
export interface ModelCheckEngine {
  diagnose(env: Record<string, string>, model: string | undefined, provider: string | undefined): { valid: boolean };
}

async function defaultEngine(): Promise<ModelCheckEngine> {
  const { createNativeApiRuntime } = await import("@0/engine");
  return {
    // The provider goes in as the config's provider, as the scan's own runtime request does, so the engine falls back to that provider's default model.
    diagnose: (env, model, provider) => createNativeApiRuntime({ type: "api", timeout: 5_000, env, ...(model ? { model } : {}), ...(provider ? { provider: provider as never } : {}) }).getConfigurationDiagnostics(),
  };
}

/** What the engine throws when the provider that was asked for, or any provider, has no credential. */
const MISSING_CREDENTIAL = /no configured credentials|No provider credential found/i;

/**
 * True when a model can be reached from this process. A missing credential, which the engine reports by throwing when a
 * provider was named, counts as no model. Anything else the check cannot decide (a conflicting provider pin, an engine
 * that will not load) counts as usable, so the scan goes on and reports the real problem itself.
 */
export async function modelUsable(options: ModelCheckOptions, env: NodeJS.ProcessEnv = process.env, engine?: ModelCheckEngine): Promise<boolean> {
  try {
    const selection = options.provider ?? (env.ZERO_SELECTED_PROVIDER?.trim() || env.ZERO_PROVIDER?.trim() || env.ZERO_FORCE_PROVIDER?.trim());
    if (!engine && selection === "chatgpt-plan") {
      const { consoleExecutionProfile } = await import("./console-execution.js");
      if (consoleExecutionProfile(env.HOME) !== "local") return false;
      const { listChatGptPlanProfiles } = await import("./state/chatgpt-plan-store.js");
      return listChatGptPlanProfiles(env.HOME).some(profile => profile.active && profile.status === "connected" && profile.sharing);
    }
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) if (value !== undefined) clean[key] = value;
    return (engine ?? await defaultEngine()).diagnose(clean, options.model, options.provider).valid;
  } catch (error) { return !MISSING_CREDENTIAL.test(error instanceof Error ? error.message : String(error)); }
}

/** True when the Codex CLI is installed, so `codex login` is a way in. Spawns the CLI's version check, nothing else. */
export async function codexInstalled(): Promise<boolean> {
  try {
    const { detectAvailableRuntimes } = await import("@0/engine");
    return (await detectAvailableRuntimes()).has("codex");
  } catch { return false; }
}

export interface NoModelMessageInput {
  /** How many pre-pass leads were printed above, or undefined when none were. */
  leads?: number | undefined;
  /** The provider the scan was asked to use, when it was named. */
  provider?: string | undefined;
  /** The Codex CLI is installed. */
  codex: boolean;
}

/** The one message: what is missing and the two ways to fix it, plus `codex login` when the Codex CLI is there. */
export function noModelMessage(input: NoModelMessageInput): string {
  const lines: string[] = [];
  if (input.leads !== undefined && input.leads > 0) {
    lines.push(`${input.leads === 1 ? "That is 1 pre-pass lead" : `Those are ${input.leads} pre-pass leads`}, not verified: no model is connected, so nothing reviewed ${input.leads === 1 ? "it" : "them"}. Connect one and the agent verifies ${input.leads === 1 ? "it" : "them"}.`);
  } else {
    lines.push(input.provider ? `No credential found for provider ${input.provider}, so there is nothing to run the scan with.` : "No model is connected, so there is nothing to run the scan with.");
  }
  lines.push(
    "  export ANTHROPIC_API_KEY=...        (or OPENAI_API_KEY, or another provider's key), then run the scan again",
    "  0security models connect            (lists providers), or open 0security and use Settings → Models",
  );
  if (input.codex) lines.push("  codex login                         (the Codex CLI is installed: signs in with your ChatGPT plan)");
  return lines.join("\n");
}
