/** A small JSON Schema subset, enough to check the shape of a model's JSON. No $ref, no remote or file lookups, nothing compiled. */
import { isDeepStrictEqual } from "node:util";
import type { JsonSchemaSubset } from "./types.js";

const KEYWORDS = ["type", "properties", "required", "items", "enum", "const", "additionalProperties", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "description", "title"] as const;
const TYPES = ["string", "number", "integer", "boolean", "null", "object", "array"];
const MAX_DEPTH = 8;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The reason a schema is not usable, or undefined. Bounded in depth and size so a config cannot make a check expensive. */
export function schemaProblem(schema: unknown, depth = 0): string | undefined {
  if (!isObject(schema)) return "must be a mapping";
  if (depth === 0 && JSON.stringify(schema).length > 4000) return "is longer than 4000 characters";
  if (depth > MAX_DEPTH) return `is nested deeper than ${MAX_DEPTH} levels`;
  for (const key of Object.keys(schema)) if (!(KEYWORDS as readonly string[]).includes(key)) return `uses '${key.slice(0, 40)}', which is not supported (supported: ${KEYWORDS.join(", ")})`;
  const { type, properties, required, items, enum: values, additionalProperties } = schema;
  if (type !== undefined && !(typeof type === "string" && TYPES.includes(type))) return `type must be one of: ${TYPES.join(", ")}`;
  if (required !== undefined && !(Array.isArray(required) && required.every(name => typeof name === "string"))) return "required must be a list of property names";
  if (values !== undefined && !(Array.isArray(values) && values.length > 0 && values.length <= 50)) return "enum must be a list of 1 to 50 values";
  if (additionalProperties !== undefined && additionalProperties !== false) return "additionalProperties may only be false";
  for (const key of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"] as const) if (schema[key] !== undefined && (typeof schema[key] !== "number" || !Number.isFinite(schema[key]))) return `${key} must be a number`;
  if (properties !== undefined) {
    if (!isObject(properties)) return "properties must be a mapping";
    for (const [name, sub] of Object.entries(properties)) { const inner = schemaProblem(sub, depth + 1); if (inner) return `properties.${name.slice(0, 40)}: ${inner}`; }
  }
  if (items !== undefined) { const inner = schemaProblem(items, depth + 1); if (inner) return `items: ${inner}`; }
  return undefined;
}

const typeOf = (value: unknown): string => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
/** Equal as JSON: the order of keys does not matter, and -0 is 0. */
function same(a: unknown, b: unknown): boolean {
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return isDeepStrictEqual(JSON.parse(left), JSON.parse(right));
}

/** The first way a value breaks the schema, as a path and a reason, or undefined when it fits. */
export function schemaViolation(value: unknown, schema: JsonSchemaSubset, path = "$"): string | undefined {
  const { type, properties, required, items, enum: values, additionalProperties } = schema as { type?: string; properties?: Record<string, JsonSchemaSubset>; required?: string[]; items?: JsonSchemaSubset; enum?: unknown[]; additionalProperties?: false };
  const actual = typeOf(value);
  if (type !== undefined && !(type === actual || (type === "integer" && actual === "number" && Number.isInteger(value)) || (type === "number" && actual === "number"))) return `${path}: expected ${type}, got ${actual}`;
  if (values && !values.some(candidate => same(candidate, value))) return `${path}: not one of the allowed values`;
  if ("const" in schema && !same(schema["const"], value)) return `${path}: not the required value`;
  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) return `${path}: below the minimum`;
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) return `${path}: above the maximum`;
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema["minLength"] === "number" && length < schema["minLength"]) return `${path}: shorter than minLength`;
    if (typeof schema["maxLength"] === "number" && length > schema["maxLength"]) return `${path}: longer than maxLength`;
  }
  if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) return `${path}: fewer than minItems entries`;
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) return `${path}: more than maxItems entries`;
    if (items) for (let i = 0; i < value.length; i++) { const bad = schemaViolation(value[i], items, `${path}[${i}]`); if (bad) return bad; }
  }
  if (isObject(value)) {
    for (const name of required ?? []) if (!Object.prototype.hasOwnProperty.call(value, name)) return `${path}: missing required property '${name.slice(0, 40)}'`;
    for (const [name, sub] of Object.entries(properties ?? {})) if (Object.prototype.hasOwnProperty.call(value, name)) { const bad = schemaViolation(value[name], sub, `${path}.${name}`); if (bad) return bad; }
    if (additionalProperties === false) for (const name of Object.keys(value)) if (!Object.prototype.hasOwnProperty.call(properties ?? {}, name)) return `${path}: unexpected property '${name.slice(0, 40)}'`;
  }
  return undefined;
}
