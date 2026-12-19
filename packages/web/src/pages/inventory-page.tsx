import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useBackendApi } from "@/api";
import { queryKeys } from "@/queries";
import { LoadingState } from "@/components/state-panel";
import { Boxes, KeyRound, RefreshCw, Upload } from "lucide-react";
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
  const [local, setReport] = state;
  const { client, webFetchJson } = useBackendApi();
  const project = useQuery({
    queryKey: queryKeys.projectInventory(client.backendId, kind),
    queryFn: ({ signal }) => webFetchJson<{ report: InventoryReport | null }>(`/api/redteam/inventory/${kind}`, { signal }),
    enabled: !local,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const report = local ?? project.data?.report;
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
      setReport({ name: file.name, modified: new Date(file.lastModified).toISOString(), rows });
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
      {!local && <Button size="sm" variant="outline" disabled={project.isFetching} onClick={() => void project.refetch()}>
        <RefreshCw />Refresh
      </Button>}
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
    {!local && project.error && <p role="alert" className="text-sm text-destructive">{project.error.message} {report && "Showing the last successful read."}</p>}
    {!report && project.isLoading ? <LoadingState label={title} /> : !report ? <section className="flex flex-col items-center rounded-md border border-border-1 bg-card px-6 py-10 text-center">
      <Icon aria-hidden="true" className="mb-4 size-7 text-muted-foreground-1" />
      <h2 className="font-medium">No project {format} available</h2>
      <p className="mt-1 text-sm text-muted-foreground-1">Open a CycloneDX JSON file or generate one in the project root.</p>
      <code className="mt-5 inline-block min-w-0 rounded-md bg-secondary px-3 py-2 text-left text-xs break-all">{command}</code>
      <p className="mt-5 text-xs text-muted-foreground-1">Manually opened files stay in this browser. Up to 20 MB.</p>
    </section> : <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="break-all font-medium">{report.name}</h2>
          <p className="mt-1 text-xs text-muted-foreground-1">
            {local ? "Local file" : kind === "software" && report.name !== "sbom.cdx.json" ? "Project root lockfiles only" : "Project report"}
            {report.modified && <> · Last modified <time dateTime={report.modified}>{new Date(report.modified).toLocaleString()}</time></>}
          </p>
        </div>
        {local && <Button size="sm" variant="outline" onClick={() => { setReport(undefined); setError(""); setSearch(""); setLimit(50); }}>Close file</Button>}
      </div>
      <Input type="search" aria-label="Filter inventory" placeholder="Filter inventory" value={search} onChange={event => { setSearch(event.target.value); setLimit(50); }} />
      <p role="status" className="text-sm text-muted-foreground-1">{rows.length} of {report.rows.length} {kind === "crypto" ? "cryptographic assets" : "software components"}</p>
      {!rows.length && <p className="text-sm">{report.rows.length ? "No matches. Try another filter." : "This report lists no matching components."}</p>}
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
