import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { debugLogEnabled, listDebugLogs, openDebugLog, pruneDebugLogs, redactLogText, secretEnvValues } from "./index.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "0-debug-log-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("redactLogText", () => {
  it("removes provider keys, tokens and secret env values", () => {
    const line = [
      "provider error: Incorrect API key provided: sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
      "Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "custom value my-very-private-target-token",
    ].join("\n");
    const out = redactLogText(line, ["my-very-private-target-token"]);
    expect(out).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz0123456789");
    expect(out).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(out).not.toContain("my-very-private-target-token");
    expect(out).toContain("provider error");
  });

  it("removes secrets from URL query strings, the identity header and AWS secret keys, and keeps hashes", () => {
    const aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    for (const name of ["token", "api-key", "api_key", "apikey", "key", "sig", "signature", "access_token", "code"]) {
      const out = redactLogText(`GET https://host/path?a=1&${name}=s3cr3tValue%2F9&b=2#frag`);
      expect(out).not.toContain("s3cr3tValue");
      expect(out).toContain("a=1&");
      expect(out).toContain("&b=2#frag");
    }
    expect(redactLogText("GET https://host/path?page=2&sort=name")).toBe("GET https://host/path?page=2&sort=name");
    for (const line of ["X-IDENTITY-HEADER: 0123456789abcdef0123", "x-identity-header=0123456789abcdef0123", '{"headers":{"X-IDENTITY-HEADER":"0123456789abcdef0123"}}']) {
      expect(redactLogText(line)).not.toContain("0123456789abcdef0123");
    }
    expect(redactLogText(`aws secret access key ${aws} was rejected`)).not.toContain(aws);
    expect(redactLogText(`AWS credentials: AKIAIOSFODNN7EXAMPLE ${aws}`)).not.toContain(aws);
    const hashes = "commit 0123456789abcdef0123456789abcdef01234567 sha256 n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg= aws";
    expect(redactLogText(hashes)).toBe(hashes);
  });

  it("strips terminal escapes", () => {
    expect(redactLogText("\u001b[31mred\u001b[0m")).toBe("red");
  });
});

describe("secretEnvValues", () => {
  it("picks secret-named variables with real values only", () => {
    expect(secretEnvValues({ OPENAI_API_KEY: "sk-test-12345678", TARGET_TOKEN: "short", PATH: "/usr/bin:/bin", MY_PASSWORD: "hunter2hunter2" }))
      .toEqual(["sk-test-12345678", "hunter2hunter2"]);
  });
});

describe("openDebugLog", () => {
  it("writes redacted, timestamped lines to a private file", () => {
    const log = openDebugLog({ command: "redteam", dir, env: { ANTHROPIC_API_KEY: "anthropic-secret-value-123" }, pid: 42 })!;
    log.write("info", "starting run");
    log.write("error", "request failed with key anthropic-secret-value-123");
    log.close();
    const text = readFileSync(log.path, "utf8");
    expect(log.path).toMatch(/-redteam-42\.log$/);
    expect(text).toMatch(/^\d{4}-\d\d-\d\dT[^ ]+ INFO  starting run$/m);
    expect(text).toContain("ERROR request failed with key");
    expect(text).not.toContain("anthropic-secret-value-123");
    if (process.platform !== "win32") expect(statSync(log.path).mode & 0o777).toBe(0o600);
  });

  it("rolls a file that grows past the size cap", () => {
    const log = openDebugLog({ command: "eval", dir, env: {}, maxBytes: 1024 })!;
    for (let i = 0; i < 40; i++) log.write("debug", `line ${i} ${"x".repeat(60)}`);
    log.close();
    expect(readdirSync(dir).some((name) => name.endsWith(".log.1"))).toBe(true);
    expect(statSync(log.path).size).toBeLessThanOrEqual(1024);
    expect(readFileSync(log.path, "utf8")).toContain("line 39");
  });

  it("keeps only the newest logs", () => {
    let t = Date.parse("2026-01-01T00:00:00Z");
    for (let i = 0; i < 5; i++) {
      const stamp = new Date(t += 60_000);
      openDebugLog({ command: "eval", dir, env: {}, maxFiles: 3, now: () => stamp, pid: 1 })!.close();
    }
    const names = listDebugLogs(dir).map((file) => file.name);
    expect(names).toHaveLength(3);
    expect(names[0]).toContain("2026-01-01T00-05-00-000Z");
  });

  it("prunes a roll together with its base and ignores unrelated files", () => {
    writeFileSync(join(dir, "2026-01-01T00-00-00-000Z-eval-1.log"), "a");
    writeFileSync(join(dir, "2026-01-01T00-00-00-000Z-eval-1.log.1"), "b");
    writeFileSync(join(dir, "notes.txt"), "keep");
    pruneDebugLogs(dir, 0);
    expect(readdirSync(dir)).toEqual(["notes.txt"]);
  });

  it("is off with ZERO_DEBUG_LOG=off", () => {
    expect(debugLogEnabled({ ZERO_DEBUG_LOG: "off" })).toBe(false);
    expect(debugLogEnabled({})).toBe(true);
    expect(openDebugLog({ command: "eval", dir, env: { ZERO_DEBUG_LOG: "0" } })).toBeUndefined();
  });
});
