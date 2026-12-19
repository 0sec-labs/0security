import { useState } from "react";
import { Sparkles } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { ConfirmDialog } from "@/ui/components/confirm-dialog";
import { useStartJob } from "@/redteam/jobs";
import { savingsOptions, savingsTarget } from "./optimization";
import { withConfig } from "@/redteam/model";

export function GenerateVariants({ config, source }: { config: string | undefined; source: { id: string; configFile: string } | undefined }) {
  const [search] = useSearchParams();
  const [savings, setSavings] = useState("");
  const [guided, setGuided] = useState(false);
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const [count, setCount] = useState("3");
  const { run, pending } = useStartJob();
  const navigate = useNavigate();
  return <>
    <Button size="sm" variant="accent" onClick={() => { setGuided(false); setSavings(savingsTarget(search)); setPath(config || source?.configFile || "evaluation.yaml"); setOpen(true); }}>
      <Sparkles />Auto-improve
    </Button>
    <ConfirmDialog open={open} onOpenChange={setOpen} title="Auto-improve"
      description="Send templates to your generation model, test variants and verify the strongest candidate on held-out cases. Generation and evaluation may incur charges. You decide whether to promote."
      confirmLabel="Generate and run" confirmDisabled={!path.trim()} pending={pending} spinner onConfirm={async () => {
        const file = path.trim();
        if (await run(file, "evals", false, { suggestPrompts: Number(count), ...(guided && source ? { suggestFromRun: source.id } : {}) })) {
          setOpen(false);
          navigate(withConfig("/optimization", file, { savings }));
        }
      }}>
      <label className="flex flex-col gap-2 text-sm">Evaluation config
        <Input value={path} disabled={pending || guided} onChange={event => setPath(event.target.value)} />
      </label>
      <p className="text-xs text-muted-foreground-1">Use a project file with evals and a generation model. <a className="underline" href="https://docs.0.security/prompt-evals/#suggesting-prompt-variants-with-your-own-model" target="_blank" rel="noreferrer">Configuration guide</a></p>
      {source && <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={guided} disabled={pending} onChange={event => {
          setGuided(event.target.checked);
          if (event.target.checked) setPath(config || source.configFile);
        }} />
        <span>Learn from failures in run {source.id.slice(-8)}
          <span className="mt-1 block text-xs text-muted-foreground-1">Also send up to 10 failed check names and counts from development cases. No examples, replies or holdout results go to the generator.</span>
        </span>
      </label>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Select label="Variants per template" value={count} onValueChange={setCount} disabled={pending}
          options={Array.from({ length: 10 }, (_, i) => ({ label: String(i + 1), value: String(i + 1) }))} />
        <Select label="Minimum target savings" value={savings} onValueChange={setSavings} disabled={pending} options={savingsOptions} />
      </div>
      <p className="text-xs text-muted-foreground-1">Savings exclude generation costs. This goal only filters recommendations.</p>
    </ConfirmDialog>
  </>;
}
