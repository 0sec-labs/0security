import { ChevronRight, Terminal } from "lucide-react";
import { CopyButton } from "@/console/panel/views/evidence";
import { Disclosure } from "@/ui/components/disclosure";

/** Fixed recipes for the default project file. Never interpolate URL parameters into a shell command. */
export function TestingCommand({ improve = false }: { improve?: boolean }) {
  const command = improve
    ? "0 improve --config evaluation.yaml --variants 2 --rounds 2"
    : "0 test --config evaluation.yaml";
  return <Disclosure className="group/recipe w-full max-w-xl text-center" triggerClassName="text-xs text-muted-foreground-1 hover:text-foreground"
    summary={<span className="inline-flex items-center gap-1.5"><Terminal className="size-3.5" />Run from the CLI<ChevronRight className="size-3 transition-transform group-data-[expanded]/recipe:rotate-90 motion-reduce:transition-none" /></span>}
    contentClassName="mt-2 space-y-2 text-left">
    <div className="flex items-center justify-between gap-2 rounded-md border border-border-1 bg-background py-1 pl-3 pr-1">
      <code className="break-words text-xs">{command}</code><CopyButton text={command} label="command" />
    </div>
    <p className="text-xs text-muted-foreground-1">{improve
      ? "Use one baseline prompt and a generation model. Each round can incur model charges."
      : "Run in your project folder. Replace evaluation.yaml with your saved config."}</p>
  </Disclosure>;
}
