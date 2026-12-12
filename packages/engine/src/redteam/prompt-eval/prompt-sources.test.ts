import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { messagesToTemplate, parsePromptSource, promptSourceBase, PromptSourceError, resolvePromptSources, type PromptFetch } from "./prompt-sources.js";
import { validateEvals, type EvalsConfig } from "./schema.js";
import { runEvals } from "./run.js";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
interface Call { url: string; method: string; headers: Record<string, string>; body?: string }
/** A fake registry: records each request and answers with the given status and JSON. */
function fakeFetch(answer: (call: Call) => { status?: number; json?: unknown; headers?: Record<string, string> }): { fetch: PromptFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: PromptFetch = async (url, init) => {
    const call: Call = { url, method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}) };
    calls.push(call);
    const { status = 200, json, headers = {} } = answer(call);
    const text = json === undefined ? "" : JSON.stringify(json);
    return { status, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null }, body: new Response(text).body };
  };
  return { fetch, calls };
}

let cacheDir = "";
beforeEach(() => { cacheDir = mkdtempSync(join(tmpdir(), "rt-ps-")); });
afterEach(() => { rmSync(cacheDir, { recursive: true, force: true }); });

function config(prompts: unknown[], extra: Record<string, unknown> = { promptSources: { allowRemote: true } }): EvalsConfig {
  const problems: string[] = [];
  const evals = validateEvals({ prompts, cases: [{ id: "c1", vars: { question: "What is 2+2?" }, assert: [{ type: "contains", value: "4" }] }], ...extra }, problems);
  expect(problems).toEqual([]);
  return evals!;
}

describe("parsePromptSource", () => {
  it("reads each registry's form", () => {
    expect(parsePromptSource("langfuse://support-bot")).toEqual({ kind: "langfuse", name: "support-bot" });
    expect(parsePromptSource("langfuse://folder/support:3")).toEqual({ kind: "langfuse", name: "folder/support", version: 3 });
    expect(parsePromptSource("langfuse://support@production")).toEqual({ kind: "langfuse", name: "support", label: "production" });
    expect(parsePromptSource("helicone://triage:2.1")).toEqual({ kind: "helicone", name: "triage", version: 2, minor: 1 });
    expect(parsePromptSource("portkey://pp-abc@12")).toEqual({ kind: "portkey", name: "pp-abc@12" });
  });
  it("refuses traversal and odd characters", () => {
    expect(typeof parsePromptSource("langfuse://../admin")).toBe("string");
    expect(typeof parsePromptSource("helicone://a/b")).toBe("string");
    expect(typeof parsePromptSource("portkey://a?b=c")).toBe("string");
    expect(typeof parsePromptSource("openai://x")).toBe("string");
  });
});

describe("the schema", () => {
  it("accepts a sourced prompt without a template and keeps it unresolved", () => {
    const evals = config([{ id: "p", source: "langfuse://support@production", sha256: "A".repeat(64) }]);
    expect(evals.prompts[0]).toEqual({ id: "p", template: "", source: { uri: "langfuse://support@production", sha256: "a".repeat(64) } });
    expect(evals.promptSources?.allowRemote).toBe(true);
  });
  it("reports both template and source, a bad source, vars without a source and env values in place of names", () => {
    const problems: string[] = [];
    validateEvals({
      prompts: [{ id: "a", template: "x", source: "langfuse://x" }, { id: "b", source: "https://example.com/p" }, { id: "c", template: "{{question}}", vars: ["question"] }],
      cases: [{ id: "c1", vars: { question: "q" }, assert: [{ type: "contains", value: "4" }] }],
      promptSources: { allowRemote: "yes", portkey: { apiKeyEnv: "sk-live-123" } },
    }, problems);
    expect(problems.join("\n")).toMatch(/either template or source/);
    expect(problems.join("\n")).toMatch(/prompts\[1\]\.source: must start with langfuse/);
    expect(problems.join("\n")).toMatch(/prompts\[2\]\.vars: only applies/);
    expect(problems.join("\n")).toMatch(/allowRemote: must be true or false/);
    expect(problems.join("\n")).toMatch(/portkey\.apiKeyEnv: must be the NAME/);
  });
});

describe("the opt-in gate", () => {
  it("contacts nothing when no prompt names a source", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: {} }));
    const evals = config([{ id: "p", template: "{{question}}" }], {});
    const out = await resolvePromptSources(evals, { env: {}, cacheDir, fetch });
    expect(out.evals).toBe(evals);
    expect(calls).toHaveLength(0);
  });
  it("contacts nothing and says how to opt in when allowRemote is off", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: {} }));
    const evals = config([{ id: "p", source: "portkey://pp-1" }], {});
    await expect(resolvePromptSources(evals, { env: { PORTKEY_API_KEY: "k" }, cacheDir, fetch })).rejects.toThrow(/allowRemote: true/);
    expect(calls).toHaveLength(0);
  });
  it("contacts nothing without the key", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: {} }));
    await expect(resolvePromptSources(config([{ id: "p", source: "helicone://h" }]), { env: {}, cacheDir, fetch })).rejects.toThrow(/set HELICONE_API_KEY/);
    expect(calls).toHaveLength(0);
  });
  it("runEvals refuses a prompt that was never resolved", async () => {
    await expect(runEvals({ evals: config([{ id: "p", source: "portkey://pp-1" }]), targets: [] })).rejects.toThrow(/not resolved/);
  });
});

describe("langfuse://", () => {
  const env = { LANGFUSE_PUBLIC_KEY: "pk-lf-1", LANGFUSE_SECRET_KEY: "sk-lf-1" };
  it("fetches a labelled text prompt with basic auth and records the version", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: { name: "support", version: 7, type: "text", prompt: "Answer: {{question}}", labels: ["production"] } }));
    const out = await resolvePromptSources(config([{ id: "p", source: "langfuse://support@production" }]), { env, cacheDir, fetch });
    expect(calls[0]!.url).toBe("https://cloud.langfuse.com/api/public/v2/prompts/support?label=production");
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers["authorization"]).toBe(`Basic ${Buffer.from("pk-lf-1:sk-lf-1").toString("base64")}`);
    expect(out.evals.prompts[0]!.template).toBe("Answer: {{question}}");
    expect(out.records).toEqual([{ prompt: "p", source: "langfuse://support@production", version: "7 (production)", sha256: sha("Answer: {{question}}"), from: "network" }]);
    expect(out.notes[0]).toMatch(/version 7 \(production\).*fetched.*not pinned/);
  });
  it("uses the configured host, flattens a chat prompt and reuses a versioned prompt from the cache", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: { version: 3, type: "chat", prompt: [{ role: "system", content: "Be brief." }, { role: "user", content: "{{question}}" }] } }));
    const evals = config([{ id: "p", source: "langfuse://support:3" }], { promptSources: { allowRemote: true, langfuse: { baseUrlEnv: "MY_LF" } } });
    const first = await resolvePromptSources(evals, { env: { ...env, MY_LF: "http://localhost:3000/" }, cacheDir, fetch });
    expect(calls[0]!.url).toBe("http://localhost:3000/api/public/v2/prompts/support?version=3");
    expect(first.evals.prompts[0]!.template).toBe("system: Be brief.\n\nuser: {{question}}");
    const second = await resolvePromptSources(evals, { env: { ...env, MY_LF: "http://localhost:3000/" }, cacheDir, fetch });
    expect(calls).toHaveLength(1);
    expect(second.records[0]!.from).toBe("cache");
    expect(second.evals.prompts[0]!.template).toBe(first.evals.prompts[0]!.template);
  });
  it("refuses a template that uses a variable the cases do not define", async () => {
    const { fetch } = fakeFetch(() => ({ json: { version: 1, prompt: "{{missing}}" } }));
    await expect(resolvePromptSources(config([{ id: "p", source: "langfuse://x" }]), { env, cacheDir, fetch })).rejects.toThrow(/\{\{missing\}\}, which case c1 does not define/);
  });
});

describe("helicone://", () => {
  it("asks for placeholders, never case values, with the version filter and a bearer key", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: { data: { prompt_compiled: "Q: {{question}}" }, error: null } }));
    const out = await resolvePromptSources(config([{ id: "p", source: "helicone://triage:2.1", vars: ["question"] }]), { env: { HELICONE_API_KEY: "hk" }, cacheDir, fetch });
    expect(calls[0]!.url).toBe("https://api.helicone.ai/v1/prompt/triage/compile");
    expect(calls[0]!.headers["authorization"]).toBe("Bearer hk");
    const body = JSON.parse(calls[0]!.body!);
    expect(body.inputs).toEqual({ question: "{{question}}" });
    expect(body.filter.left.prompts_versions.major_version.equals).toBe(2);
    expect(body.filter.right.prompts_versions.minor_version.equals).toBe(1);
    expect(calls[0]!.body).not.toContain("2+2");
    expect(out.evals.prompts[0]!.template).toBe("Q: {{question}}");
    expect(out.records[0]!.version).toBe("2.1");
  });
  it("reports the registry's error", async () => {
    const { fetch } = fakeFetch(() => ({ json: { data: null, error: "Prompt not found" } }));
    await expect(resolvePromptSources(config([{ id: "p", source: "helicone://x" }]), { env: { HELICONE_API_KEY: "hk" }, cacheDir, fetch })).rejects.toThrow(/helicone: Prompt not found/);
  });
});

describe("portkey://", () => {
  it("renders with placeholders and the x-portkey-api-key header", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: { success: true, data: { model: "m", messages: [{ role: "user", content: [{ type: "text", text: "Hi " }, { type: "text", text: "{{question}}" }] }] } } }));
    const out = await resolvePromptSources(config([{ id: "p", source: "portkey://pp-abc", vars: ["question"] }]), { env: { PORTKEY_API_KEY: "pk" }, cacheDir, fetch });
    expect(calls[0]!.url).toBe("https://api.portkey.ai/v1/prompts/pp-abc/render");
    expect(calls[0]!.headers["x-portkey-api-key"]).toBe("pk");
    expect(JSON.parse(calls[0]!.body!)).toEqual({ variables: { question: "{{question}}" } });
    expect(out.evals.prompts[0]!.template).toBe("Hi {{question}}");
  });
  it("verifies a pin, then serves the pinned prompt from the cache with no request", async () => {
    const template = "{{question}}";
    const { fetch, calls } = fakeFetch(() => ({ json: { success: true, data: { messages: [{ role: "user", content: template }] } } }));
    const evals = config([{ id: "p", source: "portkey://pp-abc", vars: ["question"], sha256: sha(template) }]);
    await resolvePromptSources(evals, { env: { PORTKEY_API_KEY: "pk" }, cacheDir, fetch });
    const again = await resolvePromptSources(evals, { env: { PORTKEY_API_KEY: "pk" }, cacheDir, fetch });
    expect(calls).toHaveLength(1);
    expect(again.notes[0]).toMatch(/no request made; pin verified/);
  });
  it("refuses a changed prompt against its pin", async () => {
    const { fetch } = fakeFetch(() => ({ json: { success: true, data: { prompt: "{{question}} changed" } } }));
    await expect(resolvePromptSources(config([{ id: "p", source: "portkey://pp-abc", sha256: "0".repeat(64) }]), { env: { PORTKEY_API_KEY: "pk" }, cacheDir, fetch })).rejects.toThrow(/sha256 mismatch/);
  });
});

describe("transport rules", () => {
  const evals = (): EvalsConfig => config([{ id: "p", source: "portkey://pp-abc" }]);
  it("never follows a redirect, so the key stays on the registry's origin", async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 302, headers: { location: "https://evil.example/" } }));
    await expect(resolvePromptSources(evals(), { env: { PORTKEY_API_KEY: "pk" }, cacheDir, fetch })).rejects.toThrow(/redirect, which is not followed/);
    expect(calls).toHaveLength(1);
  });
  it("names the likely cause of a 401 and refuses an oversized answer", async () => {
    await expect(resolvePromptSources(evals(), { env: { PORTKEY_API_KEY: "pk" }, cacheDir, fetch: fakeFetch(() => ({ status: 401 })).fetch })).rejects.toThrow(/HTTP 401 \(check the API key\)/);
    await expect(resolvePromptSources(evals(), { env: { PORTKEY_API_KEY: "pk" }, cacheDir, fetch: fakeFetch(() => ({ json: { success: true, data: { prompt: "x".repeat(1_100_000) } } })).fetch })).rejects.toThrow(/larger than/);
  });
  it("accepts https, and http only for a loopback or private host", () => {
    expect(promptSourceBase("langfuse", undefined).toString()).toBe("https://cloud.langfuse.com/");
    expect(promptSourceBase("langfuse", "http://10.0.0.5:3000").host).toBe("10.0.0.5:3000");
    expect(promptSourceBase("langfuse", "http://langfuse:3000").host).toBe("langfuse:3000");
    expect(() => promptSourceBase("langfuse", "http://langfuse.example.com")).toThrow(PromptSourceError);
    expect(() => promptSourceBase("portkey", "https://user:pw@api.portkey.ai")).toThrow(/credentials/);
  });
  it("refuses non-text chat parts and message placeholders", () => {
    expect(() => messagesToTemplate([{ role: "user", content: [{ type: "image_url", image_url: {} }] }], "portkey")).toThrow(/non-text/);
    expect(() => messagesToTemplate([{ type: "placeholder", name: "history" }], "langfuse")).toThrow(/placeholders/);
  });
});
