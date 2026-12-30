import type { InventoryReport } from "./inventory-model";
import { RunMetricsPage } from "@/pages/run-metrics-page";
import { WhatsNewHost } from "@/components/whats-new-dialog";
import { usePendingGate } from "@/lib/pending-gate";
import { queryKeys } from "@/queries";
import { pollInterval } from "@/lib/polling";
import { v } from "@/lib/vocabulary";
import { Suspense, useEffect, useEffectEvent, useRef, useState } from "react";
import { Navigate, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBackendApi } from "@/api";
import { AppShell } from "@/components/app-shell";
import type { SearchMode, SearchRequest } from "@/components/search-events";
import { ConversationSkeleton } from "@/console/loading-state";
import { DashboardPanelProvider } from "@/components/dashboard-panel";
import { MissionNotifications } from "@/console/mission-notifications";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { Button } from "@/components/ui/button";
import {
  CommandPalette, ConsolePage, FindingsApiAccessPage, FindingsPage, PageFallback, SavedConversationPage,
  OptimizationPage, EvaluationsPage, ExtensionsPage, ModelScanPage, ModelScansPage, PromptPage, PromptsPage, RedteamDatasetFilePage, RedteamDatasetPage, RedteamDatasetsPage, RedteamPromptPage, RedteamPromptsPage, RedteamProofPage, RedteamProofsPage, RedteamRunPage, RedteamRunsPage, RedteamTracesPage, InventoryPage, ReportsPage, RunsPage, RedteamSetupPage, SkillCatalogDetailPage, SentinelPage, SentinelsPage, SkillsPage, TeamSettingsPage, WebConsoleControlsPage, WorkersPage, routeForPath, useRoutePrefetch,
} from "@/pages/lazy-pages";
import { useWorkspaceMode } from "@/components/workspace-mode";
import { isEvaluationSetup, workspaceHome } from "@/lib/workspace-mode";
import { NotFoundPage } from "@/pages/not-found-page";
import { matchShortcut } from "@/lib/shortcuts";
import { LEGACY_REDIRECTS } from "@/lib/workspace-navigation";
import { RoutedPageShell } from "@/components/page-shell";
import { usePageTitle } from "@/lib/page-title";
import { RouteErrorBoundary } from "@/components/route-error-boundary";

export function OperationsApp() {
  const mode = useWorkspaceMode();
  const { client, getDashboard, getFindingFamily } = useBackendApi();
  const location = useLocation();
  const cache = useQueryClient();
  useRoutePrefetch(target => {
    // Data for the hovered target: the findings list for the Findings link, one finding's detail for its row.
    if (target.kind === "finding") void cache.prefetchQuery({ queryKey: queryKeys.findingFamily(client.backendId, target.fingerprint), queryFn: () => getFindingFamily(target.fingerprint), staleTime: 10_000 });
    else if (routeForPath(target.pathname) === "findings") void cache.prefetchQuery({ queryKey: queryKeys.dashboard(client.backendId), queryFn: getDashboard, staleTime: 5_000 });
  });
  usePageTitle(location.pathname);
  const findingsVisible = /^\/findings(?:\/|$)/.test(location.pathname);
  const searchReturnFocus = useRef<HTMLElement | null>(null);
  const rememberSearchFocus = () => { searchReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; };
  // Imported inventories live only for this backend session, across workspace switches.
  const software = useState<InventoryReport>();
  const crypto = useState<InventoryReport>();
  const [inventoryHost, setInventoryHost] = useState(client.backendId);
  if (client.backendId !== inventoryHost) {
    setInventoryHost(client.backendId);
    software[1](undefined);
    crypto[1](undefined);
  }
  const [searchMode, setSearchMode] = useState<SearchMode>("all");
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Mounted on first open and kept, so cmdk and the palette stay out of every route's first load.
  const [paletteMounted, setPaletteMounted] = useState(false);
  useEffect(() => { if (paletteOpen) setPaletteMounted(true); }, [paletteOpen]);
  const dashboardQuery = useQuery({ queryKey: queryKeys.dashboard(client.backendId), queryFn: getDashboard, enabled: findingsVisible || paletteOpen, refetchInterval: query => pollInterval(query.state.data?.scans.some(scan => scan.status === "running") ?? true, 5000, 30_000) });
  const handleHotkey = useEffectEvent((event: KeyboardEvent) => {
    const hit = matchShortcut(event);
    if (hit?.handler !== "palette.toggle") return;
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      if (!paletteOpen) rememberSearchFocus();
      setSearchMode("all");
      setPaletteOpen((value) => !value);
    } else if (!paletteOpen && !document.querySelector("[data-search-owner]")) {
      event.preventDefault();
      rememberSearchFocus();
      setSearchMode("all");
      setPaletteOpen(true);
    }
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleHotkey(event);
    const openSearch = (event: Event) => {
      const request = (event as CustomEvent<SearchRequest>).detail;
      rememberSearchFocus();
      if (request.returnFocus) searchReturnFocus.current = request.returnFocus;
      setSearchMode(request.mode === "chats" ? "chats" : "all");
      setPaletteOpen(true);
    };
    window.addEventListener("keydown", listener);
    window.addEventListener("zero:open-search", openSearch);
    return () => { window.removeEventListener("keydown", listener); window.removeEventListener("zero:open-search", openSearch); };
  }, [handleHotkey]);

  const legacyRedirect = ({ from, to, keep }: typeof LEGACY_REDIRECTS[number]) => (
    <Navigate to={{ pathname: keep === "path" ? `${to}${location.pathname.slice(from.length)}` : to, ...(keep === "none" ? {} : { search: location.search, hash: location.hash }) }} replace />
  );
  // /redteam/setup stays for red-teaming; old evaluation setup links move to /evals/setup.
  const legacySetup = isEvaluationSetup(new URLSearchParams(location.search))
    ? <Navigate to={{ pathname: "/evals/setup", search: location.search, hash: location.hash }} replace />
    : <RedteamSetupPage />;
  const loadingDashboard = usePendingGate(dashboardQuery.isLoading) || dashboardQuery.isLoading;
  const dashboard = dashboardQuery.data;
  const startChat = (
    <Button variant="accent" size="sm" render={<NavLink to="/chats" />}>{v("Start {a mission}")}</Button>
  );
  const findings = loadingDashboard ? <LoadingState label="Loading" /> : dashboardQuery.error ? <ErrorState error={dashboardQuery.error} /> : dashboard ? <FindingsPage dashboard={dashboard} /> : <EmptyState title="No findings yet" action={startChat} />;
  return (
    <DashboardPanelProvider>
      <MissionNotifications />
      <WhatsNewHost />
      <AppShell>
        {paletteMounted && <RouteErrorBoundary silent resetKey={String(paletteOpen)}><Suspense fallback={null}><CommandPalette returnFocus={searchReturnFocus} mode={searchMode} onModeChange={setSearchMode} open={paletteOpen} onOpenChange={setPaletteOpen} dashboard={dashboard} /></Suspense></RouteErrorBoundary>}
        <RouteErrorBoundary resetKey={location.pathname}>
        <Suspense fallback={<PageFallback />}>
        <Routes>
          <Route path="/" element={<Navigate to={workspaceHome[mode]} replace />} />
          <Route element={<RoutedPageShell />}>
            <Route path="/chats" element={<Suspense fallback={null}><ConsolePage /></Suspense>} />
            <Route path="/chats/:sessionId" element={<Suspense fallback={<ConversationSkeleton />}><ConsolePage /></Suspense>} />
            <Route path="/chats/saved/:savedId" element={<Suspense fallback={<ConversationSkeleton />}><SavedConversationPage /></Suspense>} />
            {["connections", "models", "settings", "doctor", "tools", "project"].map((route) => (
              <Route key={route} path={`/${route}`} element={<WebConsoleControlsPage />} />
            ))}
            <Route path="/metrics" element={<RunMetricsPage />} />
            <Route path="/sentinels" element={<SentinelsPage />} />
            <Route path="/sentinels/:sentinelId" element={<SentinelPage />} />
            <Route path="/api-access" element={<FindingsApiAccessPage />} />
            <Route path="/team" element={<TeamSettingsPage />} />
            <Route path="/skills" element={<SkillsPage />} />
            <Route path="/skills/catalog/:id" element={<SkillCatalogDetailPage />} />
            <Route path="/extensions" element={<ExtensionsPage />} />
                <Route path="/findings" element={findings} />
            <Route path="/computers" element={<WorkersPage />} />
            <Route path="/supply-chain" element={<InventoryPage key="software" kind="software" state={software} />} />
            <Route path="/cryptography" element={<InventoryPage key="crypto" kind="crypto" state={crypto} />} />
            <Route path="/reports" element={<ReportsPage />} />
            <Route path="/runs" element={<RunsPage />} />
            <Route path="/optimization" element={<OptimizationPage />} />
            <Route path="/evals" element={<RedteamRunsPage key="eval" />} />
            <Route path="/evals/reports" element={<EvaluationsPage />} />
            <Route path="/evals/setup" element={<RedteamSetupPage />} />
            <Route path="/evals/runs/:id" element={<RedteamRunPage />} />
            <Route path="/evals/prompts" element={<RedteamPromptsPage />} />
            <Route path="/evals/prompts/:hash" element={<RedteamPromptPage />} />
            <Route path="/evals/datasets" element={<RedteamDatasetsPage />} />
            <Route path="/evals/datasets/files/:name" element={<RedteamDatasetFilePage />} />
            <Route path="/evals/datasets/:hash" element={<RedteamDatasetPage />} />
            <Route path="/evals/traces" element={<RedteamTracesPage />} />
            <Route path="/redteam/security" element={<RedteamRunsPage key="security" security />} />
            <Route path="/redteam/setup" element={legacySetup} />
            <Route path="/redteam/runs/:id" element={<RedteamRunPage />} />
            <Route path="/redteam/proofs" element={<RedteamProofsPage />} />
            <Route path="/redteam/proofs/:id" element={<RedteamProofPage />} />
            <Route path="/redteam/models" element={<ModelScansPage />} />
            <Route path="/redteam/models/:id" element={<ModelScanPage />} />
            <Route path="/prompts" element={<PromptsPage />} />
            <Route path="/prompts/:name" element={<PromptPage />} />
            <Route path="/findings/:fingerprint" element={findings} />
            {LEGACY_REDIRECTS.flatMap(row => row.routes.map(route => <Route key={route} path={route} element={legacyRedirect(row)} />))}
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Routes>
        </Suspense>
        </RouteErrorBoundary>
      </AppShell>
    </DashboardPanelProvider>
  );
}
