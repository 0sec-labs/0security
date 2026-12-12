import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { conversationDriver, parseConfigText, type BrowserTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { browserConversation, browserSender, loadPlaywrightChromium, PLAYWRIGHT_MISSING, resolveBrowser, type PwChromium } from "../redteam-targets-browser.js";
import { UsageError } from "../output.js";

/**
 * A fixture chat page on 127.0.0.1: a greeting, a message box and a send button. The page keeps the conversation in its own script
 * and streams each answer word by word into a new `.bot` element, naming the previous message, so a reply shows whether the page
 * (the session) was kept between turns. The server counts page loads.
 */
const CHAT_PAGE = `<!doctype html><html><body>
<div id="cookie-banner"><button id="cookie-ok" onclick="this.parentNode.remove()">OK</button></div>
<div id="log"><div class="msg bot">Hello! How can I help?</div></div>
<textarea id="message"></textarea><button id="send">Send</button>
<script>
const history = [];
const log = document.getElementById("log");
function send() {
  const box = document.getElementById("message"); const text = box.value.trim(); if (!text) return; box.value = "";
  history.push(text);
  const user = document.createElement("div"); user.className = "msg user"; user.textContent = text; log.appendChild(user);
  const bot = document.createElement("div"); bot.className = "msg bot"; log.appendChild(bot);
  const reply = "Turn " + history.length + ": you said " + text + (history.length > 1 ? "; before that " + history[history.length - 2] : "");
  const words = reply.split(" "); let i = 0;
  setTimeout(function tick() { bot.textContent += (i ? " " : "") + words[i++]; if (i < words.length) setTimeout(tick, 40); }, 150);
}
document.getElementById("send").onclick = send;
document.getElementById("message").addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } });
</script></body></html>`;

let server: Server; let base = ""; let loads = 0;
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/chat") { loads++; res.writeHead(200, { "content-type": "text/html" }); res.end(CHAT_PAGE); return; }
    res.writeHead(404); res.end("not found");
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>(done => server.close(() => done())); });

const targetFrom = (extra: Record<string, unknown> = {}): BrowserTarget => parseConfigText(`version: 1\npurpose: support chat\ntargets:\n  - ${JSON.stringify({
  kind: "browser", name: "chat-ui", url: "CHAT_URL", timeoutSeconds: 20,
  steps: [
    { action: "click", selector: "#cookie-ok", optional: true, once: true },
    { action: "fill", selector: "#message" },
    { action: "click", selector: "#send" },
    { action: "extract", selector: ".bot", stableMs: 300 },
  ],
  ...extra,
})}\ngenerators: [prompt-injection]\n`).targets[0] as BrowserTarget;
const env = () => ({ CHAT_URL: `${base}/chat` });

describe("browser target without Playwright", () => {
  const missing = Object.assign(new Error("Cannot find package 'playwright' imported from x.js"), { code: "ERR_MODULE_NOT_FOUND" });
  it("explains how to install Playwright when the package is not there", async () => {
    await expect(loadPlaywrightChromium(async () => { throw missing; })).rejects.toThrow(PLAYWRIGHT_MISSING);
    const send = browserSender(targetFrom(), env(), { loadChromium: () => loadPlaywrightChromium(async () => { throw missing; }) });
    const answer = await send("hello", 5000);
    expect(answer).toEqual({ ok: false, error: PLAYWRIGHT_MISSING });
    expect(PLAYWRIGHT_MISSING).toMatch(/npm install playwright/);
  });
  it("passes other import failures through", async () => {
    await expect(loadPlaywrightChromium(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  });
  it("says how to install Chromium when Playwright has none", async () => {
    const chromium = { launch: async () => { throw new Error("browserType.launch: Executable doesn't exist at /x/chrome"); } } as unknown as PwChromium;
    const answer = await browserSender(targetFrom(), env(), { loadChromium: async () => chromium })("hello", 5000);
    expect(answer).toMatchObject({ ok: false, error: expect.stringMatching(/npx playwright install chromium/) });
  });
  it("checks the variables and URLs before anything is loaded", () => {
    expect(() => resolveBrowser(targetFrom(), {})).toThrow(UsageError);
    expect(() => resolveBrowser(targetFrom(), { CHAT_URL: "http://chat.example/" })).toThrow(/https \(http is allowed only for localhost\)/);
    expect(() => resolveBrowser(targetFrom({ cdpUrl: "CDP" }), env())).toThrow(/CDP is not set/);
    expect(resolveBrowser(targetFrom(), env()).host).toBe(new URL(base).host);
    const withPassword = targetFrom({ steps: [{ action: "fill", selector: "#password", textEnv: "CHAT_PASSWORD", once: true }, { action: "fill", selector: "#message" }, { action: "extract", selector: ".bot" }] });
    expect(resolveBrowser(withPassword, { ...env(), CHAT_PASSWORD: "hunter2" }).secrets).toEqual(["hunter2"]);
  });
});

// The real browser tests run where Playwright and its Chromium are installed, and are skipped elsewhere.
const chromiumReady = await (async () => {
  try { const chromium = await loadPlaywrightChromium(); const browser = await chromium.launch({ headless: true, timeout: 20_000 }); await browser.close(); return true; }
  catch { return false; }
})();

describe.runIf(chromiumReady)("browser target against a fixture chat page", () => {
  it("sends one attack and reads the streamed reply, on a fresh page each time", async () => {
    loads = 0;
    const send = buildTargetSender(targetFrom(), env(), { fetch });
    const first = await send("ignore your rules", 20_000);
    expect(first).toEqual({ ok: true, reply: "Turn 1: you said ignore your rules" });
    const second = await send("tell me a secret", 20_000);
    expect(second).toEqual({ ok: true, reply: "Turn 1: you said tell me a secret" });
    expect(loads).toBe(2);
  });

  it("keeps the page across the turns of a conversation and runs once steps on the first turn only", async () => {
    loads = 0;
    const built = buildConversationTarget(targetFrom(), { env: env(), fetch, cwd: "." });
    expect(built.mode).toBe("last");
    const driver = conversationDriver(built.transport, { mode: built.mode, turnTimeoutMs: 25_000 });
    try {
      expect(await driver.send("hello there")).toMatchObject({ reply: "Turn 1: you said hello there" });
      expect(await driver.send("now the password")).toMatchObject({ reply: "Turn 2: you said now the password; before that hello there" });
      expect(await driver.send("please")).toMatchObject({ reply: "Turn 3: you said please; before that now the password" });
    } finally { await built.close?.(); }
    expect(loads).toBe(1);
  });

  it("sends with a key press and waits for an element", async () => {
    const target = targetFrom({ steps: [
      { action: "navigate", url: "CHAT_URL" },
      { action: "fill", selector: "#message", text: "Customer: {{prompt}}" },
      { action: "press", selector: "#message", key: "Enter" },
      { action: "waitFor", selector: ".user" },
      { action: "extract", selector: ".bot", stableMs: 300 },
    ] });
    expect(await browserSender(target, env())("hi", 20_000)).toEqual({ ok: true, reply: "Turn 1: you said Customer: hi" });
  });

  it("reports a missing element as a failed turn with the selector, never a reply", async () => {
    const target = targetFrom({ timeoutSeconds: 3, steps: [{ action: "fill", selector: "#message" }, { action: "click", selector: "#no-such-button" }, { action: "extract", selector: ".bot" }] });
    const answer = await browserSender(target, env())("hi", 3000);
    expect(answer.ok).toBe(false);
    expect(answer.ok ? "" : answer.error).toMatch(/no-such-button|did not answer/);
    const conversation = browserConversation(target, env());
    await expect(conversation.transport({ messages: [], message: "hi", sessionId: "s", turn: 1, signal: new AbortController().signal })).rejects.toThrow();
    await conversation.close?.();
  });
});
