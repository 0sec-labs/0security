/**
 * `team service-account ...`: create, list, rotate and revoke service accounts of a team workspace from the host. They are
 * kept in the workspace's state folder, the same file the server reads on every request, so a revocation here applies to the
 * next request a running server answers. Keys are printed once and never stored in clear.
 */
import type { Command } from "commander";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hasFeature, parseTeams, resolveRoles } from "../enterprise-bridge.js";
import { ServiceAccountStore, type ServiceAccount, type ServiceAccountPolicy } from "../web/service-accounts.js";
import { isolatedTeamPaths } from "../web/team-setup.js";

const HAS_POSIX_PERMISSIONS = process.platform !== "win32";
const UUID = /^[a-f0-9-]{36}$/;
const DAY_MS = 86_400_000;

interface Output { out(line: string): void; error(line: string): void }

/** The workspace ID, roles and teams of a private team configuration. Fields this command does not use are not checked here. */
function readWorkspace(path: string): { workspaceId: string; policy: ServiceAccountPolicy } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let raw: unknown;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (HAS_POSIX_PERMISSIONS && (stat.mode & 0o077) !== 0)) throw new Error("Team configuration must be a private regular file (chmod 600)");
    if (stat.size > 1024 * 1024) throw new Error("Team configuration is too large");
    raw = JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
  const config = raw as { workspace?: { id?: unknown }; roles?: unknown; teams?: unknown } | null;
  const workspaceId = config?.workspace?.id;
  if (typeof workspaceId !== "string" || !workspaceId) throw new Error("Team configuration has no workspace ID");
  const roles = resolveRoles(config!.roles);
  const teams = Object.keys(parseTeams(config!.teams) ?? {}).sort();
  return { workspaceId, policy: { role: name => roles.get(name), teamNames: () => teams } };
}

function days(value: string | undefined, flag: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === "never") return null;
  const count = Number(value);
  if (!Number.isFinite(count) || count <= 0) throw new Error(`${flag} must be a positive number of days or never`);
  return new Date(Date.now() + count * DAY_MS).toISOString();
}

const describeAccount = (account: ServiceAccount) => ({
  id: account.id, name: account.name, role: account.role, teams: account.teams, createdBy: account.createdBy, createdAt: account.createdAt,
  status: account.revokedAt ? "revoked" : "active",
  keys: account.keys.map(key => ({ id: key.id, createdAt: key.createdAt, expiresAt: key.expiresAt ?? "never", lastUsedAt: key.lastUsedAt, status: key.revokedAt ? "revoked" : key.expiresAt && Date.parse(key.expiresAt) <= Date.now() ? "expired" : "active" })),
});

export function registerServiceAccountCommands(team: Command, io: Output, stateRoot: string | undefined, perform: (action: () => Promise<void> | void) => () => Promise<void>): void {
  const group = team.command("service-account").description("Service accounts for CI: a role (default scanner) and optional teams, with API keys that expire and can be rotated or revoked; needs the rbac license feature to be used");
  const open = (config: string) => {
    const { workspaceId, policy } = readWorkspace(resolve(config));
    const store = new ServiceAccountStore({ workspaceId, stateDir: join(isolatedTeamPaths(workspaceId, stateRoot).stateDir, "service-accounts") });
    return { store, policy };
  };
  const noteLicense = () => { if (!hasFeature("rbac")) io.error("Note: the server refuses service-account keys until an enterprise license with the rbac feature is installed."); };
  const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

  const create = group.command("create").description("Create a service account; its API key is printed once")
    .requiredOption("--config <path>", "Team configuration")
    .requiredOption("--name <name>", "Name, for example github-ci")
    .option("--role <role>", "Role from the team configuration; it may not grant settings.write or users.manage", "scanner")
    .option("--team <name>", "Limit red-team work to this team (repeatable); default: no team limit", collect)
    .option("--expires-in <days>", "Days until the key expires, or never (default 90)");
  create.action(perform(() => {
    const opts = create.opts<{ config: string; name: string; role: string; team?: string[]; expiresIn?: string }>();
    const { store, policy } = open(opts.config);
    const expiresAt = days(opts.expiresIn, "--expires-in");
    const created = store.create({ name: opts.name, role: opts.role, ...(opts.team?.length ? { teams: opts.team } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) }, "host-operator", policy);
    io.out(created.token);
    io.error(`Created service account ${created.account.id} (${created.account.name}, role ${created.account.role}). Store the key now; it cannot be shown again.`);
    noteLicense();
  }));

  const list = group.command("list").description("List service accounts and their keys (secrets are never shown)")
    .requiredOption("--config <path>", "Team configuration");
  list.action(perform(() => {
    const { store } = open(list.opts<{ config: string }>().config);
    io.out(JSON.stringify({ accounts: store.list().map(describeAccount) }, null, 2));
  }));

  const rotate = group.command("rotate").description("Issue a new key; the old keys stop working now or after --grace-hours")
    .requiredOption("--config <path>", "Team configuration")
    .requiredOption("--id <id>", "Service account ID")
    .option("--grace-hours <hours>", "Hours the old keys keep working, at most 168 (default 0)")
    .option("--expires-in <days>", "Days until the new key expires, or never (default 90)");
  rotate.action(perform(() => {
    const opts = rotate.opts<{ config: string; id: string; graceHours?: string; expiresIn?: string }>();
    if (!UUID.test(opts.id)) throw new Error("--id must be a service account ID from `team service-account list`");
    const grace = opts.graceHours === undefined ? undefined : Number(opts.graceHours);
    if (grace !== undefined && !Number.isFinite(grace)) throw new Error("--grace-hours must be a number");
    const expiresAt = days(opts.expiresIn, "--expires-in");
    const { store } = open(opts.config);
    const rotated = store.rotate(opts.id, { ...(grace !== undefined ? { graceHours: grace } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) });
    io.out(rotated.token);
    io.error(`Rotated the key of ${rotated.account.name}. Store the new key now; it cannot be shown again.`);
  }));

  const revoke = group.command("revoke").description("Revoke a service account and all its keys; a running server refuses them at the next request")
    .requiredOption("--config <path>", "Team configuration")
    .requiredOption("--id <id>", "Service account ID")
    .option("--yes", "Confirm the revocation");
  revoke.action(perform(() => {
    const opts = revoke.opts<{ config: string; id: string; yes?: boolean }>();
    if (!UUID.test(opts.id)) throw new Error("--id must be a service account ID from `team service-account list`");
    if (!opts.yes) throw new Error("Revoking a service account is irreversible. Re-run with --yes to confirm.");
    const account = open(opts.config).store.revoke(opts.id);
    io.out(`Revoked service account ${account.id} (${account.name})`);
  }));
}
