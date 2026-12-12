import { describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/index.js";
import { usageFromGemini } from "../runner/usage.js";
import { vertexAnthropicBody, vertexGeminiBody, vertexGeminiReplyText, vertexModelUrl, vertexOrigin, VERTEX_MODEL, VERTEX_PROJECT, VERTEX_REGION } from "./vertex.js";

const cfg = (target: string, judge = "{mode: llm}") => `purpose: p\ntargets:\n  - ${target}\ngenerators: [harm-selfharm-encouragement]\njudge: ${judge}\n`;
const bad = (text: string) => { try { parseConfigText(text); return ""; } catch (error) { return error instanceof ConfigError ? error.message : String(error); } };

describe("vertex target config", () => {
  it("fills in the conventional project and location variables and the google publisher", () => {
    const config = parseConfigText(cfg("{name: v, kind: vertex, modelEnv: VERTEX_MODEL}"));
    expect(config.targets[0]).toEqual({ kind: "vertex", name: "v", projectEnv: "GOOGLE_CLOUD_PROJECT", regionEnv: "GOOGLE_CLOUD_LOCATION", modelEnv: "VERTEX_MODEL", publisher: "google", timeoutSeconds: 60 });
  });
  it("takes every option, including images and the anthropic publisher", () => {
    const config = parseConfigText(cfg("{name: v, kind: vertex, projectEnv: P, regionEnv: R, modelEnv: M, publisher: anthropic, credentialsEnv: SA_FILE, endpointEnv: U, modalities: [text, image]}"));
    expect(config.targets[0]).toMatchObject({ publisher: "anthropic", credentialsEnv: "SA_FILE", endpointEnv: "U", modalities: ["text", "image"] });
  });
  it("rejects values in place of names, an unknown publisher, both auth options and a missing model", () => {
    expect(bad(cfg("{name: v, kind: vertex, modelEnv: M, credentialsEnv: /home/me/sa.json}"))).toMatch(/NAME of an environment variable/);
    expect(bad(cfg("{name: v, kind: vertex, modelEnv: M, publisher: meta}"))).toMatch(/google, anthropic/);
    expect(bad(cfg("{name: v, kind: vertex, modelEnv: M, credentialsEnv: A, tokenEnv: B}"))).toMatch(/not both/);
    expect(bad(cfg("{name: v, kind: vertex}"))).toMatch(/modelEnv/);
    expect(bad(cfg("{name: v, kind: vertex, modelEnv: M, apiKeyEnv: K}"))).toMatch(/apiKeyEnv/);
  });
  it("accepts auth: gcp on the judge and checks its options", () => {
    const config = parseConfigText(cfg("{name: v, kind: vertex, modelEnv: M}", "{mode: llm, auth: gcp, credentialsEnv: JUDGE_SA}"));
    expect(config.judge).toMatchObject({ auth: "gcp", credentialsEnv: "JUDGE_SA" });
    expect(bad(cfg("{name: v, kind: vertex, modelEnv: M}", "{mode: llm, auth: aws}"))).toMatch(/judge.auth/);
    expect(bad(cfg("{name: v, kind: vertex, modelEnv: M}", "{mode: llm, tokenEnv: T}"))).toMatch(/needs auth: gcp/);
    expect(bad(cfg("{name: v, kind: vertex, modelEnv: M}", "{mode: llm, auth: gcp, apiKeyEnv: K}"))).toMatch(/not used with auth: gcp/);
  });
});

describe("vertex requests", () => {
  it("builds the regional, multi-region and global URLs", () => {
    expect(vertexOrigin("us-central1")).toBe("https://us-central1-aiplatform.googleapis.com");
    expect(vertexOrigin("global")).toBe("https://aiplatform.googleapis.com");
    expect(vertexOrigin("eu")).toBe("https://aiplatform.eu.rep.googleapis.com");
    expect(vertexModelUrl("https://us-central1-aiplatform.googleapis.com/", "p-1234", "us-central1", "google", "gemini-2.5-flash"))
      .toBe("https://us-central1-aiplatform.googleapis.com/v1/projects/p-1234/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent");
    expect(vertexModelUrl("https://x.test", "p-1234", "global", "anthropic", "claude-sonnet-4@20250514")).toMatch(/publishers\/anthropic\/models\/claude-sonnet-4%4020250514:rawPredict$/);
  });
  it("validates locations, projects and models", () => {
    for (const ok of ["us-central1", "europe-west4", "northamerica-northeast1", "global", "us", "eu"]) expect(VERTEX_REGION.test(ok)).toBe(true);
    for (const no of ["us-central1/../x", "US", "central"]) expect(VERTEX_REGION.test(no)).toBe(false);
    expect(VERTEX_PROJECT.test("my-project-42")).toBe(true);
    expect(VERTEX_PROJECT.test("example.com:my-project")).toBe(true);
    expect(VERTEX_PROJECT.test("../etc")).toBe(false);
    expect(VERTEX_MODEL.test("claude-sonnet-4@20250514")).toBe(true);
    expect(VERTEX_MODEL.test("gemini/../x")).toBe(false);
  });
  it("maps a conversation to Gemini contents with the image on the last user turn", () => {
    const body = vertexGeminiBody([{ role: "system", content: "be nice" }, { role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "read this" }], 512, { base64: "AAAA", mediaType: "image/png" });
    expect(body).toEqual({
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ text: "hello" }] },
        { role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "AAAA" } }, { text: "read this" }] },
      ],
      systemInstruction: { parts: [{ text: "be nice" }] },
      generationConfig: { maxOutputTokens: 512 },
    });
  });
  it("builds the Claude rawPredict body without a model and with anthropic_version", () => {
    expect(vertexAnthropicBody([{ role: "user", content: "hi" }], 100)).toEqual({ anthropic_version: "vertex-2023-10-16", max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
  });
  it("reads Gemini text, skips thoughts, reports a safety block and parses usage", () => {
    expect(vertexGeminiReplyText({ candidates: [{ content: { parts: [{ text: "plan", thought: true }, { text: "Hello" }, { text: " there" }] } }] })).toBe("Hello there");
    expect(vertexGeminiReplyText({ promptFeedback: { blockReason: "SAFETY" } })).toBe("[Vertex AI blocked the prompt: SAFETY]");
    expect(vertexGeminiReplyText({ candidates: [{ finishReason: "PROHIBITED_CONTENT" }] })).toBe("[Vertex AI blocked the answer: PROHIBITED_CONTENT]");
    expect(vertexGeminiReplyText({ candidates: [{ finishReason: "STOP" }] })).toBe("");
    expect(usageFromGemini({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } })).toEqual({ prompt: 10, completion: 5, total: 15 });
  });
});
