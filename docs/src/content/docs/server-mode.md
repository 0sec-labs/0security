---
title: Server mode and Docker
description: Run a command in Docker or host the console on one server (experimental).
tableOfContents:
  maxHeadingLevel: 2
---

On `linux/amd64` or `linux/arm64`, append CLI arguments or omit them for the console.

## One-shot prompts

```bash
docker run --rm -e OPENAI_API_KEY=$KEY -v "$PWD:/work" -w /work \
  ghcr.io/0sec-labs/0security:latest -p "Review this folder for injection bugs"
```

Persist findings with `-v zero-data:/data`. User `ubuntu` (1000) runs with `HOME=/data`.

Pin `v0.49.0`, a digest or SHA. Floating tags include `latest`, nightly `edge` and `0.49`.

## Image contents

Ubuntu 26.04 includes Node 24, FoxGuard, security tools, git, gh and OpenSSH. Run Docker sandboxes and Maven resolution on the host.

Build with `docker build -f deploy/docker/Dockerfile -t 0:local .`. Add `--build-arg INSTALL_SECLISTS=1` for ~1 GB of wordlists. Only published images include telemetry keys. Disable telemetry with `DO_NOT_TRACK=1`.

## Run the app on a server (experimental, single node)

Check [single-node limits](#not-supported) before deploying. For AWS and Azure, see [Self-hosting](/self-hosting/).

### Start it

Set your token and model provider in `.env` before starting Compose.

```bash
git clone --depth 1 https://github.com/0sec-labs/0security && cd 0security/deploy/compose
cp .env.example .env            # set ZERO_ACCESS_TOKEN (openssl rand -base64 32), uncomment one provider block
docker compose up -d
docker compose exec zero 0security -p "Reply with the single word ready"   # smoke test
```

Open `http://127.0.0.1:48123`. For HTTPS, point DNS here, allow ports 80 and 443, and edit `.env`.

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

Use `ZERO_ACCESS_TOKEN` or [team accounts](#teams). Find generated tokens in first-start `docker compose logs zero` or `/data/.0/access-token` (0600).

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

Require TLS to protect the access token.

Public probes include `GET /healthz` and `GET /readyz` (503 until database ready).

### Sizing

Start with 2 vCPUs, 4 GB RAM and SSD storage. Add 1 vCPU and 1–2 GB per concurrent conversation. Sharing volumes corrupts SQLite.

### Back up

Stop before copying. Encrypt backups containing findings.

```bash
docker compose stop zero
docker run --rm -v zero_zero-data:/data -v "$PWD:/backup" ubuntu:26.04 tar czf /backup/zero-data-$(date +%F).tgz -C /data .
docker compose start zero
```

Restore the archive into the stopped container’s volume, then restart.

### Upgrade

Back up, set `ZERO_IMAGE_TAG=v0.49.0` in `.env` (or keep `latest`), then:

```bash
docker compose pull && docker compose up -d
```

Migrations run at startup. Rollback requires the backup and previous tag.

### Remote environments over SSH

`0security computers add --ssh user@host` (or Settings) connects a [remote environment](/environments/) from the container. Host key checking stays on.

```bash
ssh-keygen -t ed25519 -f zero_ed25519 -N ""                 # add the .pub to the remote authorized_keys
ssh-keyscan -t ed25519 host.example.com > known_hosts       # verify against /etc/ssh/ssh_host_ed25519_key.pub on the host
sudo chown 1000:1000 zero_ed25519 && chmod 600 zero_ed25519 # OpenSSH rejects looser permissions
docker run -d ... \
  -v "$PWD/zero_ed25519:/home/ubuntu/.ssh/id_ed25519:ro" \
  -v "$PWD/known_hosts:/home/ubuntu/.ssh/known_hosts:ro" \
  ghcr.io/0sec-labs/0security:v0.49.0
```

Use Linux with Node.js, Bash, SSH and provider access. Reconnect under **Environments** after restarts.

### Pull request reviews

Authenticate the `github-pr` profile for `gh pr list`.

- Give `GH_TOKEN` or `GITHUB_TOKEN` read access to Contents, Pull requests and Metadata on reviewed repositories only.
- Run `docker compose exec -it zero gh auth login`. Credentials persist in `/data/.config/gh`.

Reviews post nothing unless you enable comments. See [GitHub pull request trigger](/sentinels/#github-pull-request-trigger).

For immediate updates, set `ZERO_PUBLIC_URL` and require `X-Hub-Signature-256` ([setup](/sentinels/#faster-with-a-github-webhook-server-mode)). Use separate secrets for [webhook triggers](/sentinels/#webhook-trigger). Rotate leaks immediately. Old secrets expire after five minutes.

```bash
docker compose exec zero 0security sentinels webhook secret rotate --yes
```

### Send the audit log to a SIEM

Local logging and `audit-verify` are free. Export requires `audit-export`. Delivery requires `siem-push` ([Free and paid](#free-and-paid)).

```bash
0security config audit-export --since 24h
0security config audit-export --format cef --type extension -o audit.cef
0security config audit-export --format syslog --follow
```

Use [config audit-export](/commands/#config-audit-export) for NDJSON, CEF or RFC 5424. Logs exclude credentials, evidence bodies and prompts.

```bash
ZERO_AUDIT_SINK_URL=https://siem.example.com/ingest
ZERO_AUDIT_SINK_TOKEN=...
```

- `https://` receives NDJSON, or `cef` or `syslog` via `ZERO_AUDIT_SINK_FORMAT`; the token goes in `Authorization: Bearer`.
- `syslog+tls://logs.example.com:6514` receives RFC 5424 over TLS, checked against the system trust store.
- Plain `http://` and `syslog+tcp://` work only for this machine. UDP syslog is refused.
- Restart after adding or renewing a key.

After five retries, failed batches drop. Backfill history with `config audit-export --since` from the latest 50,000 events.

For direct HEC delivery, use `redteam report --splunk-hec-url-env` ([Findings in SonarQube or Splunk](/ai-security/#red-team-findings-in-sonarqube-or-splunk)).

#### Durable push to several SIEMs

Set the JSON path in the server environment. Limit it to 16 sinks.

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

- Reference secrets via `tokenEnv`, `apiKeyEnv`, `clientSecretEnv`, `hmacSecretEnv` or file equivalents (`tokenFile`, etc.). Inline secrets fail.
- Use `tls` for custom CAs and mTLS. HTTP requires localhost.
- Filter by action and outcome with `route`. Default is all events.

| Destination | Delivery |
| --- | --- |
| Splunk HEC | One event per line at `/services/collector/event` with `Authorization: Splunk <token>`. |
| Microsoft Sentinel | Logs Ingestion API with app client secret. |
| Datadog | Log items with `DD-API-KEY`. |
| Elastic | ECS `_bulk` `create` requests keyed by `eventId` prevent duplicates. |
| Webhook | NDJSON, JSON or CEF. Optional bearer token and HMAC signature. |

- Optional top-level settings: `batchSize` (200), `intervalMs` (2000), `maxQueued` (1,000,000), `downAfterAttempts` (5), `alertAfterSeconds` (900), `timeoutSeconds` (15), `maxRetryDelaySeconds` (300).

Queues survive restarts. Retries continue until acceptance.

- Deduplicate retries by `eventId`.
- At `maxQueued`, the oldest pending events drop.
- Delivery starts with new events. Replay older ones manually.

```bash
0security config siem-backfill --from 1              # every sink, everything still in the log
0security config siem-backfill --from 4200 --sink splunk
```

Check `chainHash`, `chainPrevHash` and the batch header.

```text
x-0security-audit-chain: v=1; sink=splunk; first=4200; last=4399; count=200; prev=<hash>; head=<hash>; linked=true; digest=<sha256 of the eventIds>
```

Match `prev` to the prior `head`. Routes create `seq` gaps and set `linked` false.

Monitor the audit log card or `GET /api/console/siem-health` (`audit.read`, 404 if disabled).

Check lag, drops and errors. License expiry pauses delivery after 30 days without losing position.

### Check the audit log for tampering

```bash
0security config audit-verify
```

Exit 1 marks a chain break. Store the head externally to detect full database rewrites.

RFC 3161 timestamps require `audit-anchor`. Trust the authority with `--tsa-ca` or `ZERO_AUDIT_TSA_CA`.

```bash
0security config audit-anchor --tsa-url <url> -o receipt.json
0security config audit-verify --anchor receipt.json --tsa-ca tsa-ca.pem
```

`config audit-ingest` adds [Agent action ledger](/cra-evidence/#agent-action-ledger) events.

### Keep the audit log for a set time

Retention and exports with proof are enterprise features (`retention`, `audit-chain`).

```bash
0security config audit-prune --older-than 365d --archive audit-2025.ndjson          # lists what would happen
0security config audit-prune --older-than 365d --archive audit-2025.ndjson --yes    # archives, checks, then removes
```

Keep each archive. It’s the only copy and won’t be overwritten. Verify exported ranges offline without a license.

```bash
0security config audit-export --since 90d --with-proof -o audit-proof.ndjson
0security config audit-verify --file audit-proof.ndjson
```

An external head hash also detects truncation.

### Not supported

- Shared SQLite volumes or multiple replicas outside the PostgreSQL [preview](/high-availability/).
- Per-customer isolation: everyone who signs in shares one environment and its data.
- Webhooks other than the GitHub pull request webhook and per-trigger webhooks.
- Internet access without a TLS-terminating proxy.

### Threat model in short

Console users control security tools and model keys. Restrict the port, protect tokens and require HTTPS.

- Failed sign-ins are throttled and audited.
- Cookies use `HttpOnly` and `SameSite=Strict`, plus `Secure` over HTTPS.
- Only allow known hosts, same-origin changes and `--trusted-proxy` headers.

## Teams

Choose **Team** to create a workspace. Invite members in **Team settings** ([Team seats](#team-seats)) or use the CLI.

```bash
0security config set team init --config ./team.json --name "Security" --owner alex --display-name "Alex"
0security config set team add-user --config ./team.json --user morgan --display-name "Morgan" --role editor
0security --team-config ./team.json
```

Enter passwords interactively or via stdin. Protect salted scrypt hashes with `0600`. Members share a workspace. Restarting ends sessions.

### OIDC sign-in

Set `oidcSub` to each member’s verified provider subject.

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

Register the exact callback. Public clients omit `clientSecretEnv`. See [Single sign-on](/sso/).

### SAML sign-in

Requires `saml`. Match each `samlNameId` exactly. Names, emails and groups cannot create members.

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

Share `/api/team/auth/saml/metadata`. Set either `metadataFile` or HTTPS `metadataUrl`.

With group mappings, the highest match wins. Unmatched users can’t sign in.

Rate-limit `/api/team/auth/saml/sso`. Only Keycloak 26.4 has live coverage. No single logout, encrypted assertions or signed requests.

### Accounts

Startup imports missing team-file accounts only. Removing entries leaves accounts active. Manage existing accounts in the app.

### Team seats

Five seats are free. A verified `rbac` license can raise the limit to `seats`.

- Count enabled database accounts and pending team-file imports.
- Creation and reactivation fail above the limit.
- After 30 days past expiry, existing accounts remain but additions stop.

```bash
0security license status
```

### Create accounts at first sign-in

With `rbac`, add `jit` to the `oidc` object to create accounts at first OIDC sign-in:

```json
"oidc": { "issuer": "https://identity.example.com", "clientId": "your-client-id", "redirectUri": "http://127.0.0.1:48123/api/team/auth/callback", "jit": { "role": "viewer" } }
```

Limit provider access. Each new `viewer` or `editor` consumes one of your [team seats](#team-seats).

### Roles

| Role | Access | License |
| --- | --- | --- |
| Owner | Manage settings and teammates | Free |
| Editor | Run conversations and triage findings | Free |
| Viewer | Read only | Free |
| Triager | Read and triage findings without running conversations | `rbac` |
| Auditor | Read findings and the audit log | `rbac` |
| Scanner | Start red-team jobs and model scans, upload runs and read results for [service accounts](#service-accounts-for-ci) | `rbac` |

See [Single sign-on](/sso/#roles-and-permissions) for permissions. Unmapped routes deny everyone.

- `redteam.run` starts and cancels red-team jobs and starts model scans. `runs.upload` stores external runs.
- In custom roles, `settings.write` includes both permissions for compatibility. `workspace.read` includes `prompts.read`, and `threads.run` includes `prompts.write`.
- `scanner` is reserved. Choose another name for custom roles.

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

PATCH `{"scope":{"repos":["acme/web"]}}` to filter GitHub URL or `owner/name` findings. Clear with `{"scope":null}`. Scoped users cannot access reports, exports or work history. Findings API keys and conversations remain unrestricted. Remove `workspace.read` to restrict conversations.

#### Teams for red-team work

Assign configs, targets and runs through `teams` or the CLI.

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

Name teams with lowercase letters, digits, `-` or `_`. Add account IDs to `members` and provider groups to `groups`. Set `team: payments` in `redteam.yaml`. Existing runs retain their team.

User managers see everything. Other members see their teams and untagged work. They can’t read or edit other teams’ configs. Requests for other teams’ runs return 404.

Unreadable tags hide work. Limits survive license expiry. Model scans stay untagged.

#### Service accounts for CI

Requires a team workspace and `rbac`. Defaults to `scanner` and 90-day keys. Teams are optional.

```bash
0security config team service-account create --config ./team.json --name github-ci --team payments --expires-in 30
0security config team service-account list --config ./team.json
0security config team service-account rotate --config ./team.json --id <id> --grace-hours 24
0security config team service-account revoke --config ./team.json --id <id> --yes
```

Copy the key immediately. Rotation allows `--grace-hours` up to one week. Revocation affects the next request.

Accounts with `users.manage` can also use the API.

| Action | Endpoint |
| --- | --- |
| List or create | `GET` or `POST /api/team/service-accounts` |
| Rotate | `POST /api/team/service-accounts/<id>/rotate` |
| Delete account | `DELETE /api/team/service-accounts/<id>` |
| Revoke key | `DELETE /api/team/service-accounts/<id>/keys/<key-id>` |

Send `Authorization` only to permitted routes.

- `POST /api/redteam/jobs` (`{"kind":"run"}` or `"evals"`, optional `config`), `GET /api/redteam/jobs/<id>`, its `/events` stream and `POST .../cancel`;
- `POST /api/redteam/model-scans` and `GET` of a scan;
- `POST /api/redteam/runs` with `{"kind":"attack","results":{...}}` (the `redteam-results.json` of a run) or `"eval"`, optional `config` and `team`, and `GET` of runs and exports.

```bash
curl -X POST "$URL/api/redteam/jobs" -H "authorization: Bearer $SERVICE_ACCOUNT_KEY" -H "content-type: application/json" -d '{"kind":"run"}'
```

All other routes return 403. Service accounts can’t hold `settings.write` or `users.manage`. Use findings API keys (`findings keys`) to read or send findings.

Uploads inherit team settings and mask credentials. Invalid files return 422. Key changes and requests are audited.

#### Roles from your identity provider

```json
"oidc": { "groupRoles": { "sec-admins": "owner", "sec-triage": "triager" }, "groupsClaim": "groups" }
```

At each sign-in, group-managed accounts take the first matching role, then fall back to `jit` or viewer. Team-file and owner-assigned roles persist.

#### When the license lapses

After 30 days of grace, roles other than owner, editor and viewer count as the nearest of those, never owner.

### Provision accounts with SCIM

Use `scim` with a team server at `https://your-host/scim/v2`.

Owners choose **Members → SCIM provisioning → Create token** or use the API. Copy the token once.

```bash
curl -X POST "$URL/api/team/scim-tokens" -H "x-0-control-token: $TOKEN" -H "content-type: application/json" -d '{"name":"okta"}'
```

SCIM manages its own passwordless accounts. OIDC requires `email_verified` and a unique match. First group match wins, then `defaultRole`.

```json
"scim": { "defaultRole": "viewer", "groupRoles": { "sec-triage": "triager", "sec-admins": "owner" } }
```

Deactivation ends sessions and revokes findings keys. The last user manager stays active. After license grace, only deactivation remains available.

Supported: `Users`, `Groups`, `filter`, paging (max 200). Not supported: bulk, sort, ETags, password changes.

Automated tests cover documented requests only. Live Okta and Entra tenants remain untested.

#### Okta

1. Create a SCIM token under **Members**.
2. Set the SCIM 2.0 app’s connector URL and HTTP Header bearer token.
3. Enable user creation, updates and deactivation. Enable Push Groups for role mappings.
4. Map email to `userName` (matching attribute) and primary work email.
5. Assign people or groups.

#### Microsoft Entra ID

Entra needs a publicly reachable HTTPS SCIM endpoint.

1. Create a SCIM bearer token.
2. Choose **Enterprise applications → New application → Create your own application → Provisioning → Automatic**. Test the SCIM URL and secret token.
3. Match `externalId` to `mailNickname` or `userName` to UPN. Enable user changes and optional groups.
4. Start provisioning. Soft deletion disables accounts. Hard deletion removes them from SCIM listings.

Entra looks up users before creation. PATCH operations use `Add`, `Replace` and `Remove`. The `active` field can contain the strings `"True"` or `"False"`.

Automated tests replay Microsoft’s documented SCIM sequence against the server.

- **Users** — discovery, lookups by `userName` and `externalId`, creation, duplicate rejection (409), attribute changes, rename, activation and deletion.
- **Groups** — creation, listing with `excludedAttributes=members`, adding and removing members, membership checks (`id eq "…" and members eq "…"`), rename and deletion.

Pair provisioning with [OIDC sign-in](/sso/).

## Teams and enterprise

[`0sec-labs/0security`](https://github.com/0sec-labs/0security) is Apache-2.0. Bring your own model key. See [Configuration](/configuration/#telemetry) for telemetry.

Request dedicated deployments at [0.security/enterprise](https://0.security/enterprise/) or use the [Helm chart and EKS Terraform example](/self-hosting/#run-on-kubernetes-with-helm).

### Free and paid

Free features include scans, fixes, findings, SBOMs, self-hosting, five seats, local audits and verification.

[`enterprise/` folder](https://github.com/0sec-labs/0security/tree/main/enterprise) adds shared findings, additional seats and roles, SCIM, SAML, signed evidence, audit retention, export, SIEM push and native Bitbucket reviews and fix PRs. Bitbucket Pipelines `0 scan` and Code Insights uploads stay free.

The [0security Enterprise License](https://github.com/0sec-labs/0security/blob/main/enterprise/LICENSE) requires production keys only. [released-free-features.json](https://github.com/0sec-labs/0security/blob/main/scripts/released-free-features.json) lists permanent exceptions.

Request a trial at [0.security/enterprise](https://0.security/enterprise/). Set the key in the server environment for local verification.

```bash
export ZERO_LICENSE="<your key>"                  # or: export ZERO_LICENSE_FILE=/etc/0security/license.txt
0security license status                          # what the key unlocks, and team seats used
```

After 30 days past expiry, paid writes stop. Reading, export and verification continue.

### Count active developers

Count distinct committers over 90 days for annual reconciliation. Uses local git history only.

```bash
0security license usage ~/code/api ~/code/web          # a table and a de-duplicated total
0security license usage --repos-file repos.txt --json -o usage.json
```

Use full clones to avoid undercounting. All branches count by normalized email. Merge aliases with `.mailmap`, exclude additional bots with `--exclude <glob>` and change the window with `--days <n>`.

Publicly salted email hashes aren’t private. Keep `--show-emails` output internal.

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

Enable `findings-server` to collect CI and remote results. Otherwise Findings shows local results only.

```bash
0security findings keys create ci-main --scope write      # on the server
export ZERO_FINDINGS_API_KEY="<the key>"                  # in CI
0security scan . --format sarif -o scan.sarif
0security findings upload scan.sarif --to https://findings.example.com --repo acme/api --source ci-main
```

`0security findings push` reads `ZERO_FINDINGS_URL` and `ZERO_FINDINGS_API_KEY`, adds CI labels, retries and spools failures. Only `--strict` fails the build. See [CI](/ci/#push-findings-to-the-shared-findings-server).

Upload SARIF 2.1.0, `scan --format json` or `findings rollup --export` (20 MB, 5,000 findings maximum). Uploads deduplicate. Status history is immutable. Suppression reasons need eight characters.

Write keys upload, read keys retrieve, admin keys delete. License expiry stops uploads after grace.

Recognized secrets are masked before storage.

Findings persist indefinitely unless deleted. Set retention in the server environment only (1–3650 days since last upload).

```bash
ZERO_FINDINGS_RETENTION_DAYS=180 0security --host 0.0.0.0 --server-mode
```

Cleanup runs at startup and hourly, including unreferenced uploads. Repeated findings reset the timer.

Owners can **Delete** individual findings or **Delete all findings** for one repository under **Findings → Org**, even after expiry.

Owners can create a delete-only `admin:findings` key across all repositories with `0security findings keys create cleanup --scope admin` or **Findings API → Delete findings**.

```bash
curl -X DELETE -H "Authorization: Bearer <admin key>" https://findings.example.com/api/v1/findings/<finding id>      # one finding
curl -X DELETE -H "Authorization: Bearer <admin key>" "https://findings.example.com/api/v1/findings?repo=acme/api"   # everything from one repository
```

Browser sessions use the same routes without `/v1` (`/api/findings/<finding id>` and `/api/findings?repo=`). Requests outside an account’s repository scope return 404.

Manual and scheduled deletions log `findings.delete`. Triage history preserves actors and reasons only.

Missing results don’t mark findings fixed. Environments keep separate results.
