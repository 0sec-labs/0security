import { useEffect, useState } from "react";
import { ArrowUpRight, ChevronLeft, ChevronRight } from "lucide-react";
import { STORAGE_KEYS } from "@/lib/storage";
import { usePersistentState } from "@/lib/use-persistent-state";
import { LATEST_RELEASE, RELEASES, RELEASES_URL, type Release } from "@/lib/releases";
import { onOpenWhatsNew, releaseIndex } from "@/lib/whats-new";
import { Button } from "@/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/ui/components/dialog";
import { ReleaseArt } from "./release-art";

export function ReleaseHero({ release }: { release: Release }) {
  return release.image
    ? <img src={release.image} alt="" decoding="async" className="size-full object-cover" />
    : <ReleaseArt version={release.version} />;
}

export function WhatsNewDialog({ open, onOpenChange, version, onVersionChange }: { open: boolean; onOpenChange: (open: boolean) => void; version: string; onVersionChange: (version: string) => void }) {
  const index = releaseIndex(version);
  const release = RELEASES[index]!;
  const older = RELEASES[index + 1];
  const newer = RELEASES[index - 1];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 p-0 sm:max-w-[460px] [&_[data-slot=dialog-close]]:bg-background/90">
        <div className="aspect-[3/1] overflow-hidden"><ReleaseHero release={release} /></div>
        <div className="px-5 pt-4 pb-3">
          <DialogDescription className="text-xs tabular-nums">Version {release.version} · {release.date}</DialogDescription>
          <DialogTitle className="mt-1 mb-3 text-lg leading-tight">{release.title}</DialogTitle>
          <div key={release.version} className="divide-y divide-border-1">
            {release.highlights.map(item => (
              <details key={item.title} className="group">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-2 text-sm hover:text-primary-ink [&::-webkit-details-marker]:hidden">
                  {item.title}
                  <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground-1 group-open:rotate-90" />
                </summary>
                <p className="pb-3 text-sm leading-5 text-muted-foreground wrap-anywhere">{item.text}</p>
              </details>
            ))}
          </div>
        </div>
        <div className="grid border-t border-border-1 px-3 py-2 grid-cols-[1fr_auto_1fr] items-center gap-2 text-xs">
          <Button type="button" variant="ghost" size="sm" className="justify-self-start" disabled={!older} onClick={() => older && onVersionChange(older.version)} aria-label={older ? `Previous version ${older.version}` : "No previous version"}>
            <ChevronLeft strokeWidth={1.5} aria-hidden="true" /><span className="max-sm:sr-only">Previous</span>
          </Button>
          <Button type="button" variant="ghost" size="sm" render={<a href={RELEASES_URL} target="_blank" rel="noreferrer noopener" />}>All releases<ArrowUpRight strokeWidth={1.5} aria-hidden="true" /></Button>
          <Button type="button" variant="ghost" size="sm" className="justify-self-end" disabled={!newer} onClick={() => newer && onVersionChange(newer.version)} aria-label={newer ? `Next version ${newer.version}` : "Already on the latest version"}>
            <span>Next</span><ChevronRight strokeWidth={1.5} aria-hidden="true" />
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Release notes only open on request. */
export function WhatsNewHost() {
  const [, setSeen] = usePersistentState<string>(STORAGE_KEYS.whatsNewSeen, "");
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState(LATEST_RELEASE.version);
  useEffect(() => onOpenWhatsNew(next => {
    setVersion(next);
    setOpen(true);
    setSeen(LATEST_RELEASE.version);
  }), [setSeen]);

  return <WhatsNewDialog open={open} version={version} onVersionChange={setVersion} onOpenChange={setOpen} />;
}
