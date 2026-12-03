import { readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { settings } from "../config/settings.js";

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

export interface UploadInfo {
  name: string;
  bytes: number;
}

function locate(name: string): string {
  const root = resolve(settings.uploadRoot);
  const target = resolve(root, name);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error("upload name escapes the upload root");
  }
  return target;
}

export function describeUpload(name: string): UploadInfo {
  const stat = statSync(locate(name));
  return { name, bytes: stat.size };
}

export function readUpload(name: string): string {
  const target = locate(name);
  if (statSync(target).size > MAX_UPLOAD_BYTES) {
    throw new Error("upload is too large to read inline");
  }
  return readFileSync(target, "utf8");
}
