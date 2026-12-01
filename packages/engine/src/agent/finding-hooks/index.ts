import type { FindingHook } from "../finding-hooks.js";
import { executedPocHook } from "./executed-poc.js";
import { lootHarvestHook } from "./loot.js";

/**
 * Built-in finding hooks, in no particular order (each declares its own `order`). Append-only: a new feature adds
 * one file in this directory and one line here.
 */
export const builtinFindingHooks: readonly FindingHook[] = [
  executedPocHook,
  lootHarvestHook,
];
