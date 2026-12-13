import { X } from "lucide-react";
import { STORAGE_KEYS } from "@/lib/storage";
import { usePersistentState } from "@/lib/use-persistent-state";
import { LATEST_RELEASE } from "@/lib/releases";
import { showWhatsNewCard } from "@/lib/whats-new";
import { useOpenWhatsNew } from "@/lib/use-open-whats-new";
import { Button } from "@/ui/components/button";
import { ReleaseHero } from "@/components/whats-new-dialog";

/** Sidebar entry for the newest release. Opening or dismissing it marks the version as seen. */
export function SidebarWhatsNewCard() {
  const open = useOpenWhatsNew();
  const [seen, setSeen] = usePersistentState<string>(STORAGE_KEYS.whatsNewSeen, "");
  if (!showWhatsNewCard(LATEST_RELEASE.version, seen)) return null;
  return (
    <section aria-label="What's new" className="group/whats-new relative overflow-hidden rounded-(--radius-card) border-[0.5px] border-border-2 bg-card text-[13px] leading-[1.3] text-foreground">
      <button type="button" onClick={open} className="block w-full text-left outline-none focus-visible:outline-ring-inset">
        <span className="block h-16 overflow-hidden"><ReleaseHero release={LATEST_RELEASE} /></span>
        <span className="block truncate px-3 pt-2 font-medium">What’s new in {LATEST_RELEASE.version}</span>
        <span className="block truncate px-3 pb-2 text-xs text-muted-foreground-1">{LATEST_RELEASE.title}</span>
      </button>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Dismiss what's new in ${LATEST_RELEASE.version}`} onClick={() => setSeen(LATEST_RELEASE.version)} className="absolute top-1.5 right-1.5 size-6 bg-background/85 text-muted-foreground-2"><X strokeWidth={1.5} aria-hidden="true" /></Button>
    </section>
  );
}
