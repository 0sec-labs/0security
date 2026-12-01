import { readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { isRemovedProviderId, isRemovedProviderModel } from "../state/provider-status.js";
import { exportChatConversation } from "../state/chat-export.js";
import { ConsoleGatewayError } from "./console-gateway-types.js";
import type { OperatorQuestionAnswer, OperatorQuestionRequest } from "@0/engine";
import { SecurityWorkflowBindingsSchema } from "@0/engine/shared";
import type {
  ConsoleJsonValue, ConsoleMessageInput, ConsolePublicExport, ConsolePublicMessage, ConsoleRuntimeSelection, ConsoleSessionConfiguration,
  ConsoleUserAttribution, ConsoleWorkerPolicy, DesktopConsoleAutonomyMode, DesktopConsoleDecisionResponse, DesktopConsoleOperatorAnswer, DesktopConsoleRole,
} from "@0/engine/shared";

export const MAX_MESSAGE_LENGTH = 1_000_000;
export const MAX_TARGET_LENGTH = 4_096;
export const MAX_OPERATOR_TEXT_LENGTH = 8_000;
const ROLES: Record<string, true> = { discovery: true, attack: true, verify: true, report: true, audit: true, review: true };
export function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
export function object(value: unknown, label: string): Record<string, unknown> {
  if (!record(value)) throw new ConsoleGatewayError(`${label} must be an object.`, 400);
  return value;
}
export function allowedKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new ConsoleGatewayError("Unsupported input field.", 400);
}
export function text(value: unknown, label: string, max: number, empty = false): string {
  if (typeof value !== "string") throw new ConsoleGatewayError(`${label} must be a string.`, 400);
  const result = value.trim();
  if ((!empty && !result) || result.length > max || result.includes("\u0000")) throw new ConsoleGatewayError(`${label} ${!result ? "cannot be empty" : `must be at most ${max} characters and contain no NUL`}.`, 400);
  return result;
}
/** The retired access field: any value is accepted and ignored; there is one mode. */
export function mode(_value: unknown): DesktopConsoleAutonomyMode {
  return "changes";
}
export function role(value: unknown): DesktopConsoleRole {
  if (typeof value !== "string" || !Object.hasOwn(ROLES, value)) throw new ConsoleGatewayError("Unsupported console role.", 400);
  return value as DesktopConsoleRole;
}
export function runtimeSelection(value: unknown): ConsoleRuntimeSelection {
  const raw = object(value, "Runtime selection");
  allowedKeys(raw, ["providerId", "model", "agentModels", "singleModel", "autoRoute", "reasoningEffort", "cyberAccessProgram"]);
  const result: ConsoleRuntimeSelection = {};
  if (raw.cyberAccessProgram !== undefined) {
    if (raw.cyberAccessProgram !== null && !["standard", "daybreak_blue", "daybreak_red"].includes(raw.cyberAccessProgram as string)) throw new ConsoleGatewayError("Unsupported cyber access program.", 400);
    result.cyberAccessProgram = raw.cyberAccessProgram as ConsoleRuntimeSelection["cyberAccessProgram"];
  }
  for (const key of ["providerId", "model", "reasoningEffort"] as const) if (raw[key] !== undefined) result[key] = text(raw[key], key, 256);
  for (const key of ["singleModel", "autoRoute"] as const) if (raw[key] !== undefined) {
    if (typeof raw[key] !== "boolean") throw new ConsoleGatewayError(`${key} must be a boolean.`, 400);
    result[key] = raw[key];
  }
  // A saved chat may still name a provider that is no longer supported (Cline,
  // Copilot, Gemini Code Assist). Open it on whatever connection is configured
  // instead of failing; the stored record itself is left untouched.
  if (isRemovedProviderId(result.providerId)) { delete result.providerId; if (isRemovedProviderModel(result.model)) delete result.model; }
  if (raw.agentModels !== undefined) {
    const models = object(raw.agentModels, "Role models");
    if (Object.keys(models).length > 32) throw new ConsoleGatewayError("Too many role model overrides.", 400);
    result.agentModels = Object.fromEntries(Object.entries(models).map(([key, value]) => [text(key, "Role", 64), text(value, "Role model", 256)]));
  }
  return result;
}
export function workerPolicy(value: unknown): ConsoleWorkerPolicy {
  const parsed = z.object({
    allowedTools: z.array(z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)).max(512).refine(names => new Set(names).size === names.length).optional(),
    allowedHttpMethods: z.array(z.enum(["GET", "HEAD", "OPTIONS", "POST", "PUT", "DELETE", "PATCH"])).max(7).refine(methods => new Set(methods).size === methods.length).optional(),
    maxTurns: z.number().int().min(1).max(10_000).optional(),
  }).strict().safeParse(value);
  if (!parsed.success) throw new ConsoleGatewayError("Invalid agent policy.", 400);
  return parsed.data;
}
/** Resume can retain or narrow a stored ceiling, never widen it. */
export function intersectWorkerPolicy(stored: ConsoleWorkerPolicy | undefined, requested: ConsoleWorkerPolicy | undefined): ConsoleWorkerPolicy | undefined {
  if (!stored) return requested;
  if (!requested) return structuredClone(stored);
  return {
    ...(stored.allowedTools !== undefined || requested.allowedTools !== undefined ? { allowedTools: stored.allowedTools === undefined ? requested.allowedTools : requested.allowedTools === undefined ? stored.allowedTools : stored.allowedTools.filter(name => requested.allowedTools!.includes(name)) } : {}),
    ...(stored.allowedHttpMethods !== undefined || requested.allowedHttpMethods !== undefined ? { allowedHttpMethods: stored.allowedHttpMethods === undefined ? requested.allowedHttpMethods : requested.allowedHttpMethods === undefined ? stored.allowedHttpMethods : stored.allowedHttpMethods.filter(method => requested.allowedHttpMethods!.includes(method)) } : {}),
    ...(stored.maxTurns !== undefined || requested.maxTurns !== undefined ? { maxTurns: Math.min(stored.maxTurns ?? Infinity, requested.maxTurns ?? Infinity) } : {}),
  };
}
export function configuration(value: unknown): ConsoleSessionConfiguration {
  const raw = object(value, "Configuration");
  allowedKeys(raw, ["title", "autonomyMode", "runtime", "workspacePath", "modelSource", "webSearchEnabled", "workerPolicy"]);
  const result: ConsoleSessionConfiguration = {};
  if (raw.workerPolicy !== undefined) result.workerPolicy = workerPolicy(raw.workerPolicy);
  if (raw.webSearchEnabled !== undefined) result.webSearchEnabled = z.boolean().parse(raw.webSearchEnabled);
  if (raw.modelSource !== undefined) result.modelSource = z.object({ kind: z.literal("local"), grantId: z.string().uuid() }).strict().parse(raw.modelSource);
  if (raw.workspacePath !== undefined) result.workspacePath = text(raw.workspacePath, "Workspace folder", MAX_TARGET_LENGTH);
  if (raw.title !== undefined) result.title = text(raw.title, "Title", 200);
  if (raw.autonomyMode !== undefined) result.autonomyMode = mode(raw.autonomyMode);
  if (raw.runtime !== undefined) result.runtime = runtimeSelection(raw.runtime);
  return result;
}
export function json(value: unknown, ancestors = new Set<object>()): ConsoleJsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object" || ancestors.has(value)) return null;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => json(entry, ancestors));
    return Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item !== "function" && typeof item !== "symbol" && item !== undefined).map(([key, item]) => [key, json(item, ancestors)]));
  } finally { ancestors.delete(value); }
}
export function publicMessages(messages: readonly unknown[]): ConsolePublicMessage[] {
  return messages.flatMap((value) => {
    if (!record(value) || (value.role !== "user" && value.role !== "assistant")) return [];
    const blocks = typeof value.content === "string" ? [{ type: "text", text: value.content }] : Array.isArray(value.content) ? value.content : [];
    const content: ConsolePublicMessage["content"] = blocks.flatMap((block): ConsolePublicMessage["content"] => {
      if (!record(block)) return [];
      if (block.type === "image" && typeof block.mediaType === "string" && typeof block.data === "string") return [{ type: "image", mediaType: block.mediaType, data: block.data, ...(typeof block.name === "string" ? { name: block.name } : {}) }];
      if (block.type === "text" && typeof block.text === "string") return [{ type: "text", text: block.text }];
      if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string" && record(block.input)) return [{ type: "tool_use", id: block.id, name: block.name, input: json(block.input) as Record<string, ConsoleJsonValue> }];
      if (block.type === "tool_result" && typeof block.tool_use_id === "string" && typeof block.content === "string") return [{ type: "tool_result", tool_use_id: block.tool_use_id, content: block.content, ...(typeof block.is_error === "boolean" ? { is_error: block.is_error } : {}) }];
      return [];
    });
    return content.length ? [{ role: value.role, content }] : [];
  });
}
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export const serverAuthorSchema = z.object({ userId: z.string().min(1).max(256), displayName: z.string().min(1).max(256), proposalId: z.string().min(1).max(256).optional() });
/** Match backwards so repeated prompts, including anonymous turns, retain their own author. */
export function attributedMessages(messages: readonly unknown[], attributions: readonly ConsoleUserAttribution[]): ConsolePublicMessage[] {
  const projected = publicMessages(messages);
  let before = projected.length;
  for (let index = attributions.length - 1; index >= 0; index--) {
    const attribution = attributions[index]!;
    for (let candidate = before - 1; candidate >= 0; candidate--) {
      const message = projected[candidate]!;
      const blocks = message.content.filter(block => block.type === "text");
      if (message.role === "user" && blocks.length && blocks.map(block => block.text).join("") === attribution.text) {
        if (attribution.author) message.author = structuredClone(attribution.author);
        before = candidate; break;
      }
    }
  }
  return projected;
}
export function parseDecisionResponse(value: unknown): DesktopConsoleDecisionResponse {
  const raw = object(value, "Decision response"); allowedKeys(raw, ["approve", "answers"]);
  if (typeof raw.approve !== "boolean") throw new ConsoleGatewayError("Decision response must include an approve boolean.", 400);
  if (raw.answers === undefined) return { approve: raw.approve };
  if (!Array.isArray(raw.answers) || raw.answers.length > 32) throw new ConsoleGatewayError("Decision answers must be an array of at most 32 answers.", 400);
  const answers: DesktopConsoleOperatorAnswer[] = raw.answers.map((value) => {
    const answer = object(value, "Operator answer"); allowedKeys(answer, ["header", "selectedLabels", "customText"]);
    const header = text(answer.header, "Answer header", 200);
    if (answer.selectedLabels !== undefined && (!Array.isArray(answer.selectedLabels) || answer.selectedLabels.length > 100 || !answer.selectedLabels.every((value) => typeof value === "string" && value.length <= 1_024))) throw new ConsoleGatewayError("Selected operator labels must be bounded strings.", 400);
    return { header, ...(answer.selectedLabels !== undefined ? { selectedLabels: answer.selectedLabels as string[] } : {}), ...(answer.customText !== undefined ? { customText: text(answer.customText, "Operator text", MAX_OPERATOR_TEXT_LENGTH, true) } : {}) };
  });
  return { approve: raw.approve, answers };
}
export function validOperatorAnswer(request: OperatorQuestionRequest, response: DesktopConsoleDecisionResponse): OperatorQuestionAnswer | null {
  if (!response.approve) return null;
  if (response.answers?.length !== request.questions.length) return null;
  const byHeader = new Map(response.answers.map((answer) => [answer.header, answer]));
  if (byHeader.size !== request.questions.length) return null;
  for (const question of request.questions) {
    const answer = byHeader.get(question.header); if (!answer) return null;
    const labels = answer.selectedLabels ?? [];
    const allowed = new Set(question.options?.map((option) => option.label) ?? []);
    if (new Set(labels).size !== labels.length || labels.some((label) => !allowed.has(label)) || (!question.multiSelect && labels.length > 1)) return null;
    if (answer.customText && question.options?.length && !question.allowCustom) return null;
    if (!labels.length && !answer.customText?.trim()) return null;
  }
  return { requestId: request.requestId, answers: response.answers };
}
export function publicExport(messages: readonly unknown[]): ConsolePublicExport {
  const exported = exportChatConversation(messages);
  try { return { text: exported.text, messages: JSON.parse(readFileSync(exported.path, "utf8")) as ConsolePublicMessage[] }; }
  finally { rmSync(dirname(exported.path), { recursive: true, force: true }); }
}
export function messageInput(value: unknown): ConsoleMessageInput {
  if (typeof value === "string") return { text: text(value, "Message", MAX_MESSAGE_LENGTH) };
  const raw = object(value, "Message"); allowedKeys(raw, ["text", "mode", "workerId", "attachments"]);
  const result: ConsoleMessageInput = { text: text(raw.text ?? "", "Message", MAX_MESSAGE_LENGTH, true) };
  if (raw.mode !== undefined) {
    if (raw.mode !== "send" && raw.mode !== "queue" && raw.mode !== "steer") throw new ConsoleGatewayError("Unsupported message mode.", 400);
    result.mode = raw.mode;
  }
  if (raw.workerId !== undefined) result.workerId = text(raw.workerId, "Worker ID", 256);
  if (raw.attachments !== undefined) {
    if (!Array.isArray(raw.attachments) || raw.attachments.length > 20) throw new ConsoleGatewayError("Attachments must be an array of at most 20 references.", 400);
    result.attachments = raw.attachments.map((value) => {
      const attachment = object(value, "Attachment"); allowedKeys(attachment, ["kind", "value", "name"]);
      if (attachment.kind !== "path" && attachment.kind !== "text" && attachment.kind !== "image") throw new ConsoleGatewayError("Attachments support explicit local path or text references only.", 400);
      const name = attachment.name === undefined ? undefined : text(attachment.name, "Attachment name", 256);
      if (attachment.kind === "image") {
        const value = text(attachment.value, "Image", 650_000);
        const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
        if (!match || match[2]!.length % 4 !== 0) throw new ConsoleGatewayError("Images must be base64 PNG, JPEG, WebP, or GIF data URLs.", 400);
        const bytes = Buffer.from(match[2]!, "base64");
        const mime = match[1];
        const valid = mime === "image/png" ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
          : mime === "image/jpeg" ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
          : mime === "image/gif" ? /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))
          : bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
        if (!valid || bytes.toString("base64") !== match[2]) throw new ConsoleGatewayError("Image bytes do not match their declared format.", 400);
        return { kind: "image" as const, value, ...(name ? { name } : {}) };
      }
      return { kind: attachment.kind, value: text(attachment.value, "Attachment reference", MAX_MESSAGE_LENGTH), ...(name ? { name } : {}) };
    });
  }
  if ((result.attachments ?? []).reduce((sum, item) => sum + item.value.length, 0) > 650_000) throw new ConsoleGatewayError("Attachments exceed the 650,000 character total limit.", 400);
  const expanded = [result.text, ...(result.attachments ?? []).filter(item => item.kind !== "image").map((item) => item.kind === "path" ? `Local path reference: ${item.value}` : item.value)].filter(Boolean).join("\n\n");
  result.text = text(expanded, "Message", MAX_MESSAGE_LENGTH, result.attachments?.some(item => item.kind === "image") ?? false);
  return result;
}

export const MAX_EVENTS = 2_000;
export const MAX_QUEUED_MESSAGES = 20;
export const ACTIVE_WORKERS: Record<string, true> = { queued: true, running: true, parked: true };

/** Events that represent real conversation activity; passive restore/notice/session events do not count. */
export const ACTIVITY_EVENTS: ReadonlySet<string> = new Set(["user", "text", "assistant-delta", "reasoning-delta", "turn-complete", "tool-start", "tool-result", "queued", "image", "visual", "clear", "decision", "decision-resolved", "compaction"]);
export const SCHEDULE_TOOL_NAMES = new Set(["list_schedules", "create_schedule", "update_schedule", "delete_schedule"]);
export const workflowLaunchSchema = z.object({
  templateId: z.string().trim().min(1).max(160).optional(), workflowId: z.string().trim().min(1).max(160).optional(),
  revision: z.number().int().positive().optional(), target: z.string().trim().min(1).max(4096),
  inputs: SecurityWorkflowBindingsSchema.optional(), allowApply: z.boolean().optional(),
  timeCapMs: z.number().int().positive().max(86_400_000).optional(), costCapUsd: z.number().positive().max(1000).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
}).strict();
/** A reporting deadline, never permission to pretend live work has stopped. */
export const CONSOLE_CANCELLATION_TIMEOUT_MS = 15_000;
