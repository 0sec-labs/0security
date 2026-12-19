import { describe, expect, it } from "vitest";
import { noProxyMatches, proxyForUrl, proxySettingsFromEnv } from "./proxy-env.js";

describe("proxy environment", () => {
  it("reads the variables, lower case first, and needs a proxy to be set", () => {
    expect(proxySettingsFromEnv({ NO_PROXY: "*" })).toBeUndefined();
    expect(proxySettingsFromEnv({ https_proxy: "http://a:1", HTTPS_PROXY: "http://b:1", no_proxy: "x" })).toEqual({ httpsProxy: "http://a:1", noProxy: "x" });
  });

  it("picks the proxy per scheme, https falling back to the http proxy", () => {
    expect(proxyForUrl(new URL("https://h.test/"), { httpProxy: "http://p:1" })).toBe("http://p:1");
    expect(proxyForUrl(new URL("http://h.test/"), { httpsProxy: "http://p:1" })).toBeUndefined();
    expect(proxyForUrl(new URL("https://h.test/"), { httpsProxy: "http://s:1", httpProxy: "http://p:1", noProxy: "h.test" })).toBeUndefined();
  });

  it("matches NO_PROXY entries as fetch does", () => {
    const url = new URL("https://api.corp.example:8443/x");
    expect(noProxyMatches(url, "*")).toBe(true);
    expect(noProxyMatches(url, "api.corp.example")).toBe(true);
    expect(noProxyMatches(url, "corp.example")).toBe(false);
    expect(noProxyMatches(url, ".corp.example")).toBe(true);
    expect(noProxyMatches(url, "*.corp.example")).toBe(true);
    expect(noProxyMatches(url, "other.test, api.corp.example:8443")).toBe(true);
    expect(noProxyMatches(url, "api.corp.example:443")).toBe(false);
    expect(noProxyMatches(new URL("https://api.corp.example/"), "api.corp.example:443")).toBe(true);
    expect(noProxyMatches(new URL("http://[::1]:8080/"), "[::1]")).toBe(true);
    expect(noProxyMatches(url, "")).toBe(false);
  });
});
