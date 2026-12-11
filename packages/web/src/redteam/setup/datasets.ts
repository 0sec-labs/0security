/** The `datasets` block with allowUnpinned set while an unpinned dataset is picked, and dropped when none is. Other keys are kept. */
export function withUnpinned(block: Record<string, unknown> | null | undefined, on: boolean): Record<string, unknown> | null {
  const { allowUnpinned: _drop, ...rest } = block ?? {};
  const next = on ? { ...rest, allowUnpinned: true } : rest;
  return Object.keys(next).length ? next : null;
}
