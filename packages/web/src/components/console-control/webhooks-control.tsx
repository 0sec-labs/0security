import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBackendApi } from "@/api";
import { queryKeys } from "@/queries";
import { useTeamAccess } from "@/components/team-access";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { errorText } from "@/lib/api-error";
import { Feedback, QueryState, jsonBody } from "./control-ui";
import { SettingsRow, SettingsSection } from "./settings-section";
import { deliveriesPath, deliverySummary, webhookEventLabel, webhookFormProblem, webhookPath, WEBHOOK_EVENT_LABELS, WEBHOOKS_PATH, type OutboundWebhook, type WebhookDelivery, type WebhooksResponse } from "./webhooks-model";

/**
 * Outbound webhooks: signed POSTs of finding and red-team events to the owner's own endpoints. Off until an endpoint is added.
 * A secret is shown once, right after it is made, and lives only in this component's state.
 */
export function WebhooksSettings() {
  const team = useTeamAccess();
  const canManage = !team.enabled || team.user?.role === "owner";
  const { client, webFetchJson } = useBackendApi();
  const cache = useQueryClient();
  const queryKey = queryKeys.settingsWebhooks(client.backendId);
  const list = useQuery({ queryKey, enabled: canManage, queryFn: ({ signal }) => webFetchJson<WebhooksResponse>(WEBHOOKS_PATH, { signal }) });
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["finding.created", "finding.status_changed"]);
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  const act = async (work: () => Promise<void>, fallback: string) => {
    setBusy(true); setError(""); setMessage("");
    try { await work(); await cache.invalidateQueries({ queryKey }); }
    catch (cause) { setError(errorText(cause, fallback)); }
    finally { setBusy(false); }
  };
  const add = () => act(async () => {
    const problem = webhookFormProblem({ name, url, events });
    if (problem) throw new Error(problem);
    const made = await webFetchJson<{ webhook: OutboundWebhook; secret: string }>(WEBHOOKS_PATH, jsonBody({ name: name.trim(), url: url.trim(), events }));
    setSecret({ name: made.webhook.name, value: made.secret }); setAdding(false); setName(""); setUrl("");
  }, "Could not add this webhook.");
  const patch = (hook: OutboundWebhook, change: Partial<Pick<OutboundWebhook, "enabled" | "events">>) => act(async () => {
    await webFetchJson(webhookPath(hook.id), { method: "PATCH", body: JSON.stringify(change) });
  }, "Could not change this webhook.");
  const remove = (hook: OutboundWebhook) => act(async () => {
    await webFetchJson(webhookPath(hook.id), { method: "DELETE" }); setMessage(`Removed ${hook.name}.`);
  }, "Could not remove this webhook.");
  const rotate = (hook: OutboundWebhook) => act(async () => {
    const made = await webFetchJson<{ secret: string }>(webhookPath(hook.id, "rotate"), jsonBody({}));
    setSecret({ name: hook.name, value: made.secret });
  }, "Could not make a new secret.");
  const test = (hook: OutboundWebhook) => act(async () => {
    const reply = await webFetchJson<{ delivery: WebhookDelivery }>(webhookPath(hook.id, "test"), jsonBody({}));
    setMessage(deliverySummary(reply.delivery));
    await cache.invalidateQueries({ queryKey: queryKeys.settingsWebhooks(client.backendId, "deliveries", hook.id) });
  }, "Could not send a test event.");
  const toggleEvent = (event: string, on: boolean, current: readonly string[]) => (on ? [...new Set([...current, event])] : current.filter(item => item !== event));

  const allEvents = list.data?.events ?? Object.keys(WEBHOOK_EVENT_LABELS);
  return <div id="setting-webhooks" tabIndex={-1} className="scroll-mt-6 outline-none"><SettingsSection id="settings-webhooks" title="Webhooks" description="Send signed finding and red-team events to your own SIEM, ticket tool or script. Off until you add an endpoint."
    action={canManage && !adding ? <Button variant="outline" size="sm" onClick={() => { setAdding(true); setSecret(null); setError(""); setMessage(""); }}>Add webhook</Button> : undefined}>
    {!canManage ? <p className="p-4 text-sm text-muted-foreground-2">Your workspace owner manages webhooks.</p> : <>
      {secret && <div role="status" className="space-y-3 p-4">
        <p className="text-sm">Signing secret for {secret.name}. Copy it into your receiver now; it is not shown again.</p>
        <Input aria-label="Webhook signing secret" value={secret.value} readOnly autoComplete="off" spellCheck={false} data-1p-ignore data-lpignore="true" className="font-mono" onFocus={event => event.target.select()} />
        <Button variant="outline" size="sm" onClick={() => setSecret(null)}>Done</Button>
      </div>}
      {adding && <form className="space-y-3 p-4" onSubmit={event => { event.preventDefault(); void add(); }}>
        <label className="block space-y-1 text-sm"><span>Name</span><Input value={name} onChange={event => setName(event.target.value)} maxLength={80} placeholder="SIEM" disabled={busy} /></label>
        <label className="block space-y-1 text-sm"><span>Endpoint URL</span><Input value={url} onChange={event => setUrl(event.target.value)} placeholder="https://siem.example.com/0security" autoComplete="off" disabled={busy} /></label>
        <fieldset className="space-y-1 text-sm"><legend className="mb-1">Events</legend>
          {allEvents.map(event => <label key={event} className="flex items-center gap-2"><input type="checkbox" checked={events.includes(event)} disabled={busy} onChange={change => setEvents(current => toggleEvent(event, change.target.checked, current))} />{webhookEventLabel(event)}</label>)}
        </fieldset>
        <div className="flex gap-2"><Button type="submit" size="sm" disabled={busy}>{busy ? "Adding…" : "Add"}</Button><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setAdding(false)}>Cancel</Button></div>
      </form>}
      <QueryState pending={list.isPending} error={list.error} retry={list.refetch} label="Loading webhooks…" />
      {list.data && list.data.webhooks.length === 0 && !adding && <p role="status" className="p-4 text-sm text-muted-foreground-2">No webhooks. Nothing is sent anywhere.</p>}
      {list.data?.webhooks.map(hook => <div key={hook.id}>
        <SettingsRow id={`setting-webhook-${hook.id}`} label={hook.name} badge={hook.enabled ? undefined : <Badge>Off</Badge>}
          description={<><span className="block break-all">{hook.url}</span><span className="block">{hook.events.map(webhookEventLabel).join(", ")}</span></>}>
          <Switch aria-label={`Send to ${hook.name}`} checked={hook.enabled} disabled={busy} onCheckedChange={enabled => void patch(hook, { enabled })} />
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setOpen(open === hook.id ? null : hook.id)}>{open === hook.id ? "Close" : "Manage"}</Button>
        </SettingsRow>
        {open === hook.id && <WebhookDetails hook={hook} events={allEvents} busy={busy} onEvents={next => void patch(hook, { events: next })} onTest={() => void test(hook)} onRotate={() => void rotate(hook)} onRemove={() => void remove(hook)} toggleEvent={toggleEvent} />}
      </div>)}
      <Feedback error={error} message={message} />
    </>}
  </SettingsSection></div>;
}

function WebhookDetails({ hook, events, busy, onEvents, onTest, onRotate, onRemove, toggleEvent }: {
  hook: OutboundWebhook; events: string[]; busy: boolean; onEvents(next: string[]): void; onTest(): void; onRotate(): void; onRemove(): void;
  toggleEvent(event: string, on: boolean, current: readonly string[]): string[];
}) {
  const { client, webFetchJson } = useBackendApi();
  const deliveries = useQuery({
    queryKey: queryKeys.settingsWebhooks(client.backendId, "deliveries", hook.id),
    queryFn: ({ signal }) => webFetchJson<{ deliveries: WebhookDelivery[] }>(deliveriesPath(hook.id), { signal }),
  });
  return <div className="space-y-3 px-4 pb-4">
    <fieldset className="space-y-1 text-sm"><legend className="mb-1 text-muted-foreground-2">Events</legend>
      {events.map(event => <label key={event} className="flex items-center gap-2"><input type="checkbox" checked={hook.events.includes(event)} disabled={busy || (hook.events.length === 1 && hook.events.includes(event))} onChange={change => onEvents(toggleEvent(event, change.target.checked, hook.events))} />{webhookEventLabel(event)}</label>)}
    </fieldset>
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" disabled={busy} onClick={onTest}>Send test</Button>
      <Button variant="outline" size="sm" disabled={busy} onClick={onRotate}>New secret</Button>
      <Button variant="outline" size="sm" disabled={busy} onClick={onRemove}>Remove</Button>
    </div>
    <div className="text-xs text-muted-foreground-2">
      <p className="mb-1">Recent deliveries</p>
      {deliveries.data?.deliveries.length ? <ul className="space-y-1">{deliveries.data.deliveries.map(item => <li key={item.id}><time dateTime={item.finishedAt}>{new Date(item.finishedAt).toLocaleString()}</time> · {deliverySummary(item)}</li>)}</ul> : <p>None yet.</p>}
    </div>
  </div>;
}
