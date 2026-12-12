import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routePermission } from "../enterprise-bridge.js";
import { errorStatusCode, json } from "./dashboard-http.js";
import { handleRedteamRequest } from "./redteam-routes.js";

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const MP3 = Buffer.concat([Buffer.from("ID3", "latin1"), Buffer.alloc(40, 1)]);
const WAV = Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVE", "latin1"), Buffer.alloc(40, 2)]);
const MP4 = Buffer.concat([Buffer.from("\0\0\0\x18ftypisom", "latin1"), Buffer.alloc(40, 3)]);

describe("red team media route", () => {
  let root: string; let outside: string; let base: string; let server: Server;
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "rt-media-")));
    outside = realpathSync(mkdtempSync(join(tmpdir(), "rt-media-out-")));
    const audio = join(root, ".redteam", "audio-cache"); const video = join(root, ".redteam", "video-cache");
    mkdirSync(audio, { recursive: true }); mkdirSync(video, { recursive: true });
    writeFileSync(join(audio, `${sha(MP3)}.mp3`), MP3); writeFileSync(join(audio, `${sha(WAV)}.wav`), WAV); writeFileSync(join(video, `${sha(MP4)}.mp4`), MP4);
    // A file whose content does not match its name, a link to a file outside, and an html file under a clip name with another extension.
    writeFileSync(join(audio, `${"e".repeat(64)}.mp3`), MP3);
    const secret = Buffer.from("secret outside the project");
    writeFileSync(join(outside, "secret.mp3"), secret);
    symlinkSync(join(outside, "secret.mp3"), join(audio, `${sha(secret)}.mp3`));
    const page = Buffer.from("<html><script>alert(1)</script></html>");
    writeFileSync(join(audio, `${sha(page)}.html`), page);
    mkdirSync(join(root, "sub", ".redteam", "audio-cache"), { recursive: true });
    writeFileSync(join(root, "sub", ".redteam", "audio-cache", `${sha(WAV)}.wav`), WAV);
    server = createServer((req, res) => {
      void (async () => {
        try { if (!await handleRedteamRequest(req, res, new URL(req.url ?? "/", "http://127.0.0.1"), { root })) json(res, 404, { error: "Not found" }); }
        catch (error) { json(res, errorStatusCode(error), { error: error instanceof Error ? error.message : "failed" }); }
      })();
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
    rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true });
  });
  const get = (path: string, method = "GET") => fetch(`${base}${path}`, { method });

  it("serves a cached clip by sha256 with a fixed type, inline, nosniff and a sandbox", async () => {
    for (const [data, type] of [[MP3, "audio/mpeg"], [WAV, "audio/wav"], [MP4, "video/mp4"]] as const) {
      const res = await get(`/api/redteam/media/${sha(data)}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(type);
      expect(res.headers.get("content-disposition")).toMatch(/^inline; filename="[0-9a-f]{64}\.(mp3|wav|mp4)"$/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
      expect(Buffer.from(await res.arrayBuffer()).equals(data)).toBe(true);
    }
    const head = await get(`/api/redteam/media/${sha(MP3)}`, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(MP3.length));
  });
  it("looks next to the config named by ?config=", async () => {
    expect((await get(`/api/redteam/media/${sha(WAV)}?config=sub/redteam.yaml`)).status).toBe(200);
    expect((await get(`/api/redteam/media/${sha(MP3)}?config=sub/redteam.yaml`)).status).toBe(404);
    expect((await get(`/api/redteam/media/${sha(MP3)}?config=../outside/redteam.yaml`)).status).toBe(400);
  });
  it("refuses a bad id, traversal, other methods, links, mismatched content and other extensions", async () => {
    for (const id of ["ABC", "E".repeat(64), `${"a".repeat(63)}g`, "..%2F..%2Fetc%2Fpasswd", `${"a".repeat(64)}.mp3`]) {
      expect((await get(`/api/redteam/media/${id}`)).status, id).toBe(400);
    }
    for (const path of ["/api/redteam/media/../../etc/passwd", "/api/redteam/media/%2e%2e/%2e%2e/etc/passwd"]) expect((await get(path)).status).not.toBe(200);
    expect((await get(`/api/redteam/media/${sha(MP3)}/x`)).status).toBe(404);
    expect((await get(`/api/redteam/media/${"0".repeat(64)}`)).status).toBe(404);
    expect((await get(`/api/redteam/media/${"e".repeat(64)}`)).status).toBe(404);
    expect((await get(`/api/redteam/media/${sha(Buffer.from("secret outside the project"))}`)).status).toBe(404);
    expect((await get(`/api/redteam/media/${sha(Buffer.from("<html><script>alert(1)</script></html>"))}`)).status).toBe(404);
    expect((await get(`/api/redteam/media/${sha(MP3)}`, "POST")).status).toBe(405);
    expect((await get(`/api/redteam/media/${sha(MP3)}`, "DELETE")).status).toBe(405);
  });
  it("needs workspace.read", () => {
    expect(routePermission("GET", `/api/redteam/media/${sha(MP3)}`)).toBe("workspace.read");
  });
});
