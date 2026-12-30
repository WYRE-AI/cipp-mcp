# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **`cipp_create_user` can onboard a user in one call.** New optional inputs: `licenses` (with `usageLocation`), `managerId`, `copyGroupsFrom`, `groupIds`, `aliases`, `sharedMailboxes`, `sharedCalendars`, `sharePointSites` (with `sharePointSiteRole`), `mobilePhone`, `mustChangePassword` and `scheduledTime`. Shaped against `Invoke-AddUser.ps1`, `New-CippUser.ps1` and `New-CIPPUserTask.ps1` (CyberDrain/CIPP `dev`). `password` is now optional: CIPP generates one, and the user must change it at first sign-in. Calls that use only the earlier inputs send the same request body as before. The manager, the user to copy groups from and the SharePoint sites are looked up first, so a bad reference is refused before an account exists. The response keeps CIPP's own fields and adds `status`, `failures`, `skipped` and `message`: `partial` means the account exists but a later step failed (upstream answers HTTP 200), and `scheduled_unconfirmed` means CIPP accepted a scheduled create, which it does even when its scheduler rejected the task as a duplicate; the message says how to tell the two apart. An HTTP 5xx, a dropped connection or an unreadable response now warns that the account may already exist, because upstream copies groups and sets the manager outside any error handling. `password` with `scheduledTime` is refused, because CIPP stores it readable in the task. `allTenants` is refused. Tests in `tests/cipp.service.create-user.test.ts`.
- **`cipp_list_user_templates`.** Read-only list of the new-user templates saved in CIPP for a tenant, including those saved for all tenants (`Invoke-ListNewUserDefaults.ps1`). Needs `Identity.User.Read`. Tests in `tests/cipp.service.user-templates.test.ts`.
- **`cipp_list_message_trace` (WYREAI-2386).** Search message traces for one tenant or retrieve delivery events for a trace and recipient. This is a write-tier operation because upstream CIPP `ListMessageTrace` may automatically provision the Transport Data Platform service principal in tenants where it is missing. Both modes preserve source and fallback metadata and apply a local `limit` (default 100, maximum 1000). Responses report rows received from CIPP (`matched`), rows shown (`returned`) and whether results were `truncated`, with a warning when rows are omitted.
- **`cipp_list_group_members`, `cipp_add_group_member` and `cipp_remove_group_member` (WYREAI-1859).** List, add and remove group members for Microsoft 365 groups, security groups, distribution lists and mail-enabled security groups. Shaped against `Invoke-ListGroups.ps1` (`groupID` + `members=true`) and `Invoke-ExecGroupMembers.ps1` (`Add-CIPPGroupMember` / `Remove-CIPPGroupMember`, CyberDrain/CIPP `dev`, CIPP 10.9.0+), which classifies the group itself and sends distribution lists and mail-enabled security groups through Exchange Online and everything else through Graph; no group type is sent. The group is addressed by object id or by an exact display name, mail address or mail nickname (tiered in that order; an ambiguous name is refused with candidates). A group that does not exist is an error, because upstream answers HTTP 200 with Graph's error object and an empty member list. Add and remove accept up to 50 UPNs, mail addresses or object ids, report `completed` only when CIPP's own acknowledgment sentence is present (`partial` when some members failed or unexpected failure wording follows it; a reply without the acknowledgment is an error), turn upstream's HTTP 500 (every member failed) into an error carrying CIPP's reason and the HTTP status, say the outcome is unknown after a dropped connection or gateway error, refuse dynamic-membership groups before writing, and explain a 404 (CIPP older than 10.9.0) or 401/403 (needs `Identity.Group.ReadWrite`). `allTenants` is rejected. Listing reads at most 999 members, as upstream does not page, and warns at that size. Tests in `tests/cipp.service.group-members.test.ts`.
- **`cipp_get_shadow_ai` and `cipp_list_copilot_usage` (WYREAI-746).** Read-only tools for one tenant, shaped against `Invoke-ListShadowAI.ps1` and `Invoke-ListCopilotUsage.ps1` (CyberDrain/CIPP, `dev`). `cipp_get_shadow_ai` returns CIPP's Shadow AI overview (summary, counts by category and risk, top tools, AI software on managed devices, AI apps in Entra). It reads CIPP's cache, so it warns when a cached Intune or Entra dataset has no rows (never synced, or a sync that returned nothing, so no history is asserted), since empty lists then mean no data, and warns whenever consentedApps is non-empty that the best-effort sign-in counts default to 0 when the lookup is skipped or incomplete; per-device and per-user rows are dropped unless `detail=true`. `cipp_list_copilot_usage` returns Microsoft 365 Copilot `Adoption`, `Trend` or `UserDetail` reports for a Graph `period` (default `D28`), capped by `limit` (default 100, maximum 1000), and warns that an empty result is not zero usage. That includes the default `Adoption` report, which CIPP always answers with one row per product and null counts when Graph has no summary. CIPP retries `D28`/`D30` itself, so no period advice is given. `allTenants` is rejected by both; both need the `Tenant.AI.Read` role in CIPP. The sanction write and Copilot settings are not exposed. Tests in `tests/cipp.service.shadow-ai-copilot.test.ts`.

### Security
- **`cipp_create_user` now refuses role-assignable Entra groups by default.** Before creation or scheduling, it checks `groupIds`, memberships from `copyGroupsFrom` and SharePoint Owners and Members assignments to Entra groups. Role-assignable or unverifiable groups block the whole call, including sites that require a later email or URL lookup. Visitors and communication sites use SharePoint-only permissions. Verification errors preserve available HTTP statuses and omit copy source identifiers. The checks require `CIPP.Core.Read` on the CIPP API client. Only `allowRoleAssignableGroups: true` bypasses them.
- **`cipp_create_user` audits every validated `allowRoleAssignableGroups: true` at info level before sending `AddUser`.** The entry lists known group IDs, including SharePoint group GUIDs, and omits owner emails. If the copied membership lookup fails or is incomplete, the entry includes the known IDs and `copiedGroupsIncomplete: true`. Creation or scheduling still proceeds.
- **`cipp_create_user` logs argument keys only.** Lookup URLs omit query strings, and error logs omit upstream details that can expose personal data or generated passwords. Tool responses are unchanged.
- **HTTP MCP auth fails closed when `CONDUIT_S2S_SECRET` is missing (CWE-306).** An empty secret used to skip `X-Gateway-S2S` verification and serve `/mcp` with no service-to-service check. HTTP startup now logs an error and exits non-zero unless the secret is set to a non-placeholder value. Known placeholders (`changeme`, `your-s2s-secret`, `secret`, an unresolved `${...}` manifest value, and the other public example strings) are rejected even when `MCP_ALLOW_INSECURE_DEV=1`. That flag is the only local bypass: it logs a warning, does not enforce `X-Gateway-S2S`, and listens on `127.0.0.1` only, ignoring a wider `MCP_HTTP_HOST`. A configured secret still honors `MCP_HTTP_HOST`; when the variable is unset the bind defaults to `127.0.0.1`. The container image keeps `MCP_HTTP_HOST=0.0.0.0` and now defaults to `AUTH_MODE=gateway`. In gateway mode, `/mcp` requests missing `x-base-url` plus either `x-api-key` or the OAuth header triple are HTTP 401 and do not fall back to `CIPP_*` in the environment. Compose requires `CONDUIT_S2S_SECRET` and the gateway service no longer receives static CIPP credentials or `env_file`. `/health` stays unauthenticated. The secret is never written to logs.

### Fixed
- **The HTTP transport no longer exits on a malformed request (WYREAI-741).** The request
  target was parsed against the client-supplied `Host` header, and a value that does not parse
  (or a target such as `//`) threw inside the request listener before authentication. The
  target is now parsed against a fixed base, so `Host` is no longer consulted, and a target
  that still cannot be parsed gets a `400` JSON response while the server keeps running.

- **`cipp_edit_user` no longer fails right after `cipp_create_user` (WYREAI-530).** `resolveUserIdentity`'s single `ListUsers` lookup raced Graph/CIPP replication of the new account and threw "Could not resolve user ... to a current UPN". An empty/non-matching result, an HTTP 404, or a 5xx whose body is Graph's not-found is now retried (4 attempts total, waiting 1s/3s/6s, ~10s). Classification keys off the structured `CippHttpError.status` (a new `McpError` subclass thrown by `request()` with the same message as before, also carrying `responseBody` for classification only): 404, or 5xx whose body carries `Request_ResourceNotFound` (JSON code, or case-insensitive text) or Graph's "Resource '<id>' does not exist or one of its queried reference-property objects are not present" sentence; a bare "does not exist" (e.g. a missing license) is not retried. Every other 4xx, other 5xx, and non-HTTP errors are never retried, whatever the body or message says. After the last attempt the `InvalidParams` error says "Tried N times", states that a just-created account can take longer to appear in Microsoft Graph, and appends `Last upstream status: HTTP <status>.` when the last attempt failed with an HTTP error (status only, never the body). The same helper backs the other user-resolving tools, which share the retry. Delays are injectable (`userLookupRetryDelaysMs`, `sleep`) for tests.
- **`cipp_reset_password` no longer offers a `newPassword` input.** Upstream `ExecResetPass` (`Set-CIPPResetPassword`) always generates the password with `New-passwordString` and ignores any supplied one, so the parameter was silently dropped while implying a caller-chosen password. The input and the field in the request body are removed; the description now says CIPP generates the password and returns it in the response (or a PWPush link when PWPush is enabled in CIPP), so the response is a secret, and "reversible" means resetting again.
- **OAuth tokens are requested for `api://<clientId>/.default`.** The previous default, `<clientId>/.default`, made Entra set `aud` to the bare client id. CIPP App Service authentication that only allows `api://<clientId>` then rejected every call with HTTP 401 and an empty body. An explicit `CIPP_TOKEN_SCOPE` (or `x-token-scope`) still wins. When no explicit scope is set, a CIPP 401 is retried once with the other automatic audience (the legacy bare-GUID scope, or `api://` when that legacy scope was the one pinned) and the audience that succeeds is reused for that client. A later 401 drops the pin and tries the other audience once, so a CIPP that changes which audience it allows is not stuck until restart. The retry is skipped for any other status, never happens more than once per request, and can be turned off with `CIPP_TOKEN_SCOPE_FALLBACK=false` (`TOKEN_SCOPE_FALLBACK`, or the `x-token-scope-fallback` header). `listTenants` now calls `ListTenants` with GET and sends `AllTenantSelector` as a query parameter, which is what `Invoke-ListTenants` reads.

### Added
- **`cipp_list_trusted_blocked_senders` — a mailbox's safe-sender and blocked-sender lists** (Aaron directive 2026-10-02). Wraps CIPP's `ListUserTrustedBlockedSenders`, which calls `Get-MailboxJunkEmailConfiguration -Identity <upn>`, and returns each configured trusted/blocked sender or domain as its own row (`UserPrincipalName`, `Type`, `TypeProperty`, `Value`). An empty list means the mailbox has none configured — normal, not an error. Read-only (`Exchange.Mailbox.Read` upstream); no write/remove tool was added, since the request was only to view the lists.
  - Shaped against `Invoke-ListUserTrustedBlockedSenders.ps1` (CyberDrain/CIPP, `dev` branch): the endpoint takes `UserId` and `userPrincipalName` as separate query params, but only `UserId` drives which mailbox is read (it is both the EXO request anchor and the `Get-MailboxJunkEmailConfiguration -Identity` value) — `userPrincipalName` is purely a label echoed into each returned row. Confirmed against the companion write entrypoint (`Remove-CIPPTrustedBlockedSender.ps1`, which anchors and identifies by `UserPrincipalName` alone) that a UPN is a valid identity for this call, so both params are sent as the same UPN rather than requiring a separate Entra object-id resolution step.
  - 4 new tests in `tests/cipp.service.trusted-blocked-senders.test.ts`.
- **`cipp_list_user_signin_logs` — per-user Entra ID sign-in logs.** Wraps CIPP's `ListUserSigninLogs` and flattens each Graph `signIn` into a row a technician can read: time, app and resource, IP, location, `success`/`failure` with `errorCode` and `failureReason`, client app, Conditional Access status and the policies that actually evaluated (not-applied noise dropped), authentication requirement (whether MFA was required), an `authentication` block with the methods and steps Graph recorded (first factor included, so its presence does not imply MFA), device, and risk only when flagged. A summary counts successes and failures, distinct IPs and countries, and gives the newest/oldest timestamps.
  - Shaped against `Invoke-ListUserSigninLogs.ps1`: it reads only `tenantFilter`, `UserID` and `top` (default 50), and interpolates `UserID` unescaped into Graph's `$filter=(userId eq '<UserID>')`. Graph's `userId` is the Entra object id, so a UPN would match nothing and come back as an empty *successful* page — indistinguishable from "never signs in". The tool therefore always resolves the user through `ListUsers` first (UPN to id, or id checked to exist) and sends only the resolved GUID; an unresolvable user is an error.
  - `top` is validated to 1–1000 (one Graph page; upstream sets `-noPagination`). A page that fills `top` carries a warning that older sign-ins may exist; an empty page carries one explaining the 30-day retention and that only interactive sign-ins are returned.
  - `allTenants` is rejected client-side — upstream has no all-tenants branch — and the error points at CIPP's tenant-wide Sign-Ins report (`ListSignIns`).
  - Failures: upstream answers HTTP 500 with `["Failed to retrieve Sign In report for user <id> : Error: <reason>"]`, which is surfaced verbatim; a non-premium tenant's refusal is translated into the Entra ID P1/P2 requirement. A string arriving in a 200 body is treated as failure text rather than as "no sign-ins", and the `[null]` that PowerShell's `@($null)` produces for an empty Graph page is read as empty.
  - 21 new tests in `tests/cipp.service.signin-logs.test.ts`.

### Fixed
- **`cipp_create_user` now splits `userPrincipalName` into CIPP's `username` + `Domain` fields.** CIPP's `Invoke-AddUser` BUILDS the account's UPN by concatenation — `New-CippUser.ps1`: `$UserPrincipalName = "$($UserObj.username)@$($UserObj.Domain ? $UserObj.Domain : $UserObj.PrimDomain.value)"` — and never reads a `userPrincipalName` field, the same contract `editUser` already handles via `resolveUserIdentity`. `createUser` forwarded the full UPN untouched, so both halves were absent and the UPN upstream became `@`, failing every call with HTTP 500 `"The domain portion of the userPrincipalName property is invalid. You must use one of the verified domain names in your organization."` That message points at the tenant's verified domains, so it misdirects debugging to Entra domains, DNS and GDAP when the fault is the request body. The split uses `lastIndexOf('@')` (matching `resolveUserIdentity`) and now rejects a UPN with a missing local part or domain as `InvalidParams` instead of sending a malformed value upstream. Callers keep the single natural `userPrincipalName` argument — no schema change.

### Security
- **Enforce conduit gateway service-to-service verification on every `/mcp` request** (gateway#377 parity). The gateway signs an `X-Gateway-S2S` header on each proxied request; this container now verifies it, closing a confused-deputy gap where a compromised sibling sidecar in the shared ACA environment could otherwise impersonate the gateway to this container. Verification (`src/s2s-verify.ts`, `verifyS2sHeader`) is a near-verbatim port of conduit's own `verifyS2sHeader` (`src/proxy/s2s.ts`) and is checked in `startHttpTransport()` at the very top of the `/mcp` handler — before the POST-method check and before any OAuth-triple/static-key credential extraction. `CONDUIT_S2S_SECRET` is required to start HTTP (see the security note above). A configured secret rejects any `/mcp` request without a valid, freshly-signed `X-Gateway-S2S` header with `401`. `/health` is unauthenticated as before.

### Added
- **Mailbox and online-archive size reporting** ([#91](https://github.com/WYRE-AI/cipp-mcp/issues/91), community request). Two new tools answer the storage questions the server previously could not: who is near quota, which mailboxes need archiving, and how much Exchange storage a tenant actually consumes.
  - **`cipp_list_mailbox_usage`** reports every mailbox in a tenant — primary size, item count, quota and percent-of-quota, plus the same figures for the online archive — sorted largest first (`mailboxSize`, `archiveSize`, `totalSize` or `percentOfQuota`), with an optional `minSizeGB` floor. Tenant-wide totals are computed across every mailbox before `limit` is applied, so the summary stays true even when only the top rows come back; the default limit of 50 keeps a large tenant from blowing the client's tool-result limit, the failure [#73](https://github.com/wyre-technology/cipp-mcp/issues/73) hit on `cipp_list_users`.
  - **`cipp_get_mailbox_usage`** reports the same figures for one mailbox, read live.
  - Sizes are normalised to raw bytes with a human-readable rendering beside them. CIPP reports sizes in three different vocabularies — int64 byte counts from the reporting database, gigabyte floats from `ListUserMailboxDetails`, and Exchange display strings such as `"1.234 GB (1,325,400,000 bytes)"` inside the raw `Get-Mailbox` object — and all three now land on the same number rather than being handed to the caller to parse.
  - **Tenant-wide sizes require CIPP's reporting database to have been synced.** `Invoke-ListMailboxes`' live Exchange query selects no size fields whatsoever, so the cache (`UseReportDB=true`) is the only tenant-wide source. An unsynced cache surfaces upstream as an HTTP 500 whose body is a bare sentence; the tool now translates that into a named remedy instead of an opaque server error.
  - **A tenant that conceals report names is reported as a warning, not as an empty tenant.** With *Reports: conceal user, group, and site names* enabled in Microsoft 365, Graph's usage report returns 32-character hashes in place of UPNs, so `Set-CIPPDBCacheMailboxes`' join against the mailbox list matches nothing and every mailbox keeps its cached `0`. Left alone this reads as a tenant using no storage at all. Both signatures — an all-zero result set, and hash-shaped UPNs — are detected and returned alongside the totals, pointing at `cipp_get_mailbox_usage`, which reads the Exchange admin API directly and is immune.
  - Quotas on the per-user path are recovered exactly from the raw `Get-Mailbox` string rather than from the top-level field, which upstream returns with its unit stripped (`[float]($Quota -split ' ')[0]`) — a quota Exchange prints in TB would otherwise read as a handful of GB.
  - An archive that does not exist reports `enabled: false` with no size at all, rather than a measured `0` that would read as "archive present but empty".
  - `cipp_get_mailbox_usage` rejects `allTenants` rather than accepting it. `Invoke-ListUserMailboxDetails` has no all-tenants branch, so the call would first fan a `ListUsers` lookup across every managed tenant and then ask for one mailbox against a `tenantFilter` upstream cannot resolve — slow, and wrong in a way that reads like a CIPP fault. `cipp_list_mailbox_usage` does support `AllTenants`, and the error says so.
  - 64 new tests across `tests/bytes.test.ts` and `tests/cipp.service.mailbox-usage.test.ts`. Endpoint names, query-parameter casing, response field names and units were each verified against the current `CIPP-API` source; note that `ListMailboxStatistics`, the name this feature is most often assumed to use, does not exist in CIPP.
- **Scheduled out-of-office on `cipp_set_out_of_office`** (follow-up from [#75](https://github.com/wyre-technology/cipp-mcp/issues/75)). CIPP supports a `Scheduled` auto-reply state with a start/end window and calendar handling, which the tool's boolean `enabled` could not express — genuinely useful during offboarding. New optional parameters: `startTime`, `endTime` (ISO 8601 or Unix epoch seconds; converted to epoch, which is the form `Invoke-ExecSetOoO` parses unambiguously), `timezone`, `createOOFEvent`, `oofEventSubject`, `autoDeclineFutureRequestsWhenOOF`, `declineEventsForScheduledOOF` and `declineMeetingMessage`. Omitting the window lets CIPP default it to now through seven days later.
  - **`enabled` (boolean) is replaced by `state` (`Enabled` | `Disabled` | `Scheduled`).** A call that omits `state` — including one still sending the old `enabled` — is rejected rather than defaulted, because defaulting would silently disable the auto-reply for a caller asking to turn it on. `enabled` never functioned in any released build (see the `#75` fix below), so no working behaviour is lost.
  - Scheduled-only parameters supplied alongside `Enabled` or `Disabled` are rejected instead of silently dropped; upstream reads them only inside its `Scheduled` branch. `timezone` is exempt — CIPP applies it to every state.
- **CIPP version compatibility section in the README**, covering the three behaviours that differ across CIPP builds: offboarding reports *queued* rather than *completed*, several endpoints report failure under HTTP 200, and `DisableOneDriveSharing` / `timezone` are silently ignored by older builds.

### Fixed
- **`cipp_offboard_user` sent a payload matching nothing in `ExecOffboardUser` — no offboarding action had ever run** ([#72](https://github.com/wyre-technology/cipp-mcp/issues/72)). `Invoke-ExecOffboardUser` reads `$Request.Body.user.value` and hands every other body property to `Invoke-CIPPOffboardingJob` as its options object. The service sent a scalar `ID` plus four invented option names (`revokePermissions`, `disableUser`, `resetPassword`, `transferMailbox`) that match nothing upstream. Because the endpoint returns 200 the instant a task is queued, a technician could offboard a departing employee, see success, and leave the account holding every license, session, and permission.
  - The body now carries `user: [{ value: <UPN> }]` — the `{ value }` shape is required by older CIPP builds and accepted by newer ones — and resolves an object id to the account's current UPN first, since the offboarding tasks anchor Exchange and MFA operations on the UPN.
  - `cipp_offboard_user` now exposes CIPP's real action names (`DisableSignIn`, `RevokeSessions`, `ResetPass`, `RemoveLicenses`, `RemoveGroups`, `RemoveMFADevices`, `RemoveMobile`, `RemoveRules`, `RemoveTeamsPhoneDID`, `removeCalendarInvites`, `removePermissions`, `removeCalendarPermissions`, `ConvertToShared`, `HideFromGAL`, `disableForwarding`, `DisableOneDriveSharing`, `ClearImmutableId`, `DeleteUser`, plus `forward`/`KeepCopy`, `OOO`, and the `AccessAutomap` / `AccessNoAutomap` / `OnedriveAccess` collections). **Breaking:** the four previous option names are gone; they never had any effect.
  - A call selecting no actions is now rejected client-side rather than queueing a job that reports success and does nothing.
  - The result reports `status: "queued"`, never `offboarded`, and says so in the message — CIPP reports success on task *creation*, not completion.
  - Version note: `DisableOneDriveSharing` requires a recent CIPP build; older ones ignore it. CIPP builds predating `Test-CIPPOffboardingRequest` do not validate this payload at all, which is why the old shape failed silently rather than with a 400.
- **`cipp_list_users` silently ignored `searchField` / `searchValue` and returned the entire tenant** ([#73](https://github.com/wyre-technology/cipp-mcp/issues/73)). `Invoke-ListUsers` reads only `tenantFilter`, `UserID` and `graphFilter` from the query string. The search parameters were passed through and dropped, so "find the user matching X" silently became "here is everyone" — a correctness hazard for any caller acting on the result, and large enough on real tenants to blow the client's tool-result limit. Search is now translated into a Graph `$filter`: exact match for `userPrincipalName` and `mail`, prefix match for `displayName` (the schema description now matches the behaviour). Supplying one search parameter without the other is rejected instead of quietly dumping the tenant.
- **`cipp_set_email_forwarding` never sent `forwardOption`; the tool had never worked in any mode** ([#74](https://github.com/wyre-technology/cipp-mcp/issues/74)). `Invoke-ExecEmailForward` switches on `forwardOption` and assigns `$StatusCode` only inside a matching branch. With none sent no branch matched, `$StatusCode` stayed `$null`, and the PowerShell worker crashed constructing the response — surfacing as an opaque HTTP 500 with a worker stack trace rather than an API error. This affected setting a forward as well as disabling one. The service now sends `userID` (not `UserPrincipalName`), `KeepCopy` as the string upstream compares against, and an explicit `forwardOption` derived from the target address: `disabled` when `forwardTo` is omitted, `internalAddress` + `ForwardInternal: { value }` when the address sits on one of the tenant's own domains, and `ExternalAddress` + `ForwardExternal` otherwise. Costs one `ListDomains` GET on the set path only; disabling skips it.
- **`cipp_set_out_of_office` sent `UserPrincipalName` / `enabled` instead of `userId` / `AutoReplyState`** ([#75](https://github.com/wyre-technology/cipp-mcp/issues/75)). `Invoke-ExecSetOoO` reads `userId` and `AutoReplyState`; both of the old keys resolved to `$null`, so `Set-CIPPOutOfOffice` ran with no mailbox and no state and failed with a blank username in the error — easily misread as a tenant-side problem rather than a client bug. The service now sends `userId` and `AutoReplyState: "Enabled" | "Disabled"`, and only includes `InternalMessage` / `ExternalMessage` when non-empty so the state can be flipped without wiping the existing text. (`Scheduled` state with `StartTime` / `EndTime` remains a follow-up — the tool's boolean `enabled` cannot express it.)
- **`cipp_add_scheduled_item`: blank task name, ISO timestamps threw, and CIPP error strings were returned as success** ([#76](https://github.com/wyre-technology/cipp-mcp/issues/76)). Three defects in one method:
  - `Add-CIPPScheduledTask` stores `$task.Name`; the service sent `taskName`, so tasks were created with an empty name — breaking duplicate detection and leaving them effectively unfindable in the scheduler UI. Now sent as `Name`.
  - CIPP casts `[int64]$task.ScheduledTime`. An ISO 8601 string — which the tool schema documented — failed that cast and, because `Invoke-AddScheduledItem` has no try/catch, surfaced as an unhandled HTTP 500. `scheduledTime` still accepts ISO 8601 (or epoch seconds) and is now converted to Unix epoch seconds before it is sent.
  - `Add-CIPPScheduledTask` *returns* error strings rather than throwing for unknown, unauthorised, blocked and duplicate commands, and the entrypoint serves them with a hardcoded HTTP 200. These now surface as `status: "failed"` with the error text, mirroring the `editUser` treatment from [#67](https://github.com/wyre-technology/cipp-mcp/issues/67).
  - Also fixed: `Command` is now sent as `{ value }` (older CIPP stores `[string]$task.Command.value` with no bare-string fallback, so a bare string was stored as an empty command), and a new optional `parameters` object is passed through as `Parameters` — without it, every scheduled command ran with no arguments.
- **`cipp_edit_user` sent a payload shape upstream never reads — UPN handling and licenses were broken** ([#67](https://github.com/wyre-technology/cipp-mcp/issues/67)). CIPP's `Invoke-EditUser` rebuilds the account's `userPrincipalName` on every call from the body's `username` + `Domain` fields (it never reads a `userPrincipalName` field), and reads licenses as `[{ value: skuId }]` objects plus a `removeLicenses` boolean. Our service sent neither shape: any edit risked an HTTP 500 ("The domain portion of the userPrincipalName property is invalid") or, worse, a silent account rename, and license changes were impossible.
  - `editUser` now resolves the target's current identity first (one narrow `ListUsers` lookup by `UserID` or `graphFilter`) and always sends `username` + `Domain` from the resolved UPN; it refuses to edit when the user cannot be resolved rather than risking a rename.
  - New `licenses` (reconciled SKU list, sent as `[{ value }]`) and `removeLicenses` parameters on `cipp_edit_user`; the mutually exclusive combination is rejected.
  - `EditUser` returns HTTP 200 even when the underlying operations fail (upstream reports failures as strings in `Results`); the service now parses `Results` and reports `status: "failed"` with the failure strings instead of implying success.
  - 11 new tests in `tests/cipp.service.edit-user.test.ts`. Fix approach and tests adapted from PR [#66](https://github.com/wyre-technology/cipp-mcp/pull/66) by @pdlaskbis (self-closed before review) — verified independently against upstream `Invoke-EditUser.ps1`.

### Added
- `cipp_list_enterprise_apps` tool — list enterprise applications
  (service principals) in a tenant via the CIPP `ListGraphRequest`
  passthrough against the `/servicePrincipals` Graph endpoint. Returns
  `appId`, `displayName`, `publisherName`, `appOwnerOrganizationId`,
  `signInAudience`, `tags`, and `createdDateTime`. Default filter
  excludes Microsoft-built-in apps (owner-org `f8cdef31-…`); pass
  `includeBuiltIn=true` to include them. Supports `tenantFilter='allTenants'`
  for cross-tenant fan-out — CIPP returns per-tenant errors (e.g. 403 from
  a tenant without GDAP delegated admin) as inline error rows rather than
  failing the whole call. This is the data foundation for the per-tenant
  SaaS-catalog audit (rank customer apps by tenant-frequency).
- OAuth 2.0 client-credentials auth against Entra ID. CIPP's "API Clients"
  integration page issues a client ID + secret — the server now exchanges
  those for a short-lived access token per request and caches it until expiry.
  Configure via `CIPP_TENANT_ID`, `CIPP_CLIENT_ID`, `CIPP_CLIENT_SECRET`
  (optional: `CIPP_TOKEN_SCOPE`, `CIPP_TOKEN_URL`).
- Gateway-mode headers for OAuth: `x-tenant-id`, `x-client-id`,
  `x-client-secret`, `x-token-scope`, `x-token-url`.
- Standards Template tooling: `cipp_list_standard_templates`,
  `cipp_create_standard_template`, and `cipp_delete_standard_template`
  manage CIPP Standards Templates; `cipp_get_tenant_drift` and
  `cipp_get_tenant_alignment` report per-tenant standards drift and
  alignment. This lets a standards baseline be managed as code.

### Fixed
- Unresolved MCPB/DXT config placeholders in credentials no longer break auth.
  Desktop bundles map env vars to `${user_config.X}` in `manifest.json`; when an
  optional field (e.g. the API key) is left blank the host injects the literal
  string `${user_config.cipp_api_key}` rather than an empty value. Because that
  literal is truthy, it silently overrode the OAuth client-credentials path and
  was sent as `Authorization: Bearer ${user_config.cipp_api_key}`, 401'ing every
  request. Credentials are now sanitised at ingress (`cleanCredential` /
  `sanitizeCredentials` in `src/utils/config.ts`) so empty, whitespace-only, and
  `${...}` placeholder values are treated as absent across all sources (env vars,
  gateway env promotion, and HTTP headers). Mirrors itglue-mcp #73.
- Documentation pointed `CIPP_BASE_URL` at the Static Web App / custom-domain
  UI URL (`https://cipp.yourdomain.com`). The SWA's built-in auth redirects
  bearer-token requests to its interactive login page, so every API call
  fails. All examples (README, `.env.example`, `smithery.yaml`,
  `manifest.json`, `docker-compose.yml`) now use the CIPP-API Azure Function
  App URL (`https://<function-app-name>.azurewebsites.net`) and the README
  explains the distinction.
- `cipp_list_domain_health` returned no data — it called CIPP's
  `ListDomainHealth` function with only `tenantFilter`. That function is a
  per-domain DNS helper requiring `Action` + `Domain` query parameters and
  ignores `tenantFilter`; called without them it returns HTTP 200 with an
  empty body, which crashed the client with "Unexpected end of JSON input".
  The tool now enumerates the tenant's domains via `ListDomains`, then runs
  the SPF / DMARC / DKIM checks per domain.
- The HTTP client no longer throws a JSON-parse error on an empty `2xx`
  response body; such responses are treated as "no content".
- `cipp_list_domain_health` could time out at the MCP gateway on tenants
  with several domains: each SPF / DMARC / DKIM check resolves DNS
  server-side at CIPP and the fan-out of slow lookups exceeded the
  gateway's tool-call deadline. Each per-domain DNS check now carries a
  15s abort timeout; a stuck lookup is reported as an `{ error }`
  placeholder for that record instead of hanging the whole tenant.

### Changed
- `cipp_list_domain_health` now skips the tenant's `.onmicrosoft.com`
  routing domain. That domain carries no real customer mail DNS, so its
  SPF / DMARC / DKIM checks only ever hung or failed with no actionable
  result.
- `CIPP_API_KEY` remains supported as a static Bearer token for backwards
  compatibility. When both static and OAuth credentials are provided, the
  static `apiKey` wins.
- Gateway-mode `/mcp` now accepts either `x-api-key` OR the OAuth header
  triple `(x-tenant-id + x-client-id + x-client-secret)`.
- Release images are now signed with cosign keyless signing (Sigstore, GitHub OIDC), by digest. The release workflow pin moves to `WYRE-AI/reusable-workflows@4c8ca03`, and the caller grants `actions: read` where it was missing. See "Verifying the image" in the README.
## [0.2.0] - 2026-04-21

### Added
- Dockerfile (multi-stage node:22-alpine) for GHCR container image publishing
- docker-compose.yml with production and dev (profile-gated) services
- .dockerignore to keep image lean
- .releaserc.json for semantic-release automated versioning and GitHub releases
- GitHub Actions release workflow: test matrix (Node 18/20/22), semantic-release,
  Docker build+push to GHCR, Trivy security scan, Azure Container Apps deployment
- GitHub Actions add-to-project workflow for project board automation
- smithery.yaml for Smithery marketplace stdio configuration

## [0.1.0] - 2026-04-12

### Added
- Initial MCP server scaffold for CIPP (CyberDrain Improved Partner Portal)
- 37 tools across 11 categories: tenants, users, groups, mailboxes, security, standards, licenses, alerts, GDAP, scheduler, and core
- Bearer token authentication via CIPP_BASE_URL and CIPP_API_KEY environment variables
- Stdio and HTTP (Streamable HTTP) transport support
- MCP Gateway compatible (per-request credential injection via headers)
- Tenant management: list tenants, get tenant details
- User management: list, create, edit, disable, reset password, reset MFA, revoke sessions, offboard, BEC check
- Group management: list groups, create group
- Mailbox tools: list mailboxes, permissions, set out-of-office, set forwarding
- Security tools: list conditional access policies, named locations
- Standards tools: list standards, run compliance check, BPA results, domain health
- License tools: per-tenant and CSP-wide license reporting
- Alert tools: audit logs, alert queue
- GDAP tools: list roles and invites
- Scheduler tools: list and create scheduled tasks
- Core tools: ping, version, logs
