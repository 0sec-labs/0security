/**
 * Signed framework packs (paid): extra framework presets, such as the FINMA, DORA and Swiss FADP control lists, that 0security
 * signs and the operator names in ZERO_FRAMEWORK_PACKS (file paths separated like PATH). They are loaded once per process, before
 * any red-team command runs, so `--framework <pack id>` works everywhere the built-in ids do. A pack is data only: control lists
 * that map onto the open catalog. Without the framework-packs entitlement, or when a file does not verify, the command still runs
 * with the built-in presets and a message on stderr says why the pack was skipped.
 */
import { delimiter } from "node:path";
import { listFrameworks, registerFrameworks, type Framework } from "@0/engine";
import { FrameworkPackError, frameworkPacksRefusal, readFrameworkPack, type FrameworkPack } from "../enterprise-bridge.js";

export const FRAMEWORK_PACKS_ENV = "ZERO_FRAMEWORK_PACKS";

export interface PackGate {
  refusal(): string | null;
  read(path: string, reservedIds: readonly string[]): FrameworkPack;
}

export interface PackLoadDeps {
  env: NodeJS.ProcessEnv;
  err(text: string): void;
  gate: PackGate;
  register(frameworks: readonly Framework[]): void;
}

const defaults: PackLoadDeps = {
  env: process.env,
  err: text => { process.stderr.write(`${text}\n`); },
  gate: { refusal: frameworkPacksRefusal, read: readFrameworkPack },
  register: registerFrameworks,
};

/** Paths already loaded in this process, so a second command in the same process (tests, the console) does not add them twice. */
const loaded = new Set<string>();

/** Files named in ZERO_FRAMEWORK_PACKS, in order, without blanks or repeats. */
export function packPaths(env: NodeJS.ProcessEnv): string[] {
  return [...new Set((env[FRAMEWORK_PACKS_ENV] ?? "").split(delimiter).map(path => path.trim()).filter(Boolean))];
}

/**
 * Loads and registers the packs named in the environment. Returns the pack frameworks added. Never throws for a bad or unlicensed
 * pack: it reports and skips, because an unrelated red-team command must not fail on it.
 */
export function loadFrameworkPacks(deps: PackLoadDeps = defaults): Framework[] {
  const paths = packPaths(deps.env).filter(path => !loaded.has(path));
  if (!paths.length) return [];
  const refusal = deps.gate.refusal();
  if (refusal) {
    deps.err(`${FRAMEWORK_PACKS_ENV} is set, but the packs were not loaded: ${refusal} The built-in framework presets still work.`);
    return [];
  }
  const added: Framework[] = [];
  const reserved = new Set<string>(listFrameworks().map(framework => framework.id));
  for (const path of paths) {
    try {
      const pack = deps.gate.read(path, [...reserved]);
      // The reader refuses ids in `reserved` (built-ins and packs loaded before this one), so nothing here shadows another id.
      const frameworks = pack.frameworks as Framework[];
      deps.register(frameworks);
      for (const framework of frameworks) reserved.add(framework.id);
      added.push(...frameworks);
      loaded.add(path);
    } catch (error) {
      const reason = error instanceof FrameworkPackError || error instanceof Error ? error.message : String(error);
      deps.err(`Skipped the framework pack ${path}: ${reason}`);
    }
  }
  return added;
}

/** Tests only: forget which paths were loaded. */
export function resetLoadedPacks(): void { loaded.clear(); }
