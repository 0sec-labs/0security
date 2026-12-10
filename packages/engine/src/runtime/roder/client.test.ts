import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RoderClient, buildRoderChildEnv, RoderProcessExitError, type RoderInferRequest } from "./client.js";

const tempDirs: string[] = [];

function makeFakeServeBinary(bodyJs: string): string {
  const dir = mkdtempSync(join(tmpdir(), "roder-client-test-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "fake-roder.mjs");
  writeFileSync(scriptPath, `#!${process.execPath}\n${bodyJs}\n`, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function makeInferReq(id: string, text = "hello"): Omit<RoderInferRequest, "type"> {
  return {
    id,
    wire: "faux",
    provider: "faux",
    model: "faux-1",
    base_url: "",
    api_key: "",
    system: "",
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    tools: [],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("RoderClient resilience and framing regression tests", () => {
  it("handles child.stdin EPIPE on large payloads / concurrent cancel without crashing Node", async () => {
    const bin = makeFakeServeBinary(`process.stdin.destroy(); process.exit(1);`);
    const client = new RoderClient(bin);
    const largePayload = "x".repeat(256 * 1024);
    try {
      const p = client.infer(makeInferReq("req-epipe", largePayload));
      client.cancel("req-epipe");
      await expect(p).rejects.toBeInstanceOf(RoderProcessExitError);
      expect(client.pendingCount).toBe(0);
    } finally {
      await client.shutdown();
    }
  });

  it("settles infer() after abort grace period and clears pending when child hangs and ignores cancel", async () => {
    const bin = makeFakeServeBinary(`process.stdin.resume(); setInterval(() => {}, 10_000);`);
    const client = new RoderClient(bin, { abortGraceMs: 60 });
    try {
      const ac = new AbortController();
      const p = client.infer(makeInferReq("req-hang"), { signal: ac.signal });
      setTimeout(() => ac.abort(), 20);
      const result = await p;
      expect(result).toMatchObject({
        id: "req-hang",
        type: "error",
        kind: "cancelled",
        cancelled: true,
        timed_out: false,
      });
      expect(client.pendingCount).toBe(0);
    } finally {
      await client.shutdown();
    }
  });

  it("routes empty-id protocol_error events to the sole pending request instead of hanging", async () => {
    const bin = makeFakeServeBinary(`
      process.stdin.once("data", () => {
        process.stdout.write(JSON.stringify({
          id: "",
          type: "error",
          kind: "protocol_error",
          message: "invalid NDJSON request: bad field",
          retryable: false,
          cancelled: false,
          timed_out: false,
        }) + "\\n");
      });
    `);
    const client = new RoderClient(bin);
    try {
      const ev = await client.infer(makeInferReq("req-proto"));
      expect(ev).toMatchObject({
        id: "req-proto",
        type: "error",
        kind: "protocol_error",
        message: "invalid NDJSON request: bad field",
      });
      expect(client.pendingCount).toBe(0);
    } finally {
      await client.shutdown();
    }
  });

  it("rejects empty and duplicate IDs while preserving the original pending request", async () => {
    const bin = makeFakeServeBinary(`
      process.stdin.once("data", () => {
        process.stdout.write(JSON.stringify({ id: "first", type: "done" }) + "\\n");
      });
    `);
    const client = new RoderClient(bin);
    try {
      await expect(client.infer(makeInferReq(""))).rejects.toThrow(/request ID/);
      const first = client.infer(makeInferReq("first"));
      await expect(client.infer(makeInferReq("first"))).rejects.toThrow(/request ID/);
      expect(await first).toMatchObject({ type: "done", id: "first" });
      expect(client.pendingCount).toBe(0);
    } finally {
      await client.shutdown();
    }
  });

  it("waits for a child that ignores EOF and SIGTERM to exit on concurrent shutdown", async () => {
    const bin = makeFakeServeBinary(`
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 10_000);
      process.stdin.once("data", (chunk) => {
        const { id } = JSON.parse(chunk);
        console.log(JSON.stringify({ id, type: "info_result", info: { pid: process.pid } }));
      });
    `);
    const client = new RoderClient(bin);
    const { pid } = await client.info({ timeoutMs: 2000 });
    try {
      await Promise.all([client.shutdown(), client.shutdown()]);
      expect(() => process.kill(Number(pid), 0)).toThrow(/ESRCH/);
    } finally {
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {
        /* already exited */
      }
    }
  });

  it("supports timeoutMs and AbortSignal on info() and listModels()", async () => {
    const bin = makeFakeServeBinary(`process.stdin.resume(); setInterval(() => {}, 10_000);`);
    const client = new RoderClient(bin);
    try {
      await expect(client.info({ timeoutMs: 40 })).rejects.toThrow(/timed out/);
      expect(client.pendingCount).toBe(0);

      const ac = new AbortController();
      const p = client.listModels("anthropic", { signal: ac.signal });
      setTimeout(() => ac.abort(), 20);
      await expect(p).rejects.toThrow(/aborted/);
      expect(client.pendingCount).toBe(0);
    } finally {
      await client.shutdown();
    }
  });

  it("drains stderr diagnostics and trailing stdout on close before failing pending requests", async () => {
    const crashBin = makeFakeServeBinary(`
      process.stdin.once("data", () => {
        process.stderr.write("fatal panic: missing tls root store\\n");
        process.exit(42);
      });
    `);
    const crashClient = new RoderClient(crashBin);
    try {
      await expect(crashClient.infer(makeInferReq("req-crash"))).rejects.toThrow(
        /fatal panic: missing tls root store/,
      );
      expect(crashClient.pendingCount).toBe(0);
    } finally {
      await crashClient.shutdown();
    }

    const trailingBin = makeFakeServeBinary(`
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\\n");
        if (nl !== -1) {
          const req = JSON.parse(buf.slice(0, nl));
          process.stdout.write(JSON.stringify({
            id: req.id,
            type: "done",
            content: [{ type: "text", text: "final line" }],
            stop_reason: "end_turn",
            duration_ms: 1,
          }));
          process.exit(0);
        }
      });
    `);
    const trailingClient = new RoderClient(trailingBin);
    try {
      const ev = await trailingClient.infer(makeInferReq("req-trailing"));
      expect(ev.type).toBe("done");
      if (ev.type === "done") {
        expect(ev.content).toEqual([{ type: "text", text: "final line" }]);
      }
      expect(trailingClient.pendingCount).toBe(0);
    } finally {
      await trailingClient.shutdown();
    }
  });

  it("accepts an exact-limit frame with a UTF-8 character split across writes", async () => {
    const event = {
      id: "utf8",
      type: "done",
      content: [{ type: "text", text: "€" }],
      stop_reason: "end_turn",
      duration_ms: 1,
    };
    const frame = JSON.stringify(event);
    const bin = makeFakeServeBinary(`
      process.stdin.once("data", () => {
        const frame = Buffer.from(${JSON.stringify(frame)});
        const split = frame.indexOf(0xe2) + 1;
        process.stdout.write(frame.subarray(0, split));
        setTimeout(() => {
          process.stdout.write(frame.subarray(split));
          process.stdout.write("\\n");
        }, 10);
      });
    `);
    const client = new RoderClient(bin, { maxStdoutBufferBytes: Buffer.byteLength(frame) });
    try {
      await expect(client.infer(makeInferReq("utf8"))).resolves.toEqual(event);
    } finally {
      await client.shutdown();
    }
  });

  it("caps stdoutBuffer and kills a child flooding unterminated stdout", async () => {
    const bin = makeFakeServeBinary(`
      process.stdin.once("data", () => {
        process.stdout.write("€".repeat(342));
      });
      setInterval(() => {}, 10_000);
    `);
    const client = new RoderClient(bin, { maxStdoutBufferBytes: 1024 });
    try {
      await expect(client.infer(makeInferReq("req-overflow"))).rejects.toThrow(
        /stdout buffer exceeded 1024 bytes/,
      );
      expect(client.pendingCount).toBe(0);
    } finally {
      await client.shutdown();
    }
  });

  it("does not leak unrelated process.env secrets to the child (explicit allowlist)", async () => {
    const bin = makeFakeServeBinary(`
      process.stdin.once("data", (chunk) => {
        const { id } = JSON.parse(chunk);
        console.log(JSON.stringify({ id, type: "info_result", info: { keys: Object.keys(process.env) } }));
      });
    `);
    process.env["RODER_TEST_UNRELATED_SECRET"] = "s3cret";
    process.env["ANTHROPIC_API_KEY"] = "sk-test";
    const client = new RoderClient(bin);
    try {
      const { keys } = (await client.info({ timeoutMs: 5000 })) as { keys: string[] };
      expect(keys).not.toContain("RODER_TEST_UNRELATED_SECRET");
      expect(keys).not.toContain("ANTHROPIC_API_KEY");
      expect(keys).toContain("PATH");
    } finally {
      delete process.env["RODER_TEST_UNRELATED_SECRET"];
      delete process.env["ANTHROPIC_API_KEY"];
      await client.shutdown();
    }
  });

  it("buildRoderChildEnv keeps locale and proxy variables only", () => {
    expect(
      buildRoderChildEnv({ PATH: "/bin", LC_ALL: "C", HTTPS_PROXY: "http://p", AWS_SECRET_ACCESS_KEY: "x" }),
    ).toEqual({ PATH: "/bin", LC_ALL: "C", HTTPS_PROXY: "http://p" });
  });
});
