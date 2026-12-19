import { renderTemplateText, templateNames } from "./template.js";
import { varRoot } from "./vars.js";

/** Only declarations are templates. Dependency edges never come from rendered values. */
export function derivedOrder(definitions: Record<string, string>): { names: string[] } | { error: string } {
  const names: string[] = [];
  const active = new Set<string>();
  const done = new Set<string>();
  const visit = (name: string): string | undefined => {
    if (done.has(name)) return;
    if (active.has(name)) return `derivedVars.${name}: cycle (${[...active, name].join(" -> ")})`;
    active.add(name);
    for (const path of templateNames(definitions[name]!, false, true)) {
      const root = varRoot(path);
      if (!Object.hasOwn(definitions, root)) continue;
      const error = visit(root);
      if (error) return error;
    }
    active.delete(name);
    names.push(name);
    done.add(name);
  };
  for (const name of Object.keys(definitions)) {
    const error = visit(name);
    if (error) return { error };
  }
  return { names };
}

/** Populate the cell's private copy of vars, never the original case. */
export function deriveVars(vars: Record<string, string>, definitions: Record<string, string>, limit: number): string | undefined {
  const order = derivedOrder(definitions);
  if ("error" in order) return order.error;
  for (const name of order.names) {
    if (Object.hasOwn(vars, name)) return `derivedVars.${name}: conflicts with an input variable`;
    const result = renderTemplateText(definitions[name]!, vars);
    if (result.error) return `derivedVars.${name}: ${result.error}`;
    if (result.missing.length) return `derivedVars.${name}: missing {{${result.missing[0]}}}`;
    if (result.text.length > limit) return `derivedVars.${name}: exceeds ${limit} characters`;
    vars[name] = result.text;
  }
}
