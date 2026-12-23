---
title: Single sign-on (OIDC and SAML)
description: Connect an OIDC or SAML provider and map groups to console roles.
---

Choose OIDC or SAML to let members sign in to a [shared console](/server-mode/#teams) with your identity provider.

| | OIDC | SAML |
| --- | --- | --- |
| License | Sign-in itself is free. Creating accounts at first sign-in and roles from groups need `rbac`. | Needs `saml`. Roles from groups also need `rbac`. |
| Members | Listed in the team file by `oidcSub`, or created at first sign-in (`jit`) | Listed in the team file by `samlNameId` |
| Roles from groups | `groupRoles` and `groupsClaim` | `groupRoles` and `groupAttribute` |
| Sign-in URL | `/api/team/auth/sso` | `/api/team/auth/saml/sso` |

Match callback and ACS origins to `--public-url`.

Use [SCIM provisioning](/server-mode/#provision-accounts-with-scim) (`scim`) to manage passwordless accounts from Okta or Entra. First OIDC sign-in links verified email.

## What 0 checks

**OIDC** uses authorization code flow, PKCE S256, browser-bound single-use `state` and `nonce`. Tokens must pass these checks.

- Provider JWKS signature with RS256 or ES256.
- Matching issuer and client audience. Multiple audiences require matching `azp`.
- Age ≤10 minutes.

**SAML** checks signatures, metadata, entity ID, ACS URL, browser binding and replay.

**Group roles** use the highest match for SAML and first match for OIDC. No match denies SAML access or defaults OIDC to `jit` or viewer.

## OIDC settings

```json
"oidc": {
  "issuer": "https://login.example.com/your-issuer",
  "clientId": "your-client-id",
  "clientSecretEnv": "ZERO_TEAM_OIDC_SECRET",
  "redirectUri": "https://0.example.com/api/team/auth/callback",
  "jit": { "role": "viewer" },
  "groupsClaim": "groups",
  "groupRoles": { "sec-admins": "owner", "sec-editors": "editor", "sec-triage": "triager" },
  "scopes": ["groups"]
}
```

Match discovery `issuer` and registered `redirectUri` exactly. Add group `scopes` if required.

### Keycloak

Tested OIDC and SAML with Keycloak 26.4 in Docker.

- `issuer`: `https://keycloak.example.com/realms/<realm>`
- Enable standard flow and PKCE `S256`. Register `redirectUri`. Omit `clientSecretEnv` for public clients.
- Map **Group Membership** to `groups` in the ID token. Disable full paths.
- For SAML, use `entityId`, ACS POST binding and signed assertions. Map **Group list** to `groups` without paths. Set `metadataUrl` to `https://keycloak.example.com/realms/<realm>/protocol/saml/descriptor`.

### Okta

Untested on a live tenant.

- `issuer`: `https://<your-okta-domain>/oauth2/default` for the default custom authorization server, or `https://<your-okta-domain>` for the org authorization server. Copy it from the discovery document.
- App: OIDC web application, grant type authorization code, sign-in redirect URI = `redirectUri`.
- Groups: add a `groups` claim to the ID token with a group filter (on the authorization server, or in the app's sign-on settings for the org server). If you make it a scope-based claim, add `"scopes": ["groups"]`.

### Microsoft Entra ID

Untested on a live tenant.

- `issuer`: `https://login.microsoftonline.com/<tenant-id>/v2.0` (the tenant ID, not `common` or `organizations`: the issuer must match exactly).
- App registration: web platform, redirect URI = `redirectUri`, a client secret in the environment variable named by `clientSecretEnv`.
- Enable **Token configuration → Add groups claim**. Map object IDs in `groupRoles`.
- To map names, define **app roles**, assign them to groups and set `"groupsClaim": "roles"`.
- Avoid group overage with app roles. Missing claims trigger fallback.

### Google

Untested with Google.

- `issuer`: `https://accounts.google.com`
- OAuth client: web application, authorized redirect URI = `redirectUri`.
- Google omits groups. Use one `jit` role or list `oidcSub` members and assign roles manually. Restrict client access in Google Workspace.

## SAML settings

Follow [SAML sign-in](/server-mode/#saml-sign-in). Supply entity ID and ACS URL or `/api/team/auth/saml/metadata`. Live Okta and Entra SAML remain untested.

Not supported: single logout, encrypted assertions, signed authentication requests.

## Roles and permissions

| Permission | Allows | owner | editor | viewer | triager | auditor |
| --- | --- | :-: | :-: | :-: | :-: | :-: |
| `workspace.read` | Read threads, automations, skills, settings views, red-team runs | ✓ | ✓ | ✓ | ✓ | |
| `findings.read` | Read findings, scans and the dashboard | ✓ | ✓ | ✓ | ✓ | ✓ |
| `findings.triage` | Change a finding's status, assignee or notes; triage red-team results | ✓ | ✓ | | ✓ | |
| `threads.run` | Start threads, run automations, add skills | ✓ | ✓ | | | |
| `prompts.read` | Read managed prompts, versions and labels | ✓ | ✓ | ✓ | ✓ | |
| `prompts.write` | Save prompt versions and move labels | ✓ | ✓ | | | |
| `settings.write` | Engine settings, connections, red-team setup and runs, API keys | ✓ | | | | |
| `audit.read` | Read the audit log | ✓ | | | | ✓ |
| `users.manage` | Add accounts, change roles and scope | ✓ | | | | |

Custom roles inherit `prompts.read` from `workspace.read` and `prompts.write` from `threads.run`. Routes require exactly one permission. Missing rules block everyone and fail tests.
