import { useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
import { useBackendApi } from "@/api";
import { backendStorageKey } from "@/lib/backend-client";
import { parseJson, storage } from "@/lib/storage";
import { useTeamAccess } from "./team-access";
import type { EvaluationSummary } from "./evaluation-report";

const digest = /^[a-f0-9]{64}$/;
export function comparable(a: EvaluationSummary, b: EvaluationSummary): boolean {
  return a.kind === b.kind && a.completed > 0 && a.completed === a.planned &&
    b.completed === b.planned && a.planned === b.planned &&
    !!a.matchKey && digest.test(a.matchKey) && a.matchKey === b.matchKey;
}

const count = z.int().nonnegative();
const counts = z.object({ passed: count, failed: count, inconclusive: count });
const totals = { completed: count, planned: count, matchKey: z.string().regex(digest).optional() };
// Parse on writes too. Zod objects strip unknown keys, including any attached source material.
const summarySchema = z.discriminatedUnion("kind", [
  z.object({
    ...totals, kind: z.literal("Evaluation"), verdict: z.boolean(),
    comparison: z.object({ regressions: count, improvements: count }).optional(),
    rows: z.tuple([z.object({ label: z.literal("Security"), counts }), z.object({ label: z.literal("Utility"), counts })]),
  }),
  z.object({
    ...totals, kind: z.literal("Prompt evaluation"), verdict: z.boolean().optional(),
    rows: z.tuple([z.object({ label: z.literal("Cases"), counts })]),
  }),
  z.object({
    ...totals, kind: z.literal("Assessment report"),
    rows: z.array(z.object({ label: z.enum(["Critical", "High", "Medium", "Low", "Info", "Unspecified"]), counts })).max(6),
  }),
]).refine(({ completed, planned, rows }) => completed <= planned &&
  new Set(rows.map(row => row.label)).size === rows.length &&
  rows.reduce((sum, { counts: c }) => sum + c.passed + c.failed + c.inconclusive, 0) === completed);

const nameSchema = z.string().trim().min(1).max(100);
const entrySchema = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/), name: nameSchema, savedAt: count.max(8.64e15), summary: summarySchema,
});
type Entry = { id: string; name: string; savedAt: number; summary: EvaluationSummary };

function decode(raw: string | null): Entry[] {
  const data = parseJson<unknown>(raw, []);
  if (!Array.isArray(data)) return [];
  const ids = new Set<string>();
  return data.flatMap(item => {
    // Saved entries from before the rename stored attack reports as "LLM red team".
    const normalized = item && typeof item === "object" && !Array.isArray(item) &&
      (item as { summary?: { kind?: unknown } }).summary?.kind === "LLM red team"
      ? { ...item, summary: { ...(item as { summary: Record<string, unknown> }).summary, kind: "Assessment report" } }
      : item;
    const result = entrySchema.safeParse(normalized);
    if (!result.success || ids.has(result.data.id)) return [];
    ids.add(result.data.id);
    return [result.data];
  });
}

export function evaluationLibrary(backendId: string, user?: { workspaceId: string; userId: string } | null) {
  const scope = user ? `account:${JSON.stringify([user.workspaceId, user.userId])}:` : "";
  const key = backendStorageKey(backendId, `${scope}evaluation-library:v1`);
  const read = () => storage.readText(key);
  const subscribe = (notify: () => void) => {
    const changed = (event: StorageEvent) => { if (!event.key || event.key === key) notify(); };
    window.addEventListener("storage", changed);
    window.addEventListener(key, notify);
    return () => {
      window.removeEventListener("storage", changed);
      window.removeEventListener(key, notify);
    };
  };
  const write = (entries: Entry[]): string | undefined => {
    if (!storage.writeJson(key, entries)) return "Couldn’t update saved summaries. Check browser storage and available space.";
    window.dispatchEvent(new Event(key));
  };
  const save = (name: string, summary: EvaluationSummary): string | undefined => {
    const label = nameSchema.safeParse(name);
    if (!label.success) return "Enter a name of 1 to 100 characters.";
    const checked = summarySchema.safeParse(summary);
    if (!checked.success) return "Choose a valid report to save.";
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
    return write([{ id, name: label.data, savedAt: Date.now(), summary: checked.data }, ...decode(read())]);
  };
  const remove = (id: string) => write(decode(read()).filter(entry => entry.id !== id));
  return { read, subscribe, save, remove };
}

export function useEvaluationLibrary() {
  const { client } = useBackendApi();
  const { user } = useTeamAccess();
  const library = useMemo(() => evaluationLibrary(client.backendId, user), [client.backendId, user]);
  const raw = useSyncExternalStore(library.subscribe, library.read, () => null);
  const entries = useMemo(() => decode(raw), [raw]);
  return { entries, save: library.save, remove: library.remove };
}
