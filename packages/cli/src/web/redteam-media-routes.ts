/**
 * Red team media route of the web console: plays an S105 or S107 clip (the attack clip or a target's spoken reply) that a run left in
 * the cache next to its config. Read-only, behind the same guards as the run views (workspace.read).
 *
 *   GET|HEAD /api/redteam/media/:sha256[?config=]   the clip, or 404
 *
 * Nothing is served by path: the sha256 must be 64 lowercase hex characters, and only the exact names `<sha256>.mp3` and
 * `<sha256>.wav` in `.redteam/audio-cache` and `<sha256>.mp4` in `.redteam/video-cache` are looked at. A clip must be a regular
 * file (not a link) within the size cap whose content hashes to its name. The type is fixed by the extension, the answer is inline
 * with nosniff and a sandbox CSP, so a planted file cannot become a page.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { AUDIO_MAX_BYTES, VIDEO_MAX_BYTES } from "@0/engine";
import { WebRequestError, json } from "./dashboard-http.js";
import { resolveInProject, runsLocation, type RedteamRouteContext } from "./redteam-routes.js";

const SHA256 = /^[0-9a-f]{64}$/;
const KINDS = [
  { folder: "audio-cache", ext: "mp3", type: "audio/mpeg", max: AUDIO_MAX_BYTES },
  { folder: "audio-cache", ext: "wav", type: "audio/wav", max: AUDIO_MAX_BYTES },
  { folder: "video-cache", ext: "mp4", type: "video/mp4", max: VIDEO_MAX_BYTES },
] as const;

/** The clip with this sha256 from the caches next to the config, or undefined. */
export function findClip(root: string, config: string | null, sha256: string): { data: Buffer; type: string; ext: string } | undefined {
  if (!SHA256.test(sha256)) return undefined;
  const { configPath } = runsLocation(root, config);
  for (const kind of KINDS) {
    let path: string;
    try { path = resolveInProject(root, join(dirname(configPath), ".redteam", kind.folder, `${sha256}.${kind.ext}`), "clip"); } catch { continue; }
    let stat;
    try { stat = lstatSync(path); } catch { continue; }
    if (!stat.isFile() || stat.size === 0 || stat.size > kind.max) continue;
    let data: Buffer;
    try { data = readFileSync(path); } catch { continue; }
    if (data.length > kind.max || createHash("sha256").update(data).digest("hex") !== sha256) continue;
    return { data, type: kind.type, ext: kind.ext };
  }
  return undefined;
}

/** Answers /api/redteam/media/... and returns true, or returns false for any other path. */
export async function handleRedteamMediaRequest(req: IncomingMessage, res: ServerResponse, url: URL, context: RedteamRouteContext): Promise<boolean> {
  const match = /^\/api\/redteam\/media\/([^/]*)$/.exec(url.pathname);
  if (!match) return false;
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") throw new WebRequestError("Clips are read-only.", 405);
  const sha256 = match[1]!;
  if (!SHA256.test(sha256)) { json(res, 400, { error: "the clip id must be a sha256 (64 lowercase hex characters)" }); return true; }
  const clip = findClip(context.root, url.searchParams.get("config"), sha256);
  if (!clip) { json(res, 404, { error: "clip not found" }); return true; }
  res.writeHead(200, {
    "Content-Type": clip.type, "Content-Length": clip.data.length, "Content-Disposition": `inline; filename="${sha256}.${clip.ext}"`,
    "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'",
  });
  res.end(method === "HEAD" ? undefined : clip.data);
  return true;
}
