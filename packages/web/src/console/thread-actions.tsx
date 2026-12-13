import { Download, Eraser, ExternalLink, Link2, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Tooltip } from "@/components/ui/tooltip";
import { v } from "@/lib/vocabulary";
import { toast } from "@/ui/components/toast";
import { CapyCloseIcon, CapyCopyIcon, CapyMoreIcon, CapySparkleIcon } from "@/ui/icons/capy";
import { backendRouteHref } from "./chat-host";

interface ThreadActionsProps {
  backendId: string;
  sessionId: string;
  saved: boolean;
  readOnly: boolean;
  busy: boolean;
  canExport: boolean;
  onRename: () => void;
  onRegenerate: () => void;
  onExport: (copy: boolean) => void;
  onConfirm: (action: "clear" | "close" | "delete" | "delete-live") => void;
}

function Divider() {
  return <div role="separator" className="-mx-1 my-1 h-px shrink-0 bg-border-1" />;
}

export function ThreadActions({
  backendId, sessionId, saved, readOnly, busy, canExport, onRename, onRegenerate, onExport, onConfirm,
}: ThreadActionsProps) {
  // The address bar may belong to a different dock pane. Link only to this thread on its own host.
  const href = backendRouteHref(backendId, `/chats/${saved ? "saved/" : ""}${encodeURIComponent(sessionId)}`);
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(new URL(href, window.location.origin).href);
      toast({ title: "Link copied", kind: "success", durationMs: 2000 });
    } catch {
      toast({ title: "Couldn’t copy link", description: "Open in a new tab and copy the address.", kind: "error" });
    }
  };
  const editable = !saved && !readOnly;
  return (
    <DropdownMenu>
      <Tooltip content={v("{Mission} menu")}>
        <DropdownMenu.Trigger
          aria-label={v("{Mission} menu")}
          className="flex size-7 items-center justify-center rounded-[var(--radius-control)] hover:bg-muted focus-visible:outline-ring-inset"
        >
          <Button type="button" variant="ghost" size="icon-sm">
            <CapyMoreIcon className="size-4" />
          </Button>
        </DropdownMenu.Trigger>
      </Tooltip>
      <DropdownMenu.Content align="end" className="w-56 [&_svg]:size-4">
        <DropdownMenu.Group aria-label="Links">
          <DropdownMenu.Item icon={<ExternalLink />} render={<a href={href} target="_blank" rel="noopener noreferrer" />}>
            Open in new tab
          </DropdownMenu.Item>
          <DropdownMenu.Item icon={<Link2 />} onClick={() => void copyLink()}>Copy link</DropdownMenu.Item>
        </DropdownMenu.Group>
        {editable && (
          <>
            <Divider />
            <DropdownMenu.Group aria-label="Title">
              <DropdownMenu.Item icon={<Pencil />} onClick={onRename}>{v("Rename {mission}")}</DropdownMenu.Item>
              <DropdownMenu.Item disabled={!canExport || busy} icon={<CapySparkleIcon />} onClick={onRegenerate}>
                Regenerate title
              </DropdownMenu.Item>
            </DropdownMenu.Group>
          </>
        )}
        <Divider />
        <DropdownMenu.Group aria-label="Transcript">
          <DropdownMenu.Item disabled={!canExport} icon={<CapyCopyIcon />} onClick={() => onExport(true)}>
            {v("Copy {mission}")}
          </DropdownMenu.Item>
          <DropdownMenu.Item disabled={!canExport} icon={<Download />} onClick={() => onExport(false)}>Export</DropdownMenu.Item>
        </DropdownMenu.Group>
        {!readOnly && (
          <>
            <Divider />
            <DropdownMenu.Group aria-label={v("Manage {mission}")}>
              {!saved && (
                <>
                  <DropdownMenu.Item disabled={!canExport} icon={<Eraser />} onClick={() => onConfirm("clear")}>
                    {v("Clear {mission}")}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item icon={<CapyCloseIcon />} onClick={() => onConfirm("close")}>
                    {v("Close {mission}")}
                  </DropdownMenu.Item>
                </>
              )}
              <DropdownMenu.Item variant="danger" icon={<Trash2 />} onClick={() => onConfirm(saved ? "delete" : "delete-live")}>
                {v("Delete {mission}")}
              </DropdownMenu.Item>
            </DropdownMenu.Group>
          </>
        )}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
