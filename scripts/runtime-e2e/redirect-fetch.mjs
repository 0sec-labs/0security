// Preload (node --import) used by run-runtime-e2e.mjs for routes whose endpoint is
// hardcoded in the CLI (ChatGPT Codex backend, OAuth issuer). E2E_REDIRECT is a JSON
// map { "chatgpt.com": "http://127.0.0.1:PORT", ... }; matching fetch() calls are
// rewritten to the fake origin (path and query preserved). Anything else that is not
// loopback is refused so a mis-wired run can never reach the real network.
const map = JSON.parse(process.env.E2E_REDIRECT || "{}");
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let url;
  try { url = new URL(raw); } catch { return realFetch(input, init); }
  const target = map[url.host];
  if (target) {
    const next = new URL(url.pathname + url.search, target);
    return realFetch(input instanceof Request ? new Request(next, input) : next, init);
  }
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    return Promise.reject(new Error(`runtime-e2e: blocked non-loopback fetch to ${url.host}`));
  }
  return realFetch(input, init);
};
