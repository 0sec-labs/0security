import { BookOpen, CalendarClock, FileChartColumn } from "lucide-react";
import { queryKeys } from "@/queries";
import { v } from "@/lib/vocabulary";
import { useEffect } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { CapyComposeIcon as SquarePen, CapySearchIcon as Search } from "@/ui/icons/capy";
import { PanelLeftIcon } from "@/ui/icons/panel";
import { AccountMenu } from "@/components/team-access";
import { backendRoute } from "@/lib/backend-client";
import { Tooltip } from "@/components/ui/tooltip";
import { openAppSearch } from "@/components/search-events";
import { BrandMark } from "@/components/brand-mark";
import { Button } from "@/components/ui/button";
import {
  sidebarItemClasses,
  SidebarFooter,
  SidebarHeader,
} from "@/ui/components/sidebar";
import { matchShortcut, shortcutAria, shortcutHint } from "@/lib/shortcuts";
import { useBackendApi } from "@/api";
import { SIDEBAR_DESTINATIONS, WORKSPACE_DESTINATIONS, canonicalWorkspacePath, isSidebarDestinationActive } from "@/lib/workspace-navigation";
import { backendRouteHref } from "./chat-host";
import { matchesPreset } from "@/components/findings/findings-model";
import { SidebarCards } from "./sidebar-cards";
import { SentinelSidebarSection } from "@/components/sentinels/sentinel-sidebar-section";

/** ⌘B (or ⇧⌘S) toggles the sidebar from anywhere except formatted editors, where ⌘B is bold. */
export function useSidebarShortcut(toggle: () => void) {
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (!event.repeat && matchShortcut(event)?.handler === "sidebar.toggle") {
        event.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [toggle]);
}

/** ⇧⌘O opens a new chat and ⌘, opens settings from anywhere in the app. */
export function useShellNavigationShortcuts(settingsHref: string) {
  const navigate = useNavigate();
  const newChatHref = useNewChatHref();
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.repeat) return;
      const key = event.key.toLowerCase();
      if (event.shiftKey && key === "o") {
        event.preventDefault();
        navigate(newChatHref);
      } else if (!event.shiftKey && event.key === ",") {
        event.preventDefault();
        navigate(settingsHref);
      }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [navigate, newChatHref, settingsHref]);
}

function useNewChatHref() {
  const { client } = useBackendApi();
  const location = useLocation();
  const requestedHost = new URLSearchParams(location.search).get("host");
  const routeHost = backendRoute(location.pathname).backendId;
  const activeHost =
    requestedHost && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(requestedHost)
      ? requestedHost
      : routeHost !== "local"
        ? routeHost
        : client.backendId;
  return backendRouteHref(activeHost, "/chats?new=1");
}

/** Capy-style sidebar content: brand and actions, chat history, destinations, account. */
export function ConsoleNavigationRail({
  settingsHref,
  onHistorySlot,
  onToggle,
}: {
  settingsHref: string;
  onHistorySlot?: (element: HTMLDivElement | null) => void;
  onToggle: () => void;
}) {
  const { getDashboard, client } = useBackendApi();
  const location = useLocation();
  const route = backendRoute(location.pathname);
  const currentPath = canonicalWorkspacePath(location.pathname.slice(route.basename.length) || "/");
  const newChatHref = useNewChatHref();
  const newChatActive = currentPath === "/chats" && new URLSearchParams(location.search).get("new") === "1";
  const dashboard = useQuery({
    queryKey: queryKeys.dashboard(client.backendId),
    queryFn: getDashboard,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
  const findingCount = dashboard.data?.groups.filter(group => matchesPreset(group, "review")).length ?? 0; // findings waiting on a person
  const destinations = SIDEBAR_DESTINATIONS.flatMap((to) => WORKSPACE_DESTINATIONS.filter((item) => item.to === to));
  const active = (to: string) => isSidebarDestinationActive(to, currentPath);
  const iconLink = "relative inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground-1 outline-none hover:bg-secondary hover:text-foreground focus-visible:outline-ring-inset data-[active]:bg-secondary data-[active]:text-foreground [&_svg]:size-4";

  return (
    <nav aria-label="Command Center navigation" className="flex h-full min-h-0 w-full flex-col pt-2">
      <SidebarHeader>
        <Tooltip content="Home" side="bottom">
          <a
            href={`${route.basename}/redteam`}
            aria-label="0security home"
            className="-ml-1 flex h-(--h-control-sm) shrink-0 items-center justify-center rounded-(--radius-button) px-1 outline-none transition-colors duration-100 hover:bg-secondary focus-visible:outline-ring-inset"
          >
            <BrandMark compact className="size-6" />
          </a>
        </Tooltip>
        <div className="ml-auto flex items-center">
          <Tooltip content="Search anything" shortcut="⌘K" side="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Search anything"
              aria-keyshortcuts="Meta+K Control+K"
              onClick={(event) => openAppSearch("all", event.currentTarget)}
              className="text-muted-foreground-1"
            >
              <Search />
            </Button>
          </Tooltip>
          <Tooltip content={v("New {mission}")} shortcut="⇧⌘O" side="bottom">
            <a href={newChatHref} aria-label={v("New {mission}")} aria-keyshortcuts="Meta+Shift+O Control+Shift+O" data-active={newChatActive || undefined} className={iconLink}>
              <SquarePen aria-hidden="true" />
            </a>
          </Tooltip>
          <Tooltip content="Close sidebar" shortcut={shortcutHint("sidebar.toggle")} side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-keyshortcuts={shortcutAria("sidebar.toggle")}
              aria-label="Close sidebar"
              onClick={onToggle}
              className="text-muted-foreground-1"
            >
              <PanelLeftIcon filled />
            </Button>
          </Tooltip>
        </div>
      </SidebarHeader>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-width:none]">
        <div className="mx-2 my-1 space-y-0.5">
          <NavLink className={sidebarItemClasses} to={`${settingsHref}${settingsHref.includes("?") ? "&" : "?"}section=git`}>
            <BookOpen aria-hidden="true" />Repositories
          </NavLink>
          {destinations.filter(item => item.to === "/findings").map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to} data-active={active(to) || undefined} className={sidebarItemClasses}>
              <Icon aria-hidden="true" />{label}
              {findingCount > 0 && <span aria-label={`${findingCount} to review`} className="ml-auto text-xs tabular-nums">{findingCount > 99 ? "99+" : findingCount}</span>}
            </NavLink>
          ))}
          <NavLink className={sidebarItemClasses} to="/sentinels">
            <CalendarClock aria-hidden="true" />Automations
          </NavLink>
          <NavLink className={sidebarItemClasses} to="/redteam">
            <FileChartColumn aria-hidden="true" />Evals &amp; red team
          </NavLink>
        </div>
        <SentinelSidebarSection />
        <div id="navigation-chat-history" className="flex min-h-32 flex-1 flex-col">
          <div ref={onHistorySlot} className="flex min-h-0 flex-1 flex-col" />
        </div>
      </div>
      <SidebarCards />
      <SidebarFooter className="flex-row items-center justify-between gap-1">
        <AccountMenu compact settingsHref={settingsHref} />
        <div role="group" aria-label="Workspace tools" className="flex flex-1 items-center justify-evenly">
          {destinations.filter(item => item.to !== "/findings" && item.to !== "/redteam").map(({ to, label, icon: Icon }) => (
            <Tooltip key={to} content={label} side="top">
              <NavLink to={to} aria-label={label} data-active={active(to) || undefined} className={iconLink}>
                <Icon aria-hidden="true" />
              </NavLink>
            </Tooltip>
          ))}
        </div>
      </SidebarFooter>
    </nav>
  );
}

/** The one floating control left on the chrome while the sidebar is closed. Search and new chat stay on the palette and shortcuts. */
export function ConsoleNavigationOpenButton({ onToggle }: { onToggle: () => void }) {
  return (
    <Tooltip content="Open sidebar" shortcut={shortcutHint("sidebar.toggle")} side="bottom">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-keyshortcuts={shortcutAria("sidebar.toggle")}
        aria-label="Open sidebar"
        onClick={onToggle}
        className="text-muted-foreground-1"
      >
        <PanelLeftIcon filled={false} />
      </Button>
    </Tooltip>
  );
}
