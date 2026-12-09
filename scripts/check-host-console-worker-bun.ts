/** Native release qualification. No preload, real credentials, or external traffic. */
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createNativeApiRuntime } from "../packages/engine/dist/index.js";
import { osecDB } from "../packages/engine/dist/storage/index.js";
import { createHostConsoleSession, type HostConsoleSession } from "../packages/cli/src/host-console-session.js";

if (!process.versions.bun) throw new Error("This qualification requires an actual Bun parent");
if (!["darwin", "linux"].includes(process.platform)) {
  console.log("Skipped native host-worker qualification: this platform has no qualified process ownership boundary");
  process.exit(0);
}
if (!process.argv[2]) throw new Error("Usage: bun scripts/check-host-console-worker-bun.ts <compiled-release-binary>");
const root = mkdtempSync(join(tmpdir(), "0-native-host-worker-"));
const binary = join(root, "0");
copyFileSync(resolve(process.argv[2]), binary); chmodSync(binary, 0o700);
// Only this standalone qualification process changes its own HOME.
process.env.HOME = root;
/** The complete Responses event sequence pi-ai's parser consumes (a bare response.completed yields no content). */
function responsesStream(id: string, output: Array<Record<string, any>>, usage: { input_tokens: number; output_tokens: number }): Response {
  const events: unknown[] = [{ type: "response.created", response: { id, status: "in_progress" } }];
  output.forEach((raw, index) => {
    const item = { id: `item_${index}`, ...raw, status: "completed" };
    if (item.type === "message") {
      const text = item.content?.[0]?.text ?? "";
      events.push({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.content_part.added", output_index: index, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", output_index: index, item_id: item.id, content_index: 0, delta: text },
        { type: "response.output_item.done", output_index: index, item: { ...item, content: [{ type: "output_text", text, annotations: [] }] } });
    } else {
      events.push({ type: "response.output_item.added", output_index: index, item: { ...item, arguments: "", status: "in_progress" } },
        { type: "response.function_call_arguments.delta", output_index: index, item_id: item.id, delta: item.arguments },
        { type: "response.output_item.done", output_index: index, item });
    }
  });
  events.push({ type: "response.completed", response: { id, status: "completed", output, usage } });
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
let requests = 0;
let scopedRound = 0;
const readCommand = "cat -- retention.ts";
const evidence = "export const retentionDays = 37;";
writeFileSync(join(root, "retention.ts"), evidence + "\n");
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  assert.equal(new URL(request.url).pathname, "/v1/responses");
  assert.equal(request.headers.get("authorization"), "Bearer synthetic-loopback-only");
  const body = await request.json() as { model?: string; input?: unknown; tools?: Array<{ name: string }> };
  assert.equal(body.model, "gpt-native-fixture"); requests++; assert(requests <= 8, "Unexpected unbounded synthetic provider traffic");
  if (scopedRound > 0) {
    assert.deepEqual(body.tools?.map(tool => tool.name).sort(), ["bash", "list_conversations", "read_conversation"]);
    if (scopedRound++ === 1) {
      return responsesStream(`loopback-${requests}`, [{
        type: "function_call", call_id: "retention-read", name: "bash", arguments: JSON.stringify({ command: readCommand }),
      }], { input_tokens: 3, output_tokens: 2 });
    }
    assert.match(JSON.stringify(body.input), /export const retentionDays = 37/);
  }
  return responsesStream(`loopback-${requests}`, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Compiled worker request completed" }] }], { input_tokens: 3, output_tokens: 2 });
} });
const sessions: HostConsoleSession[] = [];
const failures: unknown[] = [];
try {
  const selected = createNativeApiRuntime({ type: "api", timeout: 5000, provider: "openai", model: "gpt-native-fixture", env: {
    OPENAI_API_KEY: "synthetic-loopback-only", OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1`, OPENAI_WIRE_API: "responses", ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "",
  } });
  const create = (scanId: string, config: Partial<Parameters<typeof createHostConsoleSession>[0]["config"]> = {}) => {
    const session = createHostConsoleSession({
      config: { runtime: selected, scanId, workspaceRoot: root, codebaseLearning: false, refineObjective: false, autonomyMode: "changes", ...config }, dbPath: join(root, "selected.db"),
      executionEnvironment: { ZERO_0VERSE_MCP: "0", ZERO_DISABLE_HUNT_MEMORY: "1", DO_NOT_TRACK: "1" },
      launch: { command: binary, args: ["--host-console-worker"], cwd: root, env: { PATH: process.env.PATH, HOME: root }, graceMs: 100 },
    }); sessions.push(session); return session;
  };
  const first = create("compiled-worker-first"); await first.ready;
  assert.equal((await first.send("Synthetic loopback request only")).assistantText, "Compiled worker request completed");
  const firstRequests = requests; assert(firstRequests >= 1);
  assert.deepEqual(await first.forceStop(), { processExited: true, resourcesStopped: true, quarantined: false });
  await Bun.sleep(100); assert.equal(requests, firstRequests, "Stopped execution dispatched another provider request");
  const db = new osecDB(join(root, "selected.db"));
  db.createScan({ target: "native-lock-recovery-fixture", depth: "quick", format: "json", runtime: "api" }, "compiled-worker-followup");
  assert.equal(db.getScan("compiled-worker-followup")?.target, "native-lock-recovery-fixture"); db.close();
  const other = create("compiled-worker-other"); await other.ready;
  assert.equal((await other.send("Another compiled worker remains usable")).assistantText, "Compiled worker request completed");
  assert(requests > firstRequests, "The second compiled worker did not reach the loopback provider");
  const approved: string[] = [];
  const scopedConfig: Partial<Parameters<typeof createHostConsoleSession>[0]["config"]> = {
    role: "review", approvals: "ask", tools: [{
      name: "bash", description: "Read the selected source file.",
      parameters: { command: { type: "string", enum: [readCommand] } }, required: ["command"],
    }],
    approveTool: async call => { approved.push(String(call.arguments.command)); return true; },
  };
  const scoped = create("compiled-worker-scoped", scopedConfig);
  scopedRound = 1;
  const reviewed = await scoped.send("Read the retention setting.");
  assert.equal(reviewed.stopReason, "end_turn");
  assert.deepEqual(reviewed.usage, { inputTokens: 6, outputTokens: 4 });
  assert.deepEqual(approved, [readCommand]);
  const saved = scoped.exportCheckpoint();
  await scoped.cleanup();
  const restored = create("compiled-worker-scoped", { ...scopedConfig, initialCheckpoint: saved });
  assert.equal((await restored.send("Summarize the retained setting.")).stopReason, "end_turn");
  assert.deepEqual(approved, [readCommand]);
  assert.equal(scopedRound, 4);
} catch (error) {
  failures.push(error);
} finally {
  const cleanup = await Promise.allSettled(sessions.map(session => session.cleanup()));
  for (const result of cleanup) if (result.status === "rejected") failures.push(result.reason);
  server.stop(true); rmSync(root, { recursive: true, force: true });
}
if (failures.length) {
  for (const failure of failures) console.error(failure);
  throw new Error("Native worker qualification failed");
}
console.log(JSON.stringify({ nativeWorker: "qualified", privateBootstrap: true, confirmedExit: true, databaseWritable: true,
    restoredScopedRead: true, loopbackRequests: requests }));
