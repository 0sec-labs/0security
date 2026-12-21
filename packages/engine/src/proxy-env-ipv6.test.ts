import { describe, expect, it } from "vitest";
import { noProxyMatches } from "./proxy-env.js";

describe("noProxyMatches IPv6 handling", () => {
  it("matches unbracketed and bracketed IPv6 entries with optional port", () => {
    const url = new URL("http://[::1]:8080/health");
    expect(noProxyMatches(url, "::1")).toBe(true);
    expect(noProxyMatches(url, "[::1]")).toBe(true);
    expect(noProxyMatches(url, "[::1]:8080")).toBe(true);
    expect(noProxyMatches(url, "[::1]:9090")).toBe(false);
    expect(noProxyMatches(url, "127.0.0.1")).toBe(false);
  });

  it("preserves standard IPv4, hostname, port, and suffix matching", () => {
    expect(noProxyMatches(new URL("http://127.0.0.1:8080"), "127.0.0.1")).toBe(true);
    expect(noProxyMatches(new URL("https://api.internal:443"), "api.internal:443")).toBe(true);
    expect(noProxyMatches(new URL("https://api.internal:8443"), "api.internal:443")).toBe(false);
    expect(noProxyMatches(new URL("https://sub.example.com"), ".example.com")).toBe(true);
  });
});
