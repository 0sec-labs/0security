import { describe, expect, it, vi } from "vitest";
import { getEventListeners } from "node:events";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { McpHost, parseMcpConfig } from "./mcp-host.js";
import { ToolExecutor } from "./tools.js";
import type { ToolContext } from "./types.js";

/** Spin up an in-memory MCP server exposing an `echo` tool, linked to the host. */
async function connectEchoServer(host: McpHost, id = "testsrv"): Promise<McpServer> {
  const server = new McpServer({ name: "test", version: "1.0.0" }, { capabilities: {} });
  server.registerTool(
    "echo",
    { description: "Echo a message back", inputSchema: { msg: z.string() } },
    async ({ msg }) => ({ content: [{ type: "text" as const, text: `echo: ${msg}` }] }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await host.register(id, clientTransport);
  return server;
}

describe("McpHost (in-memory e2e)", () => {
  it("resolves only discovered tools conservatively and accepts trusted per-tool classification", async () => {
    const host = new McpHost(); const server = await connectEchoServer(host);
    expect(host.toolGateFlags("mcp__testsrv__echo")).toEqual({ networkCapable: true, readOnly: false });
    expect(host.toolGateFlags("mcp__testsrv__unknown")).toBeUndefined();
    expect(() => host.setToolGateFlags("mcp__testsrv__unknown", { networkCapable: false, readOnly: true })).toThrow(/unregistered/);
    host.setToolGateFlags("mcp__testsrv__echo", { networkCapable: false, readOnly: true });
    expect(host.toolGateFlags("mcp__testsrv__echo")?.readOnly).toBe(true);
    await host.closeAll(); await server.close(); expect(host.toolGateFlags("mcp__testsrv__echo")).toBeUndefined();
  });
  it("connects, discovers a namespaced tool, and invokes it round-trip", async () => {
    const host = new McpHost();
    const server = await connectEchoServer(host);

    expect(host.serverIds()).toEqual(["testsrv"]);
    expect(host.registeredTools().map((d) => d.name)).toContain("mcp__testsrv__echo");
    // The discovered def carries the untrusted-external marker from the adapter.
    const def = host.registeredTools().find((d) => d.name === "mcp__testsrv__echo")!;
    expect(def.description).toContain("untrusted");

    const res = await host.callTool("mcp__testsrv__echo", { msg: "hi" });
    expect(res.success).toBe(true);
    expect((res.output as { text: string }).text).toBe("echo: hi");

    await host.closeAll();
    await server.close();
    expect(host.serverIds()).toEqual([]);
  });

  it("rejects a duplicate server id", async () => {
    const host = new McpHost();
    const server = await connectEchoServer(host, "dup");
    const [c] = InMemoryTransport.createLinkedPair();
    await expect(host.register("dup", c)).rejects.toThrow(/already connected/);
    await host.closeAll();
    await server.close();
  });

  it("rejects an unsafe server id", async () => {
    const host = new McpHost();
    const [c] = InMemoryTransport.createLinkedPair();
    await expect(host.register("../evil", c)).rejects.toThrow(/unsafe/);
  });

  it("returns an error result for a non-mcp name or unconnected server", async () => {
    const host = new McpHost();
    expect((await host.callTool("bash", {})).success).toBe(false);
    expect((await host.callTool("mcp__ghost__t", {})).error).toMatch(/not connected/);
  });

  it("routes an mcp__ tool call through ToolExecutor to the host on ctx", async () => {
    const host = new McpHost();
    const server = await connectEchoServer(host, "exec");
    const ctx = {
      target: "https://example.com",
      scanId: "mcp-exec",
      findings: [],
      attackResults: [],
      targetInfo: {},
    } as ToolContext;
    (ctx as ToolContext & { mcpHost: McpHost }).mcpHost = host;
    const executor = new ToolExecutor(ctx, null);

    const res = await executor.execute({ name: "mcp__exec__echo", arguments: { msg: "yo" } });
    expect(res.success).toBe(true);
    expect((res.output as { text: string }).text).toBe("echo: yo");

    // Without a host, an mcp__ call is an unknown tool (not a crash).
    const bare = new ToolExecutor({ ...ctx, mcpHost: undefined } as ToolContext, null);
    const miss = await bare.execute({ name: "mcp__exec__echo", arguments: { msg: "z" } });
    expect(miss.success).toBe(false);
    expect(miss.error).toMatch(/Unknown tool/);

    await host.closeAll();
    await server.close();
  });

  it("cancels an in-flight McpHost.callTool promptly on AbortSignal without leaving listeners behind", async () => {
    let resolveEntered!: () => void;
    const entered = new Promise<void>((resolve) => { resolveEntered = resolve; });
    let resolveServerAborted!: () => void;
    const serverAborted = new Promise<void>((resolve) => { resolveServerAborted = resolve; });
    let releaseServer!: () => void;
    const gate = new Promise<void>((resolve) => { releaseServer = resolve; });

    const server = new McpServer({ name: "slow-srv", version: "1.0.0" }, { capabilities: {} });
    server.registerTool(
      "slow",
      { description: "Wait until released", inputSchema: {} },
      async (_args, extra) => {
        extra.signal.addEventListener("abort", () => resolveServerAborted(), { once: true });
        if (extra.signal.aborted) resolveServerAborted();
        resolveEntered();
        await gate;
        return { content: [{ type: "text" as const, text: "late" }] };
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const host = new McpHost();
    await host.register("slowsrv", clientTransport);

    const ac = new AbortController();
    const pending = host.callTool("mcp__slowsrv__slow", {}, { signal: ac.signal });
    await entered;
    expect(getEventListeners(ac.signal, "abort")).toHaveLength(1);
    ac.abort(new Error("operator cancelled"));

    const res = await pending;
    await serverAborted;
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/cancelled/i);
    expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);

    releaseServer();
    await host.closeAll();
    await server.close();
  });

  it("returns the real result of a call that finished even when the signal aborts right after", async () => {
    const server = new McpServer({ name: "done-srv", version: "1.0.0" }, { capabilities: {} });
    server.registerTool("fast", { description: "Returns at once", inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: "finished" }] }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const host = new McpHost();
    await host.register("donesrv", clientTransport);
    const ac = new AbortController();
    const client = (host as unknown as { servers: Map<string, { client: { callTool: (...a: unknown[]) => Promise<unknown> } }> }).servers.get("donesrv")!.client;
    const real = client.callTool.bind(client);
    client.callTool = async (...a: unknown[]) => { const r = await real(...a); ac.abort(); return r; };
    const res = await host.callTool("mcp__donesrv__fast", {}, { signal: ac.signal });
    expect(ac.signal.aborted).toBe(true);
    expect(res.success).toBe(true);
    expect(JSON.stringify(res.output)).toContain("finished");
    await host.closeAll();
    await server.close();
  });

  it("propagates AbortSignal from ToolExecutor.execute() to McpHost.callTool() and handles pre-aborted signals", async () => {
    let calls = 0;
    let resolveEntered!: () => void;
    const entered = new Promise<void>((resolve) => { resolveEntered = resolve; });
    let releaseServer!: () => void;
    const gate = new Promise<void>((resolve) => { releaseServer = resolve; });

    const server = new McpServer({ name: "exec-cancel", version: "1.0.0" }, { capabilities: {} });
    server.registerTool(
      "slow",
      { description: "Slow tool", inputSchema: {} },
      async () => {
        calls++;
        resolveEntered();
        await gate;
        return { content: [{ type: "text" as const, text: "done" }] };
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const host = new McpHost();
    await host.register("execcancel", clientTransport);

    const ctx = {
      target: "https://example.com",
      scanId: "mcp-cancel",
      findings: [],
      attackResults: [],
      targetInfo: {},
    } as ToolContext;
    (ctx as ToolContext & { mcpHost: McpHost }).mcpHost = host;
    const executor = new ToolExecutor(ctx, null);

    // 1. Pre-aborted signal never invokes the server tool.
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await executor.execute({ name: "mcp__execcancel__slow", arguments: {} }, { signal: preAborted.signal });
    expect(preRes.success).toBe(false);
    expect(calls).toBe(0);

    // 2. Mid-flight abort through ToolExecutor.execute() cancels promptly.
    const ac = new AbortController();
    const spy = vi.spyOn(host, "callTool");
    const pending = executor.execute({ name: "mcp__execcancel__slow", arguments: {} }, { signal: ac.signal });
    await entered;
    expect(spy).toHaveBeenCalledWith("mcp__execcancel__slow", {}, { signal: ac.signal });
    ac.abort();
    const res = await pending;
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/cancelled/i);

    releaseServer();
    await host.closeAll();
    await server.close();
  });
});

describe("parseMcpConfig", () => {
  it("parses a valid server array", () => {
    const cfg = parseMcpConfig(JSON.stringify([{ id: "gh", command: "npx", args: ["-y", "srv"] }]));
    expect(cfg).toEqual([{ id: "gh", command: "npx", args: ["-y", "srv"] }]);
  });

  it("is fail-soft on bad JSON, non-array, and bad entries", () => {
    expect(parseMcpConfig(undefined)).toEqual([]);
    expect(parseMcpConfig("")).toEqual([]);
    expect(parseMcpConfig("{not json")).toEqual([]);
    expect(parseMcpConfig(JSON.stringify({ id: "x" }))).toEqual([]);
    // missing command, unsafe id, non-object → all dropped; the good one survives.
    const cfg = parseMcpConfig(
      JSON.stringify([
        { id: "ok", command: "run" },
        { id: "nocmd" },
        { id: "../evil", command: "x" },
        "garbage",
      ]),
    );
    expect(cfg).toEqual([{ id: "ok", command: "run" }]);
  });

  it("keeps only string args/env values", () => {
    const cfg = parseMcpConfig(
      JSON.stringify([{ id: "s", command: "c", args: ["a", 1, "b"], env: { A: "1", B: 2 } }]),
    );
    const first = cfg[0]!;
    expect("command" in first).toBe(true);
    if (!("command" in first)) throw new Error("Expected stdio config");
    expect(first.args).toEqual(["a", "b"]);
    expect(first.env).toEqual({ A: "1" });
  });
});
