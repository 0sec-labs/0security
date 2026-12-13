import { queryKeys } from "@/queries";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { consoleErrorMessage } from "./provider-error";
import { readLastModelChoice, rememberModelChoice, setRecommendedDefault, setResolvedStartModel, setSavedPreference, setUnusableProviders, usableModelChoice } from "@/lib/last-model-choice";
import { healthHint, nextHealthyChoice, providerUnusable, resolveStartChoice, unusableProviderIds, type HealthProvider } from "./provider-health";
import { boundModelStale, modelButtonLabel } from "./composer-model";
import { ChevronDown, Plus, Wrench } from "lucide-react";
import type { ConsoleSessionSnapshot, ConsoleWorker } from "@0/engine/shared";
import { Tooltip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { ModelIcon, ProviderIcon } from "@/components/provider-icon";
import { ModelCatalog } from "@/components/model-picker";
import { AccessProgramPicker } from "./access-program-picker";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { createBackendApi, useBackendApi } from "@/api";
import { configureChatRuntime, modelCatalogOwner, usesLocalModels } from "./model-source";
import { useModelCatalog } from "./use-model-catalog";
import { backendRouteHref } from "./chat-host";
import type { ConsoleWorkspace } from "./use-console-workspace";
import { errorText } from "@/lib/api-error";

export function useComposerModel({ snapshot, workspace, worker, canWrite, active, pending }: {
  snapshot: ConsoleSessionSnapshot;
  workspace: ConsoleWorkspace;
  worker?: ConsoleWorker;
  canWrite: boolean;
  active: boolean;
  pending: boolean;
}) {
  const chatApi = useBackendApi();
  const { client, webFetchJson } = chatApi;
  const modelOwner = modelCatalogOwner(client.backendId, snapshot.runtime);
  const localRelay = client.backendId !== "local" && usesLocalModels(snapshot.runtime);
  const localModels = useMemo(
    () => (modelOwner !== client.backendId ? createBackendApi(modelOwner) : undefined),
    [modelOwner, client.backendId],
  );
  const modelLeases = useRef(new Set<NonNullable<typeof localModels>>());
  useEffect(() => {
    if (!localModels) return;
    modelLeases.current.add(localModels);
    return () => {
      modelLeases.current.delete(localModels);
      queueMicrotask(() => {
        if (!modelLeases.current.has(localModels)) localModels.client.dispose();
      });
    };
  }, [localModels]);
  const modelCatalog = useModelCatalog({
    backendId: modelOwner,
    webFetchJson: localModels?.webFetchJson ?? webFetchJson,
    connectionIdentity: snapshot.runtime?.connectionIdentity,
  });
  const providerList = useQuery({
    queryKey: queryKeys.consoleProviders(),
    queryFn: ({ signal }) => webFetchJson<{ providers: (HealthProvider & { label: string; configuration?: { model?: string } })[]; preference?: { providerId?: string; model?: string } | null }>("/api/console/providers", { signal }),
    enabled: !localModels,
    staleTime: 30_000,
    // The server probes keys in the background; follow along until every verdict is in.
    refetchInterval: (query) => (query.state.data?.providers.some((item) => item.health?.checking) ? 1500 : false),
  });
  // The initial remote relay admits local ChatGPT/Codex models only; never offer an unsupported provider as ready.
  const catalogModels = (modelCatalog.data?.models ?? []).filter(
    (model) => !localRelay || model.provider === "chatgpt-codex" || model.localRelayEligible === true,
  );
  const modelDiagnostics = (modelCatalog.data?.diagnostics ?? []).filter(
    (item) => !localRelay || item.providerId === "chatgpt-codex",
  );

  // Before a runtime exists, Home shows the model the next mission will start with (the remembered pick).
  // It only counts while its provider still lists it, so a disconnected provider falls back to "Choose model".
  const [choiceVersion, setChoiceVersion] = useState(0);
  const rememberedModel = useMemo(
    () =>
      usableModelChoice(
        readLastModelChoice(client.backendId),
        modelCatalog.data ? catalogModels : undefined,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- catalogModels is derived from modelCatalog.data and localRelay
    [client.backendId, snapshot.runtime?.model, modelCatalog.data, localRelay, choiceVersion],
  );
  // No remembered pick: new missions start on the recommended orchestrator for the connected providers.
  const recommendedModels = useMemo(
    () => (modelCatalog.data?.recommended ?? []).filter((pick) => catalogModels.some((model) => model.provider === pick.providerId && model.id === pick.model)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- catalogModels is derived from modelCatalog.data and localRelay
    [modelCatalog.data, localRelay],
  );
  const recommendedDefault = useMemo(() => {
    const pick = recommendedModels.find((item) => item.role === "orchestrator") ?? recommendedModels[0];
    if (pick) return { providerId: pick.providerId, model: pick.model };
    // Nothing on the recommendation list: the first model of the first provider that works, never a rejected one's.
    const first = nextHealthyChoice({ providers: providerList.data?.providers ?? [], models: catalogModels });
    return first ? { providerId: first.providerId, model: first.model } : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- catalogModels is derived from modelCatalog.data and localRelay
  }, [recommendedModels, providerList.data, modelCatalog.data, localRelay]);
  useEffect(() => {
    setRecommendedDefault(client.backendId, localRelay ? undefined : recommendedDefault);
  }, [client.backendId, recommendedDefault, localRelay]);
  // The host's explicit default (not the provider-configured fallback above) outranks the recommendation.
  const explicitPreference = useMemo(() => {
    const pref = providerList.data?.preference;
    return usableModelChoice(pref?.providerId && pref.model ? { providerId: pref.providerId, model: pref.model } : undefined, modelCatalog.data ? catalogModels : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- catalogModels is derived from modelCatalog.data and localRelay
  }, [providerList.data, modelCatalog.data, localRelay]);
  useEffect(() => {
    setSavedPreference(client.backendId, localRelay ? undefined : explicitPreference);
  }, [client.backendId, explicitPreference, localRelay]);
  // Label and mission start share one catalog-checked resolution, so the button always names the model that will run.
  // The provider-configured model comes last: it is shown, and bound, only when nothing else applies.
  const configuredModel = useMemo(() => {
    const providerDefault = providerList.data?.providers.find((item) => item.configured && item.configuration?.model);
    return usableModelChoice(
      providerDefault?.configuration?.model ? { providerId: providerDefault.id, model: providerDefault.configuration.model } : undefined,
      modelCatalog.data ? catalogModels : undefined,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- catalogModels is derived from modelCatalog.data and localRelay
  }, [providerList.data, modelCatalog.data, localRelay]);
  // Rejected or unreachable providers never supply the default; a remembered pick from one is skipped and explained.
  const unusable = useMemo(() => unusableProviderIds(providerList.data?.providers), [providerList.data]);
  useEffect(() => setUnusableProviders(client.backendId, unusable), [client.backendId, unusable]);
  const resolvedStart = resolveStartChoice({ remembered: rememberedModel, explicit: explicitPreference, recommended: recommendedDefault, saved: configuredModel }, unusable);
  const startModel = resolvedStart.choice;
  const catalogLoaded = !localRelay && Boolean(modelCatalog.data) && Boolean(localModels || providerList.data);
  useEffect(() => {
    // Wait for both the catalog and the host's providers: until then the unchecked chain is the best available answer.
    setResolvedStartModel(client.backendId, catalogLoaded ? { choice: startModel } : undefined);
  }, [client.backendId, startModel, catalogLoaded, modelCatalog.data, providerList.data, localRelay, localModels]);
  const skippedProvider = resolvedStart.skipped ? providerList.data?.providers.find((item) => item.id === resolvedStart.skipped!.providerId) : undefined;
  // Providers loaded and none can serve a message: say so instead of silently naming a model that would fail.
  const needsConnection =
    !localModels && Boolean(providerList.data) && !providerList.data!.providers.some((item) => item.configured && !providerUnusable(item));
  // A model picked on an existing mission waits in pendingConfiguration until the next turn applies it; show it from the first moment.
  const pendingRuntime = snapshot.session.pendingConfiguration?.runtime;
  const [picked, setPicked] = useState<{ sessionId: string; providerId: string; model: string } | null>(null);
  useEffect(() => setPicked(null), [snapshot.session.id, snapshot.runtime?.model, pendingRuntime?.model]);
  const chosenModel =
    picked?.sessionId === snapshot.session.id
      ? { providerId: picked.providerId, model: picked.model }
      : pendingRuntime?.model
        ? { providerId: pendingRuntime.providerId ?? snapshot.runtime?.providerId, model: pendingRuntime.model }
        : undefined;
  const emptyThread = !worker && !snapshot.messages.length && !snapshot.session.messageCount && !snapshot.queuedMessages.length;
  // A bound model the catalog no longer lists. An empty thread re-resolves (healthy provider first); one with history keeps it and says so.
  const bindingStale = !worker && catalogLoaded && !chosenModel && boundModelStale(snapshot.runtime, catalogModels, { unusable, emptyThread, discoveryFailed: new Set(modelDiagnostics.map((item) => item.providerId)) });
  const rebindStale = bindingStale && emptyThread;
  const shownRuntime = rebindStale
    ? startModel ? ({ providerId: startModel.providerId, model: startModel.model } as typeof snapshot.runtime) : undefined
    : chosenModel && snapshot.runtime ? { ...snapshot.runtime, ...chosenModel } : chosenModel ? (chosenModel as typeof snapshot.runtime) : snapshot.runtime;
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const rebound = useRef("");
  useEffect(() => {
    if (!rebindStale || !startModel || !canWrite || snapshot.session.status === "closed") return;
    const key = `${snapshot.session.id}:${snapshot.runtime?.providerId}/${snapshot.runtime?.model}>${startModel.providerId}/${startModel.model}`;
    if (rebound.current === key) return;
    rebound.current = key;
    void workspace.perform(() => configureChatRuntime(chatApi, snapshot.session.id, startModel, snapshot.runtime));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-bind once per stale binding
  }, [rebindStale, startModel?.providerId, startModel?.model, snapshot.session.id, snapshot.runtime?.model, snapshot.runtime?.providerId]);
  const modelLabel = modelButtonLabel(shownRuntime, startModel, catalogModels.length > 0, needsConnection);
  const disabled = active || workspace.busy || snapshot.session.status === "closed" || !canWrite;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const modelTrigger = useRef<HTMLButtonElement>(null);
  const notice = bindingStale && !rebindStale && snapshot.runtime && (
    <div role="alert" data-testid="model-unavailable-notice" className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-border bg-secondary/40 px-3 py-2 text-[13px] text-muted-foreground-1">
      <button type="button" className="text-left underline-offset-2 hover:underline" onClick={() => setModelMenuOpen(true)}>
        {snapshot.runtime.model} is no longer available. Pick another model
      </button>
      {startModel && (
        <button
          type="button"
          className="font-medium text-foreground underline-offset-2 hover:underline"
          onClick={() => void workspace.perform(() => configureChatRuntime(chatApi, snapshot.session.id, startModel, snapshot.runtime))}
        >
          Switch to {startModel.model}
        </button>
      )}
    </div>
  );
  const settingsHref = (page: "connections" | "models") =>
    `/${page}?session=${snapshot.session.id}&return=${encodeURIComponent(`/chats/${snapshot.session.id}`)}`;
  const openSettings = (page: "connections" | "models") => {
    if (localRelay) window.location.assign(backendRouteHref("local", `/${page}`));
    else navigate(settingsHref(page));
  };
  const picker = !worker && (
    <DropdownMenu
      open={modelMenuOpen}
      onOpenChange={(open) => {
        setModelMenuOpen(open);
        if (open) modelCatalog.refreshIfStale();
      }}
    >
      <Tooltip content={localRelay ? "Choose a model from local accounts" : "Choose model"}>
        <DropdownMenu.Trigger
          ref={modelTrigger}
          aria-label="Choose model"
          disabled={disabled || pending}
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 max-sm:h-10 max-w-44 gap-1.5 px-2 text-[13px] font-[450] text-muted-foreground-1 hover:text-foreground sm:max-w-64"
          >
            {(shownRuntime?.providerId || modelLabel.known) && (
              <ModelIcon
                modelId={shownRuntime?.model ?? startModel?.model ?? ""}
                providerId={shownRuntime?.providerId ?? startModel?.providerId ?? ""}
                className="size-4 shrink-0 text-icon-muted"
              />
            )}
            <span title={skippedProvider && !shownRuntime?.model ? `${skippedProvider.label} rejected your key, so it is not used by default. ${healthHint(skippedProvider) ?? ""}` : undefined} className="truncate">{!modelLabel.known && modelCatalog.isLoading ? "Loading" : modelLabel.text}</span>
            {snapshot.runtime?.providerId === "openrouter" && (
              <span title="Via OpenRouter" className="inline-flex">
                <ProviderIcon providerId="openrouter" className="size-3 shrink-0" />
                <span className="sr-only">via OpenRouter</span>
              </span>
            )}
            <ChevronDown className="size-4 shrink-0 text-icon-muted" strokeWidth={1.5} />
          </Button>
        </DropdownMenu.Trigger>
      </Tooltip>
      <DropdownMenu.Content
        side="bottom"
        align="start"
        sideOffset={4}
        collisionPadding={12}
        className="max-w-[calc(100vw-24px)] max-h-[min(360px,var(--available-height,calc(100dvh-24px)))] overscroll-contain p-1 [&>.overflow-y-auto]:flex-1 [&>.overflow-y-auto]:scroll-py-1 flex w-[26rem] min-w-0 flex-col overflow-hidden font-sans"
      >
        <AccessProgramPicker
          workspace={workspace}
          sessionId={snapshot.session.id}
          runtime={snapshot.runtime}
          disabled={disabled}
        />
        <ModelCatalog
          models={catalogModels}
          selected={shownRuntime ?? startModel}
          recommended={recommendedModels}
          backendId={chatApi.client.backendId}
          onSelect={(model) => {
            // Only a pick on Home (no runtime yet) moves the default for new missions; a switch inside a mission changes that mission.
            const savesDefault = !snapshot.runtime && !localModels;
            if (!snapshot.runtime)
              rememberModelChoice(chatApi.client.backendId, {
                providerId: model.provider,
                model: model.id,
              });
            setChoiceVersion((value) => value + 1);
            const sessionId = snapshot.session.id;
            setPicked({ sessionId, providerId: model.provider, model: model.id });
            void workspace
              .perform(() =>
                configureChatRuntime(
                  chatApi,
                  sessionId,
                  { providerId: model.provider, model: model.id },
                  snapshot.runtime,
                ),
              )
              .then(async (result) => {
                if (!result) setPicked(null);
                // Save the pick host-side so it survives a reload and seeds new missions; say so when that fails.
                if (result && savesDefault)
                  await workspace
                    .perform(
                      () =>
                        webFetchJson("/api/console/models/preference", {
                          method: "PATCH",
                          body: JSON.stringify({ providerId: model.provider, model: model.id }),
                        }).then(() => queryClient.invalidateQueries({ queryKey: queryKeys.consoleProviders() })),
                      sessionId,
                      "Couldn't save this as your default model. Other browsers will keep the previous one.",
                    );
                // The trigger is disabled while the change applies, so the menu cannot hand focus back; do it once it is usable.
                setTimeout(() => {
                  if (!document.activeElement || document.activeElement === document.body)
                    modelTrigger.current?.focus();
                }, 50);
              });
          }}
          pending={modelCatalog.isLoading}
          error={
            modelCatalog.error
              ? consoleErrorMessage(errorText(modelCatalog.error, "Could not load models"))
              : undefined
          }
          diagnostics={modelDiagnostics}
          pendingProviders={modelCatalog.data?.pendingProviders}
          connections={
            localRelay
              ? undefined
              : providerList.data?.providers
                  .filter((item) => item.id !== "chatgpt-plan")
                  .map((item) => ({ id: item.id, label: item.label, connected: item.configured }))
          }
          onConnect={() => navigate(settingsHref("connections"))}
          emptyMessage={
            localRelay
              ? "Connect a local ChatGPT Codex, OpenAI Responses, or Azure Responses account."
              : "No models available. Manage connections below."
          }
          footer={
            <>
              <DropdownMenu.Item
                icon={<Plus className="size-3.5 shrink-0 text-icon-muted" strokeWidth={1.5} />}
                className="text-[13px] font-[450] tracking-[-0.01em]"
                onClick={() => openSettings("connections")}
              >
                Manage connections
                {modelDiagnostics.length > 0 && (
                  <span aria-hidden="true" className="ml-1.5 inline-block size-1.5 rounded-full bg-warning align-middle" />
                )}
              </DropdownMenu.Item>
              <DropdownMenu.Item
                icon={<Wrench className="size-3.5 shrink-0 text-icon-muted" strokeWidth={1.5} />}
                className="text-[13px] font-[450] tracking-[-0.01em]"
                onClick={() => openSettings("models")}
              >
                Model settings
              </DropdownMenu.Item>
            </>
          }
        />
      </DropdownMenu.Content>
    </DropdownMenu>
  );
  return { bindingStale, notice, picker };
}
