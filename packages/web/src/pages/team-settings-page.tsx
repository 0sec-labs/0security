import { queryKeys } from "@/queries";
import { PageHeader } from "@/components/page-shell";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CapyPlusIcon as Plus, CapyPeopleIcon as Users } from "@/ui/icons/capy";
import { localControlFetch } from "@/api";
import { useTeamAccess } from "@/components/team-access";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { WorkspaceChoice } from "@/components/workspace-choice";
import { Feedback, QueryState } from "@/components/console-control/control-ui";
import { errorText } from "@/lib/api-error";
import { ScimTokens } from "@/components/scim-tokens";

type WorkspaceMember = { userId: string; displayName: string; role: string; scope?: { repos?: string[]; businessUnits?: string[] } };
type NewMember = { userId: string; displayName: string; password: string; role: string };
type Seats = { used: number; allowed: number; source: "free" | "license"; atLimit: boolean };
type RoleList = { licensed: boolean; roles: Array<{ name: string; assignable: boolean; permissions: string[] }> };
const roleLabel = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
const scopeText = (scope: WorkspaceMember["scope"]) => [...(scope?.repos ?? []), ...(scope?.businessUnits ?? []).map(unit => `unit ${unit}`)].join(", ");

export function TeamSettingsPage() {
  const team = useTeamAccess();
  const cache = useQueryClient();
  const [creating, setCreating] = useState(false);
  const owner = team.user?.role === "owner";
  const queryKey = queryKeys.teamUsers(team.workspace?.id);
  const members = useQuery({
    queryKey,
    enabled: team.enabled && Boolean(team.user),
    queryFn: async ({ signal }): Promise<{ users: WorkspaceMember[]; seats?: Seats }> => {
      const response = await localControlFetch("/api/team/users", { signal });
      if (!response.ok) throw new Error("Could not load team members.");
      return response.json() as Promise<{ users: WorkspaceMember[]; seats?: Seats }>;
    },
  });
  const roles = useQuery({
    queryKey: queryKeys.teamRoles(team.workspace?.id),
    enabled: team.enabled && Boolean(team.user),
    queryFn: async ({ signal }): Promise<RoleList> => {
      const response = await localControlFetch("/api/team/roles", { signal });
      if (!response.ok) throw new Error("Could not load roles.");
      return response.json() as Promise<RoleList>;
    },
  });
  const canManage = Boolean(team.user?.permissions?.includes("users.manage")) && roles.data?.licensed === true;
  const assignable = (roles.data?.roles ?? []).filter(item => item.assignable);
  const changeRole = async (target: string, next: string) => {
    setError(""); setMessage("");
    try {
      const response = await localControlFetch(`/api/team/users/${encodeURIComponent(target)}`, { method: "PATCH", body: JSON.stringify({ role: next }) });
      if (!response.ok) throw new Error(response.status === 409 ? "Keep at least one account that can manage users." : "Could not change this role.");
      setMessage("Role changed.");
      await cache.invalidateQueries({ queryKey });
    } catch (cause) { setError(errorText(cause, "Could not change this role.")); }
  };
  const [adding, setAdding] = useState(false);
  const [userId, setUserId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<NewMember["role"]>("editor");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const addMember = async () => {
    setBusy(true); setError(""); setMessage("");
    try {
      const input: NewMember = { userId: userId.trim(), displayName: displayName.trim(), password, role };
      const response = await localControlFetch("/api/team/users", { method: "POST", body: JSON.stringify(input) });
      if (!response.ok) {
        // Do not reflect submitted account fields or password into an error.
        if (response.status === 409) throw new Error("Could not save this account. Refresh the member list and try again.");
        if (response.status === 403) {
          // A refusal for the seat cap names the cap and the enterprise page. Its text holds no submitted field.
          const body = await response.json().catch(() => ({})) as { error?: unknown };
          throw new Error(typeof body.error === "string" && /seats|users in a team workspace/.test(body.error) ? body.error : "Only the team owner can add teammates.");
        }
        throw new Error("Could not add this teammate. Check the fields and try again.");
      }
      setPassword(""); setUserId(""); setDisplayName(""); setRole("editor"); setAdding(false);
      setMessage("Teammate added. They can sign in on this server.");
      await cache.invalidateQueries({ queryKey });
    } catch (cause) { setError(errorText(cause, "Could not add this teammate.")); }
    finally { setBusy(false); }
  };
  const cancel = () => { setAdding(false); setPassword(""); setError(""); };

  if (!team.enabled) return <>
    <PageHeader title="Members" summary="Share this server with teammates. Each person signs in with their own account and a role that sets what they can change." />
    {creating ? <WorkspaceChoice stacked initialMode="team" onContinue={() => setCreating(false)} /> : <Button className="self-start" onClick={() => setCreating(true)}>Create a team</Button>}
  </>;

  return <>
    <PageHeader title="Members" actions={owner && !adding ? <Button onClick={() => { setAdding(true); setMessage(""); setError(""); }}><Plus className="size-4" />Add teammate</Button> : undefined} />
    <QueryState pending={members.isPending} error={members.error} retry={members.refetch} />
    {members.data && <ul className="divide-y-[0.5px] divide-[var(--card-hairline)] rounded-[var(--radius-panel,16px)] border-[0.5px] border-[var(--card-hairline)] bg-card px-4">
      {members.data.users.map(member => <li key={member.userId} className="flex items-center gap-3 py-4">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-xs" aria-hidden="true">{member.displayName.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join("").toUpperCase()}</span>
        <div className="min-w-0 flex-1"><p className="break-words text-sm font-medium">{member.displayName}{member.userId === team.user?.userId && <span className="font-normal text-muted-foreground"> · You</span>}</p><p className="break-words text-xs text-muted-foreground">{member.userId}</p></div>
        {canManage
          ? <Select aria-label={`Role of ${member.displayName}`} value={member.role} onValueChange={value => void changeRole(member.userId, value)} options={assignable.map(item => ({ value: item.name, label: roleLabel(item.name) }))} />
          : <span className="text-xs text-muted-foreground">{roleLabel(member.role)}</span>}
        {member.scope && <span className="text-xs text-muted-foreground">Limited to {scopeText(member.scope)}</span>}
      </li>)}
      {members.data.users.length === 0 && <li className="flex items-center gap-2 py-4 text-sm text-muted-foreground"><Users className="size-4" />No members found.</li>}
    </ul>}
    {members.data?.seats && <p className="text-sm text-muted-foreground" data-testid="team-seats">{members.data.seats.used} of {members.data.seats.allowed} seats used{members.data.seats.source === "free" ? " (free edition)" : ""}{members.data.seats.atLimit ? ". Adding more people needs an enterprise license." : ""}</p>}
    {!owner && <p className="text-sm text-muted-foreground">Your team owner manages teammates.</p>}
    {owner && adding && <form className="space-y-4 rounded-[var(--radius-panel,16px)] border-[0.5px] border-[var(--card-hairline)] bg-card p-5" onSubmit={event => { event.preventDefault(); void addMember(); }}>
      <h2 className="text-base font-medium">Add teammate</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block space-y-2 text-sm"><span>Username</span><Input autoComplete="off" value={userId} onChange={event => setUserId(event.target.value)} maxLength={128} required disabled={busy} /></label>
        <label className="block space-y-2 text-sm"><span>Display name</span><Input autoComplete="off" value={displayName} onChange={event => setDisplayName(event.target.value)} maxLength={160} required disabled={busy} /></label>
      </div>
      <label className="block space-y-2 text-sm"><span>Initial password</span><Input type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} minLength={12} maxLength={1024} required disabled={busy} /><span className="block text-xs text-muted-foreground">At least 12 characters.</span></label>
      <label className="block space-y-2 text-sm"><span>Role</span><Select aria-label="Teammate role" value={role} onValueChange={value => setRole(value as NewMember["role"])} disabled={busy} options={canManage ? assignable.filter(item => item.name !== "owner").map(item => ({ value: item.name, label: roleLabel(item.name) })) : [{ value: "editor", label: "Editor" }, { value: "viewer", label: "Viewer" }]} /><span className="block text-xs text-muted-foreground">Editors can run agents and edit shared work. Viewers can read.</span></label>
      <Feedback error={error} />
      <div className="flex gap-2"><Button type="submit" disabled={busy || !userId.trim() || !displayName.trim() || password.length < 12}>{busy ? "Adding…" : "Add teammate"}</Button><Button type="button" variant="outline" disabled={busy} onClick={cancel}>Cancel</Button></div>
    </form>}
    <Feedback message={message} />
    {owner && <ScimTokens workspaceId={team.workspace?.id} />}
    <Link className="inline-block text-sm underline" to="/api-access">Findings API</Link>
  </>;
}
