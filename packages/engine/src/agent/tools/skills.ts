/**
 * JIT skills tool definitions (0#611 — split out of the monolithic
 * agent/tools.ts registry).
 *
 * Agent Skills discovery/loading. Automatic methodology selection is separate
 * from the always available library tools.
 *
 * Pure `ToolDefinition` metadata (name / description / parameter schema). The
 * ./tools/index.ts barrel merges every per-domain map into the canonical
 * `TOOL_DEFINITIONS` registry; the matching runtime handlers live on the
 * `ToolExecutor` class in agent/tools.ts.
 */
import type { NativeToolDef } from "../../runtime/types.js";
import type { ToolContext, ToolDefinition } from "../types.js";

export const skillsToolDefinitions: Record<string, ToolDefinition> = {
  load_skill: {
    name: "load_skill",
    description:
      "Load a skill's instructions into your working context. Resolve referenced resources relative to its skill directory and read them only as needed. Loading a skill does not execute its scripts. Call with no skill_id to list the available skills.",
    parameters: {
      skill_id: { type: "string", description: "Skill ID; omit to list available skills" },
    },
  },
};

// Tool-name → ToolExecutor handler-method name (0#614). Co-located with
// this domain's definitions so a new tool adds its route here, not in a
// shared dispatch switch. Assembled by ./dispatch.ts; resolved off the
// executor instance in agent/tools.ts (handler bodies stay private methods).
export const skillsDispatch: Record<string, string> = {
  load_skill: "loadSkill",
};

/** Validate the provider's original arguments against the offered skill schema. */
export function validPiSkillLoad(input: Record<string, unknown>, definition: NativeToolDef): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => key !== "skill_id")) return false;
  const { properties, required } = definition.input_schema;
  if (!Object.hasOwn(input, "skill_id")) return !required?.includes("skill_id");
  if (!Object.hasOwn(properties, "skill_id") || typeof input.skill_id !== "string") return false;
  const schema = properties.skill_id;
  return !schema || typeof schema !== "object" || !("enum" in schema)
    || (Array.isArray(schema.enum) && schema.enum.includes(input.skill_id));
}

export function explicitSkillAllowList(options: ToolContext["skillDiscoveryOptions"]): string[] | undefined {
  const ids = (typeof options === "function" ? options() : options)?.allowedSkillIds;
  return Array.isArray(ids) ? ids : undefined;
}

export function scopePiSkillTools(tools: NativeToolDef[], allowed: readonly string[] | undefined): NativeToolDef[] {
  if (allowed === undefined) return tools;
  return tools.flatMap(tool => {
    if (tool.name !== "load_skill") return [tool];
    const { input_schema } = tool;
    const { skill_id: skillId, ...otherProperties } = input_schema.properties;
    if (!skillId || typeof skillId !== "object") return [tool];
    const offered = "enum" in skillId && Array.isArray(skillId.enum) ? skillId.enum : undefined;
    const ids = [...new Set(allowed)].filter(id => !offered || offered.includes(id));
    if (!ids.length && input_schema.required?.includes("skill_id")) return [];
    const properties = ids.length ? { ...otherProperties, skill_id: { ...skillId, enum: ids } } : otherProperties;
    return [{ ...tool, input_schema: { ...input_schema, properties } }];
  });
}
