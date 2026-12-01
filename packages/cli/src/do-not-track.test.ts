import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchLatestTag, shouldRunCheck, updatesDisabledByEnvironment } from "./utils/update-check.js";
import { readUpdateStatus } from "./web/update-status.js";
import { syncModelCatalog } from "./state/model-catalog-sync.js";
import { FEEDBACK_OPT_OUT_ENV, submissionBlockedReason, submitFeedback } from "./state/feedback.js";

/**
 * CLI half of the DO_NOT_TRACK egress test (the engine half is packages/engine/src/policy/do-not-track.test.ts).
 * fetch, node:http(s), sockets and the network-capable binaries (gh, curl, git, ssh) are patched to record every
 * attempt; the only destination allowed is a local stub model server.
 */

interface Attempt { via: string; target: string }
let attempts: Attempt[];
let stub: http.Server;
let stubPort: number;
const restore: Array<() => void> = [];

function patch<T extends object, K extends keyof T>(target: T, key: K, replacement: T[K]): void {
  const original = target[key];
  target[key] = replacement;
  restore.push(() => { target[key] = original; });
}
const hostOf = (input: unknown): string => {
  if (typeof input === "string") { try { return new URL(input).host; } catch { return input; } }
  if (input instanceof URL) return input.host;
  if (input && typeof input === "object" && "url" in input) return hostOf((input as { url: string }).url);
  return String(input);
};

function installEgressGuard(): void {
  const realFetch = globalThis.fetch;
  patch(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = hostOf(input);
    attempts.push({ via: "fetch", target });
    if (target === `127.0.0.1:${stubPort}`) return realFetch(input, init);
    throw new Error(`egress blocked by test: ${target}`);
  }) as typeof fetch);
  for (const mod of [http, https] as const) {
    for (const name of ["request", "get"] as const) {
      patch(mod as never, name as never, ((first: unknown) => { attempts.push({ via: `http.${name}`, target: hostOf(first) }); throw new Error("egress blocked by test"); }) as never);
    }
  }
  for (const name of ["spawn", "execFile", "execFileSync", "spawnSync"] as const) {
    patch(childProcess as never, name as never, ((command: string, args?: unknown) => {
      if (/^(?:gh|curl|wget|ssh|scp|git)$/.test(String(command))) attempts.push({ via: `process.${name}`, target: `${command} ${Array.isArray(args) ? args.join(" ") : ""}`.trim() });
      throw new Error("process blocked by test");
    }) as never);
  }
  const proto = net.Socket.prototype as unknown as { connect: (...args: unknown[]) => unknown };
  const realConnect = proto.connect;
  patch(proto, "connect", function (this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const o = (typeof first === "object" && first !== null ? first : { port: Number(first), host: args[1] }) as { port?: number; host?: string; path?: string };
    const isStub = o.port === stubPort && (o.host === "127.0.0.1" || o.host === "localhost" || o.host === undefined);
    if (!isStub) attempts.push({ via: "net.connect", target: o.path ? `unix:${o.path}` : `${o.host}:${o.port}` });
    return realConnect.apply(this, args);
  } as never);
  syncBuiltinESMExports();
  restore.push(() => syncBuiltinESMExports());
}

const NETWORK_ENV = ["DO_NOT_TRACK", "ZERO_UPDATE_ORIGIN", "CI", "ZERO_FEEDBACK_URL", "ZERO_SENTRY_DSN"];
const silent = () => { for (const name of NETWORK_ENV) vi.stubEnv(name, undefined); vi.stubEnv("DO_NOT_TRACK", "1"); };

let home: string;
beforeEach(async () => {
  attempts = [];
  home = mkdtempSync(join(tmpdir(), "0-egress-cli-"));
  stub = http.createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end("{}"); });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  stubPort = (stub.address() as net.AddressInfo).port;
  installEgressGuard();
});
afterEach(async () => {
  while (restore.length) restore.pop()!();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  await new Promise<void>(resolve => stub.close(() => resolve()));
});

describe("DO_NOT_TRACK, CLI call sites", () => {
  it("is the only feedback and crash-report opt-out", () => {
    expect(FEEDBACK_OPT_OUT_ENV).toEqual(["DO_NOT_TRACK"]);
  });

  it("update check: no automatic check, status stays empty", async () => {
    silent();
    expect(updatesDisabledByEnvironment(process.env)).toBe(true);
    expect(shouldRunCheck(process.env, true, "automatic")).toBe(false);
    expect(shouldRunCheck(process.env, true, "notify")).toBe(false);
    const status = readUpdateStatus({ current: "0.1.0", policy: "automatic", env: process.env, stateDir: home });
    expect(status.available).toBe(false);
    expect(attempts).toEqual([]);
  });

  it("model catalog sync does not call models.dev", async () => {
    silent();
    expect(await syncModelCatalog({ force: true, homeDir: home } as never)).toBeNull();
    expect(attempts).toEqual([]);
  });

  it("feedback and crash reports are refused before any request under DO_NOT_TRACK", async () => {
    silent();
    vi.stubEnv("ZERO_FEEDBACK_URL", "https://feedback.example.test/v1");
    vi.stubEnv("ZERO_SENTRY_DSN", "https://abc@o1.ingest.example.test/1");
    expect(submissionBlockedReason()).toBe("opt-out");
    const result = await submitFeedback({ message: "hello", diagnostic: true } as never, process.env, { diagnosticConsent: { policy: "automatic" } } as never);
    expect(result.ok).toBe(false);
    expect(attempts).toEqual([]);
  });

  it("control: without DO_NOT_TRACK the same lookups do reach the guarded fetch", async () => {
    for (const name of NETWORK_ENV) vi.stubEnv(name, undefined);
    await fetchLatestTag([{ url: "https://updates.example.test/latest", kind: "api" }] as never, 500);
    await syncModelCatalog({ force: true, homeDir: home } as never);
    expect(attempts.map(a => a.target)).toEqual(["updates.example.test", "models.dev"]);
  });

  it("the model endpoint on the local stub is still reachable", async () => {
    silent();
    const response = await fetch(`http://127.0.0.1:${stubPort}/v1/models`);
    expect(response.ok).toBe(true);
    expect(attempts.filter(a => a.target !== `127.0.0.1:${stubPort}`)).toEqual([]);
  });
});
