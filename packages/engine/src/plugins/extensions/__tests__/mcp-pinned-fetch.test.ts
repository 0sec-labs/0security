import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { pinnedFetch, type PinnedSend, type PinnedTarget } from "../mcp/adapters/pinned-fetch.js";

const reply = (statusCode: number, headers: Record<string, string> = {}) =>
  Object.assign(Readable.from(statusCode === 200 ? [Buffer.from("ok")] : []), { statusCode, statusMessage: "", headers }) as never;

describe("DNS rebinding (#804): the connection is pinned to the validated address", () => {
  it("resolves once per request and connects to that literal address, never to the name", async () => {
    // A rebinding resolver: public on the first answer, the metadata address on any later one.
    let calls = 0;
    const resolver = async () => (++calls === 1 ? ["93.184.216.34"] : ["169.254.169.254"]);
    const seen: PinnedTarget[] = [];
    const send: PinnedSend = async t => { seen.push(t); return reply(200); };
    const f = pinnedFetch(resolver, send);
    const res = await f("https://rebind.example/mcp", { method: "post", body: "{}", headers: { Host: "evil", "x-k": "v" } });
    expect(await res.text()).toBe("ok");
    expect(calls).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ address: "93.184.216.34", family: 4, method: "POST", body: "{}" });
    expect(seen[0]!.url.hostname).toBe("rebind.example");
    expect(seen[0]!.headers).toEqual({ "x-k": "v" });
    // The next request sees the rebound answer and is refused before any socket opens.
    await expect(f("https://rebind.example/mcp", { method: "POST", body: "{}" })).rejects.toThrow(/private, loopback, link-local or metadata/);
    expect(seen).toHaveLength(1);
  });
  it("pins an IPv6 answer with its family", async () => {
    const seen: PinnedTarget[] = [];
    await pinnedFetch(async () => ["2606:2800:220:1:248:1893:25c8:1946"], async t => { seen.push(t); return reply(200); })("https://ok.example/mcp");
    expect(seen[0]).toMatchObject({ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 });
  });
  it("refuses a redirect", async () => {
    await expect(pinnedFetch(async () => ["93.184.216.34"], async () => reply(302, { location: "http://169.254.169.254/" }))("https://ok.example/mcp")).rejects.toThrow(/redirect refused/);
  });
});
