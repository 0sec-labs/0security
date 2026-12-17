/**
 * The boxd adapter against the real boxd API. No fake SDK.
 *
 * Gated: skipped unless `ZERO_LIVE_BOXD=1` and `BOXD_API_KEY` are set, and `@boxd-sh/sdk` is installed where the
 * engine can import it. It never needs a model. Each test creates its own machine and deletes it through the adapter.
 * `BOXD_ORG` and `BOXD_REGION` are honoured; `ZERO_LIVE_BOXD_PREFIX` sets the machine name prefix, and
 * `ZERO_LIVE_BOXD_SNAPSHOT` names a snapshot for the snapshot test (skipped without it). Run it alone:
 *
 *   ZERO_LIVE_BOXD=1 BOXD_API_KEY=... pnpm --filter @0/engine exec vitest run src/hosted-sandbox/boxd.live.test.ts
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createBoxdProvider } from "./boxd.js";
import { runInHostedSandbox } from "./session.js";

const live = process.env.ZERO_LIVE_BOXD === "1" && !!process.env.BOXD_API_KEY;
// Not a dependency of 0: a variable keeps the type checker from resolving it.
const SDK_MODULE = "@boxd-sh/sdk";
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function provider(snapshot?: string) {
  return createBoxdProvider({
    ...(snapshot ? { snapshot } : {}),
    apiKey: process.env.BOXD_API_KEY!,
    ...(process.env.BOXD_ORG ? { org: process.env.BOXD_ORG } : {}),
    ...(process.env.BOXD_REGION ? { region: process.env.BOXD_REGION } : {}),
    ...(process.env.ZERO_LIVE_BOXD_PREFIX ? { namePrefix: process.env.ZERO_LIVE_BOXD_PREFIX } : {}),
  });
}

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "0-boxd-live-"));
  dirs.push(dir);
  writeFileSync(join(dir, "app.sh"), "echo \"app ran in $(pwd)\"\n");
  writeFileSync(join(dir, ".env"), "SECRET=must-not-leave\n");
  return dir;
}

describe.skipIf(!live)("boxd hosted sandbox (live)", () => {
  it("uploads the workspace, runs the command with its exit code and separate streams, and deletes the machine", async () => {
    const result = await runInHostedSandbox({
      provider: provider(), workspace: workspace(), lifetimeMs: 300_000,
      command: "bash app.sh; ls -a; echo to-stderr >&2; test ! -e .env && echo no-env-file; exit 7",
    });
    expect(result.exitCode).toBe(7);
    expect(result.stdout).toContain("app ran in /home/boxd/workspace");
    expect(result.stdout).toContain("no-env-file");
    expect(result.stderr).toBe("to-stderr\n");
    expect(result.destroyed).toBe(true);
  }, 180_000);

  it("reaches nothing on the internet, DNS included", async () => {
    const result = await runInHostedSandbox({
      provider: provider(), workspace: workspace(), lifetimeMs: 300_000,
      command: "getent hosts example.com && echo dns-open; curl -sS -m 5 -o /dev/null https://1.1.1.1 && echo ip-open; echo checked",
    });
    expect(result.stdout).toBe("checked\n");
    expect(result.destroyed).toBe(true);
  }, 180_000);

  it("ends a command at its timeout and keeps output bounded", async () => {
    const timed = await runInHostedSandbox({ provider: provider(), workspace: workspace(), lifetimeMs: 300_000, command: "echo start; sleep 120", commandTimeoutMs: 3_000 });
    expect(timed).toMatchObject({ timedOut: true, exitCode: 124, destroyed: true, stdout: "start\n" });
    const flood = await runInHostedSandbox({ provider: provider(), workspace: workspace(), lifetimeMs: 300_000, command: "head -c 20000000 /dev/zero | tr '\\0' a; exit 3" });
    expect(flood).toMatchObject({ exitCode: 3, outputTruncated: true, destroyed: true });
    expect(flood.stdout.length).toBe(1024 * 1024);
  }, 240_000);

  it("creates the machine isolated, with egress none and a delete timer at the lifetime cap, and deletes it on destroy", async () => {
    const sdk = await import(/* @vite-ignore */ SDK_MODULE) as unknown as { Boxd: new (o: { apiKey: string; region?: string }) => { machines: { get(id: string): Promise<{ networking?: { isolated?: boolean }; spec?: { egress?: string[]; labels?: Record<string, string> }; deleteAt?: Date | string | null }> } } };
    const boxd = new sdk.Boxd({ apiKey: process.env.BOXD_API_KEY!, ...(process.env.BOXD_REGION ? { region: process.env.BOXD_REGION } : {}) });
    const before = Date.now();
    const sandbox = await provider().create({ lifetimeMs: 300_000 });
    let machine;
    try { machine = await boxd.machines.get(sandbox.id); } finally { await sandbox.destroy(); }
    expect(machine.networking?.isolated).toBe(true);
    expect(machine.spec?.egress).toEqual(["none"]);
    expect(machine.spec?.labels?.["created-by"]).toBe("0security-hosted-sandbox");
    const deleteAt = new Date(machine.deleteAt ?? 0).getTime();
    expect(deleteAt).toBeGreaterThanOrEqual(before + 290_000);
    expect(deleteAt).toBeLessThanOrEqual(Date.now() + 310_000);
    await expect(boxd.machines.get(sandbox.id)).rejects.toMatchObject({ name: "NotFoundError" });
  }, 180_000);

  it("round-trips a 5 MiB file byte for byte and refuses one over the read cap", async () => {
    const sandbox = await provider().create({ lifetimeMs: 300_000 });
    try {
      const data = Buffer.alloc(5 * 1024 * 1024);
      for (let i = 0; i < data.length; i++) data[i] = (i * 7919) & 0xff;
      await sandbox.writeFile("data/blob.bin", data);
      const back = await sandbox.readFile("data/blob.bin", data.length);
      expect(createHash("sha256").update(back!).digest("hex")).toBe(createHash("sha256").update(data).digest("hex"));
      await expect(sandbox.readFile("data/blob.bin", 1024)).rejects.toThrow(/read cap/);
      expect(await sandbox.readFile("data/missing.bin", 10)).toBeUndefined();
      const sum = await sandbox.exec({ command: "sha256sum data/blob.bin | cut -c1-64", timeoutMs: 30_000 });
      expect(sum.stdout.trim()).toBe(createHash("sha256").update(data).digest("hex"));
    } finally {
      await sandbox.destroy();
    }
  }, 180_000);

  it.skipIf(!process.env.ZERO_LIVE_BOXD_SNAPSHOT)("starts from a snapshot and still reaches nothing on the internet", async () => {
    const result = await runInHostedSandbox({
      provider: provider(process.env.ZERO_LIVE_BOXD_SNAPSHOT), workspace: workspace(), lifetimeMs: 300_000,
      command: "test -f app.sh && echo uploaded; getent hosts example.com && echo dns-open; echo checked",
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: "uploaded\nchecked\n", destroyed: true });
  }, 180_000);
});
