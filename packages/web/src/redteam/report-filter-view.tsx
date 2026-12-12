import { useId, useMemo, useState } from "react";
import { ListFilter, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Popover } from "@/ui/components/popover";
import { availableFields, fieldValues, FILTER_GROUPS, filterField, filterLabel, OPERATORS, takesValue, validFilter, type FilterOperator, type ReportFilter } from "./report-filter";
import type { Row, RunKind } from "./types";

/** The "Filter" button: pick a field, an operator and a value, then Add. Fields and value suggestions come from this run's rows. */
export function FilterBuilder({ rows, kind, onAdd }: { rows: readonly Row[]; kind: RunKind; onAdd: (filter: ReportFilter) => void }) {
  const fields = useMemo(() => availableFields(rows, kind), [rows, kind]);
  const [open, setOpen] = useState(false);
  const [fieldId, setFieldId] = useState("");
  const field = fields.find(item => item.id === fieldId) ?? fields[0];
  const operators = field ? OPERATORS[field.kind] : [];
  const [op, setOp] = useState<FilterOperator>("is");
  const operator = operators.some(([value]) => value === op) ? op : operators[0]?.[0] ?? "is";
  const [value, setValue] = useState("");
  const suggestions = useMemo(() => (field ? fieldValues(rows, field.id) : []), [rows, field]);
  const listId = useId();
  const filter = field ? validFilter({ field: field.id, op: operator, value }) : null;
  const add = () => { if (!filter) return; onAdd(filter); setValue(""); setOpen(false); };
  if (!fields.length) return null;
  const options = FILTER_GROUPS.flatMap(([group, label]) => fields.filter(item => item.group === group).map(item => ({ value: item.id, label: `${label}: ${item.label}` })));

  return <Popover open={open} onOpenChange={setOpen}>
    <Popover.Trigger render={<Button type="button" variant="outline" size="sm" />}><ListFilter className="size-4" />Filter</Popover.Trigger>
    <Popover.Content align="start" className="w-80 gap-2">
      <Popover.Title>Add a filter</Popover.Title>
      <form className="flex flex-col gap-2" onSubmit={event => { event.preventDefault(); add(); }}>
        <Select aria-label="Field" size="sm" value={field?.id ?? ""} onValueChange={next => { setFieldId(next); setValue(""); }} options={options} />
        <Select aria-label="Operator" size="sm" value={operator} onValueChange={next => setOp(next as FilterOperator)} options={operators.map(([item, label]) => ({ value: item, label }))} />
        {takesValue(operator) ? <>
          <Input aria-label="Value" autoComplete="off" spellCheck={false} placeholder={field?.kind === "number" ? "Number" : "Value"} inputMode={field?.kind === "number" ? "decimal" : undefined}
            list={suggestions.length ? listId : undefined} value={value} onChange={event => setValue(event.target.value)} />
          {suggestions.length ? <datalist id={listId}>{suggestions.map(item => <option key={item} value={item} />)}</datalist> : null}
        </> : null}
        <Button type="submit" size="sm" disabled={!filter}>Add</Button>
      </form>
    </Popover.Content>
  </Popover>;
}

/** The active filters as removable chips, combined with AND. */
export function FilterChipRow({ filters, kind, onRemove, onClear }: { filters: readonly ReportFilter[]; kind: RunKind; onRemove: (index: number) => void; onClear: () => void }) {
  if (!filters.length) return null;
  return <div role="group" aria-label="Filters" className="flex flex-wrap items-center gap-1.5">
    <span className="w-20 shrink-0 text-xs text-muted-foreground-2">Filters</span>
    {filters.map((filter, index) => {
      const label = filterLabel(filter, kind);
      return <Button key={`${index}:${label}`} type="button" size="sm" variant="chip" title={`Remove ${label}`} aria-label={`Remove filter ${label}`} onClick={() => onRemove(index)}>
        <span className={filterField(filter.field)?.kind === "number" ? "tabular-nums" : undefined}>{label}</span><X aria-hidden="true" className="size-3" />
      </Button>;
    })}
    {filters.length > 1 ? <Button type="button" size="sm" variant="ghost" onClick={onClear}>Clear all</Button> : null}
  </div>;
}
