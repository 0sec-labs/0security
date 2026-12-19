export type InventoryReport = { name: string; modified?: string; rows: ReturnType<typeof readInventory> };
export type InventoryKind = "crypto" | "software";
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" ? value : "";

export function readInventory(data: unknown, kind: InventoryKind) {
  if (!record(data) || data.bomFormat !== "CycloneDX" || !Array.isArray(data.components)) {
    throw new Error("Choose a CycloneDX JSON file with a components list.");
  }
  const rows = [];
  const pending: unknown[] = [...data.components].reverse();
  while (pending.length) {
    const item = pending.pop();
    if (!record(item) || !text(item.name) || !text(item.type)) throw new Error("A component is missing its name or type.");
    if (Array.isArray(item.components)) {
      for (let i = item.components.length - 1; i >= 0; i--) pending.push(item.components[i]);
    }
    if ((item.type === "cryptographic-asset") !== (kind === "crypto")) continue;
    const crypto = record(item.cryptoProperties) ? item.cryptoProperties : {};
    const standard = Array.isArray(item.properties) && item.properties.find(p => record(p) && p.name === "foxguard:nist-standard");
    const licenses = Array.isArray(item.licenses) ? item.licenses.filter(record).map(p =>
      record(p.license) ? text(p.license.id) || text(p.license.name) : text(p.expression)
    ).filter(Boolean).join(", ") : "";
    rows.push({
      name: text(item.name),
      type: kind === "crypto" ? text(crypto.assetType) : text(item.version),
      detail: kind === "crypto" ? text(standard?.value) : licenses,
    });
  }
  return rows;
}
