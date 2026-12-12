/** Helpers of the prompt and dataset library pages: labels, search and lookups. Pure, so they are tested without a browser. */
import type { DatasetEntry, Library, PromptEntry } from "./types";

/** A prompt's name: its newest id, with the others it was also run under. */
export const promptLabel = (prompt: PromptEntry): string => prompt.ids.length > 1 ? `${prompt.ids[0]} (also ${prompt.ids.slice(1).join(", ")})` : prompt.ids[0] ?? prompt.hash;

/** A dataset's name: the dataset files it reads, else its case count and first case ids. */
export function datasetLabel(dataset: DatasetEntry): string {
  if (dataset.sources.length) return dataset.sources.join(", ");
  const shown = dataset.cases.slice(0, 3).join(", ");
  return `${dataset.caseCount} ${dataset.caseCount === 1 ? "case" : "cases"}${shown ? `: ${shown}${dataset.caseCount > 3 ? ", ..." : ""}` : ""}`;
}

const matches = (text: string, parts: string[]): boolean => { const needle = text.trim().toLowerCase(); return !needle || parts.join("\n").toLowerCase().includes(needle); };
export const filterPrompts = (prompts: readonly PromptEntry[], text: string): PromptEntry[] => prompts.filter(p => matches(text, [p.hash, ...p.ids, p.template ?? ""]));
export const filterDatasets = (datasets: readonly DatasetEntry[], text: string): DatasetEntry[] => datasets.filter(d => matches(text, [d.hash, ...d.sources, ...d.cases]));

export const findPrompt = (library: Library | undefined, hash: string): PromptEntry | undefined => library?.prompts.find(p => p.hash === hash);
export const findDataset = (library: Library | undefined, hash: string): DatasetEntry | undefined => library?.datasets.find(d => d.hash === hash);
/** The datasets a prompt was run against. */
export const datasetsOfPrompt = (library: Library, hash: string): DatasetEntry[] => library.datasets.filter(d => d.prompts.includes(hash));
