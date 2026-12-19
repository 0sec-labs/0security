import { useState } from "react";
import { Sparkles } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { ConfirmDialog } from "@/ui/components/confirm-dialog";
import { useStartJob } from "@/redteam/jobs";
import { withConfig } from "@/redteam/model";

export function GenerateVariants({ config }: { config: string | undefined }) {
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const [count, setCount] = useState("3");
  const { run, pending } = useStartJob();
  const navigate = useNavigate();
  return <>
    <Button size="sm" variant="accent" onClick={() => { setPath(config || "evaluation.yaml"); setOpen(true); }}>
      <Sparkles />Generate variants
    </Button>
    <ConfirmDialog open={open} onOpenChange={setOpen} title="Generate and evaluate variants"
      description="Your generation model receives each prompt template. The configured targets evaluate the originals and variants on the same cases. Provider charges may apply."
      confirmLabel="Generate and run" confirmDisabled={!path.trim()} pending={pending} spinner onConfirm={async () => {
        const file = path.trim();
        if (await run(file, "evals", false, { suggestPrompts: Number(count) })) {
          setOpen(false);
          navigate(withConfig("/optimization", file));
        }
      }}>
      <label className="flex flex-col gap-2 text-sm">Evaluation config
        <Input value={path} disabled={pending} onChange={event => setPath(event.target.value)} />
      </label>
      <p className="text-xs text-muted-foreground-1">Use a project file with evals and a generation model. <a className="underline" href="https://docs.0.security/prompt-evals/#suggesting-prompt-variants-with-your-own-model" target="_blank" rel="noreferrer">Configuration guide</a></p>
      <Select label="Variants per template" value={count} onValueChange={setCount} disabled={pending}
        options={Array.from({ length: 10 }, (_, i) => ({ label: String(i + 1), value: String(i + 1) }))} />
    </ConfirmDialog>
  </>;
}
