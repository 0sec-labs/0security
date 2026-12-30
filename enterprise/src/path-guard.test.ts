// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// Regression tests for the repository-path guard on key and ledger paths. A temp directory with a .git
// entry and enterprise/tools/issue-license.mjs stands in for another working copy; nothing here is a real key.
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ToolError, assertOutsideRepo, openGuarded, readPrivateKey, resolveThroughLinks } from "../tools/license-lib.mjs";
import { appendLedger, readLedger } from "../tools/trial-lib.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tool = fileURLToPath(new URL("../tools/issue-license.mjs", import.meta.url));
const entry = { kind: "trial", id: "lic_x", rid: "lic_x", org: "Org", issuedAt: "2027-01-15T12:00:00Z", expires: "2027-02-14T12:00:00Z" };

let base: string;
let wc: string; // a stand-in working copy
let out: string; // a directory outside any working copy
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "0ent-guard-")));
  wc = join(base, "wc");
  out = join(base, "out");
  mkdirSync(join(wc, ".git"), { recursive: true });
  mkdirSync(join(wc, "enterprise", "tools"), { recursive: true });
  mkdirSync(join(wc, "sub", "deep"), { recursive: true });
  writeFileSync(join(wc, "enterprise", "tools", "issue-license.mjs"), "");
  mkdirSync(out);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const refused = (p: string) => expect(() => assertOutsideRepo(p, "the trial ledger"), p).toThrow(ToolError);

describe("assertOutsideRepo", () => {
  it("accepts an ordinary path outside every working copy, existing or not", () => {
    expect(() => assertOutsideRepo(join(out, "ledger.jsonl"), "x")).not.toThrow();
    expect(() => assertOutsideRepo(join(out, "not", "yet", "ledger.jsonl"), "x")).not.toThrow();
  });

  it("refuses a path inside a working copy, even when it and its parents do not exist yet (d)", () => {
    refused(join(wc, "ledger.jsonl"));
    refused(join(wc, "new", "dirs", "ledger.jsonl"));
    refused(join(repoRoot, "enterprise", "tools", "never-there.jsonl"));
  });

  it("refuses a dangling symlink whose target is inside a working copy (a)", () => {
    const link = join(out, "dangling");
    symlinkSync(join(wc, "sub", "missing.jsonl"), link);
    refused(link);
    const toRepo = join(out, "dangling-repo");
    symlinkSync(join(repoRoot, "enterprise", "missing.jsonl"), toRepo);
    refused(toRepo);
  });

  it("refuses a symlink chain (b)", () => {
    symlinkSync(join(wc, "sub", "chain-end.jsonl"), join(out, "c3"));
    symlinkSync(join(out, "c3"), join(out, "c2"));
    symlinkSync(join(out, "c2"), join(out, "c1"));
    refused(join(out, "c1"));
  });

  it("refuses any symlink as the final component, even one pointing outside", () => {
    writeFileSync(join(out, "real.jsonl"), "");
    symlinkSync(join(out, "real.jsonl"), join(out, "fine-link"));
    expect(() => assertOutsideRepo(join(out, "fine-link"), "the trial ledger")).toThrow(/symbolic link/);
  });

  it("refuses a symlinked parent directory, existing or dangling (c)", () => {
    symlinkSync(join(wc, "sub"), join(out, "linkdir"));
    refused(join(out, "linkdir", "ledger.jsonl"));
    symlinkSync(join(wc, "sub", "nope"), join(out, "danglingdir"));
    refused(join(out, "danglingdir", "ledger.jsonl"));
    refused(join(out, "linkdir", "a", "b", "ledger.jsonl"));
  });

  it("refuses .. tricks, including .. after a link (e)", () => {
    refused(join(out, "..", "wc", "ledger.jsonl"));
    refused(`${out}/x/../../wc/ledger.jsonl`);
    symlinkSync(join(wc, "sub", "deep"), join(out, "lnk"));
    refused(`${out}/lnk/../ledger.jsonl`); // resolves to wc/sub/ledger.jsonl
    expect(resolveThroughLinks(`${out}/lnk/../ledger.jsonl`)).toBe(join(wc, "sub", "ledger.jsonl"));
  });

  it("refuses a different spelling of the same directory (case on a case-insensitive disk)", () => {
    const flipped = join(base, "WC", "ledger.jsonl");
    if (!existsSync(join(base, "WC"))) return; // case-sensitive disk: WC is another directory
    refused(flipped);
  });

  it("refuses a key path inside a working copy and a linked key path", () => {
    const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    writeFileSync(join(wc, "k.pem"), pem, { mode: 0o600 });
    expect(() => readPrivateKey(join(wc, "k.pem"))).toThrow(/outside the repository/);
    writeFileSync(join(out, "k.pem"), pem, { mode: 0o600 });
    symlinkSync(join(out, "k.pem"), join(out, "k-link.pem"));
    expect(() => readPrivateKey(join(out, "k-link.pem"))).toThrow(/symbolic link/);
    expect(readPrivateKey(join(out, "k.pem")).asymmetricKeyType).toBe("ed25519");
  });
});

describe("Windows path spellings", () => {
  it.each(["C:foo", "C:\\foo", "c:/foo", "\\\\server\\share\\ledger", "foo\\bar"])("refuses %s on every platform", (p) => {
    expect(() => assertOutsideRepo(p, "the trial ledger")).toThrow(/absolute POSIX path/);
    expect(() => readPrivateKey(p)).toThrow(/absolute POSIX path/);
  });

  it("refuses them through the CLI too", () => {
    const r = spawnSync(process.execPath, [tool, "--key", "C:foo", "--trial", "--org", "X"], { encoding: "utf8", timeout: 15_000 });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("absolute POSIX path");
  });
});

describe("opening for write", () => {
  it("aborts when the opened file is not the one the path names", () => {
    const f = join(out, "swap-target.jsonl");
    const fd = openGuarded(f, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600, "the trial ledger");
    closeSync(fd);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    // A path that names a directory is not a regular file.
    expect(() => openGuarded(out, constants.O_RDONLY, 0o600, "the trial ledger")).toThrow();
  });
});

describe("ledger open and append", () => {
  it("creates the ledger with mode 0600 and appends", () => {
    const f = join(out, "fresh.jsonl");
    appendLedger(f, entry);
    appendLedger(f, { ...entry, id: "lic_y" });
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(readLedger(f).map((e: { id: string }) => e.id)).toEqual(["lic_x", "lic_y"]);
  });

  it("does not write through a symlink, so a swap after the first check cannot redirect it", () => {
    const victim = join(wc, "sub", "victim.jsonl");
    const link = join(out, "swapped.jsonl");
    symlinkSync(victim, link);
    expect(() => appendLedger(link, entry)).toThrow();
    expect(existsSync(victim)).toBe(false);
    const harmless = join(out, "harmless.jsonl");
    writeFileSync(harmless, "");
    const link2 = join(out, "swapped2.jsonl");
    symlinkSync(harmless, link2);
    expect(() => appendLedger(link2, entry)).toThrow();
    expect(readFileSync(harmless, "utf8")).toBe("");
    expect(() => readLedger(link2)).toThrow();
  });
});

describe("issue-license --trial with a linked ledger", () => {
  it("exits 2 and creates nothing in the working copy", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const key = join(out, "cli.pem");
    writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
    const link = join(out, "cli-ledger.jsonl");
    const target = join(wc, "sub", "cli-target.jsonl");
    symlinkSync(target, link);
    const r = spawnSync(process.execPath, [tool, "--key", key, "--kid", "t1", "--trial", "--tenant", "org_x", "--org", "X", "--ledger", link], { encoding: "utf8", timeout: 15_000 });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(existsSync(target)).toBe(false);
  });

  it("uses the very path it checked, so a .. after a link cannot make the checked and used paths differ", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const key = join(out, "cli2.pem");
    writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
    symlinkSync(join(wc, "sub", "deep"), join(out, "lnk2"));
    const r = spawnSync(process.execPath, [tool, "--key", key, "--kid", "t1", "--trial", "--tenant", "org_x", "--org", "X", "--ledger", `${out}/lnk2/../cli2-ledger.jsonl`], { encoding: "utf8", timeout: 15_000 });
    expect(r.status).toBe(2);
    expect(existsSync(join(wc, "sub", "cli2-ledger.jsonl"))).toBe(false);
    expect(existsSync(join(out, "cli2-ledger.jsonl"))).toBe(false);
  });
});
