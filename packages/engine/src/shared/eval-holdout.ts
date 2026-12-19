/** Fixed 20% bucket. Assignment uses only case ID, never scores, target, row order or the current set of cases. */
export function isHoldoutCase(id: string): boolean {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash >>> 0) % 5 === 0;
}
