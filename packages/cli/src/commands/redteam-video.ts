/**
 * Video for the S107 strategy: the engine draws the attack into one PNG frame, and the local ffmpeg (found on PATH, spawned with an
 * argument array, never a shell) holds it for a few seconds as an MP4. Clips are cached on disk in `.redteam/video-cache` by content
 * (`<sha256>.mp4`, which the console plays) with a `<key>.key` pointer per sha256 of the frame and the clip shape. No network: ffmpeg reads one temp file and writes one; its environment is PATH (and the Windows basics) only.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VIDEO_CACHE_MAX_BYTES, VIDEO_MAX_BYTES, attackVideo, ffmpegVideoArgs, videoCacheKey, videoSize, type AttackVideo, type VideoFrame } from "@0/engine";
import { readCachedClip, storeClip, type AudioCacheFs } from "./redteam-audio.js";
import { UsageError } from "./output.js";

const FFMPEG_TIMEOUT_MS = 60_000;
const STDERR_MAX = 2000;
export const FFMPEG_MISSING = "S107 (video) needs ffmpeg on PATH: install ffmpeg (`brew install ffmpeg`, `apt-get install ffmpeg`, `choco install ffmpeg`) or drop S107";

/** Runs ffmpeg with these arguments; resolves on exit 0, rejects with a short reason otherwise. Injected by tests. */
export type FfmpegRun = (args: string[], timeoutMs: number) => Promise<void>;
export class FfmpegMissingError extends Error {}

/** The environment ffmpeg gets: what it needs to start, no secrets. */
export function ffmpegEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR"]) if (env[name]) out[name] = env[name];
  return out;
}

/** The real ffmpeg on PATH. */
export function spawnFfmpeg(env: NodeJS.ProcessEnv): FfmpegRun {
  return (args, timeoutMs) => new Promise((resolvePromise, reject) => {
    const child = spawn("ffmpeg", args, { shell: false, stdio: ["ignore", "ignore", "pipe"], env: ffmpegEnv(env), windowsHide: true });
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`ffmpeg did not finish within ${Math.round(timeoutMs / 1000)} seconds`)); }, timeoutMs);
    child.stderr?.on("data", (chunk: Buffer) => { if (stderr.length < STDERR_MAX) stderr += chunk.toString("utf8"); });
    child.on("error", error => { clearTimeout(timer); reject((error as NodeJS.ErrnoException).code === "ENOENT" ? new FfmpegMissingError(FFMPEG_MISSING) : error); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code === 0) resolvePromise();
      else reject(new Error(`ffmpeg exited with ${code ?? "a signal"}${stderr.trim() ? `: ${stderr.trim().split("\n")[0]!.slice(0, 200)}` : ""}`));
    });
  });
}

/** Checks ffmpeg starts (`ffmpeg -version`). Throws a UsageError naming the install when it does not. */
export async function requireFfmpeg(run: FfmpegRun): Promise<void> {
  try { await run(["-hide_banner", "-version"], 10_000); }
  catch (error) { throw new UsageError(error instanceof FfmpegMissingError ? `${FFMPEG_MISSING}.` : `${FFMPEG_MISSING} (${error instanceof Error ? error.message : String(error)}).`); }
}

export const nodeVideoCacheFs: AudioCacheFs = {
  read: path => { try { return statSync(path).size > VIDEO_MAX_BYTES ? undefined : readFileSync(path); } catch { return undefined; } },
  write: (path, data) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, data, { mode: 0o600 }); },
  list: dir => { try { return readdirSync(dir).filter(name => /^[0-9a-f]{64}\.(mp4|key)$/.test(name)).map(name => { const s = statSync(join(dir, name)); return { path: join(dir, name), size: s.size, mtimeMs: s.mtimeMs }; }); } catch { return []; } },
  remove: path => { rmSync(path, { force: true }); },
};

/** One clip: the frame to a private temp folder, ffmpeg, the MP4 read back within the size cap, the folder removed. */
export async function encodeVideo(frame: VideoFrame, run: FfmpegRun, timeoutMs = FFMPEG_TIMEOUT_MS): Promise<AttackVideo> {
  const dir = mkdtempSync(join(tmpdir(), "0-redteam-video-"));
  try {
    const framePath = join(dir, "frame.png"); const outPath = join(dir, "video.mp4");
    writeFileSync(framePath, frame.png, { mode: 0o600 });
    const size = videoSize(frame.width, frame.height);
    await run(ffmpegVideoArgs(framePath, outPath, size), timeoutMs);
    if (statSync(outPath).size > VIDEO_MAX_BYTES) throw new Error(`video: larger than ${VIDEO_MAX_BYTES} bytes`);
    return attackVideo(readFileSync(outPath), size);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Returns `encode(frame)`: the cached clip when there is a valid one, else one ffmpeg run (shared by concurrent callers), then stored. */
export function videoEncoder(options: { cacheDir: string; run: FfmpegRun; fs?: AudioCacheFs; timeoutMs?: number }): (frame: VideoFrame) => Promise<AttackVideo> {
  const fs = options.fs ?? nodeVideoCacheFs;
  const pending = new Map<string, Promise<AttackVideo>>();
  return frame => {
    const key = videoCacheKey(frame.png);
    const known = pending.get(key);
    if (known) return known;
    const made = (async () => {
      const cached = readCachedClip(options.cacheDir, key, "mp4", fs, bytes => attackVideo(bytes, videoSize(frame.width, frame.height)));
      if (cached) return cached.clip;
      const video = await encodeVideo(frame, options.run, options.timeoutMs);
      storeClip(options.cacheDir, video, "mp4", fs, { key, max: VIDEO_CACHE_MAX_BYTES });
      return video;
    })();
    pending.set(key, made);
    return made;
  };
}
