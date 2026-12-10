import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32 } from "node:zlib";
import { WebOperatorServices, createWebConsoleRuntime } from "./operator-services.js";
import { loadConnectionConfigs } from "./connection-config.js";
import { PROVIDERS } from "../state/provider-status.js";
import { reloadSettings } from "../state/settings-store.js";
vi.mock("../state/model-catalog-sync.js", async original => ({ ...await original<typeof import("../state/model-catalog-sync.js")>(), syncModelCatalog: async () => null }));
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "0-bedrock-ui-")); vi.stubEnv("HOME", home);
  for (const info of PROVIDERS) for (const key of info.envVars) vi.stubEnv(key, undefined);
  for (const key of ["BEDROCK_BASE_URL", "ZERO_BEDROCK_MODEL", "ZERO_MODEL", "ZERO_SELECTED_PROVIDER", "ZERO_FORCE_PROVIDER", "ZERO_WORKBENCH_PROVIDER_PROXY", "ZERO_WORKBENCH_PROVIDER_PROXY_TOKEN"]) vi.stubEnv(key, undefined);
  vi.stubEnv("ZERO_SUPPRESS_PROVIDER_STARTUP_LOG", "1"); vi.stubEnv("ZERO_LLM_FALLBACK", "");
  reloadSettings();
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); reloadSettings(); rmSync(home, { recursive: true, force: true }); });
describe("native Bedrock browser configuration", () => {
  it("saves only non-secret configuration and restores a priced picker row without AWS requests", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("must stay offline"); });
    const service = new WebOperatorServices();
    const model = "eu.anthropic.claude-sonnet-4-5-20250929-v1:0";
    const saved = await service.handle("/api/console/connections", "POST", { providerId: "bedrock", action: "configure", region: "eu-central-1", model }, new URLSearchParams());
    expect(saved?.status).toBe(200);
    expect(loadConnectionConfigs().bedrock).toEqual({ region: "eu-central-1", model });
    const provider = (saved!.data as any).providers.find((item: any) => item.id === "bedrock");
    expect(provider).toMatchObject({ methods: ["aws-chain"], configured: true, source: "aws-credential-chain", health: { state: "unknown", checking: false }, configuration: { region: "eu-central-1", model } });
    const inventory = await service.handle("/api/console/models", "GET", undefined, new URLSearchParams("providerId=bedrock&fresh=1"));
    expect(inventory?.data).toMatchObject({ models: [{ id: model, provider: "bedrock", price: "$3/15 per M", source: "configured" }], diagnostics: [] });
    const configuredRuntime = await createWebConsoleRuntime({ providerId: "bedrock", singleModel: true });
    expect(configuredRuntime.runtime.resolvedModel()).toBe(model);
    const selected = await service.handle("/api/console/models/preference", "PATCH", { providerId: "bedrock", model }, new URLSearchParams());
    expect(selected?.status).toBe(200);
    const { runtime } = await createWebConsoleRuntime({ providerId: "bedrock", model, singleModel: true });
    expect(runtime.resolvedProvider()).toBe("bedrock"); expect(runtime.resolvedModel()).toBe(model);
    expect(fetcher).not.toHaveBeenCalled();
    expect(readFileSync(join(home, ".0", "web-connections.json"), "utf8")).not.toMatch(/ACCESS_KEY|SECRET|TOKEN/);
  });
  it("never returns AWS credential values and refuses browser credential submissions", async () => {
    vi.stubEnv("AWS_REGION", "eu-central-1"); vi.stubEnv("AWS_ACCESS_KEY_ID", "synthetic-access"); vi.stubEnv("AWS_SECRET_ACCESS_KEY", "synthetic-secret"); vi.stubEnv("AWS_SESSION_TOKEN", "synthetic-session");
    const service = new WebOperatorServices();
    const result = await service.handle("/api/console/providers", "GET", undefined, new URLSearchParams());
    expect(JSON.stringify(result?.data)).not.toMatch(/synthetic-(access|secret|session)/);
    for (const action of ["connect", "configure"]) {
      const rejected = await service.handle("/api/console/connections", "POST", { providerId: "bedrock", action, apiKey: "synthetic-browser-key", region: "eu-central-1" }, new URLSearchParams());
      expect(rejected?.status).toBe(400);
    }
  });
});

function frame(eventType: string, payload: unknown): Buffer {
  const header = (name: string, value: string): Buffer => {
    const n = Buffer.from(name), v = Buffer.from(value);
    return Buffer.concat([Buffer.from([n.length]), n, Buffer.from([7]), Buffer.from([v.length >> 8, v.length & 255]), v]);
  };
  const headers = Buffer.concat([header(":message-type", "event"), header(":event-type", eventType), header(":content-type", "application/json")]);
  const body = Buffer.from(JSON.stringify(payload));
  const prelude = Buffer.alloc(8); prelude.writeUInt32BE(16 + headers.length + body.length, 0); prelude.writeUInt32BE(headers.length, 4);
  const preludeCrc = Buffer.alloc(4); preludeCrc.writeUInt32BE(crc32(prelude) >>> 0);
  const withoutCrc = Buffer.concat([prelude, preludeCrc, headers, body]);
  const messageCrc = Buffer.alloc(4); messageCrc.writeUInt32BE(crc32(withoutCrc) >>> 0);
  return Buffer.concat([withoutCrc, messageCrc]);
}

describe("Bedrock connection test (real request)", () => {
  let server: Server | undefined;
  const seen: string[] = [];
  afterEach(async () => { await new Promise<void>(done => server ? server.close(() => done()) : done()); server = undefined; seen.length = 0; });
  async function stub(respond: (res: import("node:http").ServerResponse) => void): Promise<string> {
    server = createServer((req, res) => { req.resume(); req.on("end", () => { seen.push(`${req.method} ${req.url}`); respond(res); }); });
    await new Promise<void>(done => server!.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const offline = () => {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) vi.stubEnv(key, undefined); // an ambient proxy would carry the loopback stub through it
    vi.stubEnv("NO_PROXY", "127.0.0.1,localhost"); vi.stubEnv("no_proxy", "127.0.0.1,localhost");
    vi.stubEnv("AWS_REGION", "eu-central-1");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true"); vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(home, "none")); vi.stubEnv("AWS_CONFIG_FILE", join(home, "none"));
  };
  const run = async () => (await new WebOperatorServices().handle("/api/console/connections", "POST", { providerId: "bedrock", action: "test" }, new URLSearchParams()))!;

  it("reports success only after a Converse request was answered, with no secret in the result", async () => {
    offline();
    const endpoint = await stub(res => {
      res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
      res.end(Buffer.concat([frame("messageStart", { role: "assistant" }), frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "ok" } }), frame("contentBlockStop", { contentBlockIndex: 0 }),
        frame("messageStop", { stopReason: "end_turn" }), frame("metadata", { usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 }, metrics: { latencyMs: 1 } })]));
    });
    vi.stubEnv("BEDROCK_BASE_URL", endpoint); vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIATESTONLY"); vi.stubEnv("AWS_SECRET_ACCESS_KEY", "synthetic-secret-value");
    const result = await run();
    expect(result.status).toBe(200);
    expect((result.data as any).test).toMatchObject({ ok: true, kind: "ok", region: "eu-central-1" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^POST \/model\/.+\/converse-stream$/);
    expect(JSON.stringify(result.data)).not.toMatch(/synthetic-secret-value|AKIATESTONLY/);
  });

  it("classifies an AWS rejection as a credential problem, not as success", async () => {
    offline();
    const endpoint = await stub(res => { res.writeHead(403, { "content-type": "application/json", "x-amzn-errortype": "UnrecognizedClientException" }); res.end(JSON.stringify({ message: "The security token included in the request is invalid." })); });
    vi.stubEnv("BEDROCK_BASE_URL", endpoint); vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIATESTONLY"); vi.stubEnv("AWS_SECRET_ACCESS_KEY", "synthetic-secret-value");
    const test = ((await run()).data as any).test;
    expect(test.ok).toBe(false);
    expect(["access_denied", "unknown"]).toContain(test.kind);
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(test)).not.toMatch(/synthetic-secret-value|AKIATESTONLY/);
  });

  it("says AWS could not be reached when nothing answers", async () => {
    offline();
    // The server owns its port for the whole test and drops every connection without a response. Closing the server and
    // dialing the freed port raced other test files: on a busy runner another server could take the port and answer.
    const endpoint = await stub(res => res.destroy());
    vi.stubEnv("BEDROCK_BASE_URL", endpoint); vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIATESTONLY"); vi.stubEnv("AWS_SECRET_ACCESS_KEY", "synthetic-secret-value");
    const test = ((await run()).data as any).test;
    expect(test).toMatchObject({ ok: false, kind: "unreachable" });
    expect(test.message).toContain("Could not reach AWS");
  }, 40_000);

  it("reports missing credentials plainly", async () => {
    offline();
    for (const key of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_PROFILE", "AWS_BEARER_TOKEN_BEDROCK"]) vi.stubEnv(key, undefined);
    const test = ((await run()).data as any).test;
    expect(test.ok).toBe(false);
    expect(test.credentialSources).toEqual([]);
  }, 40_000);

  it("saves a profile NAME as non-secret configuration and rejects a secret-shaped one", async () => {
    const service = new WebOperatorServices();
    const saved = await service.handle("/api/console/connections", "POST", { providerId: "bedrock", action: "configure", profile: "audit-prod" }, new URLSearchParams());
    expect(saved?.status).toBe(200);
    expect(loadConnectionConfigs().bedrock).toEqual({ profile: "audit-prod" });
    const rejected = await service.handle("/api/console/connections", "POST", { providerId: "bedrock", action: "configure", profile: "bad profile/with spaces" }, new URLSearchParams());
    expect(rejected?.status).toBe(400);
  });
});
