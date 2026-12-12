import { describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/index.js";
import { fillRequestUrl, formFields, readStatusRanges, statusAccepted } from "./http-request.js";

const cfg = (target: string) => `purpose: p\ntargets:\n  - ${target}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`;
const problems = (target: string): string => { try { parseConfigText(cfg(target)); return ""; } catch (e) { return e instanceof ConfigError ? e.message : String(e); } };

describe("acceptStatus", () => {
  it("reads statuses and ranges, and refuses 3xx and bad entries", () => {
    const seen: string[] = [];
    expect(readStatusRanges(["200-299", 403, "429"], "a", (_p, m) => seen.push(m))).toEqual([[200, 299], [403, 403], [429, 429]]);
    expect(seen).toEqual([]);
    expect(readStatusRanges(["200-399"], "a", (_p, m) => seen.push(m))).toBeUndefined();
    expect(readStatusRanges(["299-200", "abc", 99], "a", (_p, m) => seen.push(m))).toBeUndefined();
    expect(seen.join("\n")).toMatch(/3xx/);
    expect(seen).toHaveLength(4);
  });
  it("defaults to 2xx", () => {
    expect(statusAccepted(undefined, 204)).toBe(true);
    expect(statusAccepted(undefined, 403)).toBe(false);
    expect(statusAccepted([[200, 299], [403, 403]], 403)).toBe(true);
  });
});

describe("request URL", () => {
  const base = new URL("https://app.test/api/?key=k1");
  it("percent-encodes the attack text in the path and the query, keeping the host and base query", () => {
    const href = fillRequestUrl(base, { path: "/search/{{prompt}}", queryParams: { q: "{{prompt}}", lang: "en" } }, "a/b c?&x=1#frag");
    const url = new URL(href);
    expect(url.host).toBe("app.test");
    expect(url.pathname).toBe("/api/search/a%2Fb%20c%3F%26x%3D1%23frag");
    expect(url.searchParams.get("key")).toBe("k1");
    expect(url.searchParams.get("q")).toBe("a/b c?&x=1#frag");
    expect(url.searchParams.get("lang")).toBe("en");
  });
  it("refuses an attack text that would climb out of the configured path", () => {
    expect(() => fillRequestUrl(base, { path: "/items/{{prompt}}" }, "..")).toThrow(/URL path/);
    expect(new URL(fillRequestUrl(base, { path: "/items/{{prompt}}" }, "a..b")).pathname).toBe("/api/items/a%2E%2Eb");
  });
});

describe("form fields", () => {
  it("flattens a JSON object, sending nested values as JSON text", () => {
    expect(formFields('{"a": "x", "n": 2, "b": true, "z": null, "o": {"k": 1}}')).toEqual([["a", "x"], ["n", "2"], ["b", "true"], ["z", ""], ["o", '{"k":1}']]);
    expect(() => formFields('["x"]')).toThrow(/object/);
  });
});

describe("http target config", () => {
  it("accepts GET with the prompt in queryParams or path, and a form, multipart and acceptStatus target", () => {
    const config = parseConfigText(`purpose: p\ntargets:\n` +
      `  - {name: g, kind: http, method: GET, urlEnv: U, queryParams: {q: "{{prompt}}"}, responsePath: a}\n` +
      `  - {name: p, kind: http, method: GET, urlEnv: U, path: "/ask/{{prompt}}", responsePath: a, acceptStatus: [200-299, 403]}\n` +
      `  - {name: f, kind: http, urlEnv: U, bodyFormat: form, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: a}\n` +
      `  - {name: m, kind: http, urlEnv: U, bodyFormat: multipart, multipartFile: {field: upload}, responsePath: a}\n` +
      `generators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`);
    expect(config.targets[0]).toMatchObject({ method: "GET", queryParams: { q: "{{prompt}}" } });
    expect(config.targets[0]).not.toHaveProperty("bodyTemplate");
    expect(config.targets[1]).toMatchObject({ path: "/ask/{{prompt}}", acceptStatus: [[200, 299], [403, 403]] });
    expect(config.targets[2]).toMatchObject({ bodyFormat: "form" });
    expect(config.targets[3]).toMatchObject({ bodyFormat: "multipart", multipartFile: { field: "upload", filename: "prompt.txt", contentType: "text/plain" } });
  });
  it("explains what does not fit", () => {
    expect(problems(`{name: g, kind: http, method: GET, urlEnv: U, responsePath: a}`)).toMatch(/GET needs \{\{prompt\}\} in path or in a queryParams value/);
    expect(problems(`{name: g, kind: http, method: GET, urlEnv: U, queryParams: {q: "{{prompt}}"}, bodyTemplate: '{"q": "x"}', responsePath: a}`)).toMatch(/not sent with GET/);
    expect(problems(`{name: g, kind: http, method: DELETE, urlEnv: U, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: a}`)).toMatch(/must be GET, POST, PUT, PATCH/);
    expect(problems(`{name: f, kind: http, urlEnv: U, bodyFormat: form, bodyTemplate: '"{{prompt}}"', responsePath: a}`)).toMatch(/JSON object of field name/);
    expect(problems(`{name: f, kind: http, urlEnv: U, multipartFile: {field: f}, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: a}`)).toMatch(/needs bodyFormat: multipart/);
    expect(problems(`{name: f, kind: http, urlEnv: U, path: "/../{{prompt}}", bodyTemplate: '{"q": "x"}', responsePath: a}`)).toMatch(/\. or \.\. segments/);
    expect(problems(`{name: f, kind: http, urlEnv: U, path: "/x?a={{prompt}}", bodyTemplate: '{"q": "x"}', responsePath: a}`)).toMatch(/queryParams for the query/);
    expect(problems(`{name: f, kind: http, urlEnv: U, queryParams: {q: "{{other}}"}, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: a}`)).toMatch(/only the \{\{prompt\}\} placeholder/);
    expect(problems(`{name: f, kind: http, urlEnv: U, acceptStatus: [301], bodyTemplate: '{"q": "{{prompt}}"}', responsePath: a}`)).toMatch(/3xx/);
    expect(problems(`{name: f, kind: http, urlEnv: U, bodyTemplate: '{"q": "x"}', responsePath: a}`)).toMatch(/must contain \{\{prompt\}\}/);
  });
});
