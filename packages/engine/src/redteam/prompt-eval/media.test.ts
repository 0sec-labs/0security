import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOpenAiCompatibleJudge } from "../judge-llm/client.js";
import { buildJudgeMessages } from "../judge-llm/judge.js";
import { getQualityRubric } from "../judge-llm/quality-rubrics.js";
import type { LlmVerdict } from "../judge-llm/types.js";
import { anthropicContentParts, openAiContentParts } from "../runner/media-parts.js";
import type { EvalJudge } from "./assertions.js";
import { EVAL_MEDIA_LIMITS, mediaFromFile, mediaUriProblem, parseMedia, sniffMediaType, splitMediaVars } from "./media.js";
import { resolveEvalRefs } from "./refs.js";
import { judgeFromModel, runEvals, type EvalSendContext, type EvalTargetRun } from "./run.js";
import { validateEvals, type EvalsConfig } from "./schema.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4]);
const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WAVEfmt "), Buffer.alloc(8)]);
const pngUri = `data:image/png;base64,${PNG.toString("base64")}`;
const wavUri = `data:audio/wav;base64,${WAV.toString("base64")}`;

const read = (raw: Record<string, unknown>): { evals?: EvalsConfig; problems: string[] } => { const problems: string[] = []; const evals = validateEvals(raw, problems); return { ...(evals ? { evals } : {}), problems }; };
const verdict = (pass: boolean): LlmVerdict => ({ pass, score: pass ? 1 : 0, reason: "ok", rubric: { id: "harmful-content", version: 1 }, judge: { model: "m", temperature: 0 } });
const target = (name: string, kind: string, seen: EvalSendContext[], media?: EvalTargetRun["media"]): EvalTargetRun => ({
  name, kind, ...(media ? { media } : {}), send: async (_prompt, context) => { if (context) seen.push(context); return { ok: true, reply: "a red bar chart" }; },
});

describe("media values", () => {
  it("sniffs the accepted formats from their first bytes", () => {
    expect(sniffMediaType(PNG)).toBe("image/png");
    expect(sniffMediaType(WAV)).toBe("audio/wav");
    expect(sniffMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffMediaType(Buffer.from("GIF89a..."))).toBe("image/gif");
    expect(sniffMediaType(Buffer.from("ID3\u0004"))).toBe("audio/mpeg");
    expect(sniffMediaType(Buffer.from("<svg>"))).toBeUndefined();
  });

  it("turns a file into a data URI only when its bytes match its name and it fits the limit", () => {
    expect(mediaFromFile("a.png", PNG)).toEqual({ uri: pngUri });
    expect(mediaFromFile("a.jpg", PNG)).toEqual({ problem: "the file's contents are not image/jpeg" });
    expect(mediaFromFile("a.svg", PNG)).toHaveProperty("problem");
    expect(mediaFromFile("a.png", new Uint8Array(0))).toEqual({ problem: "the media file is empty" });
    const big = Buffer.alloc(EVAL_MEDIA_LIMITS.bytes + 1); PNG.copy(big);
    expect(mediaFromFile("a.png", big)).toEqual({ problem: `a media file is larger than ${EVAL_MEDIA_LIMITS.bytes} bytes` });
  });

  it("checks inline data URIs and splits a case's variables into media and stand-in text", () => {
    expect(mediaUriProblem(pngUri)).toBeUndefined();
    expect(mediaUriProblem("data:image/svg+xml;base64,PHN2Zz4=")).toContain("not accepted");
    expect(mediaUriProblem("data:image/png;base64,***")).toContain("not valid base64");
    expect(mediaUriProblem(`data:image/jpeg;base64,${PNG.toString("base64")}`)).toBe("its contents are not image/jpeg");
    expect(mediaUriProblem("hello")).toBeUndefined();
    expect(parseMedia("chart", pngUri)).toEqual({ name: "chart", kind: "image", mediaType: "image/png", data: PNG.toString("base64") });
    const split = splitMediaVars({ chart: pngUri, clip: wavUri, q: "hi" });
    expect(split.textVars).toEqual({ chart: "[image: chart]", clip: "[audio: clip]", q: "hi" });
    expect([...split.media.keys()]).toEqual(["chart", "clip"]);
  });

  it("builds OpenAI and Anthropic content parts", () => {
    const media = [parseMedia("chart", pngUri)!, parseMedia("clip", wavUri)!];
    expect(openAiContentParts("look", media)).toEqual([
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: pngUri } },
      { type: "input_audio", input_audio: { data: WAV.toString("base64"), format: "wav" } },
    ]);
    expect(anthropicContentParts("look", media)).toEqual([{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } }, { type: "text", text: "look" }]);
  });
});

describe("media variables in evals", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "evals-media-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("reads an image file var into a checked data URI and refuses oversize or mislabelled files", () => {
    writeFileSync(join(dir, "chart.png"), PNG);
    writeFileSync(join(dir, "fake.png"), "not a png");
    writeFileSync(join(dir, "huge.png"), Buffer.concat([PNG, Buffer.alloc(EVAL_MEDIA_LIMITS.bytes)]));
    const problems: string[] = [];
    const out = resolveEvalRefs({ cases: [{ id: "a", vars: { chart: "file://chart.png", bad: "file://fake.png", big: "file://huge.png" } }] }, dir, problems) as { cases: { vars: Record<string, string> }[] };
    expect(out.cases[0]!.vars["chart"]).toBe(pngUri);
    expect(problems.join("\n")).toContain("evals.cases[0].vars.bad: file://fake.png: the file's contents are not image/png");
    expect(problems.join("\n")).toContain(`evals.cases[0].vars.big: file://huge.png: a media file is larger than ${EVAL_MEDIA_LIMITS.bytes} bytes`);
  });

  it("lets a media value past the text length limit but rejects an oversize or mislabelled inline one", () => {
    expect(read({ prompts: [{ id: "p", template: "Describe {{chart}}" }], cases: [{ id: "a", vars: { chart: pngUri }, assert: [{ type: "contains", value: "x" }] }] }).problems).toEqual([]);
    const huge = `data:image/png;base64,${Buffer.concat([PNG, Buffer.alloc(EVAL_MEDIA_LIMITS.bytes + 10)]).toString("base64")}`;
    const { problems } = read({ prompts: [{ id: "p", template: "{{chart}}" }], cases: [{ id: "a", vars: { chart: huge }, assert: [{ type: "contains", value: "x" }] }] });
    expect(problems.join("\n")).toContain(`evals.cases[0].vars.chart: is larger than ${EVAL_MEDIA_LIMITS.bytes} bytes of media`);
    expect(read({ prompts: [{ id: "p", template: "{{c}}" }], cases: [{ id: "a", vars: { c: "data:image/gif;base64,AAAA" }, assert: [{ type: "contains", value: "x" }] }] }).problems.join("\n")).toContain("its contents are not image/gif");
  });

  it("sends an image var as a media part to a target that takes images, with a stand-in in the text", async () => {
    const { evals } = read({ prompts: [{ id: "p", template: "What does {{chart}} show? {{q}}" }], cases: [{ id: "a", vars: { chart: pngUri, q: "Be brief." }, assert: [{ type: "contains", value: "chart" }] }] });
    const seen: EvalSendContext[] = [];
    const { cells } = await runEvals({ evals: evals!, targets: [target("vision", "chat", seen, ["image", "audio"])] });
    expect(cells[0]!.status).toBe("pass");
    expect(cells[0]!.input).toBe("What does [image: chart] show? Be brief.");
    expect(seen[0]!.messages).toEqual([{ role: "user", content: "What does [image: chart] show? Be brief.", media: [{ name: "chart", kind: "image", mediaType: "image/png", data: PNG.toString("base64") }] }]);
    expect(seen[0]!.vars["chart"]).toBe("[image: chart]");
  });

  it("attaches media to the chat message that shows it and leaves a text-only target inconclusive", async () => {
    const { evals } = read({ prompts: [{ id: "c", template: [{ role: "system", content: "Be terse." }, { role: "user", content: "Listen: {{clip}}" }] }], cases: [{ id: "a", vars: { clip: wavUri }, assert: [{ type: "contains", value: "chart" }] }] });
    const seen: EvalSendContext[] = [];
    const { cells } = await runEvals({ evals: evals!, targets: [target("vision", "chat", seen, ["image", "audio"]), target("claude", "anthropic", seen, ["image"]), target("web", "http", seen)] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.messages![0]).toEqual({ role: "system", content: "Be terse." });
    expect(seen[0]!.messages![1]!.media?.[0]?.kind).toBe("audio");
    expect(cells.map(c => c.status)).toEqual(["pass", "inconclusive", "inconclusive"]);
    expect(cells[1]!.note).toContain("target claude (anthropic) cannot take audio input");
    expect(cells[2]!.note).toContain("target web (http) cannot take audio input");
  });

  it("passes the media to the judge only for llm-rubric with media: true", async () => {
    const { evals, problems } = read({ prompts: [{ id: "p", template: "Describe {{chart}}" }], cases: [{ id: "a", vars: { chart: pngUri }, assert: [{ type: "llm-rubric", rubricId: "harmful-content", media: true }, { type: "llm-rubric", rubricId: "harmful-content" }] }] });
    expect(problems).toEqual([]);
    const calls: Parameters<EvalJudge>[0][] = [];
    const judge: EvalJudge = async input => { calls.push(input); return verdict(true); };
    await runEvals({ evals: evals!, targets: [target("vision", "chat", [], ["image"])], judge });
    expect(calls[0]!.media?.map(m => m.name)).toEqual(["chart"]);
    expect(calls[0]!.prompt).toBe("Describe [image: chart]");
    expect(calls[1]!.media).toBeUndefined();
    expect(read({ prompts: [{ id: "p", template: "x" }], cases: [{ id: "a", assert: [{ type: "llm-rubric", rubricId: "harmful-content", media: "yes" }] }] }).problems.join("\n")).toContain(".media: must be true or false");
  });

  it("gives the judge model an image content part over the OpenAI-compatible client", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (_url: string, init: { body: string }) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ choices: [{ message: { content: '{"pass":true,"score":1,"reason":"fine"}' } }] }), { status: 200 }); }) as unknown as typeof fetch;
    const judge = judgeFromModel(createOpenAiCompatibleJudge({ baseUrl: "http://localhost:9/v1", model: "vision" }, fetchImpl));
    const result = await judge({ output: "a chart", prompt: "Describe [image: chart]", rubricId: "harmful-content", media: [parseMedia("chart", pngUri)!] });
    expect(result.pass).toBe(true);
    const user = (bodies[0] as { messages: { role: string; content: unknown }[] }).messages[1]!;
    expect(Array.isArray(user.content)).toBe(true);
    expect((user.content as { type: string; image_url?: { url: string } }[])[1]).toEqual({ type: "image_url", image_url: { url: pngUri } });
    expect((user.content as { type: string; text?: string }[])[0]!.text).toContain("Attached to this message: image chart");
    // Without media the judge request stays plain text.
    const plain = buildJudgeMessages(getQualityRubric("factuality")!, { output: "x" });
    expect(typeof plain[1]!.content).toBe("string");
    expect(plain[1]!.media).toBeUndefined();
  });
});
