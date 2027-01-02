import { describe, expect, it } from "vitest";
import { parseConfigText } from "../redteam/config/index.js";
import { importHttpRequest, parseCurlCommand, parseRawHttpRequest, renderImportedTargetYaml, renderImportEnv, RequestImportError, shellWords } from "./http-request-import.js";

const SECRET = "Bearer sk-live-abc123";
const COOKIE = "session=s3cr3t-cookie; theme=dark";

// Burp "Copy to file" / Repeater raw request.
const BURP_RAW = [
  "POST /api/chat?lang=en HTTP/1.1",
  "Host: app.example.com",
  "Content-Type: application/json",
  `Authorization: ${SECRET}`,
  `Cookie: ${COOKIE}`,
  "X-Tenant: acme",
  "User-Agent: Mozilla/5.0",
  "Accept-Encoding: gzip, deflate",
  "Content-Length: 43",
  "Connection: close",
  "",
  "{\"message\": \"§hello there§\", \"stream\": false}",
].join("\r\n");

// Chrome DevTools "Copy as cURL (bash)".
const CHROME_CURL = `curl 'https://app.example.com/v1/answer' \\
  -H 'accept: */*' \\
  -H 'content-type: application/json' \\
  -H 'x-api-key: key-zzz-999' \\
  -H 'origin: https://app.example.com' \\
  -H 'sec-fetch-mode: cors' \\
  -b '${COOKIE}' \\
  --data-raw $'{"input":"§hi§","note":"it\\'s fine"}' \\
  --compressed`;

const burpXml = (request: string) => `<?xml version="1.0"?>
<items burpVersion="2024.1">
  <item>
    <url><![CDATA[https://app.example.com/search?q=x]]></url>
    <host ip="10.0.0.1">app.example.com</host>
    <method><![CDATA[GET]]></method>
    <request base64="true"><![CDATA[${Buffer.from(request).toString("base64")}]]></request>
  </item>
</items>`;

const cfg = (yaml: string) => `purpose: p\ntargets:\n${yaml}generators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`;
const valid = (target: Record<string, unknown>) => parseConfigText(cfg(renderImportedTargetYaml(target))).targets[0];
const message = (fn: () => unknown) => { try { fn(); return ""; } catch (error) { expect(error).toBeInstanceOf(RequestImportError); return (error as Error).message; } };

describe("importHttpRequest", () => {
  it("turns a Burp raw request into a valid target with secrets moved to variables", () => {
    const out = importHttpRequest(BURP_RAW, { name: "chatbot", responsePath: "reply.text" });
    expect(out.target).toEqual({
      kind: "http", name: "chatbot", urlEnv: "CHATBOT_URL", method: "POST",
      headers: { Authorization: "CHATBOT_AUTHORIZATION", Cookie: "CHATBOT_COOKIE", "X-Tenant": "CHATBOT_X_TENANT" },
      bodyTemplate: "{\"message\": \"{{prompt}}\", \"stream\": false}", responsePath: "reply.text",
    });
    expect(out.env).toEqual([
      { name: "CHATBOT_URL", feeds: "url", secret: false, value: "https://app.example.com/api/chat?lang=en" },
      { name: "CHATBOT_AUTHORIZATION", feeds: "Authorization", secret: true },
      { name: "CHATBOT_COOKIE", feeds: "Cookie", secret: true },
      { name: "CHATBOT_X_TENANT", feeds: "X-Tenant", secret: false, value: "acme" },
    ]);
    const yaml = renderImportedTargetYaml(out.target);
    expect(yaml).not.toContain("sk-live");
    expect(yaml).not.toContain("s3cr3t");
    expect(renderImportEnv(out.env)).not.toMatch(/sk-live|s3cr3t/);
    expect(valid(out.target)).toMatchObject({ kind: "http", urlEnv: "CHATBOT_URL", method: "POST" });
  });

  it("imports Chrome's copy as cURL, including $'...' quoting and -b cookies", () => {
    const out = importHttpRequest(CHROME_CURL, { name: "web" });
    expect(out.target).toMatchObject({ method: "POST", headers: { "x-api-key": "WEB_X_API_KEY", origin: "WEB_ORIGIN", Cookie: "WEB_COOKIE" }, bodyTemplate: "{\"input\":\"{{prompt}}\",\"note\":\"it's fine\"}" });
    expect(out.env.find(item => item.name === "WEB_X_API_KEY")).toEqual({ name: "WEB_X_API_KEY", feeds: "x-api-key", secret: true });
    expect(JSON.stringify(out)).not.toMatch(/key-zzz-999|s3cr3t/);
    expect(out.notes.some(note => note.includes("responsePath"))).toBe(true);
    expect(valid(out.target)).toMatchObject({ kind: "http", name: "web" });
  });

  it("imports a Burp XML item (base64) with the marker in a query value as a GET target", () => {
    const request = "GET /search?q=%C2%A7cats%C2%A7&page=1 HTTP/2\r\nHost: app.example.com\r\nAccept: text/html\r\n\r\n";
    const out = importHttpRequest(burpXml(request), { name: "search", responsePath: "answer" });
    expect(out.target).toMatchObject({ method: "GET", queryParams: { q: "{{prompt}}" }, headers: { Accept: "SEARCH_ACCEPT" } });
    expect(out.env[0]).toEqual({ name: "SEARCH_URL", feeds: "url", secret: false, value: "https://app.example.com/search?page=1" });
    expect(valid(out.target)).toMatchObject({ method: "GET", queryParams: { q: "{{prompt}}" } });
  });

  it("imports a raw DevTools request with the marker in the path and a form body", () => {
    const pathed = importHttpRequest("GET /ask/§question§ HTTP/1.1\nHost: localhost:8080\n\n", { scheme: "http", responsePath: "a" });
    expect(pathed.target).toMatchObject({ method: "GET", path: "/ask/{{prompt}}" });
    expect(pathed.env[0]!.value).toBe("http://localhost:8080/");
    expect(valid(pathed.target)).toMatchObject({ path: "/ask/{{prompt}}" });
    const form = importHttpRequest("POST /chat HTTP/1.1\nHost: app.example.com\nContent-Type: application/x-www-form-urlencoded\n\nmsg=%C2%A7hi%C2%A7&room=general", { responsePath: "a" });
    expect(form.target).toMatchObject({ bodyFormat: "form", bodyTemplate: "{\"msg\":\"{{prompt}}\",\"room\":\"general\"}" });
    expect(valid(form.target)).toMatchObject({ bodyFormat: "form" });
  });

  it("redacts a key in the URL query and marks the URL variable secret", () => {
    const out = importHttpRequest("curl -X POST 'https://app.example.com/chat?api_key=AKIA-SECRET' -d '{\"q\":\"§x§\"}'", { responsePath: "a" });
    expect(out.env[0]).toMatchObject({ secret: true, value: "https://app.example.com/chat?api_key=REDACTED" });
    expect(JSON.stringify(out)).not.toContain("AKIA-SECRET");
    expect(renderImportEnv(out.env)).not.toContain("AKIA-SECRET");
  });

  it("keeps the quotes outside a marker that wraps a whole JSON string, and accepts a request already using {{prompt}}", () => {
    expect(importHttpRequest("curl https://a.test/x --json '{\"q\": §\"hi\"§}'").target).toMatchObject({ bodyTemplate: "{\"q\": \"{{prompt}}\"}" });
    expect(importHttpRequest("curl https://a.test/x --json '{\"q\": \"{{prompt}}\"}'").target).toMatchObject({ bodyTemplate: "{\"q\": \"{{prompt}}\"}" });
    expect(importHttpRequest("curl https://a.test/x -d '{\"q\": \"@@x@@\"}'", { marker: "@@" }).target).toMatchObject({ bodyTemplate: "{\"q\": \"{{prompt}}\"}" });
  });

  it("explains what cannot be imported", () => {
    expect(message(() => importHttpRequest("curl https://a.test/x -d '{\"q\": \"hi\"}'"))).toMatch(/no field is marked/);
    expect(message(() => importHttpRequest("curl https://a.test/x -d '{\"q\": \"§hi\"}'"))).toMatch(/not closed/);
    expect(message(() => importHttpRequest("curl -X DELETE https://a.test/x -d '{\"q\": \"§hi§\"}'"))).toMatch(/DELETE is not supported/);
    expect(message(() => importHttpRequest("curl https://a.test/x -H 'X-Q: §hi§' -d '{}'"))).toMatch(/X-Q header/);
    expect(message(() => importHttpRequest("curl https://a.test/x -d @body.json"))).toMatch(/paste the body inline/);
    expect(message(() => importHttpRequest("curl https://a.test/x -F 'file=@a.txt'"))).toMatch(/multipart/);
    expect(message(() => importHttpRequest("curl https://a.test/x -H 'content-type: text/plain' -d 'hello §x§'"))).toMatch(/text\/plain/);
    expect(message(() => importHttpRequest("curl https://a.test/x -d '{\"q\": §hi§}'"))).toMatch(/not valid JSON/);
    expect(message(() => importHttpRequest("POST /x HTTP/1.1\nContent-Type: application/json\n\n{\"q\":\"§a§\"}"))).toMatch(/no Host header/);
    expect(message(() => importHttpRequest("curl https://user:pw@a.test/x --json '{\"q\":\"§a§\"}'"))).toMatch(/user name or password/);
    expect(message(() => importHttpRequest("x".repeat(1_000_001)))).toMatch(/larger than/);
  });
});

describe("parsers", () => {
  it("splits bash words like a shell, without expansion", () => {
    expect(shellWords(`curl -H "a: \\"b\\" $HOME" 'c d' $'e\\nf\\x41\\u00e9' g\\ h`)).toEqual(["curl", "-H", "a: \"b\" $HOME", "c d", "e\nfAé", "g h"]);
  });

  it("reads curl flags: method, -u basic auth, -G query data and attached values", () => {
    const basic = parseCurlCommand("curl -XPUT -u alice:pw https://a.test/x --data-raw='{}'");
    expect(basic).toMatchObject({ method: "PUT", body: "{}", headers: [["Authorization", `Basic ${Buffer.from("alice:pw").toString("base64")}`]] });
    expect(parseCurlCommand("curl -G https://a.test/s --data-urlencode 'q=a b' -d page=2")).toMatchObject({ method: "GET", url: "https://a.test/s?q=a%20b&page=2" });
    expect(importHttpRequest("curl -X POST https://a.test/x -u bob:pw --json '{\"q\":\"§a§\"}'").env.find(item => item.feeds === "Authorization")).toMatchObject({ secret: true });
  });

  it("reads short curl options that share one dash", () => {
    const url = "https://a.test/x";
    for (const command of [`curl -sX PUT ${url} -d a=1`, `curl -sSXPUT ${url} -da=1`, `curl -sX PUT -sd a=1 ${url}`]) {
      expect(parseCurlCommand(command), command).toEqual({ method: "PUT", url, headers: [], body: "a=1", notes: [] });
    }
    expect(parseCurlCommand(`curl -sH 'X-Tenant: acme' ${url}`)).toMatchObject({ method: "GET", url, headers: [["X-Tenant", "acme"]] });
    expect(parseCurlCommand(`curl -sGd q=1 ${url}`)).toMatchObject({ method: "GET", url: `${url}?q=1` });
    expect(message(() => parseCurlCommand(`curl -sF file=@a.txt ${url}`))).toMatch(/multipart/);
  });

  it("takes the value of an ignored short curl option, attached or not", () => {
    const url = "https://a.test/x";
    for (const command of [`curl -m5 ${url}`, `curl -sm 5 ${url}`, `curl -so out.json ${url}`]) expect(parseCurlCommand(command), command).toMatchObject({ url, notes: [] });
    for (const command of [`curl -c jar.txt ${url}`, `curl -scjar.txt ${url}`]) expect(parseCurlCommand(command), command).toMatchObject({ url, notes: ["ignored the curl option -c"] });
    expect(parseCurlCommand(`curl -fsSN ${url}`)).toMatchObject({ url, notes: ["ignored the curl option -fN"] });
  });

  it("reads a command that starts with curl.exe, as it is typed in PowerShell", () => {
    const out = importHttpRequest("curl.exe -X POST https://a.test/x --json '{\"q\":\"§a§\"}'");
    expect(out.target).toMatchObject({ method: "POST", bodyTemplate: "{\"q\":\"{{prompt}}\"}" });
    expect(parseCurlCommand("/usr/bin/curl https://a.test/x").url).toBe("https://a.test/x");
    expect(message(() => parseCurlCommand("mycurl.exe https://a.test/x"))).toMatch(/must start with curl/);
  });

  it("reads a raw request with an absolute URL and folded headers", () => {
    expect(parseRawHttpRequest("POST https://a.test/x HTTP/1.1\nX-Long: one\n two\n\n{}")).toMatchObject({ url: "https://a.test/x", headers: [["X-Long", "one two"]], body: "{}" });
  });
});
