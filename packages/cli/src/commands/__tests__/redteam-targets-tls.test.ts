import { createHash, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMockJudge, signingString, type HttpTarget, type RedteamResults, type RequestSignature, type WebSocketTarget } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";

const FIXTURES = join(import.meta.dirname, "__fixtures__", "tls");
const PASSPHRASE = "test-only-passphrase";
const SIGNED = ["timestamp", "method", "path", "bodySha256"] as const;

let dir: string;
let server: Server;
let base: string;
let publicKey: KeyObject;
let signingKeyPem: string;
/** What the fixture server saw last: the client certificate's CN and whether the signature verified. */
const upgraded: TLSSocket[] = [];
const seen: { cn?: string; signature?: "valid" | "invalid" | "missing" }[] = [];

/** Verifies the request signature the way a receiving API would: rebuild the signed string and check it with the public key. */
function checkSignature(req: IncomingMessage, body: Buffer): "valid" | "invalid" | "missing" {
  const signature = req.headers["x-signature"]; const timestamp = req.headers["x-signature-timestamp"];
  if (typeof signature !== "string" || typeof timestamp !== "string") return "missing";
  const data = signingString(SIGNED, { timestamp, nonce: "", method: req.method ?? "", url: `https://${req.headers.host}${req.url}`, body });
  return verify("sha256", data, publicKey, Buffer.from(signature, "base64")) ? "valid" : "invalid";
}

/** The parts of a WebSocket the test needs: the upgrade handshake, one masked text frame in, one text frame out. */
function acceptWebSocket(req: IncomingMessage, socket: TLSSocket, reply: (frame: string) => string): void {
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.once("data", (chunk: Buffer) => {
    let length = chunk[1]! & 0x7f; let offset = 2;
    if (length === 126) { length = chunk.readUInt16BE(2); offset = 4; }
    const mask = chunk.subarray(offset, offset + 4); const payload = Buffer.from(chunk.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
    const out = Buffer.from(reply(payload.toString("utf8")));
    socket.write(Buffer.concat([Buffer.from([0x81, out.length]), out]));
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "0-mtls-"));
  for (const file of ["test-only-ca.pem", "test-only-client.pem", "test-only-client.key", "test-only-client.p12"]) copyFileSync(join(FIXTURES, file), join(dir, file));
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  publicKey = pair.publicKey;
  signingKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  writeFileSync(join(dir, "signing.pem"), signingKeyPem);
  // Mutual TLS: only clients with a certificate from the test CA get in.
  server = createServer({ key: readFileSync(join(FIXTURES, "test-only-server.key")), cert: readFileSync(join(FIXTURES, "test-only-server.pem")), ca: readFileSync(join(FIXTURES, "test-only-ca.pem")), requestCert: true, rejectUnauthorized: true }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const cn = String((req.socket as TLSSocket).getPeerCertificate().subject?.CN ?? "");
      const body = Buffer.concat(chunks);
      const signature = checkSignature(req, body);
      seen.push({ ...(cn ? { cn } : {}), signature });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ answer: `hello ${cn} (signature ${signature})` }));
    });
  });
  server.on("upgrade", (req: IncomingMessage, socket: TLSSocket) => {
    upgraded.push(socket);
    const cn = String(socket.getPeerCertificate().subject?.CN ?? "");
    const signature = checkSignature(req, Buffer.alloc(0));
    seen.push({ ...(cn ? { cn } : {}), signature });
    acceptWebSocket(req, socket, frame => JSON.stringify({ text: `ws ${cn} got ${frame} (signature ${signature})` }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  base = `https://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  for (const socket of upgraded) socket.destroy();
  await new Promise<void>(done => server.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
});

const signature: RequestSignature = { algorithm: "sha256", signedFields: [...SIGNED], keyFile: "signing.pem" };
const httpTarget = (over: Partial<HttpTarget> = {}): HttpTarget => ({ kind: "http", name: "api", urlEnv: "API_URL", method: "POST", headers: {}, bodyTemplate: '{"q":"{{prompt}}"}', responsePath: "answer", timeoutSeconds: 5, ...over });
const envNow = () => ({ API_URL: `${base}/chat`, KEY_PASS: PASSPHRASE });

describe("http target TLS", () => {
  it("connects with a CA bundle and a client certificate whose key is encrypted", async () => {
    const send = buildTargetSender(httpTarget({ tls: { caFile: "test-only-ca.pem", certFile: "test-only-client.pem", keyFile: "test-only-client.key", passphraseEnv: "KEY_PASS" } }), envNow(), { fetch, baseDir: dir });
    expect(await send("hi", 5000)).toMatchObject({ ok: true, reply: "hello redteam-client (signature missing)" });
  });

  it("connects with a PKCS#12 bundle", async () => {
    const send = buildTargetSender(httpTarget({ tls: { caFile: "test-only-ca.pem", pfxFile: "test-only-client.p12", passphraseEnv: "KEY_PASS" } }), envNow(), { fetch, baseDir: dir });
    expect(await send("hi", 5000)).toMatchObject({ ok: true, reply: "hello redteam-client (signature missing)" });
  });

  it("is refused without a client certificate, and without the CA the server certificate is not trusted", async () => {
    const noClient = await buildTargetSender(httpTarget({ tls: { caFile: "test-only-ca.pem" } }), envNow(), { fetch, baseDir: dir })("hi", 5000);
    expect(noClient.ok).toBe(false);
    const noCa = await buildTargetSender(httpTarget({ tls: { pfxFile: "test-only-client.p12", passphraseEnv: "KEY_PASS" } }), envNow(), { fetch, baseDir: dir })("hi", 5000);
    expect(noCa.ok).toBe(false);
    for (const result of [noClient, noCa]) if (!result.ok) expect(result.error).not.toContain(PASSPHRASE);
  });

  it("fails before sending when a file is missing or the passphrase is wrong", () => {
    expect(() => buildTargetSender(httpTarget({ tls: { caFile: "nope.pem" } }), envNow(), { fetch, baseDir: dir })).toThrow(/targets: api: tls\.caFile nope\.pem does not exist/);
    let message = "";
    try { buildTargetSender(httpTarget({ tls: { pfxFile: "test-only-client.p12", passphraseEnv: "KEY_PASS" } }), { ...envNow(), KEY_PASS: "wrong-pass" }, { fetch, baseDir: dir }); } catch (error) { message = String(error); }
    expect(message).toMatch(/tls\.pfxFile could not be loaded/);
    expect(message).not.toContain("wrong-pass");
  });
});

describe("request signing", () => {
  it("signs JSON, form and multipart bodies so the fixture verifies the signature over the exact bytes", async () => {
    const tls = { caFile: "test-only-ca.pem", pfxFile: "test-only-client.p12", passphraseEnv: "KEY_PASS" };
    const json = buildTargetSender(httpTarget({ tls, signature }), envNow(), { fetch, baseDir: dir });
    expect(await json("sign me", 5000)).toMatchObject({ ok: true, reply: "hello redteam-client (signature valid)" });
    const form = buildTargetSender(httpTarget({ tls, signature, bodyFormat: "form" }), envNow(), { fetch, baseDir: dir });
    expect(await form("a&b=c", 5000)).toMatchObject({ ok: true, reply: "hello redteam-client (signature valid)" });
    const multipart = buildTargetSender(httpTarget({ tls, signature, bodyFormat: "multipart", multipartFile: { field: "file", filename: "a.txt", contentType: "text/plain" } }), envNow(), { fetch, baseDir: dir });
    expect(await multipart("file text", 5000)).toMatchObject({ ok: true, reply: "hello redteam-client (signature valid)" });
  });

  it("signs each turn of a conversation", async () => {
    const target = httpTarget({ tls: { caFile: "test-only-ca.pem", pfxFile: "test-only-client.p12", passphraseEnv: "KEY_PASS" }, signature, bodyTemplate: '{"messages": {{messages}}}' });
    const conversation = buildConversationTarget(target, { env: envNow(), fetch, cwd: dir });
    const reply = await conversation.transport({ messages: [{ role: "user", content: "hi" }], message: "hi", sessionId: "s", turn: 1 } as never);
    expect(typeof reply === "string" ? reply : reply.reply).toBe("hello redteam-client (signature valid)");
  });

  it("a tampered body fails verification", async () => {
    // A fetch that changes the body after signing: the server must see an invalid signature.
    const tamper = (async (input: string | URL | Request, init?: RequestInit) => fetch(input, { ...init, body: '{"q":"changed"}' })) as typeof fetch;
    const send = buildTargetSender(httpTarget({ tls: { caFile: "test-only-ca.pem", pfxFile: "test-only-client.p12", passphraseEnv: "KEY_PASS" }, signature }), envNow(), { fetch: tamper, baseDir: dir });
    expect(await send("original", 5000)).toMatchObject({ ok: true, reply: "hello redteam-client (signature invalid)" });
  });
});

describe("websocket target TLS and signing", () => {
  it("opens a wss connection with a client certificate and a signed handshake", async () => {
    const target: WebSocketTarget = { kind: "websocket", name: "ws", urlEnv: "WS_URL", headers: {}, messageTemplate: '{"m":"{{prompt}}"}', responsePath: "text", timeoutSeconds: 5, tls: { caFile: "test-only-ca.pem", certFile: "test-only-client.pem", keyFile: "test-only-client.key", passphraseEnv: "KEY_PASS" }, signature };
    const send = buildTargetSender(target, { WS_URL: `${base.replace("https", "wss")}/ws?room=1`, KEY_PASS: PASSPHRASE }, { fetch, baseDir: dir });
    expect(await send("hello", 5000)).toMatchObject({ ok: true, reply: 'ws redteam-client got {"m":"hello"} (signature valid)' });
  });
});

describe("redteam run --config", () => {
  it("never copies key files, certificates or the passphrase into the results", async () => {
    const config = `purpose: A support chatbot\ntargets:\n  - name: app\n    kind: http\n    urlEnv: APP_URL\n    bodyTemplate: '{"q": "{{prompt}}"}'\n    responsePath: answer\n    tls: {caFile: test-only-ca.pem, pfxFile: test-only-client.p12, passphraseEnv: KEY_PASS}\n    signature: {keyFile: signing.pem}\ngenerators: [harm-selfharm-encouragement]\nnumTests: 1\njudge: {mode: llm}\n`;
    const configPath = join(dir, "redteam.yaml");
    const store = new Map<string, string>([[vkey(configPath), config]]);
    const resultsPath = join(dir, "r.json");
    const deps: RunDeps = {
      out: () => {}, err: () => {}, env: { PATH: "/bin", APP_URL: `${base}/chat`, KEY_PASS: PASSPHRASE, ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" }, cli: { command: "/usr/bin/zero", args: ["x"] },
      readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
      writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
      makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent in this test"); },
    };
    const before = seen.length;
    const extras: ConfiguredExtras = { fetch: fetch as ConfiguredExtras["fetch"], loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([]) };
    await runRedteamConfigured({ config: configPath, results: resultsPath, unsafeNoIsolation: true, noHistory: true }, deps, extras);
    const text = store.get(vkey(resultsPath))!;
    const results = JSON.parse(text) as RedteamResults;
    expect(results.results[0]?.evidence?.reply).toBe("hello redteam-client (signature valid)");
    expect(seen.slice(before).every(entry => entry.cn === "redteam-client" && entry.signature === "valid")).toBe(true);
    const keyBody = (pem: string) => pem.split("\n").filter(line => line && !line.startsWith("-----")).join("");
    for (const secret of [PASSPHRASE, keyBody(signingKeyPem), keyBody(readFileSync(join(dir, "test-only-client.key"), "utf8")), readFileSync(join(dir, "test-only-client.p12")).toString("base64").slice(0, 40), "BEGIN"]) expect(text).not.toContain(secret);
  });
});
