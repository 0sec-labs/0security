---
title: Server mode and Docker
description: Run one-shot prompts from the 0 container image, or run the app on a server for a team (experimental, single node).
---

Pass CLI arguments after the image name to run a command. Omit arguments to start the web console. The image supports `linux/amd64` and `linux/arm64`.

## One-shot prompts

```bash
docker run --rm -e OPENAI_API_KEY=$KEY -v "$PWD:/work" -w /work \
  ghcr.io/0sec-labs/0security:latest -p "Review this folder for injection bugs"
```

State lives in `/data` (`HOME=/data`); add `-v zero-data:/data` to keep findings after the container exits. The container runs as `ubuntu` (uid 1000).

Tags: `latest`, `edge` (nightly, newest green main), `v0.49.0`, `0.49` (latest 0.49.x), `<sha>`. Pin a version, digest or SHA for repeatable runs.

## Image contents

Based on `ubuntu:26.04` with Node 24, FoxGuard, common pentest and Active Directory tools, git, gh and an OpenSSH client. Docker, a JDK and Maven are not included, so `--sandbox docker` and `sbom generate --resolve` for Maven must run on the host.

Build your own with `docker build -f deploy/docker/Dockerfile -t 0:local .` (add `--build-arg INSTALL_SECLISTS=1` for about 1 GB of wordlists). The published image embeds the project's telemetry keys; your build embeds none. Set `DO_NOT_TRACK=1` to stop telemetry.

## Run the app on a server (experimental, single node)

Use one node, one container, and one volume for this experimental setup. Check the [single-node limits](#not-supported). For AWS or Azure deployment, see [Self-hosting](/self-hosting/).

### Start it

Clone the Compose files, set your access token and a model provider in `.env`, then start the container and run the smoke test.

```bash
git clone --depth 1 https://github.com/0sec-labs/0security && cd 0security/deploy/compose
cp .env.example .env            # set ZERO_ACCESS_TOKEN (openssl rand -base64 32), uncomment one provider block
docker compose up -d
docker compose exec zero 0security -p "Reply with the single word ready"   # smoke test
```

Without a provider block no scan runs.

Open the console at `http://127.0.0.1:48123`. For remote access, point DNS at the server and open ports 80 and 443. Add the following values to `.env`.

```bash
ZERO_DOMAIN=0.example.com
ZERO_PUBLIC_URL=https://0.example.com
ZERO_ALLOWED_HOSTS=0.example.com
```

Start the Caddy proxy profile to enable automatic HTTPS.

```bash
docker compose --profile proxy up -d
```

Without Compose, run `docker run -d --name zero -p 127.0.0.1:48123:48123 -v zero-data:/data -e ZERO_ACCESS_TOKEN=... ghcr.io/0sec-labs/0security:v0.49.0`.

Sign in at the console URL. If you left `ZERO_ACCESS_TOKEN` empty, read the generated token in `docker compose logs zero` after the first start. The container logs it once and saves it in `/data/.0/access-token` with mode 0600. If you configured [team accounts](#teams) using `ZERO_TEAM_CONFIG`, use your team credentials.

### Server mode flags

`0security --host 0.0.0.0 --server-mode` is the image default; a plain `0security` binds loopback only.

| Flag | Environment | Purpose |
|---|---|---|
| `--server-mode` | `ZERO_SERVER_MODE=1` | Allow a network bind and require sign-in. |
| `--allowed-host <name>` | `ZERO_ALLOWED_HOSTS` | Host names answered; others get 403. Required with `0.0.0.0`. |
| `--trusted-proxy <cidr>` | `ZERO_TRUSTED_PROXY` | Proxies whose `X-Forwarded-*` headers are trusted. |
| `--public-url <url>` | `ZERO_PUBLIC_URL` | Public https address, for secure cookies and single sign-on. |
| `--access-token-env <name>` | `ZERO_ACCESS_TOKEN` | Access token, 32 characters or more. |
| `--shutdown-timeout <s>` | | Grace on `docker stop`. Default 20, range 1 to 600. |

The server refuses to start with no credential, a short token, or a network bind with no allowed host, and warns when the port is published without a TLS proxy (the token would travel in clear text). `GET /healthz` and `GET /readyz` (503 until the database answers) need no sign-in and expose no secrets.

### Sizing

Use at least 2 vCPU, 4 GB RAM, and an SSD volume. Add about 1 vCPU and 1 to 2 GB RAM per concurrent conversation. Run one replica. Sharing its volume between two containers corrupts SQLite.

### Back up

A backup contains your findings: store it securely. Copy the volume with the container stopped:

```bash
docker compose stop zero
docker run --rm -v zero_zero-data:/data -v "$PWD:/backup" ubuntu:26.04 tar czf /backup/zero-data-$(date +%F).tgz -C /data .
docker compose start zero
```

To restore, stop the container, extract the archive into the volume and start it.

### Upgrade

Back up, set `ZERO_IMAGE_TAG=v0.49.0` in `.env` (or keep `latest`), then:

```bash
docker compose pull && docker compose up -d
```

Migrations run on start. There is no in-place rollback: restore the backup and pin the older tag. The container never updates itself.

### Remote computers over SSH

`0security computers add --ssh user@host` (or Settings) connects a [remote computer](/computers/) from the container. Host key checking stays on.

```bash
ssh-keygen -t ed25519 -f zero_ed25519 -N ""                 # add the .pub to the remote authorized_keys
ssh-keyscan -t ed25519 host.example.com > known_hosts       # verify against /etc/ssh/ssh_host_ed25519_key.pub on the host
sudo chown 1000:1000 zero_ed25519 && chmod 600 zero_ed25519 # OpenSSH rejects looser permissions
docker run -d ... \
  -v "$PWD/zero_ed25519:/home/ubuntu/.ssh/id_ed25519:ro" \
  -v "$PWD/known_hosts:/home/ubuntu/.ssh/known_hosts:ro" \
  ghcr.io/0sec-labs/0security:v0.49.0
```

The remote needs Linux, Node.js, an SSH account that can run `bash`, and outbound access to your model provider. After a container restart, reconnect from Computers.

### Pull request reviews

A profile with a `github-pr` trigger polls `gh pr list`. Set `GH_TOKEN` or `GITHUB_TOKEN` in `.env` to a fine-grained token limited to the reviewed repositories (read Contents, Pull requests, Metadata), or run `docker compose exec -it zero gh auth login` (kept in `/data/.config/gh`). Reviews post nothing unless you turn on comments. See [GitHub pull request trigger](/sentinels/#github-pull-request-trigger).

With `ZERO_PUBLIC_URL` set, an optional GitHub webhook at `https://<your domain>/api/webhooks/github` reacts right after a push ([setup](/sentinels/#faster-with-a-github-webhook-server-mode)). It needs a valid `X-Hub-Signature-256`. The only other sign-in-free route is `/api/webhooks/trigger/<trigger-id>` for [webhook triggers](/sentinels/#webhook-trigger), which needs its own secret. Rotate a leaked secret (the old one works for 5 minutes):

```bash
docker compose exec zero 0security sentinels webhook secret rotate --yes
```

### Send the audit log to a SIEM

The audit log records privileged actions and denied attempts. The local log and `audit-verify` are free. Export and the server push need an enterprise license with `audit-export` and `siem-push` (see [Free and paid](#free-and-paid)); without one the server starts without the push and the local log keeps recording.

```bash
0security config audit-export --since 24h
0security config audit-export --format cef --type extension -o audit.cef
0security config audit-export --format syslog --follow
```

The log never stores secrets, tokens, evidence bodies or prompts. Formats are NDJSON (default), CEF and RFC 5424 syslog; deduplicate on `eventId`. Flags are in [config audit-export](/commands/#config-audit-export). To push from a server, set the destination in the server's environment (repository files and the database cannot set it); the sink is off without the URL.

```bash
ZERO_AUDIT_SINK_URL=https://siem.example.com/ingest
ZERO_AUDIT_SINK_TOKEN=...
```

- `https://` receives NDJSON, or `cef` or `syslog` via `ZERO_AUDIT_SINK_FORMAT`; the token goes in `Authorization: Bearer`.
- `syslog+tls://logs.example.com:6514` receives RFC 5424 over TLS, checked against the system trust store.
- Plain `http://` and `syslog+tcp://` work only for this machine. UDP syslog is refused.
- Restart after adding or renewing a key.

Failed batches are retried five times, then dropped. The sink starts after the newest event: load history with `config audit-export --since`. The log keeps the newest 50,000 events.

That single sink is best effort. For Splunk HEC, Microsoft Sentinel, Datadog, Elastic or several destinations at once, use the durable push below. Red-team findings can also go to HEC directly with `redteam report --splunk-hec-url-env` (see [Findings in SonarQube or Splunk](/ai-security/#red-team-findings-in-sonarqube-or-splunk)).

#### Durable push to several SIEMs

With `siem-push`, a server can deliver the audit log to up to 16 sinks without losing events. Name a JSON file in the server's environment (repository files and the database cannot set it):

```bash
ZERO_SIEM_CONFIG=/etc/0security/siem.json
```

```json
{
  "sinks": [
    { "name": "splunk", "type": "splunk-hec", "url": "https://splunk.example.com:8088", "tokenEnv": "SPLUNK_HEC_TOKEN", "index": "security" },
    { "name": "sentinel", "type": "sentinel", "endpoint": "https://my-dce.westeurope-1.ingest.monitor.azure.com",
      "dcrId": "dcr-0123456789abcdef", "stream": "Custom-ZeroAudit_CL", "tenantId": "<tenant>", "clientId": "<app id>", "clientSecretEnv": "SENTINEL_SECRET" },
    { "name": "datadog", "type": "datadog", "site": "datadoghq.eu", "apiKeyEnv": "DD_API_KEY", "tags": "env:prod" },
    { "name": "elastic", "type": "elastic", "url": "https://es.example.com:9200", "index": "logs-0security.audit-default", "apiKeyEnv": "ES_API_KEY",
      "tls": { "caFile": "/etc/0security/es-ca.pem", "certFile": "/etc/0security/client.pem", "keyFile": "/etc/0security/client.key" } },
    { "name": "denials", "type": "webhook", "url": "https://hooks.example.com/0security", "format": "ndjson",
      "hmacSecretEnv": "HOOK_SECRET", "route": { "actions": ["access", "auth"], "outcomes": ["denied"] } }
  ]
}
```

- Secrets are never written in the file. Name the environment variable that holds each one (`tokenEnv`, `apiKeyEnv`, `clientSecretEnv`, `hmacSecretEnv`) or a file (`tokenFile` and so on). An inline secret is refused.
- `tls` adds a CA and a client certificate (mTLS) per sink. Plain `http://` works only for this machine.
- `route` limits a sink to actions (exact or a dotted prefix) and outcomes. Without it a sink gets every event.
- Splunk HEC gets one event per line at `/services/collector/event` with `Authorization: Splunk <token>`. Microsoft Sentinel signs in with the app's client secret and posts to the Logs Ingestion API (columns `TimeGenerated`, `EventId`, `Seq`, `Actor`, `Action`, `Subject`, `Outcome`, `Detail`, `ChainHash`, `ChainPrevHash`, `Computer`, `Schema`). Datadog gets log items with `DD-API-KEY`. Elastic gets `_bulk` `create` requests in ECS, keyed by `eventId`, so a re-sent event is not stored twice. A webhook gets NDJSON, a JSON batch or CEF lines, with an optional bearer token and an `X-0security-Signature: sha256=<HMAC of timestamp.body>`.
- Optional top-level settings: `batchSize` (200), `intervalMs` (2000), `maxQueued` (1,000,000), `downAfterAttempts` (5), `alertAfterSeconds` (900), `timeoutSeconds` (15), `maxRetryDelaySeconds` (300).

Events are copied into a queue in the server database before they are sent, so a restart, a collector outage or the log's own rotation loses nothing. Each sink keeps its own place and moves it only after the collector accepts a batch; failed batches are retried with growing delays, for as long as needed. Delivery is at least once: a batch cut off by a crash is sent again, so deduplicate on `eventId`. Only when the queue reaches `maxQueued` are the oldest waiting events dropped, and the count is shown. A sink starts after the newest event. To send history again:

```bash
0security config siem-backfill --from 1              # every sink, everything still in the log
0security config siem-backfill --from 4200 --sink splunk
```

Every event carries its `chainHash` and `chainPrevHash` from the audit chain, and every batch carries a header that a SIEM can check:

```text
x-0security-audit-chain: v=1; sink=splunk; first=4200; last=4399; count=200; prev=<hash>; head=<hash>; linked=true; digest=<sha256 of the eventIds>
```

A batch's `prev` equals the `head` of the batch before it when nothing in between went missing. With a `route`, `linked` is false because filtered events leave gaps; the `seq` numbers show which.

Health is at `GET /api/console/siem-health` (it needs `audit.read`; 404 when the push is off) and as a card above the audit log in the console: per sink the state (`ok`, `retrying`, `down`, `paused`), events and seconds behind, the last delivered id and time, failures, drops and the last error. When a sink goes down, and when it recovers, the server prints a line to its log. Without the license, or past the 30 days of grace, the push pauses and keeps its place, and the server keeps running.

### Check the audit log for tampering

```bash
0security config audit-verify
```

Each event hashes the one before it, so a changed, removed or reordered event breaks the chain; the command prints the first break and exits 1. It is free and offline. Someone who can rewrite the whole database can rewrite the chain, so keep the printed head hash or use a SIEM.

To anchor the head hash outside the database, get an RFC 3161 timestamp from a time-stamp authority you name (needs `audit-anchor`). Without `--tsa-ca` (or `ZERO_AUDIT_TSA_CA`) the output says the chain is untrusted.

```bash
0security config audit-anchor --tsa-url <url> -o receipt.json
0security config audit-verify --anchor receipt.json --tsa-ca tsa-ca.pem
```

Agent events from `config audit-ingest` join the same chain; see [Agent action ledger](/cra-evidence/#agent-action-ledger).

### Keep the audit log for a set time

Retention and exports with proof are enterprise features (`retention`, `audit-chain`).

```bash
0security config audit-prune --older-than 365d --archive audit-2025.ndjson          # lists what would happen
0security config audit-prune --older-than 365d --archive audit-2025.ndjson --yes    # archives, checks, then removes
```

It never overwrites an archive. Keep it: it is the only copy of those events. Export a range with its chain proof and check it anywhere, offline, with no license:

```bash
0security config audit-export --since 90d --with-proof -o audit-proof.ndjson
0security config audit-verify --file audit-proof.ndjson
```

The check cannot prove nothing was cut off the end: keep the head hash where the log's operator cannot change it.

### Not supported

- More than one replica, or a shared volume. A [preview](/high-availability/) shares the scheduler and job queue, not findings or accounts.
- Per-customer isolation: everyone who signs in shares one computer and its data.
- Webhooks other than the GitHub pull request webhook and per-trigger webhooks.
- Internet access without a TLS-terminating proxy.

### Threat model in short

The console runs security tools and uses your model keys, so access is full control. Anonymous visitors see only a sign-in page; the cookie is `HttpOnly`, `SameSite=Strict` (`Secure` over HTTPS) and wrong tokens are throttled. 0 refuses unknown hosts, other origins and changes without same-origin evidence, and trusts forwarded headers only from `--trusted-proxy`. Sign-ins, failures and refusals are audited. Keep the token secret, use HTTPS, restrict who can reach the port.

## Teams

Local use needs no account. The free server holds 5 accounts ([Team seats](#team-seats)). In the browser app, choose **Team** and create the workspace; you become owner and add editors and viewers from **Team settings**. From a terminal:

```bash
0security config set team init --config ./team.json --name "Security" --owner alex --display-name "Alex"
0security config set team add-user --config ./team.json --user morgan --display-name "Morgan" --role editor
0security --team-config ./team.json
```

Passwords come from a prompt or stdin. The file stores salted scrypt hashes: keep it `0600`. Members share one computer workspace, not separate tenants. Sessions are in memory, so a restart signs everyone out.

### OIDC sign-in

Add an `oidc` object and give each member the provider's verified `oidcSub`. Names and emails never grant membership or roles.

```json
{
  "workspace": { "id": "your-workspace-id", "name": "Security" },
  "users": [
    { "id": "alex", "name": "Alex", "role": "owner", "oidcSub": "provider-subject-id" }
  ],
  "oidc": {
    "issuer": "https://identity.example.com",
    "clientId": "your-client-id",
    "clientSecretEnv": "ZERO_TEAM_OIDC_SECRET",
    "redirectUri": "http://127.0.0.1:48123/api/team/auth/callback"
  }
}
```

Register the exact callback URL with your provider; omit `clientSecretEnv` for a public client. Sessions last eight hours. Provider-specific settings (Okta, Entra ID, Google, Keycloak) and what 0 checks are on [Single sign-on](/sso/).

### SAML sign-in

Needs an enterprise license with `saml`. Give each member the `samlNameId` the provider sends; it must match exactly, and names, emails and groups never create a member.

```json
{
  "users": [
    { "id": "alex", "name": "Alex", "role": "viewer", "samlNameId": "alex@example.com" }
  ],
  "saml": {
    "entityId": "https://0.example.com/saml",
    "acsUrl": "https://0.example.com/api/team/auth/saml/acs",
    "metadataFile": "/etc/0security/idp-metadata.xml",
    "groupAttribute": "groups",
    "groupRoles": { "sec-owners": "owner", "sec-editors": "editor", "sec-viewers": "viewer" }
  }
}
```

Give the provider the entity ID and ACS URL, or the metadata from `/api/team/auth/saml/metadata`. Set exactly one of `metadataFile` or `metadataUrl` (https). Members sign in at `/api/team/auth/saml/sso`.

With `groupAttribute` and `groupRoles`, the highest mapped group role applies and a member with no mapped group cannot sign in; otherwise the configured `role` applies. 0 accepts only correctly signed, unreplayed responses that match issuer, audience and ACS URL.

Not supported: single logout, encrypted assertions, signed requests. Tested end to end against Keycloak 26.4 and with signed test responses; not tested against a real Okta or Entra ID tenant. Rate limit `/api/team/auth/saml/sso` at your proxy.

### Accounts

Accounts live in the server database. On start, 0 adds team-file accounts the database lacks; it never changes an existing account, and removing a user from the file does not remove the account. Change roles in the app.

### Team seats

The free tier holds 5 accounts. A license with `rbac` sets the limit to the key's `seats` (never below 5). Seats are checked when an account is created or re-enabled (browser, `add-user`, first OIDC sign-in, SCIM); the account over the limit is refused. Disabled or deleted accounts hold no seat. `add-user` counts what the server counts: the enabled accounts in the server database (browser, OIDC and SCIM accounts included) plus team-file accounts the server has not imported yet. Nobody is locked out: after expiry (and 30 days of grace) a workspace keeps its accounts but cannot add more. No key, an unverified key or a key without `rbac` gives 5.

```bash
0security license status
```

### Create accounts at first sign-in

With `rbac`, add `jit` to the `oidc` object to create accounts at first OIDC sign-in:

```json
"oidc": { "issuer": "https://identity.example.com", "clientId": "your-client-id", "redirectUri": "http://127.0.0.1:48123/api/team/auth/callback", "jit": { "role": "viewer" } }
```

The role is `viewer` or `editor`. Everyone your provider lets through this client gets an account, so restrict the client there. These accounts count against [team seats](#team-seats). Without the license, a person not in the file is refused.

### Roles

Without a license: owner (settings, adds teammates), editor (runs conversations, triages findings), viewer (reads). With `rbac`, a role is a set of permissions and three more exist: **triager** (read and triage, cannot run conversations), **auditor** (read findings and the audit log) and **scanner** (start red-team jobs and model scans, upload runs and read results; meant for [service accounts](#service-accounts-for-ci)).

Permissions: `workspace.read`, `findings.read`, `findings.triage`, `threads.run`, `settings.write`, `redteam.run`, `runs.upload`, `audit.read`, `users.manage`, `prompts.read`, `prompts.write` (the table per role is on [Single sign-on](/sso/#roles-and-permissions)). Every API route needs exactly one; a route with no rule is refused for everyone, including the owner. `redteam.run` starts and cancels red-team jobs and starts model scans; `runs.upload` stores a run made elsewhere. A custom role with `settings.write` gets both, as before they existed. In custom roles, `workspace.read` includes `prompts.read` and `threads.run` includes `prompts.write`. A custom role can no longer be called `scanner`.

Owners change a role on the Members page, or:

```bash
curl -X PATCH "$URL/api/team/users/morgan" -H "x-0-control-token: $TOKEN" -H "content-type: application/json" -d '{"role":"triager"}'
```

The last account that can manage users cannot be removed.

#### Custom roles and scope

Add `roles` and `businessUnits` to the team file:

```json
{
  "roles": {
    "payments-triager": { "permissions": ["findings.read", "findings.triage"], "scope": { "businessUnits": ["payments"] } }
  },
  "businessUnits": { "payments": ["acme/pay-*"] }
}
```

Set a per-account scope with the same PATCH request and `{"scope":{"repos":["acme/web"]}}`, or `{"scope":null}` to clear it. A scope limits findings views for scans whose target is a GitHub URL or `owner/name`; unfiltered routes (reports, exports, work history) are refused to a scoped account. It does not limit conversations (give a scoped role no `workspace.read`) or findings API keys.

#### Teams for red-team work

Teams own red-team configs, the targets in them and their runs. Add `teams` to the team file, or use the CLI:

```json
"teams": {
  "payments": { "members": ["alex"], "groups": ["sec-payments"] },
  "search": { "groups": ["sec-search"] }
}
```

```bash
0security config set team set-team --config ./team.json --team payments --member alex --group sec-payments
0security config set team remove-team --config ./team.json --team payments
```

A team name uses lowercase letters, digits, `-` and `_`. `members` are account IDs; `groups` are identity-provider groups, read from the OIDC groups claim and the SAML group attribute at sign-in, and from SCIM groups. Give a config to a team with `team: payments` in `redteam.yaml` (or **Team** in the console setup form); each run keeps the team its config had when it ran.

Without `teams`, nothing changes. With `teams`, an account is limited to its teams unless it can manage users (owners see everything). A limited account:

- sees runs, reviews, jobs and configs of its teams and untagged ones (shared with the whole workspace);
- gets 404 for another team's run, export, comparison, review or job, as if it did not exist;
- cannot start a job on, load, overwrite or save a config for another team;
- in no team at all, sees only untagged runs.

A run or config whose `team` cannot be read is hidden from limited accounts rather than shared. The run list in the console has a **Team** filter when runs have teams. Like scope, team limits apply with or without a license, so a lapsed license never widens access. Team limits cover red-team pages only; model scans are not tagged.

#### Service accounts for CI

A service account is an identity for a pipeline, not a person. It has a role (default `scanner`), optionally a list of teams that limits its red-team work like a team member's, and API keys that expire (90 days by default) and can be rotated or revoked. It needs a team workspace and an enterprise license with `rbac`; without the license the server refuses its keys.

```bash
0security config team service-account create --config ./team.json --name github-ci --team payments --expires-in 30
0security config team service-account list --config ./team.json
0security config team service-account rotate --config ./team.json --id <id> --grace-hours 24
0security config team service-account revoke --config ./team.json --id <id> --yes
```

`create` and `rotate` print the key (`0_sa_...`) once; only a hash is stored. `rotate` stops the old keys at once, or after `--grace-hours` (at most a week) so the pipeline can switch. The server reads the key file on every request, so a revocation applies to the next request. Accounts with `users.manage` can do the same over HTTP: `GET` and `POST /api/team/service-accounts`, `POST /api/team/service-accounts/<id>/rotate`, `DELETE /api/team/service-accounts/<id>` and `DELETE /api/team/service-accounts/<id>/keys/<key-id>`.

A key goes in the `Authorization` header and reaches only these routes, and only when its role has the route's permission:

- `POST /api/redteam/jobs` (`{"kind":"run"}` or `"evals"`, optional `config`), `GET /api/redteam/jobs/<id>`, its `/events` stream and `POST .../cancel`;
- `POST /api/redteam/model-scans` and `GET` of a scan;
- `POST /api/redteam/runs` with `{"kind":"attack","results":{...}}` (the `redteam-results.json` of a run) or `"eval"`, optional `config` and `team`, and `GET` of runs and exports.

```bash
curl -X POST "$URL/api/redteam/jobs" -H "authorization: Bearer $SERVICE_ACCOUNT_KEY" -H "content-type: application/json" -d '{"kind":"run"}'
```

Every other route answers 403, whatever the role grants, and a role with `settings.write` or `users.manage` cannot be given to a service account. An uploaded run belongs to its config's team; results are masked for credentials and must be a run file the console can read (otherwise 422). Each use, allowed or refused, is an audit log entry (`service-account.use` or `access.*` with the account, route and method); creating, rotating and revoking are entries too. Findings API keys (`findings keys`) stay the way to read or send findings.

#### Roles from your identity provider

```json
"oidc": { "groupRoles": { "sec-admins": "owner", "sec-triage": "triager" }, "groupsClaim": "groups" }
```

The first matching group wins and is reapplied at each sign-in for accounts created at first sign-in or whose role came from a group; no match gives the `jit` role or viewer. Accounts in the team file, or whose role an owner changed, keep their role.

#### When the license lapses

After 30 days of grace, roles other than owner, editor and viewer count as the nearest of those, never owner.

### Provision accounts with SCIM

With `scim`, your identity provider creates, updates and disables accounts through SCIM 2.0 at `https://your-host/scim/v2`. It needs server mode and a team workspace.

Only an owner can manage SCIM tokens. In **Members**, open SCIM provisioning, name a token, select **Create token** and paste it into the provider as the bearer token. It is shown once and only its hash is kept. Or use the API:

```bash
curl -X POST "$URL/api/team/scim-tokens" -H "x-0-control-token: $TOKEN" -H "content-type: application/json" -d '{"name":"okta"}'
```

SCIM sees only accounts it created. They have no password and sign in through OIDC; the first sign-in links one only if `email_verified` is true and `email` matches exactly one unlinked account. Map SCIM groups to roles (first match wins, else `defaultRole`):

```json
"scim": { "defaultRole": "viewer", "groupRoles": { "sec-triage": "triager", "sec-admins": "owner" } }
```

When the provider deactivates or deletes an account, 0 disables it, ends its sessions and revokes the findings API keys it created. It refuses to disable the last account that can manage users. Disabling always works; creating, editing and re-enabling stop after license grace.

Supported: `Users`, `Groups`, `filter`, paging (max 200). Not supported: bulk, sort, ETags, password changes.

Request shapes from Okta and Microsoft Entra ID documentation are exercised in automated tests (discovery, filter-before-create, create, PATCH profile and membership, soft-delete and restore, hard delete). They have not been run against a live Okta or Entra tenant.

#### Okta

Documented from Okta's SCIM 2.0 documentation, not tested against a real Okta tenant.

1. In **Members**, create a SCIM token named for this Okta app; copy the base URL (`https://your-host/scim/v2`) and the bearer token.
2. In Okta, create a SCIM 2.0 app (or enable provisioning on an existing one). Set the SCIM connector base URL to that path, authentication to HTTP Header, and paste the bearer token.
3. Turn on Create Users, Update User Attributes and Deactivate Users. Enable Push Groups if you map groups to roles.
4. Unique identifier / matching attribute: `userName`. Map Okta email to `userName` and to the primary work email.
5. Assign people or groups to the app. Okta looks up `userName` before create, PATCHes profile changes (including replace without a path), sets `active` false on deprovision, and pushes group membership with remove-then-add member operations.

#### Microsoft Entra ID

Documented from Microsoft's SCIM tutorial, not tested against a real Entra tenant. A test runs Entra's whole request sequence against the real server: discovery, lookup before create, create, a duplicate create (409), lookups by `userName` and `externalId`, attribute, rename and `active` changes, a group with `excludedAttributes=members`, member add, a membership check (`id eq "…" and members eq "…"`), member remove, group rename and the deletes. Entra needs a public https address to reach the server.

1. Create a SCIM token as above; the Tenant URL is `https://your-host/scim/v2` and the Secret Token is the bearer token.
2. In Entra, **Enterprise applications → New application → Create your own application** (integrate any other app), then **Provisioning → Automatic**. Set the Admin Credentials to that Tenant URL and Secret Token, and test the connection.
3. Map the matching attribute (often `externalId` ← `mailNickname`, or `userName` ← UPN). Enable Create, Update and Delete for users; enable groups if you use `scim.groupRoles`.
4. Start provisioning. Entra filters on the joining attribute before create, PATCHes with capitalised `op` values (`Add`, `Replace`, `Remove`), may send `active` as the strings `"True"` / `"False"`, lists groups with `excludedAttributes=members` and checks membership with a `members eq` filter. Soft-delete sets `active` false (the account stays listed); a hard delete removes it from SCIM listings.

Pair SCIM with [OIDC sign-in](/sso/) so provisioned accounts can sign in: the first OIDC sign-in links by verified email.

## Teams and enterprise

The core is open source under Apache-2.0 in [`0sec-labs/0security`](https://github.com/0sec-labs/0security): the CLI, engine, browser app, GitHub Action, SBOM, evidence, OIDC and the `audit-verify` and `evidence verify` verifiers. None of it needs an account, a license key or a hosted service. Model calls go to your provider with your key. Scan inputs, findings and evidence stay on your computer, CI runner or servers; the only automatic upload is the anonymous telemetry in [Configuration](/configuration/#telemetry).

Enterprise help and dedicated deployments are arranged by contract at [0.security/enterprise](https://0.security/enterprise/); there is no shared multi-tenant cloud. A [Helm chart and EKS Terraform example](/self-hosting/#run-on-kubernetes-with-helm) covers a single replica.

### Free and paid

Free: scans, fixes, findings, SBOMs, the web console, the local audit log, self-hosting, a team server of up to 5 accounts, and verifying a compliance bundle or audit log.

Paid features live in the [`enterprise/` folder](https://github.com/0sec-labs/0security/tree/main/enterprise): a shared findings server, more than 5 accounts with finer roles, SCIM and SAML, signed evidence bundles, tamper-evident audit log with retention, audit export and SIEM push, and native Bitbucket review and fix pull requests (`0 scan` in Bitbucket Pipelines and the Code Insights upload stay free).

Without a key, paid features refuse with a message naming the feature; the server still starts. The code is source-available under the [0security Enterprise License](https://github.com/0sec-labs/0security/blob/main/enterprise/LICENSE): production use needs a key, development and testing do not. Features in [released-free-features.json](https://github.com/0sec-labs/0security/blob/main/scripts/released-free-features.json) stay free.

Ask for a trial key at [0.security/enterprise](https://0.security/enterprise/). Keys are checked on your machine; nothing contacts a server. Set one in the environment of the process that runs 0:

```bash
export ZERO_LICENSE="<your key>"                  # or: export ZERO_LICENSE_FILE=/etc/0security/license.txt
0security license status                          # what the key unlocks, and team seats used
```

After expiry, paid features keep working for 30 days with a warning. Then paid writes stop; you can still read, export and verify your data.

### Count active developers

The yearly true-up counts people who committed to a connected repository in the last 90 days. This runs on local git history with no network call and no key:

```bash
0security license usage ~/code/api ~/code/web          # a table and a de-duplicated total
0security license usage --repos-file repos.txt --json -o usage.json
```

It counts distinct commit authors by normalized email across all branches, leaving out bots (add more with `--exclude <glob>`). Use Git’s `.mailmap` to map multiple email addresses for one person to the same canonical address. `--days <n>` changes the window. Use full clones: shallow ones undercount.

JSON lists each developer as a salted SHA-256 of the email. The salt is public, so that is an id, not protection. `--show-emails` adds addresses; do not send that output outside your company.

In this example, one developer contributed to both repositories. The repository counts are 1 and 2, and the de-duplicated total is 2.

```text
Active developers: commit authors in the last 90 days (2026-09-13 to 2026-12-12).

REPOSITORY  DEVELOPERS  COMMITS  BOTS LEFT OUT  HISTORY
api         1           1        0              full
web         2           2        0              full

Total, de-duplicated across 2 repositories: 2
```

The same report with `--json` (example paths shown)

```json
{
  "windowDays": 90,
  "since": "2026-09-13T18:54:22.000Z",
  "until": "2026-12-12T18:54:22.792Z",
  "identity": "sha256 of the normalized author email with a fixed salt",
  "hashSalt": "0security-license-usage-v1:",
  "totalDevelopers": 2,
  "developers": [
    { "id": "b93d02b56364b24d7b2dbfdabced9d010f5888ad7953e6822a62d90d662f9da1" },
    { "id": "4a467a619884695ebf5b49ddc3d868b6b706e8349d7d4bfc51261317e847d4af" }
  ],
  "repositories": [
    {
      "path": "/home/example/code/api",
      "name": "api",
      "activeDevelopers": 1,
      "commits": 1,
      "botsExcluded": 0,
      "shallow": false,
      "empty": false,
      "developers": [
        { "id": "b93d02b56364b24d7b2dbfdabced9d010f5888ad7953e6822a62d90d662f9da1" }
      ]
    },
    {
      "path": "/home/example/code/web",
      "name": "web",
      "activeDevelopers": 2,
      "commits": 2,
      "botsExcluded": 0,
      "shallow": false,
      "empty": false,
      "developers": [
        { "id": "b93d02b56364b24d7b2dbfdabced9d010f5888ad7953e6822a62d90d662f9da1" },
        { "id": "4a467a619884695ebf5b49ddc3d868b6b706e8349d7d4bfc51261317e847d4af" }
      ]
    }
  ],
  "warnings": []
}
```

### Collect findings from many repositories

The shared findings server collects findings from CI jobs and other machines into one console. It needs the `findings-server` feature; without it the Findings page shows only this server's findings.

```bash
0security findings keys create ci-main --scope write      # on the server
export ZERO_FINDINGS_API_KEY="<the key>"                  # in CI
0security scan . --format sarif -o scan.sarif
0security findings upload scan.sarif --to https://findings.example.com --repo acme/api --source ci-main
```

In CI, prefer `0security findings push`: it reads `ZERO_FINDINGS_URL` and `ZERO_FINDINGS_API_KEY`, labels the run from the CI environment, retries and spools undelivered results. A failed push does not fail the build unless you pass `--strict`. See [CI](/ci/#push-findings-to-the-shared-findings-server).

The server accepts SARIF 2.1.0, `scan --format json` output or a `findings rollup --export` file, up to 20 MB and 5,000 findings per upload. Re-uploads add only new findings. Suppressing needs a reason of at least 8 characters; every status change is kept in an uneditable history.

A write key only sends, a read key only reads, and an admin key only deletes. After license grace, new uploads stop; stored findings stay readable.

Before anything is stored, the server runs the engine's secret redactor over each finding's title, description, location and evidence. Known key and token shapes, credential assignments, passwords in connection strings, auth headers and secret-looking URL parameters are replaced, so a key that a scanner quoted is not kept.

Findings are kept until you delete them. To remove findings that no upload has reported for a while, set a retention period in days in the server's environment (1 to 3650). This is not a console setting:

```bash
ZERO_FINDINGS_RETENTION_DAYS=180 0security --host 0.0.0.0 --server-mode
```

The server checks at startup and then every hour. A finding that a later upload reports again counts as seen then. The server also removes upload records that no remaining finding refers to.

The workspace owner (the `settings.write` permission) can delete findings. In the console, open **Findings**, then **Org**: each finding has a **Delete** action, and with a repository selected, **Delete all findings** removes everything from it. Both ask you to confirm and name what will go. The Org view also shows the retention period. Other roles do not see these actions. Deleting still works after the license expires.

For automation, the owner creates an `admin:findings` key (`0security findings keys create cleanup --scope admin`, or the **Findings API** page in the account menu with access **Delete findings**). It can only delete: it cannot read or send findings, and read and write keys cannot delete. It is not limited to some repositories.

```bash
curl -X DELETE -H "Authorization: Bearer <admin key>" https://findings.example.com/api/v1/findings/<finding id>      # one finding
curl -X DELETE -H "Authorization: Bearer <admin key>" "https://findings.example.com/api/v1/findings?repo=acme/api"   # everything from one repository
```

A signed-in browser session uses the same routes without `/v1` (`/api/findings/<finding id>` and `/api/findings?repo=`). Each delete writes a `findings.delete` audit log entry naming the account or the key, and so does each retention run that removes something. If an account is limited to some repositories, a finding or repository outside that scope returns 404. The triage history stays: it holds who changed a status and the suppression reason, not the finding text.

Limits: one server, one SQLite database. Every signed-in user sees every repository. A finding missing from a later upload is not marked fixed. Results from several computers are not merged.

