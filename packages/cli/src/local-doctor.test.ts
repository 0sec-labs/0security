import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { checkLocal, localDoctorMain, loopbackBase } from "./local-doctor.js";

const endpoint = "http://127.0.0.1:11434/v1";
const list = { status: 200, data: { data: [{ id: "demo" }, { id: "demo" }, { id: "bad\nname" }] } };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each(["https://localhost:1234", "http://127.0.0.1:80@evil.invalid", "http://127.0.0.1:1/v1?token=secret",
  "http://127.0.0.1:65536", "http://localhost.example:80", "http://0.0.0.0:8080", "http://[::ffff:127.0.0.1]:1234", "http://127.0.0.1:80/v1/../admin"])("rejects %s before any request", async url => {
  const read = vi.fn();
  await expect(checkLocal(url, undefined, read)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it("uses numeric loopback and normalizes the API prefix", () => {
  expect(loopbackBase("http://localhost:11434")).toBe(endpoint);
  expect(loopbackBase("http://[::1]:8080/v1/")).toBe("http://[::1]:8080/v1");
});

it("lists without inference, filters invalid names and checks exact membership", async () => {
  const read = vi.fn(async () => list);
  expect(await checkLocal(endpoint, undefined, read)).toMatchObject({ state: "listed", models: ["demo"] });
  expect(await checkLocal(endpoint, "other", read)).toMatchObject({ state: "missing" });
  expect(read.mock.calls).toEqual([[endpoint + "/models"], [endpoint + "/models"]]);
});

it.each([[401, "auth"], [403, "auth"], [302, "invalid"], [500, "invalid"]] as const)("handles HTTP %s once", async (status, state) => {
  const read = vi.fn(async () => ({ status, data: "secret" }));
  const result = await checkLocal(endpoint, "demo", read);
  expect(result.state).toBe(state);
  expect(read).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(result)).not.toContain("secret");
});

it("never verifies an empty response or loads a cloud-labelled model", async () => {
  const read = vi.fn().mockResolvedValueOnce(list).mockResolvedValueOnce({ status: 200, data: {} })
    .mockResolvedValueOnce({ status: 200, data: { data: [{ id: "demo:cloud" }] } });
  expect((await checkLocal(endpoint, "demo", read)).state).toBe("failed");
  expect((await checkLocal(endpoint, "demo:cloud", read)).state).toBe("failed");
  expect(read).toHaveBeenCalledTimes(3);
});

it("handles offline inventory and rejects unsafe inputs without echoing them", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await localDoctorMain(["--offline", "--format", "json"])).toBe(0);
  expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ mode: "inventory", checks: [] });
  for (const args of [["--offline", "--endpoint", endpoint], ["--local", "--verify", "demo"], ["--local", "--endpoint", "https://example.invalid/secret"]]) {
    expect(await localDoctorMain([...args, "--json"])).toBe(2);
  }
  expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
});

it("uses a single synthetic prompt and never forwards credentials or returns chat text", async () => {
  vi.stubEnv("OPENAI_API_KEY", "synthetic-secret");
  const requests: unknown[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      requests.push([req.url, req.headers.authorization, body ? JSON.parse(body) : null]);
      res.end(JSON.stringify(body ? { choices: [{ message: { content: "private reply" } }], usage: { completion_tokens: 2 } } : list.data));
    });
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const result = await checkLocal(`http://127.0.0.1:${address.port}`, "demo");
    expect(result).toMatchObject({ state: "verified", outputTokens: 2, replyMs: expect.any(Number) });
    expect(JSON.stringify(result)).not.toContain("private reply");
    expect(requests).toEqual([["/v1/models", undefined, null], ["/v1/chat/completions", undefined, {
      model: "demo", messages: [{ role: "user", content: "Reply with only the word OK." }], max_tokens: 8, stream: false,
    }]]);
  } finally { server.close(); }
});

it.each([["1", "1"], ["true", "1"], ["false", "0"]])("honors ZERO_OFFLINE=%s at CLI startup", async (offline, expected) => {
  vi.resetModules();
  vi.stubEnv("DO_NOT_TRACK", "0");
  vi.stubEnv("ZERO_OFFLINE", offline);
  await import("./apply-env-aliases.js");
  expect(process.env["DO_NOT_TRACK"]).toBe(expected);
});

it.each([
  [["--local", "--verify", "demo"], "--endpoint"],
  [["--offline", "--setup"], "--setup"],
  [["--local", "--confirm-download"], "--pull"],
  [["--local", "--endpoint", "https://example.invalid/private-key"], "127.0.0.1"],
  [["--local", "--private-key"], "option names"],
] as const)("gives specific safe advice for %j", async (args, expected) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await localDoctorMain([...args, "--json"])).toBe(2);
  const { error } = JSON.parse(log.mock.calls[0]![0]);
  expect(error).toContain(expected);
  expect(error).not.toContain("private-key");
});
