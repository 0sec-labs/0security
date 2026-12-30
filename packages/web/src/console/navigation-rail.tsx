import { Sparkles, Boxes, KeyRound, ShieldCheck, BookOpen, CalendarClock, ChevronDown, CodeXml, Database, FileChartColumn, FileText, FlaskConical, History, ScanLine } from "lucide-react";
import { withConfig } from "@/redteam/model";
import { queryKeys } from "@/queries";
import { useEffect, useId, useRef, useState } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { CapyChevronUpIcon, CapyComposeIcon as SquarePen, CapySearchIcon as Search } from "@/ui/icons/capy";
import { PanelLeftIcon } from "@/ui/icons/panel";
import { BrandGlyph } from "@/components/brand-glyph";
import { AccountMenu } from "@/components/team-access";
import { backendRoute } from "@/lib/backend-client";
import { Tooltip } from "@/components/ui/tooltip";
import { openAppSearch } from "@/components/search-events";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { useWorkspaceMode, useSwitchWorkspace } from "@/components/workspace-mode";
import { isEvaluationSetup, newChatPath } from "@/lib/workspace-mode";
import { Button } from "@/components/ui/button";
import {
  sidebarItemClasses,
  SidebarFooter,
  SidebarHeader,
} from "@/ui/components/sidebar";
import { matchShortcut, shortcutAria, shortcutHint } from "@/lib/shortcuts";
import { useBackendApi } from "@/api";
import { WORKSPACE_TOOLS, WORKSPACE_DESTINATIONS, canonicalWorkspacePath, isSidebarDestinationActive } from "@/lib/workspace-navigation";
import { backendRouteHref } from "./chat-host";
import { matchesPreset } from "@/components/findings/findings-model";
import { SidebarCards } from "./sidebar-cards";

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

/** ⇧⌘O opens a new chat in Code Security and ⌘, opens settings from anywhere in the app. */
export function useShellNavigationShortcuts(settingsHref: string) {
  const navigate = useNavigate();
  const mode = useWorkspaceMode();
  const newChatHref = useNewChatHref();
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.repeat) return;
      const key = event.key.toLowerCase();
      if (mode === "appsec" && event.shiftKey && key === "o") {
        event.preventDefault();
        navigate(newChatHref);
      } else if (!event.shiftKey && event.key === ",") {
        event.preventDefault();
        navigate(settingsHref);
      }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [mode, navigate, newChatHref, settingsHref]);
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
  const path = newChatPath(useWorkspaceMode());
  return activeHost === client.backendId ? path : backendRouteHref(activeHost, path);
}

const modes = {
  appsec: { label: "Code Security", description: "Code, dependencies and cryptography", icon: CodeXml },
  ai: { label: "AI Evals", description: "Prompts, datasets and model quality", icon: FlaskConical },
  security: { label: "AI Security", description: "Assessments and model scans", icon: ShieldCheck },
} as const;

function WorkspaceSwitcher({ mobile }: { mobile: boolean }) {
  const mode = useWorkspaceMode();
  const switchTo = useSwitchWorkspace();
  const portal = useRef<HTMLDivElement>(null);
  return <div ref={portal} className="min-w-0 flex-1"><DropdownMenu>
    <DropdownMenu.Trigger aria-label={`Switch workspace: ${modes[mode].label}`} className="-ml-1.5 flex max-w-full min-w-0 items-center gap-1 rounded-md px-1 py-1 text-base font-semibold tracking-tight hover:bg-secondary focus-visible:outline-ring-inset">
      <BrandGlyph className="mr-1 size-6 shrink-0" />
      <span className="truncate">{modes[mode].label}</span>
      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    </DropdownMenu.Trigger>
    <DropdownMenu.Content container={mobile ? portal : undefined} align="start" className="w-72 max-w-[90vw]">
      {(["appsec", "ai", "security"] as const).map(key => {
        const { label, description, icon: Icon } = modes[key];
        return <DropdownMenu.Item key={key} selected={key === mode} onClick={() => switchTo(key)} className="gap-3 px-3 py-2.5">
          <Icon className="size-4 text-muted-foreground-1" aria-hidden="true" />
          <span className="font-medium">{label}<span className="block text-xs font-normal text-muted-foreground-1">{description}</span></span>
        </DropdownMenu.Item>;
      })}
    </DropdownMenu.Content>
  </DropdownMenu></div>;
}

function EvaluationNavigation({ currentPath, config, search }: { currentPath: string; config: string | null; search: URLSearchParams }) {
  const evaluationForm = currentPath === "/redteam/setup" && isEvaluationSetup(search);
  const childActive = /^\/(?:prompts|redteam\/prompts|redteam\/traces)(?:\/|$)/.test(currentPath);
  const [expanded, setExpanded] = useState(childActive);
  const id = useId();
  useEffect(() => {
    if (childActive) setExpanded(true);
    else if (currentPath !== "/redteam") setExpanded(false);
  }, [currentPath, childActive]);
  return <>
    <div className="relative">
      <NavLink className={sidebarItemClasses + " pr-9"} to={withConfig("/redteam", config)} end
        onClick={() => setExpanded(true)}
        data-active={currentPath.startsWith("/redteam/runs/") || evaluationForm || (childActive && !expanded) || undefined}>
        <FileChartColumn aria-hidden="true" />Evaluations
      </NavLink>
      <button type="button" aria-label="Evaluation tools" aria-controls={id} aria-expanded={expanded}
        className="absolute top-0 right-0 flex size-7 items-center justify-center rounded-md text-muted-foreground-1 hover:bg-secondary hover:text-foreground focus-visible:outline-ring-inset"
        onClick={() => setExpanded(open => !open)}>
        <ChevronDown aria-hidden="true" className={"size-3.5 motion-safe:transition-transform " + (expanded ? "" : "-rotate-90")} />
      </button>
    </div>
    <div id={id} inert={!expanded} aria-hidden={!expanded} role="group" aria-label="Evaluation tools"
      className={"grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-200 " + (expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr] opacity-0")}>
      <div className="ml-[15px] min-h-0 space-y-0.5 overflow-hidden border-l border-border-1 pl-1.5">
      <NavLink className={sidebarItemClasses} to="/prompts">Prompt files</NavLink>
      <NavLink className={sidebarItemClasses} to={withConfig("/redteam/prompts", config)}>Prompt library</NavLink>
      <NavLink className={sidebarItemClasses} to={withConfig("/redteam/traces", config)}>Production traces</NavLink>
      </div>
    </div>

  </>;
}

const workspaceTools = WORKSPACE_TOOLS.flatMap(path => WORKSPACE_DESTINATIONS.filter(item => item.to === path));

const toolButton = "grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground-1 transition-colors duration-100 hover:bg-secondary hover:text-foreground focus-visible:outline-ring-inset active:bg-border-1 aria-[current=page]:bg-secondary aria-[current=page]:text-foreground motion-reduce:transition-none [&_svg]:size-4";

function WorkspaceShortcuts({ side }: { side: "top" | "right" }) {
  return workspaceTools.map(({ to, label, icon: Icon }) => (
    <Tooltip key={to} content={label} side={side} delay={side === "right" ? 0 : undefined}>
      <NavLink to={to} aria-label={label} className={toolButton}><Icon aria-hidden="true" /></NavLink>
    </Tooltip>
  ));
}

function WorkspaceFooter({ settingsHref }: { settingsHref: string }) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  return (
    <SidebarFooter>
      <div id={id} role="group" aria-label="Workspace tools" inert={!expanded} aria-hidden={!expanded}
        className={"grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-200 " + (expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr] opacity-0")}>
        <div className="min-h-0 space-y-0.5 overflow-hidden">
          {workspaceTools.map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to} className={sidebarItemClasses}>
              <Icon aria-hidden="true" />{label}
            </NavLink>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-1">
        <AccountMenu compact settingsHref={settingsHref} />
        <div role="group" aria-label="Workspace shortcuts" className="ml-auto flex items-center">
          {expanded ? <span className="px-1 text-xs text-muted-foreground-1">Workspace</span> : <WorkspaceShortcuts side="top" />}
          <Tooltip content={expanded ? "Collapse workspace" : "Show workspace labels"} side="top">
            <button type="button" className={toolButton} aria-controls={id} aria-expanded={expanded}
              aria-label="Workspace" onClick={() => setExpanded(open => !open)}>
              <CapyChevronUpIcon aria-hidden="true" className={"motion-safe:transition-transform " + (expanded ? "rotate-180" : "")} />
            </button>
          </Tooltip>
        </div>
      </div>
    </SidebarFooter>
  );
}

export function ConsoleNavigationRail({
  settingsHref,
  mobile = false,
  onHistorySlot,
  onToggle,
}: {
  settingsHref: string;
  mobile?: boolean;
  onHistorySlot?: (element: HTMLDivElement | null) => void;
  onToggle: () => void;
}) {
  const { getDashboard, client } = useBackendApi();
  const location = useLocation();
  const mode = useWorkspaceMode();
  const currentPath = canonicalWorkspacePath(location.pathname || "/");
  const newChatHref = useNewChatHref();
  const search = new URLSearchParams(location.search);
  const config = currentPath.startsWith("/redteam") || currentPath === "/optimization" ? search.get("config") : null;
  const newChatActive = currentPath === "/chats" && new URLSearchParams(location.search).get("new") === "1";
  const dashboard = useQuery({
    queryKey: queryKeys.dashboard(client.backendId),
    queryFn: getDashboard,
    enabled: mode === "appsec",
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
  const findingCount = dashboard.data?.groups.filter(group => matchesPreset(group, "review")).length ?? 0; // findings waiting on a person
  const active = (to: string) => isSidebarDestinationActive(to, currentPath);

  return (
    <nav aria-label="Command Center navigation" className="flex h-full min-h-0 w-full flex-col pt-2">
      <SidebarHeader>
        <WorkspaceSwitcher mobile={mobile} />
        <div className="ml-auto flex items-center">
          <Tooltip content="Search anything" shortcut="⌘K" side="bottom" delay={650}>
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
          <Tooltip content="Close sidebar" shortcut={shortcutHint("sidebar.toggle")} side="bottom" delay={650}>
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
          {mode === "ai" ? <>
            <EvaluationNavigation currentPath={currentPath} config={config} search={search} />
            <NavLink className={sidebarItemClasses} to={withConfig("/redteam/datasets", config)}><Database aria-hidden="true" />Datasets</NavLink>
            <NavLink className={sidebarItemClasses} to={withConfig("/optimization", config)}><Sparkles aria-hidden="true" />Prompt optimization</NavLink>
            <NavLink className={sidebarItemClasses} to="/redteam/reports"><FileText aria-hidden="true" />Reports</NavLink>
          </> : mode === "security" ? <>
            <NavLink className={sidebarItemClasses} to={withConfig("/redteam/security", config)}
              data-active={currentPath.startsWith("/redteam/runs/") || undefined}><FileChartColumn aria-hidden="true" />Assessments</NavLink>
            <NavLink className={sidebarItemClasses} to={withConfig("/redteam/proofs", config)}><FlaskConical aria-hidden="true" />Proofs</NavLink>
            <NavLink className={sidebarItemClasses} to={withConfig("/redteam/setup", config)}><ShieldCheck aria-hidden="true" />Red teaming</NavLink>
            <NavLink className={sidebarItemClasses} to="/redteam/models"><ScanLine aria-hidden="true" />Model scans</NavLink>
          </> : <>
            <Link to={newChatHref} aria-keyshortcuts="Meta+Shift+O Control+Shift+O" data-active={newChatActive || undefined} className={sidebarItemClasses}>
              <SquarePen aria-hidden="true" />New chat
            </Link>
            <NavLink className={sidebarItemClasses} to={`${settingsHref}${settingsHref.includes("?") ? "&" : "?"}section=git`}>
              <BookOpen aria-hidden="true" />Repositories
            </NavLink>
            {WORKSPACE_DESTINATIONS.filter(item => item.to === "/findings").map(({ to, label, icon: Icon }) => (
              <NavLink key={to} to={to} data-active={active(to) || undefined} className={sidebarItemClasses}>
                <Icon aria-hidden="true" />{label}
                {findingCount > 0 && <span aria-label={`${findingCount} to review`} className="ml-auto text-xs tabular-nums">{findingCount > 99 ? "99+" : findingCount}</span>}
              </NavLink>
            ))}
            <NavLink className={sidebarItemClasses} to="/supply-chain"><Boxes aria-hidden="true" />Supply chain</NavLink>
            <NavLink className={sidebarItemClasses} to="/cryptography"><KeyRound aria-hidden="true" />Cryptography</NavLink>
            <NavLink className={sidebarItemClasses} to="/reports"><FileText aria-hidden="true" />Reports</NavLink>
            <NavLink className={sidebarItemClasses} to="/sentinels">
              <CalendarClock aria-hidden="true" />Automations
            </NavLink>
            <NavLink className={sidebarItemClasses} to="/runs">
              <History aria-hidden="true" />Runs
            </NavLink>
          </>}
        </div>
        <div id="navigation-chat-history" className="flex min-h-32 flex-1 flex-col">
          <div ref={onHistorySlot} className="flex min-h-0 flex-1 flex-col" />
        </div>
      </div>
      <SidebarCards />
      <WorkspaceFooter settingsHref={settingsHref} />
    </nav>
  );
}

const compactPaths = {
  appsec: ["/chats", "/findings", "/supply-chain", "/cryptography", "/reports", "/sentinels", "/runs"],
  ai: ["/redteam", "/optimization", "/redteam/reports"],
  security: ["/redteam/security", "/redteam/proofs", "/redteam/setup", "/redteam/models"],
};

export function CompactNavigation({ onToggle }: { onToggle: () => void }) {
  const mode = useWorkspaceMode();
  const { search } = useLocation();
  const config = new URLSearchParams(search).get("config");


  return (
    <nav aria-label="Compact workspace navigation" className="flex h-full w-12 flex-col items-center gap-1 overflow-y-auto py-3">
      <ConsoleNavigationOpenButton onToggle={onToggle} />
      <Tooltip content="Search anything" shortcut="⌘K" side="right" delay={0}>
        <button className={toolButton} aria-label="Search anything" onClick={event => openAppSearch("all", event.currentTarget)}>
          <Search />
        </button>
      </Tooltip>
      <div className="my-1 h-px w-5 shrink-0 bg-border-1" />
      {WORKSPACE_DESTINATIONS.filter(item => compactPaths[mode].includes(item.to)).map(({ label, to, icon: Icon }) => (
        <Tooltip key={to} content={label} side="right" delay={0}>
          <NavLink end={to === "/redteam"} to={mode === "appsec" ? to : withConfig(to, config)} aria-label={label} className={toolButton}>
            {to === "/redteam/security" ? <FileChartColumn aria-hidden="true" /> : <Icon aria-hidden="true" />}
          </NavLink>
        </Tooltip>
      ))}
      <div role="group" aria-label="Workspace tools" className="mt-auto flex shrink-0 flex-col items-center gap-1 pt-2">
        <div className="mb-1 h-px w-5 bg-border-1" />
        <WorkspaceShortcuts side="right" />
      </div>
    </nav>
  );
}

export function ConsoleNavigationOpenButton({ onToggle }: { onToggle: () => void }) {
  return (
    <Tooltip content="Open sidebar" shortcut={shortcutHint("sidebar.toggle")} side="right" delay={0}>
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
