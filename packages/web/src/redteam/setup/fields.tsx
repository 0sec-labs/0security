import { useId, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { looksLikeValue } from "./model";

export function Field({ label, children, className }: { label: string; children: (id: string) => ReactNode; className?: string }) {
  const id = useId();
  return <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
    <label htmlFor={id} className="text-xs font-medium text-muted-foreground-1">{label}</label>
    {children(id)}
  </div>;
}

export function Section({ title, actions, children, className }: { title: string; actions?: ReactNode; children: ReactNode; className?: string }) {
  return <section className={cn("flex min-w-0 flex-col gap-3", className)}>
    <div className="flex items-center justify-between gap-2"><h2 className="text-sm font-medium">{title}</h2>{actions}</div>
    {children}
  </section>;
}

/** A variable-name input: monospace, flagged when the text looks like a value (key or URL) instead of a name. */
export function EnvInput({ id, value, onChange, placeholder }: { id: string; value: string; onChange: (next: string) => void; placeholder?: string }) {
  const bad = looksLikeValue(value);
  return <Input id={id} className="font-mono" value={value} placeholder={placeholder} spellCheck={false} autoComplete="off" aria-invalid={bad || undefined}
    onChange={event => onChange(event.target.value)} />;
}

/** A list of names as one comma-separated input. */
export function ListInput({ id, value, onChange, placeholder }: { id: string; value: readonly string[]; onChange: (next: string[]) => void; placeholder?: string }) {
  return <Input id={id} className="font-mono" value={value.join(", ")} placeholder={placeholder} spellCheck={false}
    onChange={event => onChange(event.target.value.split(",").map(item => item.trim()).filter((item, index, all) => item !== "" || index === all.length - 1))} />;
}

export function Check({ checked, onChange, children, disabled, className }: { checked: boolean; onChange: (on: boolean) => void; children: ReactNode; disabled?: boolean; className?: string }) {
  return <label className={cn("flex min-w-0 items-start gap-2 rounded-md px-1.5 py-1 text-sm", disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer ui-row-hover", className)}>
    <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    <span className="min-w-0 flex-1 break-words">{children}</span>
  </label>;
}

export function AddButton({ label, onClick }: { label: string; onClick: () => void }) {
  return <Button type="button" variant="ghost" size="sm" onClick={onClick}><Plus aria-hidden="true" />{label}</Button>;
}

export function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return <Button type="button" variant="ghost" size="icon-sm" aria-label={label} onClick={onClick}><X aria-hidden="true" /></Button>;
}

/** Edits one item of a list by index. */
export const patchAt = <T,>(list: readonly T[], index: number, patch: Partial<T>): T[] => list.map((item, i) => (i === index ? { ...item, ...patch } : item));
export const removeAt = <T,>(list: readonly T[], index: number): T[] => list.filter((_item, i) => i !== index);
