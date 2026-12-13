import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { IDockviewHeaderActionsProps, IDockviewPanelHeaderProps, IDockviewPanelProps } from "dockview-react";
import { MessageSquare, Plus, X } from "lucide-react";
import { isBlankMissionTitle } from "@/lib/vocabulary";
import { Tooltip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { PICKER_PREFIX, ViewMenuContent, useOpenViewIds, usePanelViews, viewDefinition, viewIdOfPanel } from "./panel";

export const Slots = createContext<Record<string, ReactNode>>({ chat: null });
export function Slot({ api }: IDockviewPanelProps) {
  const slots = useContext(Slots);
  return (
    <div data-dock-panel-id={api.id} className={`console-dock-slot console-dock-${api.id}`}>
      {slots[api.id]}
    </div>
  );
}
export function AddTab({ containerApi, group, activePanel }: IDockviewHeaderActionsProps) {
  const add = () => {
    const existing = group.panels.find(panel => panel.id.startsWith(PICKER_PREFIX));
    if (existing) return existing.api.setActive();
    containerApi.addPanel({
      id: PICKER_PREFIX + crypto.randomUUID(),
      title: "New tab",
      component: "picker",
      tabComponent: "tab",
      params: { source: activePanel?.id },
      position: { referenceGroup: group.id, direction: "within" },
    });
  };
  return <div className="console-dock-actions">
    <Tooltip content="New tab">
      <Button aria-label="New tab" variant="ghost" size="icon-sm" onClick={add}><Plus /></Button>
    </Tooltip>
  </div>;
}

export function ViewPicker({ api, containerApi }: IDockviewPanelProps) {
  const { counts, agents, openView } = usePanelViews();
  const open = useOpenViewIds(containerApi);
  const close = useContext(ClosePanel);
  const dismiss = () => close?.(api);
  return <ViewMenuContent counts={counts} agents={agents} openViews={open} onDismiss={dismiss}
    onSelect={id => {
      dismiss();
      openView(id);
    }}
  />;
}

export function HeaderActions({ activePanel, group }: IDockviewHeaderActionsProps) {
  const slots = useContext(Slots);
  const source = activePanel?.id.startsWith(PICKER_PREFIX) ? activePanel.params?.source : activePanel?.id;
  // A compact group can share its header with a view. Never guess between multiple threads.
  const chats = group.panels.filter(panel => panel.id.startsWith("chat"));
  const owner = source?.startsWith("chat") ? source : chats.length === 1 ? chats[0].id : undefined;
  return <div className="console-dock-actions">{owner && slots[`actions:${owner}`]}</div>;
}
export const ClosePanel = createContext<((api: IDockviewPanelHeaderProps["api"]) => void) | undefined>(undefined);
export const ClosePrimary = createContext<(() => void) | undefined>(undefined);
export function Tab({ api, params, containerApi }: IDockviewPanelHeaderProps) {
  const slots = useContext(Slots);
  const closePrimary = useContext(ClosePrimary);
  const closePanel = useContext(ClosePanel);
  const [title, setTitle] = useState(api.title);
  useEffect(() => {
    const listener = api.onDidTitleChange((event) => setTitle(event.title));
    return () => listener.dispose();
  }, [api]);
  // A lone draft hides the tab strip until the thread has a title.
  const [solo, setSolo] = useState(false);
  useEffect(() => {
    const update = () => {
      const panels = api.group?.panels ?? [];
      const visible = panels.filter(
        (panel) =>
          !(
            panel.id === "chat" &&
            panel.params?.closable !== true &&
            panels.some((other) => other.id.startsWith("chat:"))
          ),
      );
      setSolo(visible.length === 1 && visible[0].id === api.id && api.id.startsWith("chat"));
    };
    update();
    const subs = [
      containerApi.onDidAddPanel(update),
      containerApi.onDidRemovePanel(update),
      containerApi.onDidLayoutChange(update),
      api.onDidGroupChange(update),
    ];
    return () => subs.forEach((sub) => sub.dispose());
  }, [api, containerApi]);
  const viewId = viewIdOfPanel(api.id);
  const label = title || (viewId ? viewDefinition(viewId).title : "Conversation");
  const closable = viewId ? viewId !== "overview" : api.id !== "chat" || params?.closable === true;
  const owner = typeof params?.backendId === "string" ? params.backendId : undefined;
  const emptyPlaceholder = api.id === "chat" && !closable && Object.keys(slots).some((key) => key.startsWith("chat:"));
  const draft = solo && api.id === "chat" && isBlankMissionTitle(label);
  const Icon = api.id.startsWith(PICKER_PREFIX) ? Plus : viewId ? viewDefinition(viewId).icon : MessageSquare;
  return (
    <div
      className="console-dock-tab"
      data-picker={api.id.startsWith(PICKER_PREFIX) || undefined}
      data-solo={solo || undefined}
      data-draft={draft || undefined}
      data-empty-placeholder={emptyPlaceholder || undefined}
    >
      <Icon className="console-dock-tab-icon" aria-hidden="true" />
      <Tooltip
        content={
          owner ? (
            <>
              <span>{label}</span>
              <span className="block text-muted-foreground">Host: {owner}</span>
            </>
          ) : (
            label
          )
        }
      >
        <span className="console-dock-tab-label">{label}</span>
      </Tooltip>
      {closable && !solo && (
        <Tooltip content={owner ? `Close view on ${owner}` : "Close view"}>
          <Button
            variant="ghost"
            size="icon-xs"
            type="button"
            aria-label={`Close ${label}`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              if (api.id === "chat") closePrimary?.();
              else closePanel?.(api);
            }}
          >
            <X size={13} />
          </Button>
        </Tooltip>
      )}
    </div>
  );
}
