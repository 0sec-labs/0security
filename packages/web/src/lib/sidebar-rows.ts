export type SidebarDensity = "comfortable" | "compact";

/** Last path segment of a folder, for the thread chip. */
export function folderName(path: string | undefined): string {
  const parts = (path ?? "").split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

export const folderMonogram = (name: string): string => (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "").toUpperCase();

/** A live thread names its folder `workspacePath`; a saved one `cwd`. Either gives the folder chip. */
export function rowWorkspacePath(session: { workspacePath?: string; cwd?: string }): string | undefined {
  return session.workspacePath ?? session.cwd;
}

export type ThreadSubline = { kind: "needs-you"; text: string; folder: string } | { kind: "place"; folder: string; computer: string };

/** Line 2 of a thread: the accent attention text when waiting on the operator, else its folder and computer. */
export function threadSubline(input: { attention?: string; workspacePath?: string; computer: string }): ThreadSubline {
  if (input.attention) return { kind: "needs-you", text: input.attention, folder: folderName(input.workspacePath) };
  return { kind: "place", folder: folderName(input.workspacePath), computer: input.computer };
}

export type ThreadShelf = "main" | "settled" | "automations";
export const SETTLED_AFTER_MS = 14 * 24 * 3600_000;

/** Which part of the Threads list a thread belongs to: automation runs and Sentinel activations go to Automations, quiet threads untouched for two weeks to Settled. Waiting, open and selected threads stay on the main list. */
export function threadShelf(input: { automation: boolean; waiting: boolean; selected: boolean; timestamp: number; now: number }): ThreadShelf {
  if (input.waiting || input.selected) return "main";
  if (input.automation) return "automations";
  return input.now - input.timestamp > SETTLED_AFTER_MS ? "settled" : "main";
}
