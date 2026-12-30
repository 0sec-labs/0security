// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
import { describe, expect, it } from "vitest";
import { groupsOf, parseTeams, roleFromGroups, teamAllows, teamsOf } from "./index.js";

describe("teams", () => {
  it("parses teams and refuses bad names, fields and lists", () => {
    expect(parseTeams(undefined)).toBeUndefined();
    expect({ ...parseTeams({ payments: { members: ["alice", "alice"], groups: ["sec-pay"] }, empty: {} }) }).toEqual({ payments: { members: ["alice"], groups: ["sec-pay"] }, empty: {} });
    expect(() => parseTeams([])).toThrow("must be an object");
    expect(() => parseTeams({ Payments: {} })).toThrow("valid team name");
    expect(() => parseTeams({ ok: { owners: [] } })).toThrow("unknown field");
    expect(() => parseTeams({ ok: { members: "alice" } })).toThrow("list of names");
    expect(() => parseTeams({ ok: { groups: [""] } })).toThrow("list of names");
    expect(() => parseTeams(JSON.parse('{"__proto__": {}}'))).toThrow("valid team name");
  });

  it("finds an account's teams by id and by identity-provider group", () => {
    const teams = parseTeams({ payments: { members: ["alice"] }, search: { groups: ["sec-search"] }, ops: { members: ["bob"], groups: ["sec-ops"] } })!;
    expect(teamsOf("alice", undefined, teams)).toEqual(["payments"]);
    expect(teamsOf("carol", ["sec-search", "sec-ops"], teams)).toEqual(["ops", "search"]);
    expect(teamsOf("carol", "sec-search", teams)).toEqual(["search"]);
    expect(teamsOf("dave", [42, { name: "sec-ops" }], teams)).toEqual([]);
  });

  it("reads a groups claim the same way for roles and teams", () => {
    expect([...groupsOf(["a", 1, "b"])]).toEqual(["a", "b"]);
    expect([...groupsOf("a")]).toEqual(["a"]);
    expect(groupsOf({ a: 1 }).size).toBe(0);
    expect(roleFromGroups(["b"], { a: "owner", b: "viewer" })).toBe("viewer");
  });

  it("limits tagged resources to their team and shares untagged ones", () => {
    expect(teamAllows("payments", null)).toBe(true);
    expect(teamAllows("payments", ["payments"])).toBe(true);
    expect(teamAllows("payments", ["search"])).toBe(false);
    expect(teamAllows("payments", [])).toBe(false);
    expect(teamAllows(undefined, ["search"])).toBe(true);
    expect(teamAllows(null, [])).toBe(true);
  });
});
