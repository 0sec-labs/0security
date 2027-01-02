import { useEffect, useState } from "react";
import { usePendingGate } from "@/lib/pending-gate";
import { useRecordVisit } from "@/components/recent-work";
import { useBreadcrumbLabel } from "@/lib/breadcrumbs";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { CapyAgentIcon } from "@/ui/icons/capy";
import { v } from "@/lib/vocabulary";
import { PageHeader, usePageVariant } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { NotFound } from "@/ui/components/not-found";
import { useTeamAccess } from "@/components/team-access";
import { openNewAgent } from "@/lib/new-agent";
import { SentinelAvatar, SentinelStatusBadge } from "@/components/sentinels/sentinel-avatar";
import { SentinelProfileDialog } from "@/components/sentinels/sentinel-profile-dialog";
import { AgentConversation } from "@/components/sentinels/agent-conversation";
import { GitHubWebhookControl } from "@/components/console-control/github-webhook-control";
import { AutomationEditor } from "@/components/automations/automation-editor";
import { NewAutomationDialog } from "@/components/automations/new-automation-dialog";
import { useAutomationRows } from "@/components/automations/use-automations";
import { useSentinel, useSentinels } from "@/sentinels/api";
import { orderSentinels, sentinelHref, type Sentinel } from "@/sentinels/model";

/** Index of Sentinels; also the landing target for "New Sentinel" from the command palette (`?new=1`). */
export function SentinelsPage() {
  const { supported, sentinels, isLoading, error, refetch } = useSentinels();
  const loading = usePendingGate(isLoading);
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const team = useTeamAccess();
  const readOnly = team.enabled && team.user?.role === "viewer";
  const [newAutomation, setNewAutomation] = useState(false);
  const [editing, setEditing] = useState<Sentinel | null>(null);
  const automations = useAutomationRows();
  const workflowId = search.get("workflow");
  const workflow = automations.rows.find(item => item.id === workflowId);
  useRecordVisit("Automation", `/sentinels?workflow=${encodeURIComponent(workflowId ?? "")}`, workflow?.name);
  // Preserve existing creation links.
  const asksToCreate = search.get("new") === "1";
  useEffect(() => { if (asksToCreate) { openNewAgent(); setSearch(previous => { const next = new URLSearchParams(previous); next.delete("new"); return next; }, { replace: true }); } }, [asksToCreate, setSearch]);
  // Old "Set up" links carried the owner in the query; the automation now lives in that Sentinel's page.
  const legacyOwner = search.get("owner");
  if (legacyOwner && sentinels.some(item => item.id === legacyOwner)) return <Navigate to={sentinelHref(legacyOwner)} replace />;
  if (loading || isLoading) return <><LoadingState label="Loading" /></>;
  if (error) return <><ErrorState error={error} onRetry={() => void refetch()} /></>;
  if (!supported) return <><EmptyState title={v("{Sentinels} are not available")} body={v("This environment is older than {Sentinels}. Update it to use them.")} /></>;
  const profiles = orderSentinels(sentinels);
  const nameOf = new Map(sentinels.map(item => [item.id, item.name]));
  const hrefFor = (id: string) => `/sentinels?workflow=${encodeURIComponent(id)}`;
  const owners = new Map(automations.definitions.map(item => [item.id, item.ownerSentinelId]));
  if (workflowId) return <><AutomationEditor workflowId={workflowId} onClose={() => setSearch(previous => { const next = new URLSearchParams(previous); next.delete("workflow"); return next; })} /></>;
  return <>
    <PageHeader title="Automations" actions={<>
      <Button variant="ghost" render={<Link to="/metrics" />}>Run metrics</Button>
      {!readOnly && (profiles.length
        ? <Button type="button" onClick={() => setNewAutomation(true)}>New automation</Button>
        : <Button type="button" onClick={() => openNewAgent()}>Create profile</Button>)}
    </>} />
    {automations.isLoading ? <LoadingState label="Automations" /> :
      automations.error && !automations.rows.length ? <ErrorState error={automations.error} /> :
      automations.rows.length > 0 ? (
        <ul aria-label="Configured automations" className="divide-y-[0.5px] divide-border-1 rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card">
          {automations.rows.map(item => {
            const owner = owners.get(item.id);
            return <li key={item.id}>
              <Link to={hrefFor(item.id)} className="flex items-center gap-3 px-4 py-3 text-sm outline-none ui-row-hover focus-visible:outline-ring-inset">
                <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
                {owner && <span className="truncate text-xs text-muted-foreground-1">{nameOf.get(owner)}</span>}
                <span className="hidden w-40 truncate text-xs text-muted-foreground-1 md:block">{item.trigger}</span>
              </Link>
            </li>;
          })}
        </ul>
      ) : <EmptyState title="No automations yet" body={readOnly ? undefined : profiles.length
        ? "Create an automation to review pull requests or run scheduled checks."
        : "Choose a folder, environment and model in a profile first."} />}
    {profiles.length > 0 && <section className="space-y-2" aria-label="Profile settings">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium">Profile settings</h2>
        {!readOnly && <Button type="button" variant="ghost" size="sm" onClick={() => openNewAgent()}>
          <CapyAgentIcon aria-hidden="true" />{v("New {sentinel}")}
        </Button>}
      </div>
      <ul className="divide-y-[0.5px] divide-border-1">
        {profiles.map(profile => <li key={profile.id} className="flex min-w-0 items-center gap-2 py-1">
          <Link to={sentinelHref(profile.id)} className="flex min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-2 outline-none ui-row-hover focus-visible:outline-ring-inset">
            <SentinelAvatar sentinel={profile} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm">{profile.name}</span>
              {profile.mission && <span className="block truncate text-xs text-muted-foreground-1">{profile.mission}</span>}
            </span>
            <SentinelStatusBadge sentinel={profile} />
          </Link>
          {!readOnly && <Button type="button" variant="ghost" size="sm" aria-label={`Edit profile ${profile.name}`} onClick={() => setEditing(profile)}>Edit</Button>}
        </li>)}
      </ul>
    </section>}
    {editing && !readOnly && <SentinelProfileDialog sentinel={editing} readOnly={readOnly} open onOpenChange={open => { if (!open) setEditing(null); }} />}
    {!readOnly && <GitHubWebhookControl />}
    <NewAutomationDialog open={newAutomation} onOpenChange={setNewAutomation} sentinels={profiles} onCreated={(_owner, id) => navigate(hrefFor(id))} />
  </>;
}

/** One sentinel: its own thread, the real conversation, with a collapsible pane on the right and a Profile dialog behind the "..." menu. */
export function SentinelPage() {
  const { sentinelId = "" } = useParams();
  const team = useTeamAccess();
  const readOnly = team.enabled && team.user?.role === "viewer";
  const query = useSentinel(sentinelId);
  useRecordVisit("Profile", `/sentinels/${encodeURIComponent(sentinelId ?? "")}`, query.data?.name);
  useBreadcrumbLabel(query.data?.name);
  usePageVariant("full");
  if (query.isLoading) return <><LoadingState label="Loading" variant="detail" /></>;
  if (query.error || !query.data) return <>{query.error instanceof Error && (query.error as { status?: number }).status !== 404 ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : <NotFound section="sentinels" />}</>;
  const sentinel = query.data;
  return <AgentConversation key={sentinel.id} sentinel={sentinel} readOnly={readOnly} />;
}
