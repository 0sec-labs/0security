/**
 * Cyber access programs on the pi-ai Responses routes (OpenAI API key, ChatGPT Codex OAuth), against a mocked fetch.
 * The program must ride the request body exactly as the removed legacy client sent it, the provider's confirmation must
 * be observed from the terminal event, and every unsupported route must keep the same error.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetChatGptCodexAuthStateForTests } from "../providers/codex-auth.js";
import { ApiRuntime } from "../api-runtime.js";
import { PiAiRuntime } from "./runtime.js";
import { observeAccessProgramResponse, observeSseEvents } from "./access-program.js";
import type { AccessProgramMetadata, CyberAccessProgram, NativeMessage, NativeRuntime, RuntimeConfig } from "../types.js";

interface Call { url: string; headers: Headers; body: Record<string, any> | undefined; raw: string }
let calls: Call[] = [];
function installFetch(replies: Array<(call: Call) => Response>): void {
  calls = [];
  let i = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof init?.body === "string" ? init.body : "";
    const call: Call = { url: String(input instanceof Request ? input.url : input), headers: new Headers(init?.headers as HeadersInit), raw, body: raw.startsWith("{") ? JSON.parse(raw) : undefined };
    calls.push(call);
    return replies[Math.min(i++, replies.length - 1)]!(call);
  }));
}
const sse = (events: unknown[]): Response => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const reply = (text: string, programs?: unknown, terminal = "response.completed") => (): Response => {
  const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return sse([
    { type: "response.created", response: { id: "r1", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 0, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: terminal, response: { id: "r1", status: "completed", output: [message], usage: { input_tokens: 4, output_tokens: 2 }, ...(programs !== undefined ? { access_programs: programs } : {}) } },
  ]);
};

const user = (text: string): NativeMessage => ({ role: "user", content: [{ type: "text", text }] });
const jwt = (claims: Record<string, unknown>): string => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const home = mkdtempSync(join(tmpdir(), "access-program-"));
const quiet = { HOME: home, ZERO_CODEX_AUTH_JSON_PATH: join(home, "auth.json"), ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "", ZERO_LLM_MAX_RETRIES: "1", ZERO_LLM_429_MAX_RETRIES: "1" };

interface Route { name: string; url: string; config: (extra?: Partial<RuntimeConfig>, env?: Record<string, string>) => RuntimeConfig }
const routes: Route[] = [
  { name: "OpenAI API key (Responses)", url: "https://api.openai.com/v1/responses",
    config: (extra, env) => ({ type: "api", timeout: 5_000, provider: "openai", model: "gpt-6-luna", env: { ...quiet, OPENAI_API_KEY: "sk-openai-0123456789", OPENAI_WIRE_API: "responses", ...env }, ...extra }) },
  { name: "ChatGPT Codex OAuth", url: "https://chatgpt.com/backend-api/codex/responses",
    config: (extra, env) => ({ type: "api", timeout: 5_000, provider: "chatgpt-codex", model: "gpt-5.5",
      env: { ...quiet, ZERO_CHATGPT_ACCESS_TOKEN: jwt({ exp: Math.floor(Date.now() / 1000) + 3600, chatgpt_account_id: "acct_codex" }), ...env }, ...extra }) },
];

const impls = { "pi-ai": (c: RuntimeConfig): NativeRuntime & PiAiRuntime => new PiAiRuntime(c) as never };
type Impl = keyof typeof impls;
const implNames = Object.keys(impls) as Impl[];
const saved = { ...process.env };
beforeEach(() => {
  __resetChatGptCodexAuthStateForTests();
  for (const k of Object.keys(process.env)) if (/^(KIMI|Z_AI|QWEN|OPENCODE|OPENAI|ANTHROPIC|OPENROUTER|DEEPSEEK|XAI|AZURE|TOGETHER|GMI|AIAPI_NETWORK|VOIGHT)_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_|REASONING_EFFORT|RUNTIME|REQUIRE|CHATGPT|CODEX|MAX_COMPLETION|WORKBENCH)/.test(k)) delete process.env[k];
});
afterEach(() => { vi.unstubAllGlobals(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

describe.each(routes)("cyber access program on $name", (route) => {
  describe.each(implNames)("%s", (impl) => {
    it("sends the program last in the Responses body (never as a header) and reports the provider's confirmation separately", async () => {
      installFetch([reply("ok", { cyber: "daybreak_blue" })]);
      const receipts: AccessProgramMetadata[] = [];
      const rt = impls[impl](route.config({ cyberAccessProgram: "daybreak_blue", onAccessProgram: (m) => receipts.push(m) }));
      const result = await rt.executeNative("SYS", [user("hi")], []);
      expect(result.error).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: "ok" }]);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(route.url);
      expect(calls[0]!.body!.access_programs).toEqual({ cyber: "daybreak_blue" });
      expect(Object.keys(calls[0]!.body!).at(-1)).toBe("access_programs");
      expect([...calls[0]!.headers.keys()].some((k) => /program|cyber/i.test(k))).toBe(false);
      expect(result.accessProgram).toEqual({ requested: "daybreak_blue", confirmed: "daybreak_blue" });
      expect(receipts).toEqual([{ requested: "daybreak_blue", confirmed: "daybreak_blue" }]);
      expect(rt.cyberAccessProgramConfiguration()).toMatchObject({ requested: "daybreak_blue", confirmed: "daybreak_blue" });
    });

    it("a selection is not a confirmation: no or an invalid observation leaves `confirmed` unset", async () => {
      for (const programs of [undefined, { cyber: "daybreak_red_plus" }, { cyber: 7 }]) {
        installFetch([reply("ok", programs)]);
        const result = await impls[impl](route.config({ cyberAccessProgram: "daybreak_red" })).executeNative("", [user("a")], []);
        expect(result.accessProgram).toEqual({ requested: "daybreak_red" });
      }
    });

    it("the provider may confirm a different program than the one requested, as observed", async () => {
      installFetch([reply("ok", { cyber: "standard" })]);
      const result = await impls[impl](route.config({ cyberAccessProgram: "daybreak_red" })).executeNative("", [user("a")], []);
      expect(result.accessProgram).toEqual({ requested: "daybreak_red", confirmed: "standard" });
    });

    it("sends no program and reports none when none is selected", async () => {
      installFetch([reply("ok", { cyber: "standard" })]);
      const result = await impls[impl](route.config()).executeNative("", [user("a")], []);
      expect(calls[0]!.body!.access_programs).toBeUndefined();
      expect(result.accessProgram).toBeUndefined();
    });

    it("never fails over to another provider while a program is selected", async () => {
      installFetch([() => new Response(JSON.stringify({ error: { code: "usage_limit_reached", type: "usage_limit_reached", plan_type: "plus", resets_at: 1 } }), { status: 429, headers: { "content-type": "application/json" } })]);
      const env = { ZERO_LLM_FALLBACK: "anthropic:claude-sonnet-4-5", ANTHROPIC_API_KEY: "sk-ant-0123456789" };
      const result = await impls[impl](route.config({ cyberAccessProgram: "standard" }, env)).executeNative("", [user("a")], []);
      expect(result.stopReason).toBe("error");
      expect(calls).toHaveLength(1);
      expect(calls.every((c) => c.url === route.url)).toBe(true);
    });

    it("setCyberAccessProgram selects, clears and resets the receipt; the next request carries the new program", async () => {
      installFetch([reply("a", { cyber: "standard" }), reply("b")]);
      const rt = impls[impl](route.config({ cyberAccessProgram: "standard" }));
      await rt.executeNative("", [user("a")], []);
      expect(rt.cyberAccessProgramConfiguration()).toMatchObject({ requested: "standard", confirmed: "standard" });
      rt.setCyberAccessProgram("daybreak_blue");
      expect(rt.getCyberAccessProgram()).toBe("daybreak_blue");
      expect(rt.cyberAccessProgramConfiguration().confirmed).toBeUndefined();
      await rt.executeNative("", [user("b")], []);
      expect(calls[1]!.body!.access_programs).toEqual({ cyber: "daybreak_blue" });
      rt.setCyberAccessProgram(null);
      expect(rt.getCyberAccessProgram()).toBeUndefined();
    });

    it("refuses an invalid selection without changing the live one", () => {
      const rt = impls[impl](route.config({ cyberAccessProgram: "standard" }));
      expect(() => rt.setCyberAccessProgram("everything" as CyberAccessProgram)).toThrow(/Cyber access program requires/);
      expect(rt.getCyberAccessProgram()).toBe("standard");
    });
  });

  it("puts the program body on the wire as the removed legacy client did", async () => {
    // Captured from the legacy client: the program fragment is the last key; the Codex body matches it exactly.
    __resetChatGptCodexAuthStateForTests();
    installFetch([reply("ok", { cyber: "standard" })]);
    await new PiAiRuntime(route.config({ cyberAccessProgram: "daybreak_red" })).executeNative("SYS", [user("hi")], []);
    const body = calls[0]!.body!;
    expect(body.access_programs).toEqual({ cyber: "daybreak_red" });
    expect(Object.keys(body).at(-1)).toBe("access_programs");
    if (route.name.includes("Codex")) expect(body).toEqual({
      model: "gpt-5.5", input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }], store: false, instructions: "SYS",
      reasoning: { effort: "medium", summary: "auto" }, include: ["reasoning.encrypted_content"], stream: true, access_programs: { cyber: "daybreak_red" },
    });
    // The rest of the OpenAI key route's body is the route's own wire (see provider-routes.test.ts).
    else expect(body.model).toBe("gpt-6-luna");

  });

  it("is carried by pi: the factory keeps the program on pi-ai and the facade selects in place", async () => {
    installFetch([reply("ok", { cyber: "standard" })]);
    const rt = new ApiRuntime(route.config());
    rt.setCyberAccessProgram("standard");
    const result = await rt.executeNative("", [user("a")], []);
    expect(result.accessProgram).toEqual({ requested: "standard", confirmed: "standard" });
    expect(new ApiRuntime(route.config({ cyberAccessProgram: "standard" })).resolvedProvider()).toBeTruthy();
  });

  it("a worker checkpoint keeps the program and its receipt, and refuses a receipt for another selection", async () => {
    installFetch([reply("ok", { cyber: "standard" })]);
    const rt = new PiAiRuntime(route.config({ cyberAccessProgram: "standard" }));
    await rt.executeNative("", [user("a")], []);
    const binding = JSON.parse(JSON.stringify(rt.exportPrivateWorkerBinding()));
    expect(binding.config.cyberAccessProgram).toBe("standard");
    expect(binding.accessProgramReceipt).toEqual({ requested: "standard", confirmed: "standard" });
    const worker = ApiRuntime.fromPrivateWorkerBinding(binding);
    expect(worker.getCyberAccessProgram()).toBe("standard");
    expect(worker.cyberAccessProgramConfiguration().confirmed).toBe("standard");
    expect(() => ApiRuntime.fromPrivateWorkerBinding({ ...binding, accessProgramReceipt: { requested: "daybreak_red" } })).toThrow("Invalid worker access program receipt.");
    expect(() => new PiAiRuntime(route.config({ cyberAccessProgram: "standard", onAccessProgram: () => {} })).exportPrivateWorkerBinding()).toThrow("Access program callback requires in-process execution");
  });
});

describe("cyber access program on unsupported routes keeps the original error", () => {
  // The constructor and the route check word the refusal differently; the runtime uses both.
  const message = /^Cyber access program requires explicit OpenAI /;
  const env = { ...quiet, OPENAI_API_KEY: "sk-openai-0123456789", ANTHROPIC_API_KEY: "sk-ant-0123456789" };
  const cases: Array<[string, Partial<RuntimeConfig>, Record<string, string>]> = [
    ["a provider other than OpenAI or Codex", { provider: "anthropic", model: "claude-sonnet-4-5" }, env],
    ["no explicit provider", { model: "gpt-6-luna" }, env],
    ["a Codex explicit API key", { provider: "chatgpt-codex", apiKey: "k", model: "gpt-5.5" }, env],
  ];
  for (const impl of implNames) {
    it.each(cases)(`${impl}: ${"%s"} is refused at construction`, (_name, extra, e) => {
      expect(() => impls[impl]({ type: "api", timeout: 1, env: e, cyberAccessProgram: "standard", ...extra })).toThrow(message);
    });

    it(`${impl}: OpenAI chat completions, a custom endpoint and a runtime that moves provider are refused with the same message`, () => {
      const base: RuntimeConfig = { type: "api", timeout: 1, provider: "openai", model: "gpt-4o", cyberAccessProgram: "standard", env };
      expect(() => impls[impl](base)).toThrow(message); // chat completions
      expect(() => impls[impl]({ ...base, model: "gpt-6-luna", env: { ...env, OPENAI_BASE_URL: "http://localhost:11434/v1" } })).toThrow(message);
      const rt = impls[impl]({ ...base, model: "gpt-6-luna", cyberAccessProgram: undefined, env: { ...env, OPENAI_WIRE_API: "responses" } });
      rt.setCyberAccessProgram("standard");
      expect(() => rt.reconfigure({ provider: "anthropic", model: "claude-sonnet-4-5", env: env as NodeJS.ProcessEnv })).toThrow(message);
      expect(rt.resolvedProvider()).toBe("openai");
      expect(rt.getCyberAccessProgram()).toBe("standard");
    });

    it(`${impl}: a ChatGPT plan and a transport grant cannot carry a program`, () => {
      const grant = { provider: "chatgpt-codex" as const, models: ["gpt-5.5"], identity: "g", request: async () => new Response("") };
      expect(() => impls[impl]({ type: "api", timeout: 1, provider: "chatgpt-codex", model: "gpt-5.5", providerTransport: grant, cyberAccessProgram: "standard", env: quiet })).toThrow(message);
    });
  }
});

describe("access program observation", () => {
  it("passes bytes through untouched and reads the terminal events only, across chunk boundaries", async () => {
    const events = [
      { type: "response.output_text.delta", delta: "x", response: { access_programs: { cyber: "daybreak_red" } } },
      { type: "response.completed", response: { access_programs: { cyber: "daybreak_blue" } } },
    ];
    const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
    const seen: unknown[] = [];
    const source = new Response(new ReadableStream({ start(c) { for (let i = 0; i < text.length; i += 7) c.enqueue(new TextEncoder().encode(text.slice(i, i + 7))); c.close(); } }), { status: 200 });
    const wrapped = observeAccessProgramResponse(source, (r) => seen.push(r));
    expect(await wrapped.text()).toBe(text);
    expect(seen).toEqual([{ access_programs: { cyber: "daybreak_blue" } }]);
  });

  it("reads multi-line data events whose lines end in CRLF or a lone CR", async () => {
    for (const [eol, size] of [["\r\n", 3], ["\r", 3], ["\r\n", 1000], ["\r", 1000]] as const) {
      const text = `event: one${eol}data: {"a":${eol}data: 1}${eol}${eol}data: {"b":${eol}data: 2}${eol}${eol}`;
      const seen: unknown[] = [];
      const source = new Response(new ReadableStream({ start(c) { for (let i = 0; i < text.length; i += size) c.enqueue(new TextEncoder().encode(text.slice(i, i + size))); c.close(); } }), { status: 200 });
      expect(await observeSseEvents(source, (event) => seen.push(event)).text()).toBe(text);
      expect(seen).toEqual([{ a: 1 }, { b: 2 }]);
    }
  });

  it("does not wrap an error reply", async () => {
    const seen: unknown[] = [];
    const failed = new Response(`data: ${JSON.stringify({ type: "response.failed", response: { access_programs: { cyber: "standard" } } })}\n\n`, { status: 500 });
    expect(await observeAccessProgramResponse(failed, (r) => seen.push(r)).text()).toContain("response.failed");
    expect(seen).toEqual([]);
  });

  it("concurrent calls keep their own observation", async () => {
    let n = 0;
    installFetch([() => reply("x", { cyber: (n++ === 0 ? "daybreak_blue" : "standard") })()]);
    const rt = new PiAiRuntime(routes[0]!.config({ cyberAccessProgram: "daybreak_red" }));
    const [a, b] = await Promise.all([rt.executeNative("", [user("a")], []), rt.executeNative("", [user("b")], [])]);
    expect([a.accessProgram?.confirmed, b.accessProgram?.confirmed].sort()).toEqual(["daybreak_blue", "standard"]);
  });
});
