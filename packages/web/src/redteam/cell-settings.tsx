import { useState } from "react";
import { Check, Copy, Link, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Markdown } from "@/console/markdown";
import { usePersistentState } from "@/lib/use-persistent-state";
import { cn } from "@/lib/utils";
import { Popover } from "@/ui/components/popover";
import { toast } from "@/ui/components/toast";
import { cellLink, cellText, DEFAULT_CELL_SETTINGS, DISPLAY_RANGES, prettyJson, readCellSettings, TRUNCATE_LIMITS, type CellSettings } from "./report";

/** Browser storage key of the cell settings (scoped per backend by usePersistentState). Bump the version when the shape changes. */
export const CELL_SETTINGS_KEY = "redteam-cell-settings:v1";

/** The matrix cell settings, kept in localStorage; a stored value of the wrong shape reads as the defaults. */
export function useCellSettings(): [CellSettings, (patch: Partial<CellSettings>) => void] {
  const [stored, setStored] = usePersistentState<unknown>(CELL_SETTINGS_KEY, DEFAULT_CELL_SETTINGS);
  const settings = readCellSettings(stored);
  return [settings, patch => setStored((previous: unknown) => readCellSettings({ ...readCellSettings(previous), ...patch }))];
}

const SWITCHES: readonly (readonly [keyof CellSettings, string])[] = [
  ["wrap", "Wrap lines"], ["markdown", "Render Markdown"], ["prettyJson", "Pretty-print JSON"], ["tokens", "Show tokens"], ["latency", "Show latency"], ["cost", "Show cost"],
];

/** The settings popover next to Columns: truncate length and the display switches. Changes apply at once and persist. */
export function CellSettingsButton({ settings, onChange }: { settings: CellSettings; onChange: (patch: Partial<CellSettings>) => void }) {
  const [length, setLength] = useState(String(settings.truncate));
  const commit = () => { const value = Number(length); if (Number.isFinite(value) && length.trim()) onChange({ truncate: value }); setLength(String(readCellSettings({ truncate: value }).truncate)); };
  return <Popover onOpenChange={open => { if (open) setLength(String(settings.truncate)); }}>
    <Popover.Trigger render={<Button type="button" variant="outline" size="sm" aria-label="Cell settings" />}><Settings2 className="size-4" />Display</Popover.Trigger>
    <Popover.Content align="end" className="w-64 max-h-[75dvh] max-w-[90vw] gap-3 overflow-y-auto">
      <Popover.Title>Cell display</Popover.Title>
      <label className="flex items-center justify-between gap-2 text-sm">Truncate at
        <Input type="number" inputMode="numeric" min={TRUNCATE_LIMITS.min} max={TRUNCATE_LIMITS.max} step={10} aria-label="Truncate at (characters)" className="h-7 w-24 tabular-nums" value={length}
          onChange={event => setLength(event.target.value)} onBlur={commit} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); commit(); } }} />
      </label>
      {(["zoom", "thumbnail"] as const).map(key => {
        const { label, unit, min, max, step } = DISPLAY_RANGES[key];
        const value = settings[key] + unit;
        return <label key={key} className="grid grid-cols-[1fr_auto] items-center gap-1 text-sm">{label}<span className="tabular-nums text-muted-foreground-1">{value}</span>
          <input type="range" aria-label={label} aria-valuetext={value} className="col-span-2 w-full accent-foreground" min={min} max={max} step={step} value={settings[key]} onChange={event => onChange({ [key]: event.target.valueAsNumber })} />
        </label>;
      })}
      {SWITCHES.map(([name, label]) => <label key={name} className="flex items-center justify-between gap-2 text-sm">{label}
        <Switch aria-label={label} checked={settings[name] as boolean} onCheckedChange={next => onChange({ [name]: next })} />
      </label>)}
      <Button type="button" size="sm" variant="ghost" className="self-start" onClick={() => { onChange(DEFAULT_CELL_SETTINGS); setLength(String(DEFAULT_CELL_SETTINGS.truncate)); }}>Reset</Button>
    </Popover.Content>
  </Popover>;
}

/** Output text under the settings. Markdown goes through the console renderer, which drops raw HTML and loads remote images only on click. */
export function CellOutput({ text, settings, full = false, className }: { text: string; settings: CellSettings; full?: boolean; className?: string }) {
  const shown = full ? (settings.prettyJson ? prettyJson(text) : text) : cellText(text, settings);
  if (!shown) return null;
  if (settings.markdown) return <div className={cn("min-w-0 text-[11px] leading-4", !full && !settings.wrap && "line-clamp-2", className)}><Markdown text={shown} /></div>;
  return <span className={cn("min-w-0 break-words", full || settings.wrap ? "whitespace-pre-wrap" : "line-clamp-2", className)}>{shown}</span>;
}

async function copy(text: string, what: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { toast({ kind: "error", title: `${what} not copied`, description: "The browser refused clipboard access." }); return false; }
}

function CopyButton({ text, label, icon }: { text: () => string; label: string; icon: "copy" | "link" }) {
  const [copied, setCopied] = useState(false);
  const Icon = copied ? Check : icon === "link" ? Link : Copy;
  return <Button type="button" variant="outline" size="sm" onClick={() => void copy(text(), label).then(ok => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1500); } })}>
    <Icon aria-hidden="true" className="size-4" />{copied ? "Copied" : label}
  </Button>;
}

/** Copy output and Copy link for one result in the cell sheet. */
export function CellActions({ output, rowKey }: { output: string; rowKey: string }) {
  return <div className="flex flex-wrap gap-2">
    {output ? <CopyButton text={() => output} label="Copy output" icon="copy" /> : null}
    <CopyButton text={() => cellLink(window.location.href, rowKey)} label="Copy link" icon="link" />
  </div>;
}
