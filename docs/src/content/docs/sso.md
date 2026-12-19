---
title: Single sign-on (OIDC and SAML)
description: Sign in to a shared 0security console with your identity provider (Okta, Microsoft Entra ID, Google or Keycloak) over OIDC or SAML, map provider groups to roles, and know what was tested for real.
---

A shared console ([server mode](/server-mode/#teams)) can let members sign in with your identity provider instead of a password. There are two protocols:

| | OIDC | SAML |
| --- | --- | --- |
| License | Sign-in itself is free. Creating accounts at first sign-in and roles from groups need `rbac`. | Needs `saml`. Roles from groups also need `rbac`. |
| Members | Listed in the team file by `oidcSub`, or created at first sign-in (`jit`) | Listed in the team file by `samlNameId` |
| Roles from groups | `groupRoles` and `groupsClaim` | `groupRoles` and `groupAttribute` |
| Sign-in URL | `/api/team/auth/sso` | `/api/team/auth/saml/sso` |

Both need the console's public address: the callback or ACS URL must use the console's own origin (`--public-url` in server mode).

To create, update and disable accounts from Okta or Entra instead of (or before) first sign-in, use [SCIM provisioning](/server-mode/#provision-accounts-with-scim) with the `scim` license feature. SCIM accounts have no password; the first OIDC sign-in links one by verified email.

## What 0 checks

**OIDC.** Authorization code flow with PKCE (S256), a one-use `state` bound to the browser that started the sign-in, and a `nonce`. The ID token must be signed by a key from the provider's published JWKS with RS256 or ES256 (never `none`, never an HMAC), name this issuer and this client ID as audience (with several audiences, `azp` must be this client), and be at most ten minutes old. Scopes requested: `openid profile email`, plus any you list in `scopes`.

**SAML.** Signed responses or assertions only, checked against the provider's metadata, unreplayed, for this entity ID and ACS URL. A response is bound to the browser that started the sign-in, so a response posted by someone else's browser cannot sign a victim in.

**Both.** Names and emails never make anyone a member or grant a role. With a group mapping, the highest mapped role applies; a member with no mapped group cannot sign in (SAML) or gets the `jit` role or viewer (OIDC).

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

`issuer` must match the provider's discovery document exactly, including any trailing path. Register `redirectUri` with the provider exactly as written. `scopes` adds scopes after `openid profile email`; use it when your provider only sends groups for a scope.

### Keycloak

Tested end to end on 2026-12-10 against Keycloak 26.4 in Docker: OIDC sign-in with accounts created at first sign-in, `editor` from a Keycloak group, the default role for a user without one, a replayed callback refused, a forged `state` refused; SAML sign-in with `editor` from the groups attribute and a replayed response refused.

- `issuer`: `https://keycloak.example.com/realms/<realm>`
- Client: OpenID Connect, client authentication on (confidential) or off (public, then omit `clientSecretEnv`), standard flow on, PKCE method `S256`, valid redirect URI = `redirectUri`.
- Groups: add a **Group Membership** mapper to the client (token claim name `groups`, full group path off, add to ID token on).
- SAML: a client whose ID is your `entityId`, the ACS URL as the POST binding URL, signed assertions on, a **Group list** mapper with attribute name `groups` and full path off; `metadataUrl` is `https://keycloak.example.com/realms/<realm>/protocol/saml/descriptor`.

### Okta

Documented from Okta's documentation, not tested against a real Okta tenant.

- `issuer`: `https://<your-okta-domain>/oauth2/default` for the default custom authorization server, or `https://<your-okta-domain>` for the org authorization server. Copy it from the discovery document.
- App: OIDC web application, grant type authorization code, sign-in redirect URI = `redirectUri`.
- Groups: add a `groups` claim to the ID token with a group filter (on the authorization server, or in the app's sign-on settings for the org server). If you make it a scope-based claim, add `"scopes": ["groups"]`.

### Microsoft Entra ID

Documented from Microsoft's documentation, not tested against a real Entra tenant.

- `issuer`: `https://login.microsoftonline.com/<tenant-id>/v2.0` (the tenant ID, not `common` or `organizations`: the issuer must match exactly).
- App registration: web platform, redirect URI = `redirectUri`, a client secret in the environment variable named by `clientSecretEnv`.
- Groups: **Token configuration → Add groups claim**. Entra sends group **object IDs**, not names, so the keys of `groupRoles` are object IDs. To use names, define **app roles**, assign them to groups, and set `"groupsClaim": "roles"`. A user in more groups than Entra puts in a token gets no groups claim (an overage reference instead), so they get the `jit` role or viewer: prefer app roles or assign only the groups that matter to the app.

### Google

Documented from Google's documentation, not tested against Google.

- `issuer`: `https://accounts.google.com`
- OAuth client: web application, authorized redirect URI = `redirectUri`.
- Groups: Google's ID token carries no groups claim, so `groupRoles` has nothing to map. Use `jit` with one role, or list members with their `oidcSub` and set roles in the console. Restrict who can use the client in Google Workspace.

## SAML settings

See [SAML sign-in](/server-mode/#saml-sign-in) for the team-file fields. Give the provider the entity ID and ACS URL, or the metadata at `/api/team/auth/saml/metadata`. Okta and Entra ID SAML are documented, not tested against a real tenant.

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

Custom roles written before managed prompts existed keep their meaning: `workspace.read` includes `prompts.read`, and `threads.run` includes `prompts.write`. Every API route needs exactly one permission; a route without a rule is refused for everyone, and a test in the repository fails when a console route has none.
