import { useMemo, useRef, useState } from "react";
import { Boxes, KeyRound, Upload } from "lucide-react";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { readInventory, type InventoryKind, type InventoryReport } from "./inventory-model";

const inventories = {
  software: {
    title: "Supply chain", format: "SBOM", icon: Boxes,
    summary: "Review software components, versions and licenses.",
    columns: ["Component", "Version", "License"],
    command: "0security sbom generate . -o sbom.cdx.json",
  },
  crypto: {
    title: "Cryptography", format: "CBOM", icon: KeyRound,
    summary: "Review cryptographic assets and post-quantum standards reported by Foxguard.",
    columns: ["Asset", "Type", "PQC standard"],
    command: "foxguard pqc . --format cbom --output cbom.cdx.json",
  },
};

export function InventoryPage({ kind, state }: {
  kind: InventoryKind;
  state: [InventoryReport | undefined, (report: InventoryReport | undefined) => void];
}) {
  const { title, format, icon: Icon, summary, columns, command } = inventories[kind];
  const input = useRef<HTMLInputElement>(null);
  const [report, setReport] = state;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(50);
  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return report?.rows.filter(row => Object.values(row).some(value => value.toLowerCase().includes(term))) ?? [];
  }, [report, search]);

  async function open(file: File) {
    setError("");
    setBusy(true);
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error("Choose a file up to 20 MB.");
      const rows = readInventory(JSON.parse(await file.text()), kind);
      setReport({ name: file.name, rows });
      setSearch("");
      setLimit(50);
    } catch (cause) {
      setError(cause instanceof Error && !(cause instanceof SyntaxError) ? cause.message : "Could not read this JSON file.");
    } finally {
      setBusy(false);
    }
  }

  return <>
    <PageHeader title={title} summary={summary} actions={<>
      <input hidden type="file" accept=".json,application/json" ref={input} onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) void open(file);
      }} />
      <Button variant="accent" size="sm" disabled={busy} onClick={() => input.current?.click()}>
        <Upload />{busy ? "Reading…" : "Open " + format}
      </Button>
    </>} />
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!report ? <section className="flex flex-col items-center rounded-md border border-border-1 bg-card px-6 py-10 text-center">
      <Icon aria-hidden="true" className="mb-4 size-7 text-muted-foreground-1" />
      <h2 className="font-medium">Open a CycloneDX {format}</h2>
      <p className="mt-1 text-sm text-muted-foreground-1">Choose a JSON file or generate one in your project folder.</p>
      <code className="mt-5 inline-block min-w-0 rounded-md bg-secondary px-3 py-2 text-left text-xs break-all">{command}</code>
      <p className="mt-5 text-xs text-muted-foreground-1">Files stay in this browser. Up to 20 MB.</p>
    </section> : <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="break-all font-medium">{report.name}</h2>
        <Button size="sm" variant="outline" onClick={() => { setReport(undefined); setError(""); }}>Close file</Button>
      </div>
      <Input type="search" aria-label="Filter inventory" placeholder="Filter inventory" value={search} onChange={event => { setSearch(event.target.value); setLimit(50); }} />
      <p role="status" className="text-sm text-muted-foreground-1">{rows.length} of {report.rows.length} {kind === "crypto" ? "cryptographic assets" : "software components"}</p>
      {rows.length > 0 && <table className="w-full table-fixed text-left text-sm">
        <thead><tr>{columns.map(label => <th key={label} className="py-2 font-medium text-muted-foreground-1">{label}</th>)}</tr></thead>
        <tbody>{rows.slice(0, limit).map((row, index) => <tr key={index} className="border-t border-border-1">
          {[row.name, row.type, row.detail].map((value, i) => <td key={i} className="py-3 pr-3 break-all">{value || "—"}</td>)}
        </tr>)}</tbody>
      </table>}
      {rows.length > limit && <Button variant="outline" onClick={() => setLimit(limit + 50)}>Show more</Button>}
      {kind === "crypto" && <p className="text-xs text-muted-foreground-1">A dash means the report lists no standard. It does not indicate whether migration is required.</p>}
    </section>}
  </>;
}
