import { describe, expect, it } from "vitest";
import { importPastedRequest } from "./request-import";

describe("importPastedRequest", () => {
  it("makes a form target from Copy as cURL without the secret value", () => {
    const result = importPastedRequest(`curl 'https://app.example.com/chat' -H 'authorization: Bearer sk-SECRET' -H 'content-type: application/json' --data-raw '{"q":"§hi§"}'`, "§", ["imported"]);
    if ("error" in result) throw new Error(result.error);
    expect(result.target).toEqual({ kind: "http", name: "imported-2", urlEnv: "IMPORTED_2_URL", method: "POST", headers: [{ name: "authorization", env: "IMPORTED_2_AUTHORIZATION" }], bodyTemplate: "{\"q\":\"{{prompt}}\"}", responsePath: "output" });
    expect(JSON.stringify(result)).not.toContain("sk-SECRET");
    expect(result.env).toContain("export IMPORTED_2_URL='https://app.example.com/chat'");
  });

  it("gives only YAML for a GET request and an error for unmarked text", () => {
    const get = importPastedRequest("GET /search?q=§x§ HTTP/1.1\nHost: app.example.com\n\n", "§", []);
    if ("error" in get) throw new Error(get.error);
    expect(get.target).toBeUndefined();
    expect(get.yaml).toContain("queryParams:");
    expect(importPastedRequest("curl https://a.test -d '{\"q\":\"x\"}'", "§", [])).toMatchObject({ error: expect.stringMatching(/no field is marked/) });
    expect(importPastedRequest("  ", "§", [])).toEqual({ error: "Paste a request first." });
  });
});
