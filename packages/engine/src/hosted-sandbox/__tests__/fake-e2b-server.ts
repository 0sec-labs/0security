// Test helper only: a fake E2B control plane and in-sandbox agent on loopback. No vendor calls.
import { createServer, type IncomingMessage, type Server } from "node:http";

export interface RecordedRequest { method: string; url: string; headers: IncomingMessage["headers"]; body: Buffer }
export interface FakeE2b {
  url: string;
  requests: RecordedRequest[];
  files: Map<string, Buffer>;
  created: { timeout?: number; [key: string]: unknown }[];
  destroyed: string[];
  /** Fail the nth file upload (1-based) with HTTP 500. */
  failUploadAt?: number;
  /** Never answer the command, to exercise the lifetime cap. */
  hangCommand: boolean;
  /** Stream this many bytes of stdout before the exit event. */
  outputBytes?: number;
  commandLog: string[];
  close(): Promise<void>;
}

const frame = (flags: number, payload: object): Buffer => {
  const body = Buffer.from(JSON.stringify(payload));
  const head = Buffer.alloc(5);
  head[0] = flags;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
};

export async function startFakeE2b(): Promise<FakeE2b> {
  const state: FakeE2b = { url: "", requests: [], files: new Map(), created: [], destroyed: [], hangCommand: false, commandLog: [], close: async () => {} };
  let uploads = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      state.requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v2/sandboxes") {
        state.created.push(JSON.parse(body.toString()));
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ sandboxID: "sbx-test-1", envdAccessToken: "envd-token-1", templateID: "base", envdVersion: "0.1.0" }));
      } else if (req.method === "DELETE" && url.pathname.startsWith("/sandboxes/")) {
        state.destroyed.push(url.pathname.split("/")[2]!);
        res.writeHead(204).end();
      } else if (req.method === "POST" && url.pathname === "/files") {
        uploads++;
        if (state.failUploadAt === uploads) { res.writeHead(500).end("upload failed"); return; }
        state.files.set(url.searchParams.get("path") ?? "", body);
        res.writeHead(200, { "content-type": "application/json" }).end("[]");
      } else if (req.method === "GET" && url.pathname === "/files") {
        const file = state.files.get(url.searchParams.get("path") ?? "");
        if (!file) res.writeHead(404).end(); else res.writeHead(200).end(file);
      } else if (req.method === "POST" && url.pathname === "/process.Process/Start") {
        const request = JSON.parse(body.subarray(5).toString()) as { process: { args: string[] } };
        state.commandLog.push(request.process.args.join(" "));
        if (state.hangCommand) return; // never answer
        res.writeHead(200, { "content-type": "application/connect+json" });
        res.write(frame(0, { event: { start: { pid: 7 } } }));
        if (state.outputBytes) {
          const piece = Buffer.alloc(512 * 1024, 98).toString("base64");
          for (let sent = 0; sent < state.outputBytes; sent += 512 * 1024) res.write(frame(0, { event: { data: { stdout: piece } } }));
        } else res.write(frame(0, { event: { data: { stdout: Buffer.from("hello from the sandbox\n").toString("base64") } } }));
        res.write(frame(0, { event: { end: { exitCode: 3, exited: true, status: "exit status 3" } } }));
        res.end(frame(2, {}));
      } else res.writeHead(404).end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  state.url = `http://127.0.0.1:${port}`;
  state.close = () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  return state;
}
