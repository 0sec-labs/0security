/**
 * DVC pointer files (`model.pkl.dvc`) for `scan-models`. When the data the pointer names is already in the working
 * copy it is scanned in place. Otherwise the objects are read from the project's DVC remote (from .dvc/config and
 * .dvc/config.local): a local folder is read directly, while s3://, gs:// and http(s):// remotes need the network and so
 * need the operator's --remote. Object names come from the pointer's md5 hashes, which are checked before use, and
 * DVC 3 objects are verified against them after download.
 */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { parse as parseYaml } from "yaml";
import { assertSafeHttpRemoteUrl, DownloadSession, gcsStore, RemoteSourceError, s3Store, safeRelativePath, type BucketStore, type RemoteDownload, type RemoteOptions } from "./remote.js";

export interface DvcOut {
  /** Path of the data, relative to the pointer file's folder. */
  path: string;
  md5: string;
  size?: number;
  /** A directory output: md5 ends in .dir and names a JSON listing of its files. */
  directory: boolean;
  /** DVC 3 pointers say `hash: md5` and keep objects under files/md5/; older ones keep them at the remote's root. */
  v3: boolean;
}
export interface DvcRemote { name: string; url: string; /** Folder relative remote URLs are resolved against (the .dvc folder). */ base: string }
export type DvcResolution = { kind: "local"; path: string; outs: DvcOut[] } | { kind: "download"; download: RemoteDownload; outs: DvcOut[]; remote: DvcRemote };
export interface DvcOptions extends RemoteOptions {
  /** Allow s3://, gs:// and http(s):// remotes. Without it only a local remote can be read. */
  allowNetwork?: boolean;
  /** Remote to use instead of core.remote. */
  remote?: string;
}

const MAX_POINTER_BYTES = 1024 * 1024;
const MD5 = /^[a-f0-9]{32}(\.dir)?$/;

export const isDvcPointerPath = (path: string): boolean => path.toLowerCase().endsWith(".dvc") && existsSync(path) && statSync(path).isFile();

/** Read the outputs a .dvc file names. Throws RemoteSourceError when it is not a pointer. */
export function readDvcPointer(path: string): DvcOut[] {
  if (statSync(path).size > MAX_POINTER_BYTES) throw new RemoteSourceError(`${path} is larger than 1 MB; not a DVC pointer.`);
  let doc: unknown;
  try { doc = parseYaml(readFileSync(path, "utf8"), { maxAliasCount: 10 }); } catch { throw new RemoteSourceError(`${path} is not valid YAML.`); }
  const outs = (doc as { outs?: unknown } | null)?.outs;
  if (!Array.isArray(outs) || !outs.length) throw new RemoteSourceError(`${path} lists no outs; it is not a DVC pointer.`);
  return outs.map((item: unknown) => {
    const out = item as { path?: unknown; md5?: unknown; size?: unknown; hash?: unknown };
    const md5 = typeof out.md5 === "string" ? out.md5.toLowerCase() : "";
    if (typeof out.path !== "string" || !safeRelativePath(out.path) || !MD5.test(md5)) throw new RemoteSourceError(`${path} has an out without a plain relative path and an md5 hash.`);
    let size: number | undefined;
    if (out.size !== undefined && out.size !== null) {
      if (typeof out.size !== "number" || !Number.isSafeInteger(out.size) || out.size < 0) throw new RemoteSourceError(`${path} has an out with an invalid size.`);
      size = out.size;
    }
    return { path: out.path, md5, ...(size !== undefined ? { size } : {}), directory: md5.endsWith(".dir"), v3: out.hash === "md5" };
  });
}

/** Parse DVC's INI-style config into sections. */
export function parseDvcConfig(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[\s*'?\s*(.*?)\s*'?\s*\]$/.exec(line);
    if (header) {
      const name = header[1]!.replace(/\s+/g, " ").replace(/"/g, "");
      current = sections.get(name) ?? new Map();
      sections.set(name, current);
      continue;
    }
    const pair = /^([\w.-]+)\s*=\s*(.*)$/.exec(line);
    if (pair && current) current.set(pair[1]!.toLowerCase(), pair[2]!.trim());
  }
  return sections;
}

/** Find the DVC remote for a pointer: walk up to the project's .dvc folder and read config, then config.local. */
export function findDvcRemote(pointerDir: string, wanted?: string): DvcRemote {
  let dir = resolve(pointerDir);
  for (let depth = 0; depth < 64; depth++) {
    const config = join(dir, ".dvc", "config");
    if (existsSync(config) || existsSync(`${config}.local`)) {
      const merged = new Map<string, Map<string, string>>();
      for (const file of [config, `${config}.local`]) {
        if (!existsSync(file)) continue;
        for (const [name, values] of parseDvcConfig(readFileSync(file, "utf8").slice(0, MAX_POINTER_BYTES))) merged.set(name, new Map([...(merged.get(name) ?? []), ...values]));
      }
      const remotes = [...merged.keys()].filter(name => name.startsWith("remote ")).map(name => name.slice("remote ".length));
      const name = wanted ?? merged.get("core")?.get("remote") ?? (remotes.length === 1 ? remotes[0] : undefined);
      if (!name) throw new RemoteSourceError(`${config} names no default remote (core.remote) and has ${remotes.length ? "several" : "no"} remotes. Pass --dvc-remote.`);
      const url = merged.get(`remote ${name}`)?.get("url");
      if (!url) throw new RemoteSourceError(`The DVC remote '${name}' has no url in ${config}.`);
      return { name, url, base: join(dir, ".dvc") };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new RemoteSourceError("No .dvc/config found above the pointer, so its remote is unknown. Run the scan inside the DVC project, or `dvc pull` and scan the data.");
}

/** Object path in the remote for an md5. */
export const dvcObjectPath = (md5: string, v3: boolean): string => `${v3 ? "files/md5/" : ""}${md5.slice(0, 2)}/${md5.slice(2)}`;

type ObjectReader = (objectPath: string) => Promise<Response>;

function remoteReader(remote: DvcRemote, session: DownloadSession, allowNetwork: boolean): ObjectReader {
  const url = remote.url.replace(/\/+$/, "");
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1]?.toLowerCase();
  if (scheme && !allowNetwork && ["s3", "gs", "http", "https"].includes(scheme)) throw new RemoteSourceError(`The data is not in the working copy and the DVC remote '${remote.name}' is ${scheme}://. Add --remote to download it, or run \`dvc pull\` first.`);
  if (scheme === "s3" || scheme === "gs") {
    const [bucket = "", ...rest] = url.slice(`${scheme}://`.length).split("/");
    const prefix = rest.filter(Boolean).join("/");
    const store: BucketStore = scheme === "s3" ? s3Store(bucket, session.env) : gcsStore(bucket, session.env);
    return async objectPath => {
      const target = () => store.objectUrl(prefix ? `${prefix}/${objectPath}` : objectPath);
      let response = await session.request(target(), store.headers(target()), true);
      if (!response.ok && store.retry?.(response)) response = await session.request(target(), store.headers(target()), true);
      return response;
    };
  }
  if (scheme === "http" || scheme === "https") {
    assertSafeHttpRemoteUrl(url);
    return objectPath => session.request(`${url}/${objectPath}`, {}, true);
  }
  if (scheme && scheme !== "file") throw new RemoteSourceError(`DVC remotes of type ${scheme}:// are not supported; supported are s3://, gs://, http(s):// and local folders.`);
  const folder = scheme === "file" ? url.slice("file://".length) : isAbsolute(url) ? url : resolve(remote.base, url);
  return async objectPath => {
    const file = join(folder, ...objectPath.split("/"));
    if (!existsSync(file)) return new Response(null, { status: 404 });
    return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, { headers: { "content-length": String(statSync(file).size) } });
  };
}

async function openObject(read: ObjectReader, out: { md5: string; v3: boolean }, what: string): Promise<Response> {
  const response = await read(dvcObjectPath(out.md5, out.v3));
  if (response.ok) return response;
  await response.body?.cancel().catch(() => undefined);
  throw new RemoteSourceError(`${what} is not in the DVC remote (${response.status}). Was it pushed with \`dvc push\`?`);
}

/**
 * Resolve a DVC pointer for scanning. Data already in the working copy (a pointer with one out) is scanned in place;
 * otherwise every out is fetched from the remote into a temporary folder that the caller must cleanup().
 */
export async function resolveDvcPointer(pointerPath: string, options: DvcOptions = {}): Promise<DvcResolution> {
  const outs = readDvcPointer(pointerPath);
  const pointerDir = dirname(resolve(pointerPath));
  if (outs.length === 1 && existsSync(resolve(pointerDir, outs[0]!.path))) return { kind: "local", path: resolve(pointerDir, outs[0]!.path), outs };
  const remote = findDvcRemote(pointerDir, options.remote);
  const session = new DownloadSession(options);
  try {
    const read = remoteReader(remote, session, options.allowNetwork === true);
    const plan: Array<{ name: string; md5: string; v3: boolean; size?: number }> = [];
    session.plan(outs.filter(out => out.size !== undefined).map(out => ({ size: out.size! })));
    for (const out of outs) {
      if (!out.directory) { if (session.wants(out.path)) { plan.push({ name: out.path, md5: out.md5, v3: out.v3, ...(out.size !== undefined ? { size: out.size } : {}) }); session.plan(plan); } continue; }
      let listing: unknown;
      try { listing = JSON.parse(await session.text(await openObject(read, out, `The listing of ${out.path}`))); } catch (error) { if (error instanceof RemoteSourceError) throw error; throw new RemoteSourceError(`The DVC listing of ${out.path} is not JSON.`); }
      for (const entry of Array.isArray(listing) ? listing : []) {
        const { md5, relpath } = (entry ?? {}) as { md5?: unknown; relpath?: unknown };
        if (typeof md5 !== "string" || !/^[a-f0-9]{32}$/.test(md5) || typeof relpath !== "string" || !safeRelativePath(relpath)) throw new RemoteSourceError(`The DVC listing of ${out.path} has an entry without a plain relative path and an md5 hash.`);
        const name = `${out.path.replace(/\/+$/, "")}/${relpath}`;
        if (session.wants(name)) { plan.push({ name, md5, v3: out.v3 }); session.plan(plan); }
      }
    }
    session.plan(plan);
    for (const item of plan) await session.save(item.name, await openObject(read, item, item.name), item.v3 ? { algorithm: "md5", hex: item.md5 } : undefined);
    return { kind: "download", download: session.result(pointerPath), outs, remote };
  } catch (error) {
    session.cleanup();
    throw error;
  }
}
