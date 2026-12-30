import { queryKeys } from "@/queries";
import { explainPrompt } from "@/console/slash-destinations";
import { useChatWorkspace, useMarkWorkspaceChat, useWorkspaceMode } from "@/components/workspace-mode";
import { newChatPath } from "@/lib/workspace-mode";
import { blankDraftId, canAdoptDraft, findBlankSession, withCreateLock } from "@/console/blank-session";
import { runOnBackendHost } from "@/console/run-on-host";
import { useChatVisibility } from "@/console/use-chat-visibility";
import { useOwnedNavigate } from "@/console/use-owned-navigate";
import { useConsoleDialogs } from "@/console/use-console-dialogs";
import { usePendingChat } from "@/console/use-pending-chat";
import { useSessionAliases } from "@/console/use-session-aliases";
import { useStaleSessionRecovery } from "@/console/use-stale-session-recovery";
import { VOCAB, v } from "@/lib/vocabulary";
import { dockWorkspaceStorageKey } from "@/console/dock-chat-state";
import { dockChatsBeforeSessions, dockChatsForRender } from "@/console/dock-layout";
import { isRequestCancellation } from "@/lib/request-cancellation";
import { setWebTheme } from "@/lib/web-theme";
import { useAppNotice } from "@/components/app-notice";
import { isTransientMessage, useReconnecting } from "@/lib/network-resilience";
import {
  isMissingSession, staleSessionRecovery,
  useResolvedSessionId
} from "@/console/session-recovery";
import { createPortal } from "react-dom";
import { useSidebarHistory } from "@/components/sidebar-history";
import { openAppSearch } from "@/components/search-events";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  useNavigate,
  useParams,
  useSearchParams
} from "react-router-dom";
import { useQuery, useQueryClient, QueryClientProvider } from "@tanstack/react-query";
import { findCommand, getCommandByName } from "@0/engine/shared/slash-commands";
import { scanPrompt } from "@0/engine/shared/scan-prompt";
import { startingModelChoice } from "@/lib/last-model-choice";
import type {
  ConsoleSessionSnapshot,
  DesktopConsoleSession,
  ConsoleCreateSessionInput,
} from "@0/engine/shared";
import { Menu } from "lucide-react";
import { ThreadActions } from "@/console/thread-actions";
import { createBackendApi, useBackendApi } from "@/api";
import { BackendApiContext, BackendSelectionContext, useBackendSelection } from "@/backend-context";
import { ChatBackendScope, ChatHostSelectionScope } from "@/chat-backend-scope";
import { chatResourceKey, parseChatResourceKey, backendRouteHref } from "@/console/chat-host";
import { createChatOnExecutionHost, configureChatRuntime } from "@/console/model-source";
import { HostSidebarChatHistory } from "@/components/host-sidebar-chat-history";
import { useTeamAccess } from "@/components/team-access";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { Disclosure } from "@/components/ui/disclosure";
import { toast } from "@/ui/components/toast";
import { useMobileSidebar } from "@/ui/components/sidebar";
import { usePersistentState } from "@/lib/use-persistent-state";
import { ComposerPlaceholder, ConversationSkeleton } from "@/console/loading-state";
import { ChatLoadError, pendingHomeSnapshot } from "@/console/pending-home";
import { chatPaneState, HOME_LOAD_TIMEOUT_MS, MISSION_LOAD_TIMEOUT_MS, useLoadTimeout } from "@/console/pane-state";
import { recoveredProviderError } from "@/console/connection-recovery";
import {
  consoleErrorMessage,
  needsModelEnabled,
  needsProviderSignIn,
  needsModelSourceReconnect,
} from "@/console/provider-error";
import { TeamCollaboration } from "@/console/team-collaboration";
import { DockWorkspace, type DockViews } from "@/console/dock-workspace";
import {
  RightPanelToggle,
  agentTitle,
  agentViewId,
  usePanelData,
  type OpenViewOptions,
  type PanelControls,
  type PanelViewId,
} from "@/console/panel";
import { CostButton } from "@/console/panel/cost-popover";
import { publishDisplaySettings } from "@/lib/display-settings";
import { reconcileDockChatState } from "@/console/dock-chat-state";
import { Conversation, Composer } from "@/console/conversation";

import { addFindingToDraft } from "@/console/finding-context";
import type { FindingRecord } from "@/types";
import { consoleSnapshotKey, useConsoleWorkspace } from "@/console/use-console-workspace";
import { useComposerPrefill } from "@/console/use-composer-prefill";
import { useMissionStart } from "@/console/use-mission-start";
import { holdMissionStart } from "@/lib/mission-start";
import { anyHealthyProvider } from "@/console/provider-health";
import { savedRouteTarget } from "@/console/saved-snapshot";
import { LIST_STALE_MS } from "@/console/workspace-events";
import type { SettingsResponse } from "@/components/console-control/contracts";
import { errorText, isMissingMissionText, MISSING_MISSION_MESSAGE } from "@/lib/api-error";
import { STORAGE_KEYS } from "@/lib/storage";

type EmbeddedDockView = { actions: ReactNode; views: DockViews };
interface ConsolePageProps {
  /** `/chats/saved/:id` with no live owner: show this retained transcript through the live view; the first send resumes it. */
  savedSessionId?: string;
  embeddedSessionId?: string;
  embeddedBackendId?: string;
  /** Embedded chats: the agent tab visible in the shared right panel, when this chat owns it. */
  panelWorkerId?: string | null;
  /** Embedded chats: open a view in the shared right panel. */
  onOpenView?: (id: PanelViewId, options?: OpenViewOptions) => void;
  onOpenDockChat?: (id: string, title: string, backendId?: string) => void;
  onCloseDockChat?: (key: string) => void;
  onDockViewChange?: (key: string, view: EmbeddedDockView) => void;
  onDockRosterChange?: (backendId: string, sessions: DesktopConsoleSession[]) => void;
  onDockSessionResolved?: (backendId: string, oldId: string, session: DesktopConsoleSession) => void;
}
/** Ids already announced as unavailable: one muted toast per id per page load. */
const announcedMissing = new Set<string>();

function ChatTeamPresence({
  sessionId,
  workerId,
  client,
}: {
  sessionId: string;
  workerId: string | null;
  client: ReturnType<typeof useBackendApi>["teamClient"];
}) {
  const [drafts] = usePersistentState<Record<string, string>>(STORAGE_KEYS.drafts, {});
  const value = drafts?.[`${sessionId}:${workerId ?? "root"}`];
  return <TeamCollaboration sessionId={sessionId} client={client} draft={typeof value === "string" ? value : ""} />;
}

export function ConsolePage(props: ConsolePageProps = {}) {
  const { client } = useBackendApi();
  const [query] = useSearchParams();
  const owner = useTeamAccess();
  const accountKey = `${owner.user?.workspaceId ?? "personal"}:${owner.user?.userId ?? "personal"}`;
  const backendId = props.embeddedBackendId ?? query.get("host") ?? client.backendId;
  return (
    <ChatBackendScope key={`${backendId}:${accountKey}`} backendId={backendId}>
      <ConsolePageContent {...props} />
    </ChatBackendScope>
  );
}
function ConsolePageContent({
  savedSessionId,
  embeddedSessionId,
  panelWorkerId,
  onOpenView,
  onOpenDockChat,
  onCloseDockChat,
  onDockViewChange,
  onDockRosterChange,
  onDockSessionResolved,
}: ConsolePageProps) {
  const workspaceMode = useWorkspaceMode();
  const chatWorkspace = useChatWorkspace();
  const markChat = useMarkWorkspaceChat();
  const pendingDraftId = blankDraftId(workspaceMode);
  const scopedApi = useBackendApi();
  const {
    client,
    teamClient,
    controlConsoleSession,
    resolveConsoleDecision,
    resumeConsoleSession,
    stopConsoleWorker,
    webFetchJson,
    getConsoleSnapshot,
    listConsoleSessions,
  } = scopedApi;
  const queryClient = useQueryClient();
  const backendRegistry = useBackendSelection();
  const team = useTeamAccess();
  const readOnlyTeam = team.enabled && team.user?.role === "viewer";
  const { sessionId: routeSessionId } = useParams<{ sessionId: string }>();
  // The address bar keeps the id the user opened; a recovered mission is reached through the persisted alias, so the URL never jumps.
  const resolvedRouteId = useResolvedSessionId(routeSessionId);
  const embedded = Boolean(embeddedSessionId);
  // `/chats/saved/:id` opens the live session that already owns the record; otherwise the retained transcript is read
  // (while the roster loads it is assumed unowned). Nothing live exists to act on until the first send resumes it.
  const savedRoster = useQuery({
    queryKey: queryKeys.consoleSessions(),
    queryFn: ({ signal }) => listConsoleSessions(signal),
    staleTime: LIST_STALE_MS,
    enabled: Boolean(savedSessionId) && !embedded,
  });
  const savedTarget = embedded ? undefined : savedRouteTarget(savedSessionId, savedRoster.data);
  const liveSessionId = savedTarget?.kind === "live" ? savedTarget.sessionId : undefined;
  const savedMode = savedTarget?.kind === "saved";
  const sessionId = embeddedSessionId ?? liveSessionId ?? (savedMode ? savedSessionId : undefined) ?? resolvedRouteId;
  const [search, setSearch] = useSearchParams();
  const routeNavigate = useNavigate();
  const navigate = useOwnedNavigate(client.backendId);
  const dockSuffix = workspaceMode === "ai" ? ":ai" : "";
  const dockLegacyKey = `0-console-dock-view:${sessionId ?? "new"}${dockSuffix}`;
  // Embedded views must never reconcile the root layout out of the shared store.
  const dockPersistenceKey = dockWorkspaceStorageKey({
    backendId: client.backendId,
    embeddedSessionId,
    workspaceId: team.user?.workspaceId,
    userId: team.user?.userId,
  }) + dockSuffix;
  const [extraChatIds, setExtraChatIds] = usePersistentState<
    Array<{ id: string; title: string; savedId?: string; backendId?: string }>
  >(`${dockPersistenceKey}:chats`, [], { legacyKey: `${dockLegacyKey}:chats` });
  const [activeChatId, setActiveChatId] = usePersistentState<string | null>(`${dockPersistenceKey}:active-chat`, null, {
    legacyKey: `${dockLegacyKey}:active-chat`,
  });
  // The agent tab visible in the right panel decides which worker the worker composer addresses.
  const [visibleAgentId, setVisibleAgentId] = useState<string | null>(null);
  const [panelControls, setPanelControls] = useState<PanelControls | null>(null);
  const workerId = embedded ? (panelWorkerId ?? null) : activeChatId ? null : visibleAgentId;
  const { setChatElement, chatVisible } = useChatVisibility();
  const workspace = useConsoleWorkspace(sessionId, workerId, { pendingDraftId, visible: chatVisible, savedId: savedMode ? savedSessionId : undefined });
  useComposerPrefill(!embedded && Boolean(sessionId) && !workerId, () => workspace.readDraft(true), workspace.setRootDraft);
  const [sessionAliases, setSessionAliases] = useSessionAliases(workspace);
  useMissionStart(
    !embedded && Boolean(sessionId) && !workerId && Boolean(workspace.snapshot),
    () => Boolean(workspace.snapshot?.messages.length) || ["working", "waiting", "cancelling"].includes(workspace.snapshot?.session.status ?? ""),
    async (text) => {
      // A message to a connection that cannot answer fails on arrival; check first and ask for a working one instead.
      if (!(await anyHealthyProvider(webFetchJson))) { holdMissionStart(text); return true; }
      holdMissionStart(null);
      // Same exit as a typed first message: leave the bare /chats landing for the mission before sending.
      if (!routeSessionId && !savedMode && sessionId) navigate(`/chats/${sessionId}`, { replace: true });
      return workspace.send({ text, mode: "send" });
    },
    () => setNotice(v("0 couldn't start the {mission}. Your prompt is in the composer.")),
  );
  const recoveringSession = useStaleSessionRecovery({
    embedded,
    sessionId: savedMode ? undefined : sessionId,
    routeSessionId,
    backendId: client.backendId,
    readOnlyTeam,
    workspace,
    sessionAliases,
    setSessionAliases,
    navigate,
    search,
    resumeConsoleSession,
    createOwnedSession: async (configuration) => {
      const created = await createOwnedSession(configuration);
      if (created) markChat(client.backendId, created.id);
      return created;
    },
    onDockSessionResolved,
  });
  const [hostRosters, setHostRosters] = useState<Record<string, DesktopConsoleSession[]>>({});
  const pendingResolved = Boolean(workspace.snapshot) || Boolean(workspace.error);
  const { pendingChatSelection, pendingChatRef, showPendingChat } = usePendingChat({
    activeChatId,
    sessionId,
    backendId: client.backendId,
    pendingResolved,
  });
  // Only tab reconciliation sees these references; they grant no chat capabilities.
  const [openingChats, setOpeningChats] = useState<
    Record<string, { backendId: string; session: DesktopConsoleSession }>
  >({});
  const pendingHostRemaps = useRef<Record<string, string | null>>({});
  const updateHostRoster = useCallback(
    (backendId: string, sessions: DesktopConsoleSession[]) =>
      setHostRosters((previous) =>
        JSON.stringify(previous[backendId]) === JSON.stringify(sessions)
          ? previous
          : { ...previous, [backendId]: sessions },
      ),
    [],
  );
  const resolveDockSession = useCallback(
    (backendId: string, oldId: string, session: DesktopConsoleSession) => {
      const oldKey = chatResourceKey({ backendId, id: oldId }),
        newKey = chatResourceKey({ backendId, id: session.id });
      pendingHostRemaps.current[oldKey] = newKey;
      setHostRosters((previous) => ({
        ...previous,
        [backendId]: [
          ...(previous[backendId] ?? []).filter((item) => item.id !== oldId && item.id !== session.id),
          session,
        ],
      }));
      setExtraChatIds((previous) =>
        previous.map((item) => {
          const ref = parseChatResourceKey(item.id, item.backendId ?? client.backendId);
          return ref && chatResourceKey(ref) === oldKey
            ? { id: session.id, backendId, title: session.title || item.title, savedId: session.savedId }
            : item;
        }),
      );
      setActiveChatId((previous) => (previous === oldKey ? newKey : previous));
    },
    [client.backendId, setExtraChatIds, setActiveChatId],
  );
  const [embeddedViews, setEmbeddedViews] = useState<Record<string, EmbeddedDockView>>({});
  const updateEmbeddedView = useCallback(
    (id: string, view: EmbeddedDockView) => setEmbeddedViews((current) => ({ ...current, [id]: view })),
    [],
  );
  const closeDockChat = (id: string) => {
    if (pendingChatRef.current?.paneKey === id) showPendingChat(null);
    setExtraChatIds((current) =>
      current.filter((item) => chatResourceKey({ backendId: item.backendId ?? client.backendId, id: item.id }) !== id),
    );
    setActiveChatId((current) => (current === id ? null : current));
    setEmbeddedViews((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
  };
  const openDockChat = (id: string, title: string, backendId = client.backendId) => {
    const key = chatResourceKey({ backendId, id });
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLTextAreaElement>(
            `[data-console-resource="${CSS.escape(key)}"] textarea[aria-autocomplete="list"]:not(:disabled)`,
          )
          ?.focus({ preventScroll: true }),
      ),
    );
    if (onOpenDockChat) {
      onOpenDockChat(id, title, backendId);
      return;
    }
    if (!routeSessionId && backendId === client.backendId) {
      const next = new URLSearchParams(search);
      next.delete("new");
      next.set("host", backendId);
      navigate(`/chats/${id}?${next}`, { replace: true }); // the bare /chats landing is not a history stop
      return;
    }
    if ((id === routeSessionId || id === sessionId) && backendId === client.backendId) {
      setActiveChatId(null);
      return;
    }
    const insert = (savedId?: string) => {
      setExtraChatIds((current) =>
        current.some((item) => item.id === id && (item.backendId ?? client.backendId) === backendId)
          ? current
          : [...current, { id, title, backendId, savedId }],
      );
      setActiveChatId(key);
    };
    const snapshotKey = consoleSnapshotKey(backendId, id, team.user?.workspaceId, team.user?.userId);
    const cached =
      backendId === client.backendId ? queryClient.getQueryData<ConsoleSessionSnapshot>(snapshotKey) : undefined;
    const known =
      (backendId === client.backendId ? workspace.sessions : hostRosters[backendId])?.find(
        (session) => session.id === id,
      ) ?? cached?.session;
    if (!known) {
      // Mount the selected view now, retaining its tab until background validation
      // supplies an authoritative roster entry. Never wait for a host handshake here.
      const session: DesktopConsoleSession = {
        id,
        autonomyMode: "changes",
        title,
        role: "audit",
        status: "ready",
        createdAt: "",
        updatedAt: "",
      };
      setOpeningChats((previous) => ({ ...previous, [key]: { backendId, session } }));
      insert();
      const verify =
        backendId === client.backendId
          ? queryClient.fetchQuery({
              queryKey: snapshotKey,
              queryFn: ({ signal }) => getConsoleSnapshot(id, signal),
              staleTime: 1000,
              gcTime: 300_000,
            })
          : runOnHost(backendId, (api) => api.getConsoleSnapshot(id));
      void verify
        .then((value) => {
          if (backendId === client.backendId)
            queryClient.setQueryData<DesktopConsoleSession[]>(["console-sessions"], (previous) => [
              ...(previous ?? []).filter((item) => item.id !== id),
              value.session,
            ]);
          else
            setHostRosters((previous) => ({
              ...previous,
              [backendId]: [...(previous[backendId] ?? []).filter((item) => item.id !== id), value.session],
            }));
        })
        .catch((error) => {
          if (isRequestCancellation(error)) return;
          setOpeningChats((previous) => {
            const next = { ...previous };
            delete next[key];
            return next;
          });
          setNotice(errorText(error, v("Couldn't open that {mission}.")));
        });
      return;
    }
    if (backendId === client.backendId && !workspace.sessions.some((item) => item.id === id))
      queryClient.setQueryData<DesktopConsoleSession[]>(["console-sessions"], (previous) => [
        ...(previous ?? []).filter((item) => item.id !== id),
        known,
      ]);
    insert(known.savedId);
  };
  const replaceChatInPlace = (id: string, title: string, backendId = client.backendId) => {
    const key = chatResourceKey({ backendId, id });
    if (activeChatId && key !== chatResourceKey({ backendId: client.backendId, id: sessionId ?? "" })) {
      if (
        extraChatIds.some(
          (item) => chatResourceKey({ backendId: item.backendId ?? client.backendId, id: item.id }) === key,
        )
      ) {
        setActiveChatId(key);
        return;
      }
      const old = activeChatId;
      pendingHostRemaps.current[old] = key;
      setExtraChatIds((items) =>
        items.map((item) =>
          chatResourceKey({ backendId: item.backendId ?? client.backendId, id: item.id }) === old
            ? { id, title, backendId }
            : item,
        ),
      );
      setActiveChatId(key);
      return;
    }
    setActiveChatId(null);
    routeNavigate(backendRouteHref(backendId, `/chats/${encodeURIComponent(id)}`), { replace: !routeSessionId });
  };
  const runOnHost = <T,>(
    backendId: string,
    action: (api: ReturnType<typeof createBackendApi>) => Promise<T>,
  ): Promise<T> =>
    runOnBackendHost({
      backendId,
      currentBackendId: client.backendId,
      currentApi: scopedApi,
      registry: backendRegistry,
      action,
    });
  const createOwnedSession = (configuration: ConsoleCreateSessionInput) =>
    workspace.perform(() => createChatOnExecutionHost(client.backendId, configuration), undefined);
  const createChatOnHost = async (backendId: string) => {
    if (backendId === client.backendId) {
      await createSession();
      return;
    }
    try {
      const created = await createChatOnExecutionHost(backendId, {
        title: v("New {mission}"),
        role: "audit",
      });
      markChat(backendId, created.id);
      setHostRosters((previous) => ({
        ...previous,
        [backendId]: [...(previous[backendId] ?? []).filter((item) => item.id !== created.id), created],
      }));
      onDockSessionResolved?.(backendId, created.id, created);
      replaceChatInPlace(created.id, created.title || v("New {mission}"), backendId);
    } catch (error) {
      if (isRequestCancellation(error)) return;
      setNotice(error instanceof Error ? error.message : v("Couldn't open {a mission} on that environment."));
    }
  };
  const settingsQuery = useQuery({
    queryKey: queryKeys.consoleSettings(client.backendId, team.user?.workspaceId, team.user?.userId),
    queryFn: ({ signal }) => webFetchJson<SettingsResponse>("/api/console/settings", { signal }),
    staleTime: 60_000,
  });
  useEffect(() => {
    setOpeningChats((previous) => {
      const retained = Object.entries(previous).filter(
        ([, opening]) =>
          !(opening.backendId === client.backendId ? workspace.sessions : hostRosters[opening.backendId])?.some(
            (item) => item.id === opening.session.id,
          ),
      );
      return retained.length === Object.keys(previous).length ? previous : Object.fromEntries(retained);
    });
  }, [workspace.sessions, hostRosters, client.backendId]);
  const dockChatState = useMemo(() => {
    const sessions = [...workspace.sessions];
    const sessionsByBackend = { ...hostRosters };
    for (const opening of Object.values(openingChats)) {
      const roster =
        opening.backendId === client.backendId
          ? sessions
          : (sessionsByBackend[opening.backendId] = [...(sessionsByBackend[opening.backendId] ?? [])]);
      if (!roster.some((item) => item.id === opening.session.id)) roster.push(opening.session);
    }
    return reconcileDockChatState({
      chats: extraChatIds,
      activeChatId,
      sessions,
      primarySessionId: sessionId,
      defaultBackendId: client.backendId,
      primaryBackendId: client.backendId,
      sessionsByBackend,
    });
  }, [extraChatIds, activeChatId, workspace.sessions, sessionId, client.backendId, hostRosters, openingChats]);
  // A pending selection belongs to the primary pane unless it names a docked chat that still exists.
  const pendingPrimary =
    Boolean(pendingChatSelection) &&
    (pendingChatSelection!.paneKey === null ||
      !dockChatState.chats.some(
        (item) =>
          chatResourceKey({ backendId: item.backendId ?? client.backendId, id: item.id }) ===
          pendingChatSelection!.paneKey,
      ));
  const dockRemap = useRef<{ key: string; ids: Record<string, string | null> }>({ key: dockPersistenceKey, ids: {} });
  if (dockRemap.current.key !== dockPersistenceKey) dockRemap.current = { key: dockPersistenceKey, ids: {} };
  Object.assign(dockRemap.current.ids, dockChatState.chatIdRemap, pendingHostRemaps.current);
  // The primary chat and the persisted tabs mount from the route and stored layout without waiting for the sessions list.
  const persistedDockChats = useMemo(
    () =>
      dockChatsBeforeSessions(extraChatIds, {
        primary: { backendId: client.backendId, id: sessionId },
        defaultBackendId: client.backendId,
      }),
    [extraChatIds, client.backendId, sessionId],
  );
  const dockChatsNormalized =
    JSON.stringify(extraChatIds) === JSON.stringify(dockChatState.chats) && activeChatId === dockChatState.activeChatId;
  useEffect(() => {
    if (!workspace.sessionsLoaded || dockChatsNormalized) return;
    setExtraChatIds(dockChatState.chats);
    setActiveChatId(dockChatState.activeChatId);
  }, [workspace.sessionsLoaded, dockChatsNormalized, dockChatState, setExtraChatIds, setActiveChatId]);
  useEffect(() => {
    if (!embedded || !workspace.sessionsLoaded || !workspace.savedLoaded || !onDockRosterChange) return;
    if (sessionId && staleSessionRecovery(sessionId, workspace.sessions, workspace.saved, sessionAliases)) return;
    onDockRosterChange(client.backendId, workspace.sessions);
  }, [
    embedded,
    workspace.sessionsLoaded,
    workspace.savedLoaded,
    workspace.sessions,
    workspace.saved,
    onDockRosterChange,
    client.backendId,
    sessionId,
    sessionAliases,
  ]);
  const snapshot = workspace.snapshot;
  // A retained transcript can outlive the live handle that originally opened it.
  const savedAlias = snapshot?.session.id === sessionId ? snapshot?.session.savedId : undefined;
  useEffect(() => {
    if (embedded || !sessionId || workspaceMode !== "ai") return;
    if (savedAlias) markChat(client.backendId, savedAlias);
    if (savedSessionId || resolvedRouteId !== routeSessionId) markChat(client.backendId, sessionId);
  }, [embedded, sessionId, workspaceMode, savedAlias, savedSessionId, routeSessionId, resolvedRouteId, markChat, client.backendId]);
  const worker = snapshot?.workers.find((item) => item.id === workerId);
  const canExport = Boolean(snapshot?.messages.some((message) => message.content.length > 0));
  const panelData = usePanelData(snapshot ?? undefined, sessionId);
  const [, setActiveSession] = usePersistentState<string | null>(STORAGE_KEYS.activeSession, null);
  const creatingSession = useRef<symbol | null>(null);
  const homeSessionId = useRef<string | undefined>(undefined);
  const [homeFailure, setHomeFailure] = useState<string | null>(null);
  const [queuedMode, setQueuedMode] = useState<typeof workspaceMode | null>(null);
  const queuedSend = queuedMode === workspaceMode;
  const [loadAttempt, setLoadAttempt] = useState(0);
  const openingInitialChat = useRef(false);
  const requestedNewSession = useRef(false);
  // A late create on the previous workspace must not claim this landing or submit its draft.
  useEffect(() => {
    setQueuedMode(null);
    setHomeFailure(null);
    return () => {
      creatingSession.current = null;
      openingInitialChat.current = false;
      requestedNewSession.current = false;
    };
  }, [workspaceMode]);
  const mobileSidebar = useMobileSidebar();
  const reconnecting = useReconnecting();
  const restoreDockState = useCallback(
    (state: { activeChatId: string | null }) => setActiveChatId(state.activeChatId),
    [setActiveChatId],
  );
  const controlsRef = useRef(panelControls);
  controlsRef.current = panelControls;
  const openPanelView = useCallback(
    (id: PanelViewId, options?: OpenViewOptions) => {
      if (embedded) onOpenView?.(id, options);
      else controlsRef.current?.openView(id, options);
    },
    [embedded, onOpenView],
  );
  /** Agent chips and rows: `null` opens the Agents list, an id opens that worker's tab. */
  const selectWorker = (id: string | null) => {
    const found = id ? snapshot?.workers.find((item) => item.id === id) : undefined;
    openPanelView(found ? agentViewId(found.id) : "agents", found ? { title: agentTitle(found) } : undefined);
  };
  // `?worker=<id>` deep links open that agent's tab once, then leave the URL clean.
  const deepLinkedWorker = embedded ? null : search.get("worker");
  useEffect(() => {
    if (!deepLinkedWorker || !panelControls?.ready || !snapshot) return;
    const found = snapshot.workers.find((item) => item.id === deepLinkedWorker);
    if (found) panelControls.openView(agentViewId(found.id), { title: agentTitle(found) });
    const next = new URLSearchParams(search);
    next.delete("worker");
    setSearch(next, { replace: true });
  }, [deepLinkedWorker, panelControls, snapshot?.session.id, snapshot?.workers.length]);
  const [notice, setNotice] = useState("");
  const [mode, setMode] = useState<"queue" | "steer">("queue");
  const staged = useRef(new Set<string>());
  const focused = useRef<string | null>(null);
  const findingId = embedded ? null : search.get("finding");
  const requestedIntent = embedded ? null : search.get("intent");
  const controlsQuery = sessionId
    ? `?session=${encodeURIComponent(sessionId)}&return=${encodeURIComponent(`/chats/${routeSessionId ?? sessionId}`)}`
    : "?return=/chats";
  const active = snapshot && ["working", "waiting", "cancelling"].includes(snapshot.session.status);
  const { dialogs, openRename, openExport, setConfirm, setHelpOpen, setCapOpen, handleFeedback } = useConsoleDialogs({
    workspace,
    sessionId,
    active: Boolean(active),
    setNotice,
    onDeleted: ({ kind, id }) => {
      if (kind === "delete" && (!savedMode || sessionId !== id)) return;
      workspace.forgetDrafts(id);
      if (sessionId !== id) return;
      if (kind === "delete-live" && embedded) {
        onCloseDockChat?.(chatResourceKey({ backendId: client.backendId, id }));
        return;
      }
      if (kind === "delete-live") setActiveSession(null);
      navigate("/chats", { replace: true });
    },
  });
  const visibleError =
    !recoveringSession &&
    workspace.error &&
    !isTransientMessage(workspace.error) &&
    !isMissingMissionText(workspace.error) &&
    !recoveredProviderError(workspace.error, workspace.connectionRecovery) &&
    workspace.error !== snapshot?.lastOutcome?.error
      ? workspace.error
      : undefined;
  useAppNotice(
    embedded
      ? null
      : visibleError
        ? {
            id: `console:${sessionId}`,
            message: consoleErrorMessage(visibleError),
            kind: "error",
            onDismiss: () => {
              workspace.dismissError();
              if (workspace.error) workspace.refresh();
              setNotice("");
            },
            action:
              needsModelSourceReconnect(visibleError) && workspace.reconnectModelSource
                ? {
                    label: workspace.modelSourceRecovery?.checking ? "Reconnecting…" : "Reconnect model source",
                    onClick: () => void workspace.reconnectModelSource?.(),
                  }
                : needsProviderSignIn(visibleError)
                  ? { label: "Manage connection", href: `/connections${controlsQuery}` }
                  : needsModelEnabled(visibleError)
                    ? { label: "Open Providers", href: `/connections${controlsQuery}` }
                    : undefined,
          }
        : notice
          ? { id: `console:${sessionId}`, message: notice, kind: "status", onDismiss: () => setNotice("") }
          : null,
  );
  useEffect(() => {
    if (settingsQuery.data) publishDisplaySettings(settingsQuery.data.settings);
  }, [settingsQuery.data]);
  useEffect(() => {
    const busyMode = settingsQuery.data?.settings.busyInputMode;
    if (busyMode === "queue" || busyMode === "steer") setMode(busyMode);
  }, [settingsQuery.data?.settings.busyInputMode]);
  // An ID the host no longer has (stale URL or storage): forget it and land on a fresh Home.
  const missingSession = isMissingSession({
    sessionId,
    hasSnapshot: Boolean(snapshot),
    recovering: recoveringSession,
    loading: workspace.loading,
    listsSettled: workspace.listsSettled,
    offline: reconnecting,
    error: workspace.error ?? undefined,
    sessions: workspace.sessions,
    saved: workspace.saved,
    aliases: sessionAliases,
  });
  useEffect(() => {
    if (embedded || !missingSession) return;
    setActiveSession(null);
    workspace.dismissError();
    const id = `missing-mission:${sessionId}`;
    if (!announcedMissing.has(id)) {
      announcedMissing.add(id);
      toast({ id, title: MISSING_MISSION_MESSAGE, kind: "info", durationMs: 4000 });
    }
    navigate("/chats", { replace: true });
  }, [embedded, missingSession]);
  useEffect(() => {
    if (embedded || missingSession || savedMode) return;
    if (sessionId) setActiveSession(sessionId);
  }, [sessionId, setActiveSession, embedded, missingSession, savedMode]);
  const inWorkspace = (item: DesktopConsoleSession) => chatWorkspace(client.backendId, item.id, item.savedId) === workspaceMode;
  const [, , readDrafts] = usePersistentState<Record<string, string>>(STORAGE_KEYS.drafts, {}, { observe: false });
  const findBlank = (sessions = workspace.sessions) => {
    const incoming = sessionId ? undefined : workspace.readDraft(true);
    return findBlankSession(sessions, snapshot, team.enabled, item => inWorkspace(item) && canAdoptDraft(readDrafts(), item.id, incoming));
  };
  /** Home accepts typing before its mission exists; the text follows the mission the moment its id is known. */
  const adoptHomeDraft = (id: string) => {
    if (sessionId || embedded) return;
    homeSessionId.current = id;
    workspace.remapDrafts(pendingDraftId, id);
    workspace.forgetDrafts(pendingDraftId);
  };
  const createSession = async () => {
    if (readOnlyTeam) {
      const available = workspace.sessions.find((item) => item.status !== "closed" && inWorkspace(item));
      if (available) openDockChat(available.id, available.title || v("{Mission}"));
      return;
    }
    if (creatingSession.current) return;
    const blank = findBlank();
    if (blank) {
      markChat(client.backendId, blank.id);
      if (blank.id !== sessionId) {
        adoptHomeDraft(blank.id);
        replaceChatInPlace(blank.id, blank.title || v("New {mission}"));
      } else if (!embedded) {
        setActiveChatId(null);
        if (search.get("new") === "1") navigate(`/chats/${blank.id}`, { replace: true });
      }
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLTextAreaElement>(
            `[data-console-session="${CSS.escape(blank.id)}"] textarea[aria-autocomplete="list"]`,
          )
          ?.focus(),
      );
      return;
    }
    const request = Symbol();
    creatingSession.current = request;
    try {
      // Serialise across tabs and mounts, then re-check the server's list: the cached roster can be stale,
      // and two visits racing each other would otherwise each create their own empty chat.
      const opened = await withCreateLock(async () => {
        if (!team.enabled) {
          const fresh = await listConsoleSessions().catch(() => null);
          if (fresh) {
            queryClient.setQueryData<DesktopConsoleSession[]>(["console-sessions"], fresh);
            const reusable = findBlank(fresh);
            if (reusable) {
              markChat(client.backendId, reusable.id);
              return { session: reusable, reused: true };
            }
          }
        }
        const created = await createOwnedSession({ title: v("New {mission}"), role: "audit" });
        if (created) markChat(client.backendId, created.id);
        return { session: created, reused: false };
      });
      if (creatingSession.current !== request) return;
      const { session, reused } = opened;
      if (session) {
        if (!reused) {
          queryClient.setQueryData<DesktopConsoleSession[]>(["console-sessions"], (previous) => [
            ...(previous ?? []).filter((item) => item.id !== session.id),
            session,
          ]);
          onDockSessionResolved?.(client.backendId, session.id, session);
        }
        adoptHomeDraft(session.id);
        replaceChatInPlace(session.id, session.title || v("New {mission}"));
      }
      setHomeFailure(session ? null : v("0 couldn't start a new {mission}."));
    } catch (cause) {
      if (creatingSession.current === request) setHomeFailure(errorText(cause, v("0 couldn't start a new {mission}.")));
    } finally {
      if (creatingSession.current === request) creatingSession.current = null;
    }
  };
  useEffect(() => {
    if (sessionId) openingInitialChat.current = false; // a later landing without an id (after a delete) opens a fresh mission again
    if (
      embedded ||
      sessionId ||
      findingId ||
      search.get("new") === "1" ||
      !workspace.sessionsLoaded ||
      openingInitialChat.current
    )
      return;
    openingInitialChat.current = true;
    void createSession();
  }, [sessionId, findingId, search, workspace.sessionsLoaded, workspaceMode]);
  useEffect(() => {
    if (embedded || search.get("search") !== "1" || !sessionId) return;
    openAppSearch("chats");
    const next = new URLSearchParams(search);
    next.delete("search");
    setSearch(next, { replace: true });
  }, [sessionId, search, setSearch]);
  useEffect(() => {
    if (embedded) return;
    if (search.get("new") !== "1") {
      requestedNewSession.current = false;
      return;
    }
    if (requestedNewSession.current || !workspace.sessionsLoaded) return;
    requestedNewSession.current = true;
    void createSession();
  }, [search, workspace.sessionsLoaded, workspaceMode]);
  useEffect(() => {
    if (!findingId) {
      focused.current = null;
      return;
    }
    const requestKey = `${findingId}:${requestedIntent ?? "investigate"}`;
    if (focused.current === requestKey) return;
    focused.current = requestKey;
    const findingIntent =
      requestedIntent === "verify" || requestedIntent === "draft_fix" || requestedIntent === "impact"
        ? requestedIntent
        : "investigate";
    void createOwnedSession({ findingId, findingIntent }).then((created) => {
      if (created && focused.current === requestKey)
        navigate(`/chats/${created.id}${findingIntent === "impact" ? "?intent=impact" : ""}`, { replace: true });
    });
  }, [findingId, requestedIntent]);
  useEffect(() => {
    if (workerId || !snapshot?.stagedPrompt || staged.current.has(snapshot.session.id)) return;
    staged.current.add(snapshot.session.id);
    if (!workspace.readDraft()) workspace.setDraft(snapshot.stagedPrompt);
  }, [snapshot?.session.id, snapshot?.stagedPrompt, workerId]);

  const submit = async (forceRoot = false) => {
    const messageWorkerId = forceRoot ? null : workerId;
    const messageWorkspace = forceRoot
      ? {
          ...workspace,
          draft: workspace.readDraft(true),
          attachments: workspace.rootAttachments,
          setDraft: workspace.setRootDraft,
          setAttachments: workspace.setRootAttachments,
        }
      : { ...workspace, draft: workspace.readDraft() };
    const text = messageWorkspace.draft.trim();
    if ((!text && !messageWorkspace.attachments.length) || messageWorkspace.busy) return;
    if (messageWorkerId && messageWorkspace.attachments.length) {
      setNotice(v("Attachments are available in the main {mission}."));
      return;
    }
    setNotice("");
    if (text.length > 32000) {
      setNotice("Message is too long (max 32,000 characters).");
      return;
    }
    const command = findCommand(text);
    if (command.isSlash && !messageWorkspace.attachments.length) {
      if (command.isUnknown) {
        setNotice(`Unknown command /${command.rawName}. Type /help to see commands.`);
        return;
      }
      const name = command.command!;
      if (messageWorkerId && (name === "clear" || name === "threads close")) {
        setNotice(`Switch back to the main ${VOCAB.mission.singular} to use /${name}.`);
        return;
      }
      if (name === "help") {
        setHelpOpen(true);
        messageWorkspace.setDraft("");
        return;
      }
      if (name === "threads start") {
        messageWorkspace.setDraft("");
        void createSession();
        return;
      }
      if (name === "threads list") {
        mobileSidebar?.setOpen(true);
        messageWorkspace.setDraft("");
        if (!sessionId) navigate("/chats");
        return;
      }
      if (name === "status" || name === "models usage") {
        openPanelView("overview");
        messageWorkspace.setDraft("");
        return;
      }
      if (savedMode && (name === "clear" || name === "threads close" || name === "models default" || name === "threads export")) {
        setNotice(v("Send a message to resume this {mission} first."));
        return;
      }
      if (name === "copy" || name === "threads export") {
        if (sessionId) {
          await openExport(sessionId, savedMode, true, messageWorkerId ?? undefined);
          messageWorkspace.setDraft("");
        }
        return;
      }
      if (name === "clear" || name === "threads close") {
        if (sessionId)
          setConfirm({
            kind: name === "clear" ? "clear" : "close",
            id: sessionId,
            title: snapshot?.title ?? v("this {mission}"),
          });
        return;
      }
      if (name === "models default" && !command.args) {
        const choice = startingModelChoice(client.backendId);
        messageWorkspace.setDraft("");
        setNotice(
          choice
            ? `Default model: ${choice.model} (${choice.providerId}). Same as 0security models set.`
            : "No default model yet. Pick one from the model button, or use /models list.",
        );
        return;
      }
      if (name === "models default" && command.args && sessionId) {
        const result = await messageWorkspace.perform(() =>
          configureChatRuntime(scopedApi, sessionId, { model: command.args }, snapshot?.runtime),
        );
        if (result) messageWorkspace.setDraft("");
        return;
      }
      if (name === "theme" && command.args) {
        const appearance = command.args.trim().toLowerCase();
        if (appearance !== "light" && appearance !== "dark" && appearance !== "system") {
          setNotice("Use /theme light, /theme dark or /theme system.");
          return;
        }
        setWebTheme(appearance);
        messageWorkspace.setDraft("");
        setNotice(`Mode set to ${appearance}.`);
        return;
      }
      if (name === "feedback") return handleFeedback(command.args, messageWorkspace.setDraft);
      if (name === "scan") {
        if (!command.args.trim()) {
          setNotice("Use /scan <folder>.");
          return;
        }
        if (!sessionId || active) {
          setNotice("Wait until 0 finishes, then try again.");
          return;
        }
        await messageWorkspace.send({
          text: scanPrompt(command.args.trim()),
          mode: "send",
          ...(messageWorkerId ? { workerId: messageWorkerId } : {}),
        });
        return;
      }
      if (name === "explain") {
        if (!sessionId || active) {
          setNotice("Wait until 0 finishes, then try again.");
          return;
        }
        if (!command.args && !snapshot?.messages.length) {
          setNotice("Nothing to explain yet. Use /explain <topic>.");
          return;
        }
        await messageWorkspace.send({
          text: explainPrompt(command.args),
          mode: "send",
          ...(messageWorkerId ? { workerId: messageWorkerId } : {}),
        });
        return;
      }
      const destination = getCommandByName(name)?.destination;
      if (destination) {
        const extra = name === "theme" ? "#setting-web-color-theme" : name === "shortcuts" ? "&tab=keybindings" : "";
        messageWorkspace.setDraft("");
        navigate(`${destination}${controlsQuery}${extra}`);
        return;
      }
      setNotice(`/${name} isn't available here.`);
      return;
    }
    if (!sessionId || (messageWorkerId && !worker)) {
      setNotice(v("Pick {a mission} first."));
      return;
    }
    // Leave the Home composer for the mission straight away; its transcript shows the message before the server answers.
    if (!embedded && !routeSessionId && !savedMode && !messageWorkerId && sessionId) navigate(`/chats/${sessionId}`, { replace: true });
    await messageWorkspace.send({
      text,
      attachments: messageWorkspace.attachments.map(({ kind, value, name }) => ({ kind, value, name })),
      mode: messageWorkerId ? "send" : active ? mode : "send",
      ...(messageWorkerId ? { workerId: messageWorkerId } : {}),
    });
  };
  const onAddFinding = (finding: FindingRecord) => {
    workspace.setRootDraft(addFindingToDraft(workspace.readDraft(true), finding));
    if (snapshot && !embedded && !savedMode) navigate(`/chats/${snapshot.session.id}`);
    setNotice("Finding added to your draft. Review it, then send.");
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")?.focus());
  };
  const activeResource = activeChatId ? parseChatResourceKey(activeChatId, client.backendId) : undefined;
  const rail = (
    <HostSidebarChatHistory
      selectedId={pendingChatSelection?.id ?? activeResource?.id ?? sessionId}
      selectedBackendId={pendingChatSelection?.backendId ?? activeResource?.backendId ?? client.backendId}
      onPendingChatChange={showPendingChat}
      onOpenDockChat={replaceChatInPlace}
    />
  );

  const chatActions = (
    <div className="flex items-center gap-1">
      <Tooltip content={v("Open {missions}")}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={v("Open {missions}")}
          className="lg:hidden"
          onClick={() => mobileSidebar?.setOpen(true)}
        >
          <Menu className="size-4" />
        </Button>
      </Tooltip>
      {snapshot && team.enabled && client.backendId === "local" && (
        <ChatTeamPresence sessionId={snapshot.session.id} client={teamClient} workerId={workerId} />
      )}
      {snapshot && <CostButton snapshot={snapshot} />}
      {snapshot && (
        <ThreadActions
          backendId={client.backendId}
          sessionId={snapshot.session.id}
          saved={savedMode}
          readOnly={readOnlyTeam}
          busy={workspace.busy}
          canExport={canExport}
          onRename={() => openRename(snapshot.session.id, snapshot.title)}
          onRegenerate={() =>
            void workspace
              .perform(() => controlConsoleSession(snapshot.session.id, "title/regenerate"), snapshot.session.id)
              .then((result) => {
                if (result?.source === "fallback") setNotice("Couldn't generate a new title.");
              })
          }
          onExport={(copy) => void openExport(snapshot.session.id, savedMode, copy)}
          onConfirm={(kind) => setConfirm({ kind, id: snapshot.session.id, title: snapshot.title })}
        />
      )}
      {snapshot && <RightPanelToggle />}
    </div>
  );

  // Which branch the pane renders: Home never waits behind a transcript skeleton, an opening mission shows the thread
  // skeleton, and a failed or overdue load shows Retry instead of sticking.
  const ownLayout = embedded || savedMode || readOnlyTeam;
  const homeLanding = !embedded && !savedMode && (!routeSessionId || (Boolean(sessionId) && sessionId === homeSessionId.current));
  const loadFailure =
    workspace.error && !isTransientMessage(workspace.error) && !isMissingMissionText(workspace.error) ? workspace.error : undefined;
  const unknownRoute =
    Boolean(routeSessionId && sessionId) &&
    !reconnecting &&
    workspace.listsSettled &&
    !workspace.sessions.some((item) => item.id === sessionId) &&
    !staleSessionRecovery(sessionId!, workspace.sessions, workspace.saved, sessionAliases);
  const waitingOnMission = !snapshot && !ownLayout && !missingSession;
  const loadOverdue = useLoadTimeout(
    waitingOnMission && !loadFailure && !homeFailure,
    homeLanding ? HOME_LOAD_TIMEOUT_MS : MISSION_LOAD_TIMEOUT_MS,
    loadAttempt,
  );
  const pane = chatPaneState({
    hasSnapshot: Boolean(snapshot),
    loading: workspace.loading,
    recovering: recoveringSession,
    hasSession: Boolean(sessionId),
    homeLanding,
    unknownRoute,
    failed: Boolean(loadFailure || homeFailure),
    timedOut: loadOverdue,
    ownLayout,
  });
  const retryLoad = () => {
    setHomeFailure(null);
    setLoadAttempt((value) => value + 1);
    workspace.dismissError();
    if (sessionId) workspace.refresh();
    else {
      void queryClient.invalidateQueries({ queryKey: queryKeys.consoleSessions() });
      openingInitialChat.current = true;
      void createSession();
    }
  };
  /** Sending from Home before its mission exists: the text stays put, the mission is created, and it goes out when ready. */
  const submitPending = () => {
    if (!workspace.readDraft(true).trim()) return;
    setQueuedMode(workspaceMode);
    if (!sessionId && !creatingSession.current) {
      openingInitialChat.current = true;
      void createSession();
    }
  };
  useEffect(() => {
    if (!queuedSend || !snapshot || !sessionId) return;
    setQueuedMode(null);
    void submit(true);
  }, [queuedSend, snapshot, sessionId]);
  const pendingNotice = homeFailure ?? (loadFailure ? v("Couldn't open your new {mission}.") : loadOverdue ? v("This is taking longer than expected. Your message is kept and sends when 0 is ready.") : undefined);
  const pendingHome = useMemo(() => pendingHomeSnapshot(sessionId ?? pendingDraftId), [sessionId, pendingDraftId]);

  const chatContent = (
    <section
      ref={setChatElement}
      data-console-resource={sessionId ? chatResourceKey({ backendId: client.backendId, id: sessionId }) : undefined}
      data-console-session={sessionId}
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {snapshot?.focusedFinding && (
        <Disclosure
          key={snapshot.focusedFinding.id}
          className="shrink-0 bg-muted/10 px-4 py-3 text-xs"
          defaultOpen={search.get("intent") === "impact"}
          summary={
            <>
              {snapshot.focusedFinding.title} · {snapshot.focusedFinding.severity}
            </>
          }
          triggerClassName="cursor-pointer font-medium"
        >
          <div className="max-h-64 space-y-3 overflow-auto pt-3">
            <p className="whitespace-pre-wrap">{snapshot.focusedFinding.description}</p>
            <div>
              <div className="font-medium">Impact</div>
              {snapshot.focusedFinding.impactAssessment ? (
                <pre className="mt-2 whitespace-pre-wrap break-words">
                  {JSON.stringify(snapshot.focusedFinding.impactAssessment, null, 2)}
                </pre>
              ) : (
                <p className="mt-1 text-muted-foreground">Not assessed yet.</p>
              )}
            </div>
          </div>
        </Disclosure>
      )}
      {pane === "blank" ? null : pane === "skeleton" ? (
        <ConversationSkeleton />
      ) : pane === "failed" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 items-center justify-center p-6">
            <ChatLoadError
              message={loadFailure ? v("Couldn't open this {mission}.") : v("This {mission} is taking longer than expected to open.")}
              onRetry={retryLoad}
            />
          </div>
          <ComposerPlaceholder />
        </div>
      ) : (
        // One element for Home-while-pending and the loaded mission, so the composer is never remounted when the snapshot lands.
        <>
          <Conversation
            pending={pane === "home"}
            onSelectWorker={selectWorker}
            sendBehavior={mode}
            workspace={pane === "home" ? { ...workspace, snapshot: pendingHome, busy: queuedSend } : workspace}
            onSubmit={() => (pane === "home" ? submitPending() : void submit(true))}
            onStop={() => void (snapshot && workspace.perform(() => controlConsoleSession(snapshot.session.id, "cancel")))}
            onResolve={(id, response) =>
              void (snapshot && workspace.perform(() => resolveConsoleDecision(snapshot.session.id, id, response)))
            }
            resumeCap={() => setCapOpen(true)}
          />
          {pane === "home" && pendingNotice && (
            <div className="pointer-events-none absolute inset-x-0 top-14 z-20 flex justify-center px-4">
              <ChatLoadError className="pointer-events-auto" message={pendingNotice} onRetry={retryLoad} />
            </div>
          )}
        </>
      )}
    </section>
  );

  const pendingChatContent = (
    <section
      data-pending-chat={pendingChatSelection?.id}
      aria-label={pendingChatSelection ? `Opening ${pendingChatSelection.title}` : undefined}
      className="flex h-full min-h-0 flex-col"
    >
      <ConversationSkeleton />
    </section>
  );

  const bindChatNode = (node: ReactNode) => (
    <BackendApiContext value={scopedApi}>
      <QueryClientProvider client={queryClient}>
        <BackendSelectionContext value={backendRegistry}>
          <ChatHostSelectionScope
            backendId={client.backendId}
            reconnect={backendRegistry?.reconnect}
            onSelectHost={(host: string) => void createChatOnHost(host)}
          >
            {node}
          </ChatHostSelectionScope>
        </BackendSelectionContext>
      </QueryClientProvider>
    </BackendApiContext>
  );
  const appendPrompt = (text: string) => {
    const current = workspace.readDraft(true);
    workspace.setRootDraft(current && !current.endsWith("\n") ? `${current}\n${text}` : current + text);
    if (snapshot && !embedded && !savedMode) navigate(`/chats/${snapshot.session.id}`);
  };
  const ownViews: DockViews = {
    snapshot: snapshot ?? undefined,
    sessionId,
    backendId: client.backendId,
    busy: workspace.busy,
    title: snapshot?.title,
    counts: panelData.counts,
    agents: panelData.agents,
    scope: {
      bind: bindChatNode,
      findingActions: { onAddFinding },
      agentActions: {
        onStopAll: snapshot
          ? () => setConfirm({ kind: "drain", id: snapshot.session.id, title: snapshot.title })
          : undefined,
        onStopWorker: snapshot
          ? (id) => void workspace.perform(() => stopConsoleWorker(snapshot.session.id, id))
          : undefined,
        renderComposer: snapshot
          ? (item) =>
              item.id === workerId ? (
                <Composer
                  canWrite={!readOnlyTeam}
                  sendBehavior={mode}
                  workspace={workspace}
                  snapshot={snapshot}
                  worker={item}
                  onSubmit={() => void submit()}
                  onStop={() => void workspace.perform(() => stopConsoleWorker(snapshot.session.id, item.id))}
                />
              ) : null
          : undefined,
      },
      panelActions: { appendPrompt },
    },
  };
  useEffect(() => {
    if (embeddedSessionId && onDockViewChange)
      onDockViewChange(chatResourceKey({ backendId: client.backendId, id: embeddedSessionId }), {
        actions: bindChatNode(chatActions),
        views: ownViews,
      });
  }, [
    embeddedSessionId,
    onDockViewChange,
    snapshot,
    workerId,
    mode,
    panelData,
    workspace.draft,
    workspace.busy,
    workspace.error,
    scopedApi,
    queryClient,
    backendRegistry,
  ]);
  const historySlot = useSidebarHistory();
  const ownerView = activeChatId ? embeddedViews[activeChatId] : undefined;
  return (
    <ChatHostSelectionScope
      backendId={client.backendId}
      reconnect={backendRegistry?.reconnect}
      onSelectHost={(host: string) => void createChatOnHost(host)}
    >
      {embedded ? (
        chatContent
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {historySlot ? (
            createPortal(rail, historySlot)
          ) : (
            <aside className="hidden w-64 shrink-0 lg:block">
              {rail}
            </aside>
          )}
          <DockWorkspace
            primarySessionId={sessionId}
            primaryBackendId={client.backendId}
            persistenceKey={dockPersistenceKey}
            legacyPersistenceKey={dockLegacyKey}
            restoreReady
            chatIdRemap={dockRemap.current.ids}
            onRestoreLayoutState={restoreDockState}
            primaryTitle={
              pendingPrimary
                ? pendingChatSelection!.title
                : snapshot?.messages.some((message) => message.role === "user" || message.role === "assistant")
                  ? snapshot.title || v("{Mission}")
                  : v("New {mission}")
            }
            primaryClosable={Boolean(
              snapshot?.messages.some((message) => message.role === "user" || message.role === "assistant"),
            )}
            onClosePrimary={(replacement) => {
              showPendingChat(null);
              if (replacement)
                routeNavigate(backendRouteHref(replacement.backendId, `/chats/${encodeURIComponent(replacement.id)}`));
              else navigate(`${newChatPath(workspaceMode)}&host=${encodeURIComponent(client.backendId)}`);
            }}
            chat={pendingPrimary ? pendingChatContent : chatContent}
            actions={pendingPrimary ? undefined : chatActions}
            views={ownerView?.views ?? ownViews}
            onViewControls={setPanelControls}
            onVisibleAgentChange={setVisibleAgentId}
            extraChats={dockChatsForRender({
              sessionsLoaded: workspace.sessionsLoaded,
              reconciled: dockChatState.chats,
              persisted: persistedDockChats,
            }).map((item) => {
              const backendId = item.backendId ?? client.backendId,
                key = chatResourceKey({ backendId, id: item.id });
              return {
                ...item,
                backendId,
                title: pendingChatSelection?.paneKey === key ? pendingChatSelection.title : item.title,
                actions: pendingChatSelection?.paneKey === key ? undefined : embeddedViews[key]?.actions,
                content:
                  pendingChatSelection?.paneKey === key ? (
                    pendingChatContent
                  ) : (
                    <ConsolePage
                      embeddedSessionId={item.id}
                      embeddedBackendId={backendId}
                      panelWorkerId={activeChatId === key ? visibleAgentId : null}
                      onOpenView={openPanelView}
                      onOpenDockChat={openDockChat}
                      onDockViewChange={updateEmbeddedView}
                      onCloseDockChat={closeDockChat}
                      onDockRosterChange={updateHostRoster}
                      onDockSessionResolved={resolveDockSession}
                    />
                  ),
              };
            })}
            activeChatId={activeChatId}
            onActiveChatChange={(id) => {
              showPendingChat(null);
              setActiveChatId(id);
            }}
            onOpenChat={(id, title, saved, backendId = client.backendId, onResolved) => {
              if (!saved) {
                openDockChat(id, title, backendId);
                return;
              }
              void runOnHost(backendId, (api) => api.resumeConsoleSession(id, {}))
                .then((created) => {
                  onResolved?.({ backendId, id: created.id });
                  if (backendId === client.backendId)
                    queryClient.setQueryData<DesktopConsoleSession[]>(["console-sessions"], (previous) => [
                      ...(previous ?? []).filter((item) => item.id !== created.id),
                      created,
                    ]);
                  else
                    setHostRosters((previous) => ({
                      ...previous,
                      [backendId]: [...(previous[backendId] ?? []).filter((item) => item.id !== created.id), created],
                    }));
                  openDockChat(created.id, created.title || title, backendId);
                })
                .catch((error) => {
                  if (!isRequestCancellation(error))
                    setNotice(error instanceof Error ? error.message : v("Couldn't resume that {mission}."));
                });
            }}
            onCloseChat={closeDockChat}
          />
        </div>
      )}
      {dialogs}
    </ChatHostSelectionScope>
  );
}
