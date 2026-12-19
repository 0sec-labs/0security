/** Column syntax for spreadsheet authors. Only the tabular reader interprets these headers. */
import { checkName, checkValue, DatasetError, parseCsv } from "../history/dataset.js";
import { ASSERTION_REGISTRY } from "./assertions/catalog.js";
import { splitType } from "./assertions/types.js";
import { METRIC_NAME } from "./metrics.js";

const EXPECTED = /^__expected([1-9][0-9]?)?$/;
const OPTION = /^__config:(__expected(?:[1-9][0-9]?)?):(threshold|weight|metric|ignoreCase)$/;

export function tableHeader(header: string): string {
  const key = header.trim().replace(/^__metadata:/, "__metadata_");
  return OPTION.test(key) ? key : checkName(key);
}

function readSetting(name: string, text: string, where: string): number | boolean | string {
  if (name === "metric") {
    if (!METRIC_NAME.test(text)) throw new DatasetError(`dataset: ${where} must be a metric identifier`);
    return text;
  }
  if (name === "ignoreCase") {
    if (!/^(true|false)$/i.test(text)) throw new DatasetError(`dataset: ${where} must be true or false`);
    return text.toLowerCase() === "true";
  }
  const limit = name === "threshold" ? 1 : 100;
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(text) || Number(text) > limit) throw new DatasetError(`dataset: ${where} must be a number from 0 to ${limit}`);
  return Number(text);
}

/** Use the same primary inputs as the editor. Complex assertions still use __assert. */
function expectedCheck(text: string, where: string): Record<string, unknown> {
  const match = /^([a-zA-Z][a-zA-Z0-9-]*)(?:\(([^)]*)\))?\s*:\s*([\s\S]*)$/.exec(text);
  if (!match) return { type: "equals", value: text };
  const type = match[1]!;
  const split = splitType(type);
  if (!split || split.base === "script") throw new DatasetError(`dataset: ${where} unsupported check ${type.slice(0, 60)}`);
  const field = ASSERTION_REGISTRY[split.base].editor;
  const value = match[3]!;
  const result: Record<string, unknown> = { type };
  if (match[2] !== undefined) result["threshold"] = readSetting("threshold", match[2], where);
  if (split.base === "llm-rubric") result["value"] = value;
  else if (field?.type === "list") {
    let items: string[][];
    try { items = parseCsv(value); } catch { throw new DatasetError(`dataset: ${where} invalid list`); }
    if (items.length !== 1) throw new DatasetError(`dataset: ${where} needs one comma-separated list`);
    result[field.key] = items[0]!.map(item => item.trim());
  } else if (field) {
    if (field.type === "number" && !value) throw new DatasetError(`dataset: ${where} needs a number`);
    result[field.key] = field.type === "number" ? Number(value) : value;
  } else if (value) throw new DatasetError(`dataset: ${where} use __assert for structured options`);
  return result;
}

export function tableSettings(record: Record<string, string>, where: string) {
  const ordinary: Record<string, string> = {};
  const options: { promptPrefix?: string; promptSuffix?: string } = {};
  const defaults: Record<string, unknown> = {};
  const overrides = new Map<string, Record<string, unknown>>();
  const indexed = new Map<string, Record<string, unknown>>();
  for (const [name, raw] of Object.entries(record)) {
    const setting = OPTION.exec(name);
    if (!setting && !EXPECTED.test(name) && !["__metric", "__threshold", "__prefix", "__suffix"].includes(name)) {
      ordinary[name] = raw;
      continue;
    }
    const at = `${where} column ${name}`;
    const text = checkValue(raw, at).trim();
    if (!text) continue;
    if (name === "__prefix" || name === "__suffix") options[name === "__prefix" ? "promptPrefix" : "promptSuffix"] = raw;
    else if (EXPECTED.test(name)) indexed.set(name, expectedCheck(text, at));
    else {
      const key = setting?.[2] ?? name.slice(2);
      const value = readSetting(key, text, at);
      const target = setting?.[1];
      if (!target || target === "__expected") {
        if (defaults[key] !== undefined) throw new DatasetError(`dataset: ${at} sets the default ${key} twice`);
        defaults[key] = value;
      }
      else overrides.set(target, { ...overrides.get(target), [key]: value });
    }
  }
  for (const column of overrides.keys()) {
    if (!indexed.has(column)) throw new DatasetError(`dataset: ${where} has options for an empty or missing ${column}`);
  }
  const assertions = [...indexed].map(([name, check]) => ({ ...check, ...overrides.get(name) }));
  return { ordinary, options, defaults, assertions };
}


/** Row-wide score thresholds apply to scored checks. Binary checks keep their exact verdicts. */
export function tableCheck(check: Record<string, unknown>, defaults: Record<string, unknown>): Record<string, unknown> {
  const split = typeof check["type"] === "string" && splitType(check["type"]);
  if (split && !ASSERTION_REGISTRY[split.base].scored && defaults["threshold"] !== undefined) {
    const { threshold: _threshold, ...rest } = defaults;
    return { ...rest, ...check };
  }
  return { ...defaults, ...check };
}
