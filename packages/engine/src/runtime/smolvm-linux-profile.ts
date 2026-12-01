/**
 * Preflight for the Linux microVM profile (self-hosted KVM hosts).
 *
 * The profile runs one-shot, offline programs in a SmolVM guest through `runSmolvm`. It is requested by the
 * operator (execution profile or `ZERO_SANDBOX_BACKEND=smolvm` in the operator's environment), never by a repository.
 * When it is requested and any check here fails, the caller refuses. Nothing in this file, or in the code that
 * uses it, may run the work on the host instead.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { resolveSmolvmImage } from "./smolvm.js";

export const SMOLVM_LINUX_VERSION = "smolvm 1.14.6";
const DIGEST = /^sha256:[a-f0-9]{64}$/;

/** Operator choices for the Linux profile. All of them come from the operator's environment or settings. */
export interface SmolvmLinuxConfig {
  /** Absolute path of an OCI/Docker image archive that the operator approved. */
  imageArchive?: string | undefined;
  /** `sha256:<64 hex>` of that archive's bytes. Required: an unpinned archive is refused. */
  imageDigest?: string | undefined;
  /** The smolvm executable. Default `smolvm` from PATH. */
  binary?: string | undefined;
}

export interface SmolvmLinuxCheck { name: string; ok: boolean; detail: string; fix?: string }
export interface SmolvmLinuxPreflight { ok: boolean; checks: SmolvmLinuxCheck[] }

/** Everything the preflight reads from the host. Tests inject fakes; nothing here starts a VM. */
export interface SmolvmLinuxProbes {
  platform(): string;
  arch(): string;
  uid(): number | undefined;
  kvm(): Promise<{ present: boolean; usable: boolean; detail: string }>;
  setpriv(): Promise<boolean>;
  smolvmVersion(binary: string): Promise<string>;
  archiveExists(path: string): Promise<boolean>;
  archiveDigest(path: string): Promise<string>;
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5000, killSignal: "SIGKILL", maxBuffer: 4096, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message)); else resolve(stdout);
    });
  });
}

export const hostSmolvmLinuxProbes: SmolvmLinuxProbes = {
  platform: () => process.platform,
  arch: () => process.arch,
  uid: () => process.getuid?.(),
  async kvm() {
    let info;
    try { info = await stat("/dev/kvm"); }
    catch { return { present: false, usable: false, detail: "/dev/kvm does not exist" }; }
    if (!info.isCharacterDevice()) return { present: true, usable: false, detail: "/dev/kvm is not a character device" };
    try { await access("/dev/kvm", constants.R_OK | constants.W_OK); return { present: true, usable: true, detail: "/dev/kvm is present and read-write for this user" }; }
    catch { return { present: true, usable: false, detail: "/dev/kvm exists but this user cannot read and write it" }; }
  },
  setpriv: () => run("setpriv", ["--version"]).then(() => true, () => false),
  smolvmVersion: async (binary) => (await run(binary, ["--version"])).trim(),
  archiveExists: (path) => stat(path).then((info) => info.isFile(), () => false),
  archiveDigest: resolveSmolvmImage,
};

/**
 * Check every precondition and report all failures, not only the first. Never throws and never starts a guest.
 * The archive is hashed here; `runSmolvm` hashes the copy it actually boots again, so a swap after this check is caught.
 */
export async function preflightSmolvmLinux(config: SmolvmLinuxConfig, probes: SmolvmLinuxProbes = hostSmolvmLinuxProbes): Promise<SmolvmLinuxPreflight> {
  const checks: SmolvmLinuxCheck[] = [];
  const add = (name: string, ok: boolean, detail: string, fix?: string) => { checks.push({ name, ok, detail, ...(!ok && fix ? { fix } : {}) }); };
  const attempt = async <T>(work: () => Promise<T>, fallback: T): Promise<T> => { try { return await work(); } catch { return fallback; } };

  const platform = probes.platform();
  const arch = probes.arch();
  add("platform", platform === "linux" && (arch === "x64" || arch === "arm64"), `${platform}/${arch}`,
    "Use a Linux x86_64 or aarch64 host. macOS Apple Silicon uses the workbench instead (0security config doctor workbench setup).");
  const uid = probes.uid();
  add("non-root", uid !== undefined && uid !== 0, uid === 0 ? "running as root" : uid === undefined ? "user id unknown" : `uid ${uid}`,
    "Run 0 as an unprivileged user. The microVM launcher refuses root.");
  const kvm = await attempt(() => probes.kvm(), { present: false, usable: false, detail: "/dev/kvm could not be inspected" });
  add("kvm", kvm.usable, kvm.detail,
    "Use a host with hardware virtualisation and add this user to the kvm group (sudo usermod -aG kvm $USER, then log in again). GitHub-hosted runners are not qualified; use a self-hosted bare-metal or nested-virtualisation host.");
  add("setpriv", await attempt(() => probes.setpriv(), false), "setpriv from util-linux ties the guest to this process", "Install util-linux (it provides setpriv).");

  const binary = config.binary ?? "smolvm";
  let version = "";
  const versionError = await attempt(async () => { version = await probes.smolvmVersion(binary); return ""; }, `${binary} did not run`);
  add("smolvm-binary", !versionError && version === SMOLVM_LINUX_VERSION, versionError || (version === SMOLVM_LINUX_VERSION ? version : `found '${version}', need '${SMOLVM_LINUX_VERSION}'`),
    `Install the pinned runtime (${SMOLVM_LINUX_VERSION}) from the smolvm release and put it on PATH, or set ZERO_SMOLVM_BIN to its absolute path. Other versions are not qualified.`);

  const archive = config.imageArchive;
  const archiveFix = "Set ZERO_SMOLVM_IMAGE to the absolute path of an approved image archive and ZERO_SMOLVM_IMAGE_DIGEST to its sha256:<64 hex> digest.";
  if (!archive || !isAbsolute(archive)) add("image", false, "no approved image archive is configured (an absolute path is required)", archiveFix);
  else if (!config.imageDigest || !DIGEST.test(config.imageDigest)) add("image", false, "no pinned image digest is configured (sha256:<64 hex> is required)", archiveFix);
  else if (!(await attempt(() => probes.archiveExists(archive), false))) add("image", false, `the image archive ${archive} does not exist or is not a regular file`, archiveFix);
  else {
    let actual = "";
    const hashError = await attempt(async () => { actual = await probes.archiveDigest(archive); return ""; }, "the image archive could not be read");
    add("image", !hashError && actual === config.imageDigest, hashError || (actual === config.imageDigest ? `digest ${actual} matches the pinned digest` : `archive digest ${actual} does not match the pinned digest ${config.imageDigest}`),
      "Re-approve the image: compute its digest (sha256sum) after you built or fetched it and update ZERO_SMOLVM_IMAGE_DIGEST. Never accept an archive you did not approve.");
  }
  return { ok: checks.every((check) => check.ok), checks };
}

/** The refusal shown to the operator. Always says that nothing ran on the host. */
export function smolvmLinuxRefusal(result: SmolvmLinuxPreflight): string {
  const failed = result.checks.filter((check) => !check.ok);
  const lines = failed.map((check) => `- ${check.name}: ${check.detail}.${check.fix ? ` ${check.fix}` : ""}`);
  return `The Linux microVM profile is requested but this host does not meet it:\n${lines.join("\n")}\nNothing was run on the host: the profile fails closed. Fix the items above, or select the local profile explicitly.`;
}

export class SmolvmLinuxUnavailableError extends Error {
  constructor(readonly preflight: SmolvmLinuxPreflight) { super(smolvmLinuxRefusal(preflight)); this.name = "SmolvmLinuxUnavailableError"; }
}

/** Throws SmolvmLinuxUnavailableError unless every check passes. */
export async function assertSmolvmLinuxReady(config: SmolvmLinuxConfig, probes?: SmolvmLinuxProbes): Promise<SmolvmLinuxPreflight> {
  const result = await preflightSmolvmLinux(config, probes);
  if (!result.ok) throw new SmolvmLinuxUnavailableError(result);
  return result;
}

/** The operator's choices, read from the process environment only. A repository cannot set these. */
export function smolvmLinuxConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SmolvmLinuxConfig {
  const text = (name: string): string | undefined => env[name]?.trim() || undefined;
  return { imageArchive: text("ZERO_SMOLVM_IMAGE"), imageDigest: text("ZERO_SMOLVM_IMAGE_DIGEST"), binary: text("ZERO_SMOLVM_BIN") };
}
