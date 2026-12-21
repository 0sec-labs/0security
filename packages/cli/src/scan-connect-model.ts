/**
 * `0 scan` with no model, run by a person at a terminal: instead of stopping with instructions, offer to connect a
 * provider right there (choose one, paste a key) and then go on with the scan.
 *
 * The key is saved and checked the same way `0security models connect` does it (one real request to the provider), so
 * there is one place that stores credentials. Nothing is asked in CI, without a terminal, or when the output is JSON on
 * stdout: those runs keep the plain message and exit code 2.
 */
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";

/** The providers offered by number. Others are connected with `0security models connect <provider>`. */
export const INLINE_PROVIDERS: ReadonlyArray<{ id: string; label: string; keyHint: string }> = [
  { id: "anthropic", label: "Anthropic", keyHint: "sk-ant-..." },
  { id: "openai", label: "OpenAI", keyHint: "sk-..." },
  { id: "openrouter", label: "OpenRouter", keyHint: "sk-or-..." },
  { id: "deepseek", label: "DeepSeek", keyHint: "sk-..." },
];

export interface ConnectPromptIo {
  /** True when a person can answer: stdin and stderr are terminals and this is not CI. */
  canAsk(): boolean;
  /** Ask one visible question; resolves with the answer, or undefined when the person cancels. */
  ask(question: string): Promise<string | undefined>;
  /** Ask for a secret without echoing it; resolves with the value, or undefined when cancelled. */
  askHidden(question: string): Promise<string | undefined>;
  err(line: string): void;
  /** Save and check the key: the `models connect` path. Resolves true when it was saved. */
  connect(provider: string, apiKey: string): Promise<boolean>;
}

export interface InlineConnectOptions {
  provider?: string | undefined;
  /** The report is JSON on stdout, read by a program: never prompt. */
  jsonToStdout?: boolean;
}

/** Picks the provider from the answer: a number from the list or a provider id. Undefined when it matches neither. */
export function pickProvider(answer: string): string | undefined {
  const value = answer.trim().toLowerCase();
  if (!value) return INLINE_PROVIDERS[0]!.id;
  const index = Number(value);
  if (Number.isInteger(index) && index >= 1 && index <= INLINE_PROVIDERS.length) return INLINE_PROVIDERS[index - 1]!.id;
  return INLINE_PROVIDERS.find(p => p.id === value || p.label.toLowerCase() === value)?.id;
}

/**
 * Offer to connect a model. Resolves true when a key was saved and checked, so the scan can go on; false when nothing
 * was asked or the person cancelled or the key was refused (the caller then prints the usual message).
 */
export async function offerInlineConnect(options: InlineConnectOptions, io: ConnectPromptIo = terminalIo()): Promise<boolean> {
  if (options.jsonToStdout || !io.canAsk()) return false;
  const named = options.provider?.trim().toLowerCase();
  // A provider without an API key (Bedrock, ChatGPT plan, Codex) is set up with its own flow: keep the message.
  if (named && !INLINE_PROVIDERS.some(p => p.id === named)) return false;
  io.err("No model is connected yet. Connect one now to run this scan (or press Ctrl+C to stop).");
  let provider = named;
  if (!provider) {
    io.err(INLINE_PROVIDERS.map((p, i) => `  ${i + 1}) ${p.label}`).join("\n"));
    io.err("  (another provider: 0security models connect <provider>)");
    const answer = await io.ask("Provider [1]: ");
    if (answer === undefined) return false;
    provider = pickProvider(answer);
    if (!provider) { io.err(`"${answer.trim()}" is not one of the listed providers.`); return false; }
  }
  const entry = INLINE_PROVIDERS.find(p => p.id === provider)!;
  for (let attempt = 0; attempt < 2; attempt++) {
    const key = (await io.askHidden(`${entry.label} API key (${entry.keyHint}, input hidden): `))?.trim();
    if (!key) return false;
    if (await io.connect(provider, key)) {
      io.err(`Connected ${entry.label}. Saved for later runs; change it with 0security models connect. Starting the scan.`);
      return true;
    }
    if (attempt === 0) io.err("That key did not work. Try once more, or press Enter to stop.");
  }
  return false;
}

/** Reads a line without echo, on a raw terminal. Ctrl+C cancels. */
async function readHidden(question: string, write: (text: string) => void): Promise<string | undefined> {
  write(question);
  emitKeypressEvents(process.stdin);
  const priorRaw = process.stdin.isRaw;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  try {
    return await new Promise<string | undefined>(resolve => {
      let value = "";
      const done = (result: string | undefined) => { process.stdin.removeListener("keypress", onKey); write("\n"); resolve(result); };
      const onKey = (text: string | undefined, key: { name?: string; ctrl?: boolean } = {}) => {
        if (key.ctrl && key.name === "c") return done(undefined);
        if (key.name === "return" || key.name === "enter") return done(value);
        if (key.name === "backspace") { value = Array.from(value).slice(0, -1).join(""); return; }
        if (key.ctrl || !text || /[\x00-\x1f\x7f]/.test(text)) return;
        value += text;
        if (value.length > 16_384) done(undefined);
      };
      process.stdin.on("keypress", onKey);
    });
  } finally {
    process.stdin.setRawMode(priorRaw ?? false);
    process.stdin.pause();
  }
}

function terminalIo(): ConnectPromptIo {
  const write = (text: string) => { process.stderr.write(text); };
  return {
    canAsk: () => Boolean(process.stdin.isTTY && process.stderr.isTTY && !process.env.CI),
    ask: async question => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      let cancelled = false;
      rl.on("SIGINT", () => { cancelled = true; rl.close(); });
      try { return await rl.question(question); }
      catch { return undefined; }
      finally { rl.close(); if (cancelled) write("\n"); }
    },
    askHidden: question => readHidden(question, write),
    err: line => { process.stderr.write(`${line}\n`); },
    connect: async (provider, apiKey) => {
      // Loaded here, not at the top: connections.js reaches back to the scan command through the console modules.
      const { runConnectionsAdd } = await import("./commands/connections.js");
      let code = 0;
      await runConnectionsAdd(provider, { stdin: true }, {
        readStdin: async () => apiKey,
        out: () => {},
        err: line => { process.stderr.write(`${line}\n`); },
        setExitCode: value => { code = value; },
      });
      if (code !== 0) return false;
      // The key is saved; make it this process's key too, as a fresh `0security scan` would at start (main.ts).
      const { savedConnectionEnvPatch } = await import("./connection-env.js");
      Object.assign(process.env, savedConnectionEnvPatch(process.env));
      return true;
    },
  };
}
