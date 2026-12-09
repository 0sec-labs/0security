import type { ToolCall } from "../types.js";
import type { NativeContentBlock, NativeToolDef } from "../../runtime/types.js";

/** Select literal local reads for scheduling. This does not authorize shell execution. */
export function isPiWorkspaceRead(call: ToolCall): boolean {
  if (call.name !== "bash" || typeof call.arguments?.command !== "string") return false;
  const command = call.arguments.command;
  if (command === "pwd" || command === "ls"
      || command === "GIT_NO_LAZY_FETCH=1 git --no-pager rev-parse --verify HEAD") return true;
  const prefix = /^(?:cat(?: -n)?|(?:head|tail)(?: -[nc] [1-9][0-9]{0,5})?|ls(?: -d)?|wc -[cl]|nl -ba) (?:-- )?/.exec(command)
    ?? /^grep -Fn -- '[a-zA-Z0-9_ .:/=-]{1,128}' /.exec(command)
    ?? /^GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff (?:--cached --no-ext-diff --no-textconv|--no-ext-diff --no-textconv HEAD~1 HEAD) -- /.exec(command)
    ?? /^GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs -c core\.fsmonitor=false ls-files --stage -- /.exec(command)
    ?? /^GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-tree (?:-l )?HEAD -- /.exec(command)
    ?? /^GIT_NO_LAZY_FETCH=1 git --no-pager cat-file blob HEAD:/.exec(command)
    ?? /^sed -n '[1-9][0-9]{0,5}(?:,[1-9][0-9]{0,5})?p' (?:-- )?/.exec(command);
  if (!prefix) return false;
  const operand = command.slice(prefix[0].length);
  if (operand.startsWith("'") && operand.endsWith("'")) {
    return isListedWorkspaceEditPath(operand.slice(1, -1));
  }
  return isLiteralWorkspacePath(operand);
}

/** A literal relative file path. The host still resolves and authorizes it. */
function isLiteralWorkspacePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const path = value.replace(/^\.\//, "");
  return /^[a-zA-Z0-9_]/.test(path) && !/[^a-zA-Z0-9_./-]/.test(path)
    && path.split("/").every(segment => segment.length > 0 && !segment.startsWith("."));
}

/** File edit paths are passed directly to the host, without shell parsing. */
export function isListedWorkspaceEditPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const path = value.replace(/^\.\//, "");
  return /^[\p{L}\p{N}_]/u.test(path) && !/[^\p{L}\p{N}\p{M}_./ ()\[\]-]/u.test(path)
    && path.split("/").every(segment => segment.length > 0 && !segment.startsWith(".") && !/[. ]$/.test(segment));
}

type NativeCall = Extract<NativeContentBlock, { type: "tool_use" }>;

function listedValues(schema: unknown): readonly unknown[] | undefined {
  return schema && typeof schema === "object" && "enum" in schema && Array.isArray(schema.enum) ? schema.enum : undefined;
}

export function hasListedPiWorkspaceReads(schema: unknown): boolean {
  const commands = listedValues(schema);
  return !!commands?.length && commands.every(command => isPiWorkspaceRead({ name: "bash", arguments: { command } }));
}

export function hasListedPiWorkspaceEdits(schema: unknown): boolean {
  const paths = listedValues(schema);
  return !!paths?.length && paths.every(isListedWorkspaceEditPath);
}

/** The advertised command or path enum also binds calls handled by the host. */
export function violatesWorkspaceToolSelection(call: ToolCall, definition: NativeToolDef | undefined): boolean {
  const argument = call.name === "bash" ? "command" : call.name === "str_replace" ? "path" : undefined;
  if (!argument) return false;
  const allowed = listedValues(definition?.input_schema.properties[argument]);
  return allowed !== undefined && !allowed.includes(call.arguments[argument]);
}

export function hasPiConsoleWorkspaceEditSchema(schema: unknown): boolean {
  return hasListedPiWorkspaceEdits(schema) || (listedValues(schema) === undefined
    && !!schema && typeof schema === "object" && "type" in schema && schema.type === "string");
}

export function isPiConsoleWorkspaceCall(call: ToolCall, definition: NativeToolDef | undefined): boolean {
  const properties = definition?.input_schema.properties;
  if (call.name === "bash") return hasListedPiWorkspaceReads(properties?.command) || isPiWorkspaceRead(call);
  return call.name === "str_replace" && hasPiConsoleWorkspaceEditSchema(properties?.path);
}

export function validPiWorkspaceRead(block: NativeCall, definition: NativeToolDef): boolean {
  if (!isPiWorkspaceRead({ name: block.name, arguments: block.input })) return false;
  const properties = definition.input_schema.properties;
  if (Object.keys(block.input).some(key => (key !== "command" && key !== "timeout") || !Object.hasOwn(properties, key))) return false;
  if (Object.hasOwn(block.input, "timeout") && !Number.isFinite(block.input.timeout)) return false;
  const command = properties.command;
  return !command || typeof command !== "object" || !("enum" in command)
    || (Array.isArray(command.enum) && command.enum.includes(block.input.command));
}

export function workspaceEditPaths(definition: NativeToolDef | undefined): readonly unknown[] | undefined {
  return listedValues(definition?.input_schema.properties.path);
}

export function validPiWorkspaceEdit(block: NativeCall, definition: NativeToolDef): boolean {
  const { path, old_string, new_string, replace_all } = block.input;
  const properties = definition.input_schema.properties;
  const paths = workspaceEditPaths(definition);
  return typeof path === "string" && path.trim().length > 0
    && (paths === undefined || (isListedWorkspaceEditPath(path) && paths.includes(path)))
    && typeof old_string === "string" && typeof new_string === "string"
    && (replace_all === undefined || typeof replace_all === "boolean")
    && Object.keys(block.input).every(key => Object.hasOwn(properties, key)
      && ["path", "old_string", "new_string", "replace_all"].includes(key));
}
