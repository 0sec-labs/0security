---
title: Server mode and Docker
description: Run one-shot prompts from the 0 container image, or run the app on a server for a team (experimental, single node).
---

The container image's entry point is the `0security` CLI, so arguments after the image name are `0security` arguments. With no arguments it starts the web console (see [Run the app on a server](#run-the-app-on-a-server-experimental-single-node)). The image is published for `linux/amd64` and `linux/arm64`.

## One-shot prompts

```bash
docker run --rm -e OPENAI_API_KEY=$KEY -v "$PWD:/work" -w /work \
  ghcr.io/0sec-labs/0security:latest -p "Review this folder for injection bugs"
```

Mount the working directory at `/work`. Add `:ro` to the mount if the container only needs to read source.

| Tag | Meaning |
|---|---|
| `latest` | Most recent release |
| `<sha>` | One exact commit |
| `edge` | Nightly build of the newest green main commit |
| `v0.48.0`, `0.48.0` | One release (same image) |
| `0.48` | Follows the latest 0.48.x release |

For repeatable runs, use a version tag, a digest or a short-SHA tag. Sources: [Dockerfile](https://github.com/0sec-labs/0security/blob/main/deploy/docker/Dockerfile), [docker-publish.yml](https://github.com/0sec-labs/0security/blob/main/.github/workflows/docker-publish.yml).

The container runs as the `ubuntu` user (uid 1000). State lives in `/data` (`HOME=/data`, so `/data/.0`). To keep findings after the container exits, add `-v zero-data:/data`.

## Image contents

Based on `ubuntu:26.04`.

| Category | Tools |
|----------|-------|
| Node.js runtime | Node 24, npm, npx |
| Static analysis | FoxGuard (built from the repository source) |
| Web pentesting | sqlmap, nmap, nikto, gobuster, hydra, john, ffuf, wfuzz, whatweb, wafw00f, dirb |
| Active Directory | impacket (0.13.1), certipy-ad (5.1.0), bloodhound-ce (1.9.1), ldap-utils, krb5-user |
| Cloud identity | AzureHound (v3.0.0, checksum-pinned) |
| Source analysis | ripgrep, jq, git, gh |
| Container analysis | skopeo |
| Scripting | python3, python3-requests, python3-bs4 |
| Remote computers | OpenSSH client |
| Not included | Docker, a JDK and Maven |
| Optional | SecLists wordlists (`INSTALL_SECLISTS=1` build arg, about 1 GB extra) |

The container cannot run the Docker fix sandbox (`--sandbox docker`, including the Java profile) or `sbom generate --resolve` for Maven. Run those on the host, or build on top of this image.

The Dockerfile pins the AD Python packages and verifies the AzureHound download (changing `AZUREHOUND_VERSION` also needs matching checksums). The AD tools venv is not on `PATH`, so it cannot shadow system Python packages.

### Build your own

```bash
docker build -f deploy/docker/Dockerfile -t 0:local .
docker build -f deploy/docker/Dockerfile --build-arg INSTALL_SECLISTS=1 -t 0:full .
```

The published image embeds the project's telemetry keys, like the release binaries. Your own build embeds none unless you pass the `zero_release_sentry_dsn` and `zero_release_posthog_key` BuildKit secrets. Set `DO_NOT_TRACK=1` in the container environment to stop telemetry.

## Run the app on a server (experimental, single node)

This is the supported way to run the web console for more than one person: one node, one container, one volume, no high availability (see [Not supported](#not-supported)). For AWS or Azure with persistent disks, secret stores, backups and TLS ingress, see [Self-hosting on Azure and AWS](/self-hosting/).

### Start it

```bash
git clone --depth 1 https://github.com/0sec-labs/0security && cd 0security/deploy/compose
cp .env.example .env            # set ZERO_ACCESS_TOKEN (openssl rand -base64 32) and uncomment one provider block
docker compose up -d
docker compose exec zero 0security -p "Reply with the single word ready"   # smoke test: proves the provider works
```

`.env.example` has a block for an OpenAI-compatible endpoint and one for Amazon Bedrock. Uncomment one; without a provider no scan can run. If a pull fails with `no matching manifest for linux/arm64/v8`, the tag predates arm64: run `docker pull --platform linux/amd64 ghcr.io/0sec-labs/0security:latest` (or set `DOCKER_DEFAULT_PLATFORM=linux/amd64`) to run under emulation.

The console answers on `http://127.0.0.1:48123` on that machine. To reach it from elsewhere, use the proxy profile, which adds Caddy with automatic HTTPS. Point a DNS name at the server, open ports 80 and 443, set these in `.env`, then start it:

```bash
ZERO_DOMAIN=0.example.com
ZERO_PUBLIC_URL=https://0.example.com
ZERO_ALLOWED_HOSTS=0.example.com
```

```bash
docker compose --profile proxy up -d
```

Without Compose:

```bash
docker run -d --name zero -p 127.0.0.1:48123:48123 -v zero-data:/data -e ZERO_ACCESS_TOKEN=... ghcr.io/0sec-labs/0security:v0.48.0
```

Open the address and enter the access token. If `ZERO_ACCESS_TOKEN` is empty, the first start generates one, prints it once in `docker compose logs zero` and stores it in `/data/.0/access-token` (mode 0600). With [team accounts](#teams) (`ZERO_TEAM_CONFIG`), people sign in with those instead.

### Server mode flags

`0security --host 0.0.0.0 --server-mode` is the image default. A plain `0security` binds loopback only.

| Flag | Environment | Purpose |
|---|---|---|
| `--server-mode` | `ZERO_SERVER_MODE=1` | Allow a network bind and require sign-in. |
| `--allowed-host <name>` | `ZERO_ALLOWED_HOSTS` | Host names the console answers to. Any other `Host` gets 403. Required with `0.0.0.0`. |
| `--trusted-proxy <cidr>` | `ZERO_TRUSTED_PROXY` | Proxy addresses whose `X-Forwarded-*` headers are trusted. |
| `--public-url <url>` | `ZERO_PUBLIC_URL` | The public https address, for secure cookies and single sign-on. |
| `--access-token-env <name>` | `ZERO_ACCESS_TOKEN` | The access token, 32 characters or more. |
| `--shutdown-timeout <seconds>` | | How long `docker stop` lets running requests finish. Default 20, range 1 to 600. |

The server refuses to start with no credential, an access token under 32 characters, or a network bind with no allowed host. It warns if you publish the port without a trusted TLS proxy: plain HTTP sends the access token and session cookie in clear text.

`GET /healthz` (process is up) and `GET /readyz` (the database answers; 503 while starting, stopping or when the shared database does not answer) need no sign-in. `/readyz` returns only `{"status": ...}`. `/healthz` also returns `modelTransport` counters (consecutive and total model-call connection failures, pool rebuilds, last failure code), with no secrets. The image health check uses `/healthz`.

### Sizing

Minimum 2 vCPU, 4 GB of memory and an SSD volume, plus about 1 vCPU and 1 to 2 GB per concurrently running Thread and more disk for large reports (the compose file has commented example limits). Run one replica: the SQLite database has one owner process, and two containers on one volume corrupt it.

### Back up

A backup contains your findings, so store it securely. Stop the container and copy the volume:

```bash
docker compose stop zero
docker run --rm -v zero_zero-data:/data -v "$PWD:/backup" ubuntu:26.04 tar czf /backup/zero-data-$(date +%F).tgz -C /data .
docker compose start zero
```

Or take an online SQLite backup while it runs:

```bash
docker compose exec zero node -e "const {DatabaseSync,backup}=require('node:sqlite');(async()=>{const db=new DatabaseSync('/data/.0/0.db',{readOnly:true});await backup(db,'/data/backup.db');db.close()})()"
docker compose cp zero:/data/backup.db ./zero-backup.db && docker compose exec zero rm /data/backup.db && chmod 600 zero-backup.db
```

To restore, stop the container, extract the archive into the volume and start it again.

### Upgrade

Take a backup, set `ZERO_IMAGE_TAG=v0.48.0` in `.env` (or keep `latest`), then:

```bash
docker compose pull && docker compose up -d
```

Database migrations run on start. There is no in-place rollback: restore the backup and pin the older tag.

The container never updates itself. On Docker, the console's update card shows `docker pull ghcr.io/0sec-labs/0security:latest` instead of an **Update and restart** button, and the background installer is off.

### Remote computers over SSH

Settings or `0security computers add --ssh user@host` can install and connect a [remote computer](/computers/) from inside the container. Host key checking stays on, so the remote host must already be in `known_hosts`.

1. Create a dedicated key without a passphrase (the deploy runs non-interactively). Add `zero_ed25519.pub` to the remote user's `authorized_keys`.

   ```bash
   ssh-keygen -t ed25519 -f zero_ed25519 -N ""
   ```

2. Record the host key and verify its fingerprint out of band: run the last command on the server and compare.

   ```bash
   ssh-keyscan -t ed25519 host.example.com > known_hosts
   ssh-keygen -lf known_hosts
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
   ```

3. On a Linux host, make the key readable by uid 1000 only. OpenSSH refuses a key that is group- or world-readable or unreadable by the container user.

   ```bash
   sudo chown 1000:1000 zero_ed25519 && chmod 600 zero_ed25519
   ```

4. Mount both files read-only. OpenSSH reads `/home/ubuntu/.ssh`, not `$HOME`. The compose file has the same mounts, commented out.

   ```bash
   docker run -d ... \
     -v "$PWD/zero_ed25519:/home/ubuntu/.ssh/id_ed25519:ro" \
     -v "$PWD/known_hosts:/home/ubuntu/.ssh/known_hosts:ro" \
     ghcr.io/0sec-labs/0security:v0.48.0
   ```

To avoid a key file, forward an agent socket (accessible to uid 1000) and still mount `known_hosts`:

```bash
# Linux
-v "$SSH_AUTH_SOCK:/ssh-agent" -e SSH_AUTH_SOCK=/ssh-agent
# Docker Desktop for Mac
-v /run/host-services/ssh-auth.sock:/ssh-agent -e SSH_AUTH_SOCK=/ssh-agent
```

The remote computer needs Linux, Node.js, an SSH account that can run `bash`, and outbound access to your model provider. The container opens an SSH tunnel (`-L`), so the remote needs no inbound port besides SSH. The deployment record is kept in `/data`, but the tunnel does not survive a container restart: reconnect from Computers.

### Pull request reviews

A Sentinel with a `github-pr` trigger polls `gh pr list`, so it needs no inbound address. Give the container GitHub access: set `GH_TOKEN` or `GITHUB_TOKEN` in `.env` to a fine-grained token limited to the repositories you review (read access to Contents, Pull requests and Metadata), or sign in once:

```bash
docker compose exec -it zero gh auth login
```

The credential is kept under `/data/.config/gh`. Reviews are drafts in the app and post nothing to GitHub unless you turn on comments. See [Sentinels](/sentinels/#github-pull-request-trigger).

With a public HTTPS address (`ZERO_PUBLIC_URL`), an optional GitHub webhook at `https://<your domain>/api/webhooks/github` makes pull request Sentinels react right after a push. Every request needs a valid `X-Hub-Signature-256`. The only other address that answers without sign-in is `/api/webhooks/trigger/<trigger-id>` for [webhook triggers](/sentinels/#webhook-trigger), which needs that trigger's own secret. Setup is in [Sentinels](/sentinels/#faster-with-a-github-webhook-server-mode). Keep `--trusted-proxy` set so the rate limit sees the real sender.

If the secret leaks, rotate it. The old secret works for 5 minutes.

```bash
docker compose exec zero 0security sentinels webhook secret rotate --yes
```

### Send the audit log to a SIEM

The audit log records privileged actions: settings changes, extension installs, connections and denied attempts. The local log, the Audit log page and `audit-verify` are free. File export and the server push to your collector need an enterprise license with the `audit-export` and `siem-push` features (see [Free and paid](#free-and-paid)). Without a key, `config audit-export` stops with a message naming the feature and [0.security/enterprise](https://0.security/enterprise/), and the server starts without the push. The local log keeps recording either way. After a key expires, the push runs for the 30 days of grace and then stops; export keeps working, because an export is a read.

Export events as NDJSON, CEF or RFC 5424 syslog lines:

```bash
0security config audit-export --since 24h
0security config audit-export --format cef --type extension -o audit.cef
0security config audit-export --format syslog --follow
```

Events print oldest first. `--since` and `--until` take a duration (`24h`, `7d`) or a date. `--type` takes an action or prefix (`extension` matches `extension.install`). `--limit` keeps the newest events. `-o` writes a file only you can read. `--follow` prints new events until Ctrl+C. See [config audit-export](/commands/#config-audit-export).

To push events from a server, set the destination in the server's environment (a repository, project file or the database cannot set it). The sink is off unless you set the URL.

```bash
ZERO_AUDIT_SINK_URL=https://siem.example.com/ingest
ZERO_AUDIT_SINK_TOKEN=...
```

- `https://` receives NDJSON by default; set `ZERO_AUDIT_SINK_FORMAT` to `cef` or `syslog` for those lines. The token goes in an `Authorization: Bearer` header.
- `syslog+tls://logs.example.com:6514` receives RFC 5424 lines over TLS, checked against the system and Node.js trust store.
- Plain `http://` and `syslog+tcp://` work only for this machine. UDP syslog is refused.
- With a license, the server refuses to start when the setting is refused, so a feed you expect is never silently off. Without a `siem-push` license it starts and prints why. After adding or renewing a key, restart the server. A push running when the license ended pauses without losing its place and catches up once a valid key is back.

The sink sends batches every two seconds, retries a failed batch five times with growing delays, then drops it. It never slows or fails the action it records. The server prints a status line when it drops events and when it stops, and the audit log API shows the same counters:

```text
audit sink https://siem.example.com: sent 120, dropped 3, last error: collector answered HTTP 503
```

The sink starts after the newest event, so a restart can lose events written while the server was down; use `config audit-export --since` to load history. The log keeps the newest 50,000 events.

#### Event fields

Every format carries the same fields.

| Field | Meaning |
| --- | --- |
| `schema` | `0.audit.v1`. |
| `eventId` | A 32-character hash of the event, stable across exports and the sink. Use it to deduplicate. |
| `seq` | Position in the local log, growing by one per event. |
| `ts` | ISO 8601 UTC time with milliseconds. |
| `actor` | Who acted, for example `operator (browser)`, `engine` or `cli`. |
| `action` | What happened, for example `extension.install`, `settings.change`, `decision.approved` or `access.browser_only`. |
| `subject` | What it happened to: an extension name, a setting key or a route. |
| `outcome` | `ok`, `denied` or `error`. |
| `detail` | A small object. Only these keys are kept: key, keys, old, new, scope, enabled, approved, decision, fingerprint, name, transport, envKeys, headerKeys, callerKind, route, method, status, code, kind, id, sentinelId, triggerId, trigger, reason, role, autonomy, seed, preset, count, source, repo, sessionId, decisionId, path, version, client. |

The log never stores secrets, tokens, evidence bodies or prompts. Text fields are cut at 200 characters, values that look like keys or tokens become `[redacted]`, and the export redacts again.

- **CEF:** `CEF:0|0security|0|<version>|<action>|<action>|<severity>`, severity 3 for `ok`, 6 for `denied`, 7 for `error`. Extension keys: `externalId` (event id), `rt` (epoch ms), `suser` (actor), `act`, `outcome`, `cs1` (subject), `cs2` (detail JSON), `cn1` (seq), `dvchost`.
- **Syslog:** `<PRI>1 <ts> <host> 0 - <action> [audit@32473 eventId seq actor action subject outcome] <event as JSON>`. Facility authpriv; severity informational, warning or error for `ok`, `denied`, `error`. 32473 is the documentation enterprise number, because 0 has none registered.

The TLS sink is tested against a local listener with a self-signed certificate, not a commercial collector. Collectors that need their own envelope, such as Splunk HEC, are not supported directly.

### Check the audit log for tampering

```bash
0security config audit-verify
```

Each event stores the hash of the event before it and of its own content, so changing, removing or reordering an event breaks the chain. The command prints the first break and exits 1. It is free, offline and needs no license.

At 50,000 events the oldest are removed; a rotation checkpoint keeps the rest verifiable. Events written before this feature existed are counted but cannot be verified.

The check proves consistency, not honesty: someone who can rewrite the whole database can rewrite the chain. Keep the head hash the command prints, or send the log to a SIEM. Removing the newest events with no new event after them is caught only when the database still records that they existed.

To keep a record outside the database, get an RFC 3161 timestamp for the head hash from a time-stamp authority you name (needs the `audit-anchor` feature; no authority is built in), and check the receipt for free, offline:

```bash
0security config audit-anchor --tsa-url <url> -o receipt.json
0security config audit-verify --anchor receipt.json --tsa-ca tsa-ca.pem
```

The check shows the token is for that head hash, with the authority's time, and that its signature verifies. With `--tsa-ca` (or `ZERO_AUDIT_TSA_CA`) the signer must also chain to your trusted CA; without it only the embedded certificate is checked and the output says the chain is untrusted. Revocation is not checked. Agent events (`0security config audit-ingest`) go into the same chain; see [Agent action ledger](/cra-evidence/#agent-action-ledger).

### Keep the audit log for a set time

Retention and exports with proof are enterprise features (`retention` and `audit-chain`). They build on the free [hash chain check](#check-the-audit-log-for-tampering).

Archive events older than a year, then remove them from the log:

```bash
0security config audit-prune --older-than 365d --archive audit-2025.ndjson
0security config audit-prune --older-than 365d --archive audit-2025.ndjson --yes
```

The first command lists what it would do. The second writes the archive, checks it, and only then removes the events. It never overwrites an archive. A rotation checkpoint keeps the remaining log verifiable. Keep the archive: it is the only copy of those events. Run it from cron to keep a fixed window.

Export a range with its chain proof, then check it anywhere, offline, without a license or your database:

```bash
0security config audit-export --since 90d --with-proof -o audit-proof.ndjson
0security config audit-verify --file audit-proof.ndjson
```

The check finds an edited, removed or reordered event and a file cut short. It cannot prove nothing was cut off the end: keep the head hash somewhere the log's operator cannot change.

After a license expires, reading, exporting with proof and every check keep working. Pruning stops until you renew.

### Not supported

- High availability, failover or more than one replica. A [preview](/high-availability/) shares the scheduler role and job queue between replicas, not findings or accounts.
- Sharing the volume between containers or hosts.
- Webhooks other than the optional GitHub pull request webhook and per-trigger webhook triggers. Pull request triggers poll without it.
- Shared sandboxes or per-customer isolation: everyone who signs in shares the same computer and data.
- A hosted service. Dedicated and on-premises deployments are arranged by contract.
- Internet access without a TLS-terminating proxy in front.

### Threat model in short

The console can run security tools and use your model keys, so access is full control. In server mode an anonymous visitor sees only a sign-in page and never gets the console's control token. Sign-in sets an `HttpOnly`, `SameSite=Strict` cookie (`Secure` over HTTPS). Wrong tokens are throttled with growing delays. 0 refuses unknown host names, other origins, and changes without same-origin evidence. Forwarded headers count only from `--trusted-proxy`. Sign-ins, failures and refusals are audited. Keep the access token secret, use HTTPS, and restrict who can reach the port.

## Teams

Local use needs no account. Team mode adds sign-in with accounts. The free server holds up to 5 accounts; more need a license with the `rbac` feature (see [Team seats](#team-seats)).

In the browser app, choose **Team**, enter a workspace name, your display name, account ID and password. You are signed in as owner and can add editors and viewers from **Team settings** in the account menu. From a terminal:

```bash
0security config set team init --config ./team.json --name "Security" --owner alex --display-name "Alex"
0security config set team add-user --config ./team.json --user morgan --display-name "Morgan" --role editor
0security config get team --config ./team.json
0security --team-config ./team.json
```

Passwords come from a prompt or stdin, never from arguments. The file stores salted scrypt hashes, so keep it private (`0600`). `init` never overwrites an existing file.

Owners and editors can change work; viewers read. Messages keep their authors, and avatars show who is viewing or typing. Members share one computer workspace, not separate tenants. Each team gets its own Thread directory, findings database and reports by default (existing personal Threads are not imported); use `--db-path` to choose the shared database. The computer binds to loopback, so remote access and a reverse proxy are your deployment work. Sessions are held in memory, so members sign in again after a restart.

### OIDC sign-in

Add an `oidc` object and give each member the provider's verified `oidcSub`. Names and email claims never grant membership or roles.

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

Register the exact callback URL with your provider. Omit `clientSecretEnv` for a public client. Sign-in uses the authorization code flow with PKCE and checks issuer, audience, nonce and signature. Session cookies are HTTP-only and last eight hours.

### SAML sign-in

For identity providers without OIDC. Needs an enterprise license with the `saml` feature (see [Free and paid](#free-and-paid)); without one the SAML routes answer that a license is needed. Add a `saml` object and give each member the `samlNameId` the provider sends. The NameID must match exactly; names, emails and groups never create a member.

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

Give the provider the entity ID (audience) and ACS URL (reply URL), or the metadata from `/api/team/auth/saml/metadata`. 0 needs the provider's HTTP-Redirect sign-in address and a signing certificate. Set exactly one of `metadataFile` (a path, no network) or `metadataUrl` (https, fetched on first use and every 12 hours). Members sign in at `/api/team/auth/saml/sso`, which the login page links to.

Groups are optional. With `groupAttribute` and `groupRoles`, a member's role is the highest among their groups, and a member with no mapped group cannot sign in. Without them the member's configured `role` applies. The attribute name must match the provider's exactly (Entra ID sends group object IDs under `http://schemas.microsoft.com/ws/2008/06/identity/claims/groups` unless you change the claim). A role can be owner, editor, viewer or a custom role from [Roles](#roles); without the `rbac` feature a custom role counts as the nearest of editor and viewer. Only the role named owner is the owner: owner-only handlers, such as findings API keys and operator settings, refuse every other role.

0 accepts a response only if the assertion is signed with the provider's certificate (not SHA-1; `"requireSignature": "either"` accepts a signed response instead), issuer, audience and ACS URL match, it answers a sign-in this server started and that was not used before, it is in its validity window (60 seconds of clock skew, `clockSkewSeconds` up to 300), its ID is new, and it has no DTD, entity, comment, CDATA section or second assertion. The same browser must finish the sign-in. The session cookie lasts eight hours.

Limits:

- Signatures are checked with node-saml and xml-crypto, tested with signed test responses and not yet against a real Okta or Entra ID tenant.
- Metadata is trusted as supplied; its own signature is not checked.
- Single logout, encrypted assertions and signed requests are not supported.
- Pending sign-ins and seen assertion IDs live in memory, so a restart forgets them. One address may hold 20 pending sign-ins and the server 1000. Behind a reverse proxy every visitor shares the proxy's address, so rate limit `/api/team/auth/saml/sso` at the proxy.

### Accounts

Team accounts live in the server database, next to the audit log. On start, 0 adds accounts from the team file that the database lacks. It never changes an existing account, and removing a user from the file does not remove the account; change roles in the app. Accounts are limited by [team seats](#team-seats).

### Team seats

The free tier holds up to 5 accounts. A license with `rbac` sets the limit to the key's `seats`, never fewer than 5 (a key with 3 seats still allows 5). 0 reads it from the key on your machine; nothing is sent anywhere.

Seats are checked when an account is created or switched back on: adding a teammate in the browser or with `config set team add-user`, first OIDC sign-in, and SCIM. The account over the limit is refused with a message naming it and pointing to https://0.security/enterprise/. A disabled or deleted account holds no seat. Nobody with an account is locked out: a workspace holding 8 accounts keeps all 8 when the key expires; only adding more stops.

- A key past expiry keeps its limit for 30 days of grace, with a warning, then the free 5 applies.
- No key, a key that does not verify, a key without `rbac`, or a v2 key without the `cli` audience gives the free 5.
- A key must carry `seats` (a positive whole number) or it does not verify. A v2 key can set `seats` on its `rbac` entitlement, and that wins.

```bash
0security license status
```

The **Members** page shows the same count, and `GET /api/team/users` returns it as `seats`.

### Create accounts at first sign-in

With the `rbac` license feature, 0 can create an account at someone's first OIDC sign-in. Add `jit` to the `oidc` object:

```json
"oidc": { "issuer": "https://identity.example.com", "clientId": "your-client-id", "redirectUri": "http://127.0.0.1:48123/api/team/auth/callback", "jit": { "role": "viewer" } }
```

The role is `viewer` or `editor`. Everyone your provider lets sign in to this client gets an account, so restrict who can use the client at the provider. The account has no password and signs in only through OIDC. New accounts are audited and count against the [team seats](#team-seats). Without the license, a person not in the file is refused. OIDC sign-in for people listed with an `oidcSub` stays free.

### Roles

Every account has one role. Without a license there are three: owner (changes settings, adds teammates), editor (runs threads, triages findings) and viewer (reads).

With an enterprise license that includes `rbac`, a role is a set of permissions, and two more roles exist.

| Role | Can do |
| --- | --- |
| owner | Everything. |
| editor | Read, run threads, triage findings. |
| viewer | Read. |
| triager | Read and triage findings. Cannot run threads. |
| auditor | Read findings and the audit log. Nothing else. |

The permissions are `workspace.read`, `findings.read`, `findings.triage`, `threads.run`, `settings.write`, `audit.read` and `users.manage`. Every API route needs exactly one of them. A route with no rule is refused for everyone, including the owner.

Owners change a role on the Members page, or with a request:

```bash
curl -X PATCH "$URL/api/team/users/morgan" -H "x-0-control-token: $TOKEN" -H "content-type: application/json" -d '{"role":"triager"}'
```

A change applies to the next request and is written to the audit log as `user.role_changed` with the old and new role. 0 refuses to remove the last account that can manage users.

#### Custom roles and scope

Add `roles` and `businessUnits` to the team file. A role can be limited to some repositories; a business unit names a group of repository patterns.

```json
{
  "roles": {
    "payments-triager": { "permissions": ["findings.read", "findings.triage"], "scope": { "businessUnits": ["payments"] } }
  },
  "businessUnits": { "payments": ["acme/pay-*"] }
}
```

Set `scope` on one account with the same request and `{"scope":{"repos":["acme/web"]}}`. An account scope replaces its role's scope. Send `{"scope":null}` to clear it. Each change is audited as `user.scope_changed`.

A scope limits findings: the dashboard, scans, finding details and triage, and recent events. It matches scans whose target is a GitHub URL or `owner/name`; a scan of a local path matches no scope. Routes that return findings without a filter (reports, exports, work history) are refused to a scoped account. A scope does not limit threads, so give a scoped role no `workspace.read`. It limits sign-in sessions only: findings API keys are workspace-wide credentials that an owner creates. A scope stays in force if the license lapses.

#### Roles from your identity provider

Map ID token groups to roles. 0 uses the first entry in the list that the person belongs to.

```json
"oidc": { "groupRoles": { "sec-admins": "owner", "sec-triage": "triager" }, "groupsClaim": "groups" }
```

`groupsClaim` defaults to `groups`. The role is set again at each sign-in, for accounts 0 created at first sign-in or whose role came from a group. A person with no mapped group gets the `jit` role, or viewer. An account listed in the team file, or whose role an owner changed, keeps its role.

#### When the license lapses

During the 30 days of grace, nothing changes. After that, a role that is not owner, editor or viewer counts as the nearest of those, never as owner: an auditor or triager becomes a viewer, and a custom role that can run threads becomes an editor. The permission table stops and the three-role rules apply again.

### Provision accounts with SCIM

With an enterprise license that includes `scim`, your identity provider can create, update and disable accounts through SCIM 2.0. It needs server mode and a team workspace. The base URL is `https://your-host/scim/v2`.

Only an owner can make, list or revoke SCIM tokens (`users.manage` is not enough, because a token provisions accounts and sets roles). Make one per identity provider: in **Members**, open SCIM provisioning, copy the base URL into the provider, enter a name, select **Create token**, then **Copy token** and paste it as the bearer token. The token is shown once and only its hash is kept; if lost, revoke it and make a new one. Without a `scim` license the section still lets you list and revoke tokens.

The API:

```bash
curl -X POST "$URL/api/team/scim-tokens" -H "x-0-control-token: $TOKEN" -H "content-type: application/json" -d '{"name":"okta"}'
```

List with `GET /api/team/scim-tokens`, revoke with `DELETE /api/team/scim-tokens/<id>`.

SCIM manages only the accounts it creates; accounts from the team file or added by an owner are not visible to it. A new account has no password and signs in through OIDC. The first OIDC sign-in links the account only when the ID token has `email_verified` true, its `email` matches the account's `userName` or email (ignoring case), and exactly one unlinked account matches. Nothing else links: not an unverified email, not `preferred_username`, not an account already bound to another subject. Afterwards 0 matches by subject and issuer only. A group change that would leave nobody able to manage users is refused with a 409.

Set roles from SCIM groups in the team file. 0 uses the first listed group that holds the account, else `defaultRole`. An account whose role an owner set by hand keeps it.

```json
"scim": { "defaultRole": "viewer", "groupRoles": { "sec-triage": "triager", "sec-admins": "owner" } }
```

When the provider sets `active` to false or deletes the account, 0 disables it, ends its sessions and revokes the findings API keys it created; a deleted account is hidden and cannot sign in. 0 refuses to disable the last account that can manage users. Changes are audited with the token name as actor.

Disabling always works, even with an expired license (past grace) or no `scim`. Creating accounts, changing profiles or groups, and turning an account back on are refused until you renew. Reading works through grace and, after it, for an expired license.

Supported: `Users` and `Groups` with create, read, replace, `PATCH` and delete; `filter` (`eq`, `ne`, `co`, `sw`, `ew`, `pr`, `and`, `or`, `not`); `startIndex` and `count` (at most 200 per page); `/ServiceProviderConfig`, `/ResourceTypes`, `/Schemas`. Not supported: bulk, sort, ETags, password changes.

#### Okta and Entra ID

0 handles their documented request shapes ([Okta](https://developer.okta.com/docs/api/openapi/okta-scim/guides/scim-20/), [Microsoft Entra ID](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/use-scim-to-provision-users-and-groups)):

- Lookups by `filter=userName eq "..."` or `externalId`, and group lookups by `displayName` (also `excludedAttributes=members`). An empty list means the user does not exist.
- Okta deactivates with a path-less `replace` of `{"active": false}` and changes group members with a `remove` on `members[value eq "..."]` then an `add`. Entra sends `Add`, `Replace` and `Remove` capitalized and may send `active` as the text `True` or `False`. 0 accepts all of these (the text form is tolerated, not documented by Entra).
- A disabled user is still returned until the provider deletes it, and a `PATCH` answers with the changed resource.

Not tested against a live Okta or Entra tenant, only against the examples in RFC 7643 and RFC 7644 and those two documents.

## Teams and enterprise

The core is open source under MIT OR Apache-2.0: the CLI, engine, browser app, GitHub Action, SBOM, evidence, OIDC and the verifiers `audit-verify` and `evidence verify`, in the [`0sec-labs/0security`](https://github.com/0sec-labs/0security) repository. None of it needs an account, a license key or a 0security-hosted service. Model calls go to your chosen provider with your key. Findings stay on your computer, CI runner or servers. The only automatic upload is the anonymous telemetry in [Configuration](/configuration/#telemetry).

Enterprise is arranged with us: we can help you run 0 on your own infrastructure, or operate a dedicated deployment, one customer per deployment, by contract. There is no shared multi-tenant cloud. A [Helm chart and EKS Terraform example](/self-hosting/#run-on-kubernetes-with-helm) covers a single replica. See [0.security/enterprise](https://0.security/enterprise/).

### Free and paid

Free: scans, fixes, findings, SBOMs, the web console, the local audit log, self-hosting, a team server of up to 5 accounts, and verifying a compliance bundle or audit log.

The `enterprise/` folder in the same repository holds the paid features:

- A shared findings server for many repositories and teams.
- More than 5 accounts, finer roles and permissions, team sharing, SCIM provisioning and SAML sign-in.
- Signed compliance evidence bundles, a tamper-evident audit log and retention policies.
- Audit log export (NDJSON, CEF, syslog) and the SIEM push.
- The native Bitbucket integration (`bitbucket-native`): the pull request review trigger, `0security sentinels bitbucket review` and `watch`, the Bitbucket Sentinel trigger, and Bitbucket fix pull requests. The Bitbucket Pipe, `0 scan` in Bitbucket Pipelines and Code Insights upload stay free.

Without a key, paid features refuse with a message that names the feature; the server still starts. That code is source-available under the 0security Enterprise License: you can read and modify it, running it in production needs a license key, and development and testing need none. Features in [released-free-features.json](https://github.com/0sec-labs/0security/blob/main/scripts/released-free-features.json) stay free: a CI check fails if one starts to require a license. Audit export, the SIEM push, the Bitbucket review trigger and Bitbucket fix pull requests shipped free earlier, are not on that list and are now paid. See the [enterprise folder](https://github.com/0sec-labs/0security/tree/main/enterprise) and its [license](https://github.com/0sec-labs/0security/blob/main/enterprise/LICENSE).

For a trial key, ask at [0.security/enterprise](https://0.security/enterprise/). Keys are issued by hand; the open build never contacts a server about a key. A key is a signed string, checked on your machine. Set it in the environment of the process that runs 0, or point to a file:

```bash
export ZERO_LICENSE="<your key>"
export ZERO_LICENSE_FILE=/etc/0security/license.txt
0security license status        # what the key unlocks, and team seats used
```

When a key expires, paid features keep working for 30 days with a warning. After that, paid writes stop; you can still read, export and verify your data, and the server still starts. `0security config get license` prints the same details, with the seat count.

### Count active developers

The yearly true-up counts active developers: people who committed to a connected repository in the last 90 days. `0security license usage` computes it from git history on your machine, with no network call and no key.

```bash
0security license usage ~/code/api ~/code/web          # a table and a de-duplicated total
0security license usage --repos-file repos.txt --json -o usage.json
```

Name the repositories as paths, or in a file with `--repos-file` (one path per line, `#` starts a comment, relative paths are relative to the file). 0 keeps no list of checkouts, so name the repositories connected to your findings server, Sentinels or integration.

- **Who counts.** A distinct commit author in the window, by normalized email: lower-cased, with GitHub's `12345+name@users.noreply.github.com` equal to `name@users.noreply.github.com`. `.mailmap` is applied. Merge commits are not counted. All branches in the clone are read (`git log --all`), and the window is on commit date.
- **Bots** are left out and shown per repository as "bots left out": authors whose name or email user part is `dependabot`, `dependabot-preview`, `renovate`, `renovate-bot`, `github-actions`, `github-action`, `greenkeeper`, `snyk-bot`, `pre-commit-ci`, `mergify`, `imgbot`, `allcontributors`, `semantic-release-bot`, `release-please`, `web-flow`, `copilot`, `copilot-swe-agent`, `azure-pipelines` or `gitlab-ci`, and anything ending in `[bot]`. Add more with `--exclude <glob>` (repeatable, `*` wildcard, matched against email and name).
- **Totals.** Each repository gets its own count; the total is de-duplicated across repositories.
- `--days <n>` changes the 90-day window (1 to 3650).
- It runs one date-limited `git log`, streamed: nothing is checked out and memory grows with authors, not commits.
- Shallow clones can undercount; the report says so. Deepen with `git fetch --shallow-since=<date>` (needs the network) or use a full clone. An empty repository counts as zero.

The JSON export lists each developer as `sha256("0security-license-usage-v1:" + normalized email)`, never the address. The salt is public, so anyone who knows an address can check its hash: the hashes are a stable per-person id, not protection. `--show-emails` adds the addresses; do not send that output outside your company.

Exit codes: 0 done, 1 failed (for example a path that is not a git repository), 2 usage error.

### Collect findings from many repositories

The shared findings server collects findings from CI jobs and other machines into one console. It needs the `findings-server` feature in your license; without it the Findings page shows only findings stored on this server.

Mint a key that can send findings, on the server or as the workspace owner under the findings API page:

```bash
0security findings keys create ci-main --scope write
```

Send a scan from CI, with the key in the environment:

```bash
export ZERO_FINDINGS_API_KEY="<the key>"
0security scan . --format sarif -o scan.sarif
0security findings upload scan.sarif --to https://findings.example.com --repo acme/api --source ci-main
```

In CI, prefer `0security findings push`. It reads `ZERO_FINDINGS_URL` and `ZERO_FINDINGS_API_KEY`, labels repository, source, ref and commit from the CI environment, splits large results under the limits, retries, and spools what it could not deliver for the next run. A failed push does not fail the build unless you pass `--strict`. It also sends a coverage record, so a clean scan still shows the repository was tested. See [CI](/ci/#push-findings-to-the-shared-findings-server).

The server accepts SARIF 2.1.0, the JSON from `0security scan --format json`, or a file from `0security findings rollup --export`. It labels findings with repository and source and recognises ones it has seen in the same repository, so a re-upload adds only what is new. An upload is limited to 20 MB and 5,000 findings.

The Org tab on the Findings page shows counts by severity, status and repository, and a finding's history (who, when, why). Suppressing a finding needs a reason of at least 8 characters. Every accept, suppress and reopen is kept in a history that cannot be edited.

The read API has `repo` and `source` filters and a history route:

```bash
curl -H "Authorization: Bearer $READ_KEY" "https://findings.example.com/api/v1/findings?repo=acme/api"
curl -H "Authorization: Bearer $READ_KEY" "https://findings.example.com/api/v1/findings/<fingerprint>/history"
```

A write key can only send findings; a read key can only read. After the license grace ends, new uploads stop; stored findings stay readable and exportable.

Limits: one server, one SQLite database. Every signed-in user sees every repository. A finding missing from a later upload is not marked fixed. Results from several computers are not merged.
