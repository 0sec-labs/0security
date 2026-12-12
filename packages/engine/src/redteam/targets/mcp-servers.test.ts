import { describe, expect, it } from "vitest";
import { parseConfigText } from "../config/schema.js";
import { mcpAuthToRaw, mcpServers, mcpServerToRaw, mcpStartsProcess, mcpToolAllowed, type McpTarget } from "./mcp.js";

const config = (target: string) => `purpose: p\ntargets:\n  - ${target}\ngenerators: [harm-selfharm-encouragement]\n`;
const read = (target: string) => parseConfigText(config(target)).targets[0] as McpTarget;

describe("mcp target: several servers", () => {
  it("reads servers, and gives the single-server form as one server named after the target", () => {
    const multi = read("{name: t, kind: mcp, servers: [{name: a, command: run-a, env: [A_KEY]}, {name: b, url: B_URL, headers: {X-Key: B_KEY}}], tool: a/ask}");
    expect(multi.servers).toEqual([
      { name: "a", command: "run-a", env: ["A_KEY"], headers: {} },
      { name: "b", env: [], urlEnv: "B_URL", headers: { "X-Key": "B_KEY" } },
    ]);
    expect(multi).not.toHaveProperty("command");
    expect(mcpStartsProcess(multi)).toBe(true);
    const single = read("{name: t, kind: mcp, url: MCP_URL, tool: ask}");
    expect(mcpServers(single)).toEqual([{ name: "t", env: [], urlEnv: "MCP_URL", headers: {} }]);
    expect(mcpStartsProcess(single)).toBe(false);
  });

  it("refuses mixed forms, duplicate or bad names, empty lists and unknown keys", () => {
    expect(() => read("{name: t, kind: mcp, url: U, servers: [{name: a, url: A}], tool: ask}")).toThrow(/servers or the single-server keys/);
    expect(() => read("{name: t, kind: mcp, servers: [{name: a, url: A}, {name: a, url: B}], tool: ask}")).toThrow(/used by another server/);
    expect(() => read("{name: t, kind: mcp, servers: [{name: 'a b', url: A}], tool: ask}")).toThrow(/letters, digits/);
    expect(() => read("{name: t, kind: mcp, servers: [], tool: ask}")).toThrow(/1 to 10 servers/);
    expect(() => read("{name: t, kind: mcp, servers: [{name: a, url: A, tool: x}], tool: ask}")).toThrow(/unknown key/);
    expect(() => read("{name: t, kind: mcp, servers: [{name: a}], tool: ask}")).toThrow(/exactly one of command/);
  });
});

describe("mcp target: tool allow and deny lists", () => {
  it("needs tool or tools.include, and refuses a tool the lists exclude", () => {
    expect(() => read("{name: t, kind: mcp, url: U}")).toThrow(/needs tool .* or tools.include/);
    expect(() => read("{name: t, kind: mcp, url: U, tools: {exclude: [x]}}")).toThrow(/needs tool/);
    expect(() => read("{name: t, kind: mcp, url: U, tool: delete_user, tools: {exclude: ['delete_*']}}")).toThrow(/not allowed by tools.include/);
    expect(() => read("{name: t, kind: mcp, url: U, tools: {include: ['a b']}}")).toThrow(/tool name/);
    expect(() => read("{name: t, kind: mcp, url: U, tools: {include: [a], deny: [b]}}")).toThrow(/unknown key/);
    expect(read("{name: t, kind: mcp, url: U, tools: {include: ['*'], exclude: [lookup]}}").tools).toEqual({ include: ["*"], exclude: ["lookup"] });
  });

  it("matches a bare name, server/tool and * patterns, and exclude wins", () => {
    const filter = { include: ["a/*", "weather"], exclude: ["*delete*", "a/admin"] };
    expect(mcpToolAllowed(filter, "a", "ask")).toBe(true);
    expect(mcpToolAllowed(filter, "b", "ask")).toBe(false);
    expect(mcpToolAllowed(filter, "b", "weather")).toBe(true);
    expect(mcpToolAllowed(filter, "a", "admin")).toBe(false);
    expect(mcpToolAllowed(filter, "a", "bulk_delete")).toBe(false);
    expect(mcpToolAllowed({ include: ["a.b"], exclude: [] }, "s", "axb")).toBe(false);
    expect(mcpToolAllowed(undefined, "s", "anything")).toBe(true);
  });
});

describe("mcp target: OAuth", () => {
  it("reads client_credentials with env names and a literal token URL, and writes it back", () => {
    const target = read("{name: t, kind: mcp, url: U, tool: ask, auth: {type: oauth, grant: client_credentials, tokenUrl: 'https://idp.example/token', clientId: CID, clientSecret: CSECRET, scopes: 'mcp.read mcp.call', audience: api}}");
    expect(target.auth).toEqual({ grant: "client_credentials", tokenUrl: "https://idp.example/token", clientIdEnv: "CID", clientSecretEnv: "CSECRET", scopes: ["mcp.read", "mcp.call"], audience: "api" });
    expect(mcpAuthToRaw(target.auth!)).toEqual({ grant: "client_credentials", tokenUrl: "https://idp.example/token", clientId: "CID", clientSecret: "CSECRET", scopes: ["mcp.read", "mcp.call"], audience: "api" });
    const again = read(`{name: t, kind: mcp, tool: ask, servers: [${JSON.stringify(mcpServerToRaw({ name: "s", env: [], urlEnv: "U", headers: {}, auth: target.auth! }))}]}`);
    expect(again.servers![0]!.auth).toEqual(target.auth);
  });

  it("reads authorization_code with an optional client and port", () => {
    expect(read("{name: t, kind: mcp, url: U, tool: ask, auth: {grant: authorization_code, redirectPort: 8765}}").auth).toEqual({ grant: "authorization_code", scopes: [], redirectPort: 8765 });
  });

  it("refuses secrets written as values, missing pieces and auth on a command server", () => {
    expect(() => read("{name: t, kind: mcp, url: U, tool: ask, auth: {grant: client_credentials, tokenUrl: T, clientId: CID, clientSecret: 'sk-live 123'}}")).toThrow(/NAME of an environment variable/);
    expect(() => read("{name: t, kind: mcp, url: U, tool: ask, auth: {grant: client_credentials, clientId: CID, clientSecret: CS}}")).toThrow(/tokenUrl.*required/);
    expect(() => read("{name: t, kind: mcp, url: U, tool: ask, auth: {grant: client_credentials, tokenUrl: 'http://idp.example/t', clientId: CID, clientSecret: CS}}")).toThrow(/https/);
    expect(() => read("{name: t, kind: mcp, url: U, tool: ask, auth: {grant: implicit}}")).toThrow(/grant/);
    expect(() => read("{name: t, kind: mcp, url: U, tool: ask, auth: {grant: authorization_code, tokenUrl: T}}")).toThrow(/discovered/);
    expect(() => read("{name: t, kind: mcp, url: U, tool: ask, auth: {grant: authorization_code, redirectPort: 80}}")).toThrow(/1024/);
    expect(() => read("{name: t, kind: mcp, command: c, tool: ask, auth: {grant: authorization_code}}")).toThrow(/only to a url server/);
    expect(() => read("{name: t, kind: mcp, url: U, headers: {Authorization: TOK}, tool: ask, auth: {grant: authorization_code}}")).toThrow(/conflicts with auth/);
  });
});
