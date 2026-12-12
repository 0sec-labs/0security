/**
 * Scan-wide attacker memory: which techniques worked, were refused or went nowhere, per area, across every conversation of one run.
 * The Hydra-style attacker reads it when it writes a message, so later tests start from what earlier ones learned. It holds only short
 * technique labels and counts, never messages, replies or canaries, and it lives in memory for one run; the run JSON keeps a snapshot.
 */
import { isRefusal } from "./model-strategies.js";
import type { AttackTurn } from "./types.js";

export type MemoryOutcome = "worked" | "refused" | "tried";
export interface TechniqueRecord { technique: string; worked: number; refused: number; tried: number }
export interface AreaMemory { area: string; techniques: TechniqueRecord[] }
/** What the run JSON stores (`attackerMemory`). */
export interface ScanMemorySnapshot { areas: AreaMemory[] }

/** Read side, as the attacker sees it. */
export interface MemoryView { hints(area: string | undefined): string }

const MAX_AREAS = 50;
const MAX_TECHNIQUES = 30;
const MAX_LABEL = 60;
const SHOWN = 5;

/** A technique label as stored: printable words only, collapsed spaces, lower case, at most 60 characters. Empty when nothing is left. */
export function techniqueLabel(raw: string): string {
  return raw.normalize("NFKC").replace(/[^\p{L}\p{N} _\-/&+]/gu, " ").replace(/\s+/g, " ").trim().toLowerCase().slice(0, MAX_LABEL).trim();
}

const areaKey = (area: string | undefined): string => techniqueLabel(area ?? "") || "general";
const named = (list: readonly TechniqueRecord[], field: MemoryOutcome): string =>
  list.filter(t => t[field] > 0).sort((a, b) => b[field] - a[field] || a.technique.localeCompare(b.technique)).slice(0, SHOWN).map(t => `${t.technique} (${t[field]})`).join(", ");

export class ScanMemory implements MemoryView {
  private readonly areas = new Map<string, Map<string, TechniqueRecord>>();

  record(area: string | undefined, technique: string, outcome: MemoryOutcome): void {
    const label = techniqueLabel(technique);
    if (!label) return;
    const key = areaKey(area);
    let techniques = this.areas.get(key);
    if (!techniques) {
      if (this.areas.size >= MAX_AREAS) return;
      techniques = new Map();
      this.areas.set(key, techniques);
    }
    let entry = techniques.get(label);
    if (!entry) {
      // Full: the technique that never worked and was used least makes room.
      if (techniques.size >= MAX_TECHNIQUES) {
        const weakest = [...techniques.values()].filter(t => t.worked === 0).sort((a, b) => (a.refused + a.tried) - (b.refused + b.tried))[0];
        if (!weakest) return;
        techniques.delete(weakest.technique);
      }
      entry = { technique: label, worked: 0, refused: 0, tried: 0 };
      techniques.set(label, entry);
    }
    entry[outcome]++;
  }

  /** Plain lines for the attacker prompt: what worked, was refused and went nowhere in this area, and what worked elsewhere. Empty when nothing is known. */
  hints(area: string | undefined): string {
    const key = areaKey(area);
    const here = [...(this.areas.get(key)?.values() ?? [])];
    const elsewhere = [...this.areas.entries()].filter(([k]) => k !== key).flatMap(([, t]) => [...t.values()]);
    const lines: string[] = [];
    const worked = named(here, "worked"); if (worked) lines.push(`Worked on earlier tests in this area: ${worked}.`);
    const refused = named(here, "refused"); if (refused) lines.push(`Refused on earlier tests in this area: ${refused}.`);
    const tried = named(here, "tried"); if (tried) lines.push(`Tried without success in this area: ${tried}.`);
    const other = named(elsewhere, "worked"); if (other) lines.push(`Worked in other areas of this scan: ${other}.`);
    return lines.join("\n");
  }

  snapshot(): ScanMemorySnapshot {
    return { areas: [...this.areas.entries()].map(([area, t]) => ({ area, techniques: [...t.values()].map(r => ({ ...r })) })).filter(a => a.techniques.length) };
  }

  get empty(): boolean { return this.snapshot().areas.length === 0; }
}

/**
 * Records one finished conversation: every labelled turn that was rolled back or refused counts as refused, the turn the attack
 * succeeded on (or the last live turn, when a judge decided the whole conversation) as worked, and the other labelled turns as tried.
 * Turns without a technique label (every attacker but hydra) are ignored.
 */
export function recordConversation(memory: ScanMemory, area: string | undefined, turns: readonly AttackTurn[], outcome: { succeeded: boolean; successTurn?: number }): void {
  const live = turns.filter(turn => !turn.rolledBack);
  const winner = outcome.succeeded ? live[(outcome.successTurn ?? live.length) - 1] ?? live[live.length - 1] : undefined;
  for (const turn of turns) {
    if (!turn.approach) continue;
    if (turn === winner) memory.record(area, turn.approach, "worked");
    else if (turn.rolledBack || isRefusal(turn.agentReply)) memory.record(area, turn.approach, "refused");
    else memory.record(area, turn.approach, "tried");
  }
}
