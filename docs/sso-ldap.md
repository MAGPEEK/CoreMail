# SSO (OpenID Connect) and LDAP / Active Directory

CoreMail can authenticate users against an external OpenID Connect provider
(single sign-on in MWA and BCP) and against an LDAP directory / Active Directory
(password login for web, API and — once wired — mail protocols). SAML is **not**
supported.

Packages: `packages/auth-sso` (OIDC flow), `packages/auth-ldap` (LDAP login, sync,
connection test). HTTP routes live in the api-gateway.

## OIDC single sign-on

### Setup (BCP → Authentifizierung → SSO)

1. Create an app/client at the IdP (confidential client, authorization code flow).
2. In the BCP add a provider: domain, display name, discovery URL, client ID and
   secret. Presets: Microsoft Entra ID, Keycloak, Authentik, Google Workspace, Okta.
3. Register the **redirect URI** shown in the provider list at the IdP:
   `https://<host>/auth/sso/<providerId>/callback`. The base URL comes from
   `COREMAIL_PUBLIC_URL` or ServerSettings (`publicHostname`, `useHttps`, `httpPort`).
4. "Discovery testen" fetches the discovery document server-side and shows issuer,
   endpoints, JWKS, PKCE S256 support and ID-token algorithms.

Discovery policy (10.14.0, `discoveryProblem()` in auth-sso), checked when a provider is
saved (400 with a German message), by "Discovery testen" and again before every login (a
provider saved by an older version that breaks a rule cannot be used: start and callback
answer `provider_unavailable`, the log names the reason):

- **Single tenant only.** A discovery URL whose first path segment is `common`,
  `organizations` or `consumers`, or an issuer containing `{tenantid}`, is refused:
  through such an endpoint accounts of any organisation could sign in, and their `email`
  claim is not controlled by your organisation. Use the tenant-specific URL
  (`https://login.microsoftonline.com/<tenant-id>/v2.0/.well-known/openid-configuration`).
- **https only.** The discovery URL and the discovered `authorization_endpoint`,
  `token_endpoint` and `jwks_uri` must use https; plain http only to a loopback host
  (an IdP on the same machine). When the IdP cannot be reached while saving, the URL
  checks apply and the document is checked at the first login.

Provider settings (`OidcProvider`):

| Field | Default | Meaning |
|---|---|---|
| `active` | true | Shown on the login pages |
| `scopes` | `openid email profile` | Must contain `openid` |
| `claimMap.email` / `claimMap.name` | `email` / `name` | Claims for address and display name. 10.14.0: with `requireEmailVerified` on, `email_verified` only vouches for the `email` claim — a provider that maps another claim (`upn`, `preferred_username` …) must also send that same address as `email` with `email_verified=true`, otherwise the login is refused (`email_unverified`) |
| `forcedDomains` | `[]` | Allowed e-mail domains; empty = only the provider's own domain. Every domain must also exist (active) in CoreMail |
| `requireEmailVerified` | true | `email_verified` must be `true`. Switch off only for IdPs that never send it (Entra ID) and then restrict `forcedDomains` and use a single-tenant discovery URL |
| `autoProvision` | true | Unknown users are created (authSource OIDC) and their mailbox is provisioned. 10.14.0: the address rules of self-registration apply — an address that is an alias or a shared mailbox, or a reserved name (`postmaster`, `abuse`, `admin`, `noreply` … with or without `.`/`-`/`_`), gets no account (`no_account`) |
| `allowLinking` | false | Existing LOCAL/LDAP accounts with the same verified address may log in via SSO (the account is not converted). Since v9.0 the account is bound to the IdP subject of its first SSO login; another subject with the same address gets `account_mismatch` |
| `requireMfa` | false | Users with CoreMail MFA enrolled must enter their code after the IdP (linked LOCAL/LDAP accounts with MFA enrolled always must, unless the IdP reports MFA in `amr` — see [MFA](#mfa)) |

### Flow and security properties

```
GET  /auth/sso/providers                 public: [{ id, name }] of active providers
GET  /auth/sso/:id/start?target=mwa|bcp  302 → IdP; sets cookie cm_sso (10.14.0: on another
                                         host name than the public base URL first one 302
                                         to the same path there, `canonical=1`)
GET  /auth/sso/:id/callback              302 → /sso/callback?code=…  (BCP: /bcp/sso/callback)
                                         errors → /login?sso_error=<reason> (/bcp/login)
POST /auth/sso/exchange { code }         → same body as POST /auth/login
```

- Authorization code flow with **PKCE S256**, random `state` and `nonce` (256 bit).
  State, nonce, verifier and redirect URI are stored in Redis for 10 minutes under
  `sha256(state)`; the record is **bound to the browser** via the `cm_sso` cookie
  (HttpOnly, SameSite=Lax, Path=/auth/sso, Secure on https — only its SHA-256 is stored).
  10.14.0: a start in a browser that already holds a `cm_sso` cookie reuses it, so a
  second tab does not break the first tab's flow. The cookie must be set on the host the
  IdP returns to: a start on another host name (e.g. the server's IP or an internal name)
  is redirected once to the public base URL before the cookie is set.
- The state is consumed exactly once (also when the callback fails), so replays fail.
- The ID token is validated by openid-client: signature via the discovery JWKS,
  `iss`, `aud`, `exp`/`iat`, `nonce`; the code exchange sends the PKCE verifier.
- Account policy: verified e-mail, allowed + configured domain, OIDC accounts are
  bound to `oidc:<providerId>:<sub>` on first use (another subject is refused),
  LOCAL/LDAP accounts only with `allowLinking`, inactive accounts refused,
  maintenance mode respected.
- Linked accounts (v9.0) are bound like OIDC accounts: the LOCAL or LDAP account
  stores `oidc:<providerId>:<sub>` in the column `User.oidcSubject`. `externalId`
  stays free for the LDAP directory id (`ldap:<id>`). To re-link an account to
  another IdP identity, set `oidcSubject` to NULL. A linked LOCAL account can
  still be taken over by LDAP (`allowLocalTakeover`, login or sync); the SSO
  binding stays.
  Migration of older bindings happens on use: a LOCAL account with
  `externalId = oidc:…` and the Redis key `auth:sso:link:<userId>` (LDAP accounts)
  stay bound. The next SSO login moves the binding into `oidcSubject` (and clears
  the `oidc:` externalId or deletes the Redis key). An LDAP takeover of such a LOCAL
  account moves it as well and then writes its directory id.
- The callback never puts tokens into a URL: it issues a one-time code (60 s, Redis,
  single use, bound to the same cookie). The SPA posts it to `/auth/sso/exchange` and
  receives a normal CoreMail session (rotating refresh token) or an MFA challenge.
- Rate limit: start/callback/exchange 300 per 15 min per IP (`ssoRateLimit`; 10.14.0:
  raised from 60 for offices behind one NAT address); the provider list is exempt.
- Errors after the state was read keep the flow's target: a BCP sign-in always returns
  to `/bcp/login`. The webmail callback page shows every second factor of the account
  (passkey / security key, authenticator code, backup code) and German texts for
  expired codes (`SSO_INVALID`), rate limits and a switched-off webmail.
- Provider changes in the BCP (`sso.*`) are always audited, also with the audit log
  switched off.

### MFA

Default: the IdP is trusted as the second factor for OIDC accounts — they are not
asked for their CoreMail MFA code. **Linked accounts** (`allowLinking`, since the audit fix F13): a
LOCAL/LDAP account that has CoreMail TOTP or passkeys enrolled always gets the
CoreMail MFA challenge after the IdP, unless the ID token's `amr` names an MFA
method — linking an IdP identity never bypasses the account's own second factor. The session counts as *MFA verified* (relevant for
`requireMfaForAdmins`) only if the ID token's `amr` claim names an MFA method
(`mfa`, `otp`, `hwk`, `swk`, `sc`, `fpt`, `face`, …). With `requireMfa` on the
provider, users with CoreMail MFA enrolled get the normal MFA challenge
(`/auth/mfa/verify`) and the session is MFA verified afterwards.

Admins (v9.0): when `requireMfaForAdmins` is on, an account with an admin role
(anything but `USER`) is **not** MFA verified through `amr` — the claim is the
IdP's own statement. Such admins get the CoreMail MFA challenge when enrolled (even
if the provider has `requireMfa` off); without CoreMail MFA the session stays
unverified and the admin API answers `MFA_REQUIRED` (10.6: after the admin grace period,
docs/mfa-policy.md) / `MFA_NOT_VERIFIED`. 10.6: "`requireMfaForAdmins` on" means the admin MFA
rule of the policy model applies to the account (admin rule or the admin's own "Pflicht" exception). Set
`OIDC_TRUST_IDP_MFA_FOR_ADMINS=true` (default `false`) to trust `amr` for admins
again — only effective for providers with `requireMfa` off.

SSO-only admins (10.14.0): an account without a CoreMail password cannot enrol a CoreMail
factor (no password for the re-authentication, no passkeys). For such an account an
MFA-verified session satisfies the admin rule, also after the grace period — so with
`OIDC_TRUST_IDP_MFA_FOR_ADMINS=true`, `requireMfa` off and an IdP that reports MFA in
`amr`, SSO-only admins keep the admin API (BCP, CLI, MCP). Without that the session
stays unverified and the admin API answers `MFA_REQUIRED` once the grace period ends.
Accounts that can enrol a factor are unchanged. The BCP SSO page explains this next to
"CoreMail-MFA zusätzlich verlangen".

"MFA für alle Benutzer erzwingen" (10.5, docs/user-settings.md) uses the same trust: an SSO
session that is MFA verified by the rules above satisfies the enforcement; otherwise the account
needs CoreMail MFA. SSO-only accounts (no CoreMail password) cannot confirm a CoreMail enrolment,
so for them the IdP's MFA (`amr`) is the way to satisfy the rule — the webmail's enrolment page
says so.

SSO accounts have no CoreMail password; mail clients use app passwords. Creating
an app password (v9.0) needs re-authentication — SSO users confirm with a
CoreMail TOTP or backup code (`mfaCode`).

Passkeys (10.6, docs/passkeys.md): **OIDC-only accounts get no CoreMail passkeys** — they sign in
at their identity provider, which may offer its own passkeys (`amr` then carries the method).
The webmail's passkey panel shows a hint instead of the "add" button and the BCP mailbox dialog
offers no recovery link for them. A LOCAL / LDAP account linked to a provider (`allowLinking`)
may use passkeys like any LOCAL / LDAP account. Under `requireMfa` / admin MFA a passkey counts
as an enrolled CoreMail factor: the challenge after the IdP accepts it (WebAuthn method).

## Web login hardening (v9.0)

### Shared lockout

`POST /auth/login` and `/auth/mfa/verify` use the same Redis failure counters as
the mail protocols (`MAIL_AUTH_*` variables, see `packages/storage/src/mail-auth.ts`):
per account (default 10 failures / 15 min → 5 min lock, doubling per strike) and per
client IP (50 / 15 min; only loopback and `MAIL_AUTH_EXEMPT_CIDRS` are exempt). Wrong passwords and wrong MFA codes count alike;
only a completed login resets the account counter. A locked account or IP gets
`429 { code: 'ACCOUNT_LOCKED', retryAfter }` with `Retry-After` before any password
check — also for unknown accounts, and `mfaRequired` is never revealed while locked.
Failures on IMAP/SMTP/… and on the web count against the same budget.

**Trade-off: lockout DoS.** The account counter does not depend on who sends the
wrong passwords. Anyone who knows an address can lock that account with 10 wrong
tries, from any IP. The lock lasts 5 minutes and doubles with each further strike.
This affects the web login and all mail protocols, because they share the budget.
We accept this because it bounds password guessing per account, even from
distributed IPs. Mitigations:

- The per-IP counter (50 / 15 min) slows down a single attacker. They need many
  addresses to keep many accounts locked.
- MFA: with TOTP/WebAuthn a guessed password alone is useless, so a higher
  account threshold costs little security.
- The env knobs: `MAIL_AUTH_ACCOUNT_MAX_FAILURES` (10), `MAIL_AUTH_ACCOUNT_WINDOW_SEC`
  (900) and `MAIL_AUTH_ACCOUNT_LOCK_SEC` (300) set the account lock;
  `MAIL_AUTH_IP_*` the per-IP lock. `MAIL_AUTH_EXEMPT_CIDRS` exempts trusted
  networks (office NAT) from the per-IP counter only, not from the account
  counter. Behind a reverse proxy set `TRUST_PROXY`, otherwise all clients share
  the proxy's IP. Watch the logs for `ACCOUNT_LOCKED` bursts.

### Refresh-token cookie

Browser frontends send `X-CoreMail-Client: web` (the BCP also `X-CoreMail-App: bcp`).
For them every token-issuing answer (`/auth/login`, `/auth/mfa/verify`,
`/auth/refresh`) carries only `{ accessToken, expiresIn }`; the refresh token is set
as cookie `cm_rt` (BCP: `cm_rt_bcp`) — `HttpOnly; SameSite=Strict; Path=/auth`,
`Secure` when the request is HTTPS (TLS proxy, trusted `X-Forwarded-Proto`) or the
page origin is `https://`. The access token is kept in memory; after a reload the
frontends call `/auth/refresh` with the cookie.

`/auth/refresh` and `/auth/logout` use the cookie when the JSON body has no
`refreshToken`. Cookie use requires a same-origin `Origin` (or `Referer`) — the
request's `Host`, `req.hostname` (`X-Forwarded-Host` with `TRUST_PROXY`), the
configured public hostname or an entry of `COREMAIL_ALLOWED_ORIGINS`
(comma-separated origins like `https://mail.example.com` or host names) — else
`403 ORIGIN_MISMATCH`. Logout always deletes the cookie; a failed cookie refresh
deletes it too.

Compatibility: clients that send the refresh token in the body (admin CLI, API
scripts) keep the old contract. A browser that still has a pre-9.0 token in
localStorage sends it once in the body; the answer moves it into the cookie and the
frontend deletes the stored copy. The SSO exchange (`/auth/sso/exchange`) still
returns the refresh token in its body; the frontends hand it over the same way.

## LDAP / Active Directory

### Login (`authenticateLdap`)

Registered as the `ldap` step of the shared login service
(`registerAuthenticator(ldapAuthenticator())` in api-gateway and auth-service). Steps:

1. Empty password → refused (would be an unauthenticated simple bind).
2. The login domain must be an active CoreMail domain with an enabled `LdapConfig`.
3. Existing CoreMail account: must have authSource LDAP. A LOCAL account is only
   taken over with the explicit opt-in `allowLocalTakeover` (authSource → LDAP, local
   password removed, sessions revoked); OIDC accounts never. Inactive → refused.
4. Bind with the service account, search `userDN` with `userFilter` —
   placeholders `{{username}}` (local part), `{{email}}`, `{{domain}}`, escaped
   per RFC 4515 (not stripped). Exactly one entry is required. 10.12.1: when the
   sync has a `groupFilter`, the login search is `(&<userFilter><groupFilter>)` — a
   directory user outside the group cannot sign in and gets no mailbox.
5. The entry's mail attribute (`attributeMap.email`, default `mail`) must equal the
   login address.
6. Bind as the found DN with the password (separate connection). Only LDAP result
   code 49 (invalidCredentials) is a wrong password.
7. A stored directory id (`externalId = ldap:<objectGUID|entryUUID>`) must match.
8. First login creates the user (authSource LDAP) **and provisions the mailbox**.

Transport: `ssl` (ldaps) or `startTls`; certificate verification `tlsVerify`
(default on), optional PEM CA `tlsCaCert`. Plain LDAP is refused unless the host is
loopback or `LDAP_ALLOW_INSECURE=true`. 12.6: such a connection is no longer saved either
(400 `LDAP_TLS_REQUIRED`, same check and exceptions); one stored by an older version is
kept as it is and marked `transportRefused` in the admin API and in the BCP. A StartTLS
handshake that does not finish within 10 seconds ends as a failed connection.

Mail protocols: `verifyLdapMailPassword(email, password)` resolves to
`{ userId }` on success and `false` for a refusal; the service registers it with
`registerLdapMailVerifier()` (= `registerExternalPasswordVerifier('ldap', ldapMailPasswordVerifier)`
from `@coremail/storage`).

MFA (10.13): an LDAP account with CoreMail MFA enrolled uses app passwords on the
mail protocols, like a local MFA account. When it signs in with its directory password,
the directory is asked first; only a correct directory password gets the same result as
a local MFA account (`verifyMailCredentials` status `mfa_app_password_required`, shown by
each protocol exactly as for local accounts) and it still counts as a failed login. A
wrong password stays `invalid`; a directory outage stays a temporary failure.

Directory outage (10.12.1): a service bind, search or user bind that fails for any
other reason than invalid credentials (connection refused / reset, timeout, busy …)
is no verdict. `authenticateLdap` and the mail verifier throw an
`AuthenticatorUnavailableError` (`@coremail/storage/auth`); the mail protocols answer
a temporary failure (`verifyMailCredentials` status `error`: IMAP/POP3/SMTP temporary
error, EAS/JMAP/DAV/Autodiscover 503) and the web login answers `503 LOGIN_UNAVAILABLE`.
Neither counts a failed login, so an outage never locks accounts or client IPs.

Password reset (10.12.1): the password of an LDAP account lives in the directory.
The admin reset (`PUT /api/v1/admin/mailboxes/:id { password }`) is refused with
`400 external_directory` for LDAP and OIDC accounts (as the self-service reset); the
BCP shows no reset action for them.

Passkeys (10.6): LDAP accounts may register CoreMail passkeys (re-authentication with the
directory password). The passkey sign-in does not bind against the directory: it checks that the
CoreMail account is **active** — an account the sync deactivated (missing in / disabled in the
directory) cannot sign in with a passkey either. Passkey-only (`passwordLoginDisabled`) refuses
the directory password at the web login after it was verified; mail programs keep their app
passwords. docs/passkeys.md.

### Sync (`syncLdapUsers`)

BCP → LDAP-Verzeichnis → „…“ of the domain → "Jetzt abgleichen" (`POST /api/v1/admin/ldap/:domainId/sync`)
and a scheduler in the api-gateway (`syncEnabled`; it never runs while the sign-in, `enabled`, is off; interval `syncIntervalMinutes`,
default daily; Redis lock `ldap:sync:lock:<domainId>`, one run per domain).

- Searches `(&(objectClass=person)(<mail>=*)<groupFilter>)` (paged). Only entries
  with an address in the domain are used.
- Creates missing users (+ mailbox), updates display name / directory id, deactivates
  LDAP users that are missing in the result or disabled in AD
  (`userAccountControl` 0x2) — `active=false`, `deactivatedBySync=true`, sessions
  revoked. Nothing is deleted.
- Re-activates only accounts the sync itself deactivated. 10.12.1: an admin's change
  of `active` (BCP, EMS) clears `deactivatedBySync`, so the sync never re-activates an
  account an admin deactivated.
- LOCAL accounts with a directory address are reported as conflicts (unless
  `allowLocalTakeover`).
- If no directory entry matches an account (existing or creatable), nobody is
  deactivated. 10.12.1: an entry skipped because its mail is outside the domain still
  counts as seen for the account with its directory id, and a directory-id conflict
  counts as seen for its address — neither is a departure.
- Safety limit (10.12.1): deactivations are planned first. A run that would deactivate
  more than one account and more than 25 % of the domain's active LDAP accounts (`MAX_DEACTIVATION_SHARE`)
  deactivates **nobody**; creates, updates and re-activations still apply. The run is
  recorded as blocked (`lastSyncResult.blocked = { wouldDeactivate, activeLdapUsers }`,
  shown in the BCP) and the admins get one notice per blocked period (attack-protection
  notice recipients). After checking the directory an admin may run it once with
  `POST …/sync { "force": true }` — BCP "Trotzdem abgleichen" (shown only after a
  blocked run, with a confirmation); the forced run is audited (`ldap.sync.force`).
  Scheduled runs never force.
- The sync never deactivates the last active Organization Management account (skipped
  with a warning, `lastSyncResult.keptAdmins`).
- Every deactivation / re-activation is published to the grantees of the account's
  mailbox (delegates, folder permissions: `permission-change`); deactivations revoke the
  sessions with the reasons `ldap-sync-disabled` / `ldap-sync-removed`.
- The result is stored in `LdapConfig.lastSyncResult`.

### Connection test and changes of the server

`POST /api/v1/admin/ldap/:domainId/test { email?, config? }` connects with the configured
TLS settings, binds with the service account, runs the sync search (up to 25
entries) and optionally looks up one login address (DN, mail match, ambiguity).

The bind password is never returned by the admin API (`hasBindPassword` instead);
an empty `bindPassword` on update keeps the stored one.

12.6: with `config` (same fields and validation as `PUT`) the test uses these unsaved values,
also for a domain without a stored connection; nothing is saved. Without `config` it tests
the stored connection as before.

12.6: the stored bind password is only used for the server it was saved with. When the
address, the port, the encryption (LDAPS / StartTLS / none), `tlsVerify` or the CA differs
from the stored connection, save and test need `bindPassword` again (400
`BIND_PASSWORD_REQUIRED`), so nobody can direct the stored password to another server.

### Bind password at rest (10.13)

`LdapConfig.bindPassword` is stored encrypted (`enc:v1:<iv>:<tag>:<ciphertext>`,
AES-256-GCM) with the storage helper for secrets at rest — the same key as the
certificate private keys and TOTP secrets (`MFA_ENCRYPTION_KEY`, or derived from
`JWT_SECRET` + `PEPPER` without it). `@coremail/auth-ldap` `bind-password.ts`:
`encryptBindPassword()` on save (`PUT /api/v1/admin/ldap/:domainId`; an input that
starts with `enc:v1:` is refused with 400), `readBindPassword()` in `serviceBind()` —
only right before a service bind, never for a disabled LDAP configuration or a login
that is refused before the directory is asked (LOCAL account, unknown domain).

- A value saved before 10.13 (plain) keeps working and is encrypted once at api-gateway
  start (`migrateLdapBindPasswords()`: idempotent, compare-and-set, logs counts only).
  A value encrypted with the fallback key is re-encrypted once `MFA_ENCRYPTION_KEY` is set.
- If the key is lost or changed, the stored password cannot be decrypted: login,
  sync and the connection test fail closed (login of a directory account = temporary
  failure, no counted failed login; the test names the cause) until an admin enters the
  bind password again in the BCP. A LOCAL account (also with `allowLocalTakeover`)
  never gets the temporary failure: its failed logins are counted as usual.
- **Downgrade / key change:** after 10.13 the stored value is encrypted. Going back to
  10.12.x (which reads it as a plain password) or changing the key for secrets at rest
  (`MFA_ENCRYPTION_KEY`, or `JWT_SECRET` / `PEPPER` without it) makes the service bind fail — re-enter the bind password in
  the BCP (LDAP page of the domain) afterwards.
