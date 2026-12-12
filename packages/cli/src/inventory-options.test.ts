import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildInventory } from "@0/engine";
import { inventoryOptions, matcherFlags, parseOtherGroupSize } from "./inventory-options.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A folder with `count` source files that hold no entry point, all in one directory. */
function plainFiles(count: number): string {
  const root = mkdtempSync(join(tmpdir(), "0-other-groups-"));
  dirs.push(root);
  mkdirSync(join(root, "lib"));
  for (let n = 0; n < count; n++) writeFileSync(join(root, "lib", `util${String(n).padStart(2, "0")}.ts`), `export const value${n} = ${n};\n`);
  return root;
}
const otherGroups = (root: string, flags: Parameters<typeof matcherFlags>[0]) =>
  buildInventory(root, inventoryOptions(undefined, matcherFlags(flags))).units.filter(unit => unit.kind === "other");

describe("--other-group-size", () => {
  it("groups 60 plain files in 3 groups by default and in 2 with 40", () => {
    const root = plainFiles(60);
    expect(otherGroups(root, {}).map(unit => unit.files?.length)).toEqual([25, 25, 10]);
    expect(otherGroups(root, { otherGroupSize: "40" }).map(unit => unit.files?.length)).toEqual([40, 20]);
  });

  it("accepts 5 to 40 and refuses anything else", () => {
    expect(parseOtherGroupSize(undefined)).toBeUndefined();
    expect(parseOtherGroupSize("5")).toBe(5);
    expect(parseOtherGroupSize(" 40 ")).toBe(40);
    for (const bad of ["4", "41", "50", "0", "-10", "2.5", "many", ""]) expect(() => parseOtherGroupSize(bad)).toThrow(/--other-group-size must be a whole number from 5 to 40/);
  });

  it("leaves the inventory options unchanged without the flag", () => {
    expect(inventoryOptions(undefined, matcherFlags({}))).toEqual({});
    expect(inventoryOptions(undefined, matcherFlags({ otherGroupSize: "30" }))).toEqual({ otherChunk: 30 });
  });
});
