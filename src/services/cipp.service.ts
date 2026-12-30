// CIPP API Service
// Wraps all HTTP calls to the CIPP Azure Function App.
// All endpoints live at {baseUrl}/api/{FunctionName} and are authenticated
// with a Bearer token supplied in the Authorization header.

import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { Logger } from '../utils/logger.js';
import { TokenProvider } from './token.service.js';
import {
  toBytes,
  formatBytes,
  percentOfQuota,
  fromGigabytes,
  toFiniteNumber,
  GIB,
} from '../utils/bytes.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Supported HTTP methods for the internal request helper. */
type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** Shape of the config slice consumed by {@link CippService}. */
interface CippServiceConfig {
  cipp: {
    baseUrl?: string;
    apiKey?: string;
    tenantId?: string;
    clientId?: string;
    clientSecret?: string;
    tokenScope?: string;
    tokenUrl?: string;
    /**
     * When `false`, a CIPP HTTP 401 is not retried with the legacy bare-GUID
     * scope. Omitted means the fallback is enabled.
     */
    tokenScopeFallback?: boolean;
  };
}

/** Aggregated DNS health for a single domain (SPF / DMARC / DKIM). */
export interface DomainHealthCheck {
  domain: string;
  spf: unknown;
  dmarc: unknown;
  dkim: unknown;
}

/**
 * Per-check timeout (ms) for `ListDomainHealth` DNS lookups. Each check
 * resolves DNS server-side at CIPP and can be slow; bounding each one keeps
 * a single stuck lookup from hanging the whole tenant response past the
 * MCP gateway's tool-call deadline.
 */
const DOMAIN_HEALTH_CHECK_TIMEOUT_MS = 15_000;

/**
 * CIPP's failure vocabulary as it appears inside a `Results` payload.
 *
 * Several CIPP entrypoints (`Invoke-EditUser`, `Invoke-AddScheduledItem`,
 * `Invoke-ExecOffboardUser`) hardcode HTTP 200 and report failures as plain
 * strings in `Results`, so a `response.ok` check alone reports success on
 * failure.
 */
const CIPP_FAILURE_RE =
  /fail|error|could not|unable|not permitted|already exists|does not exist/i;

/**
 * Normalise a CIPP `Results` payload — a string, an array, or absent — into
 * strings, and flag the entries that report a failure. Parse, never assume.
 */
function interpretResults(raw: unknown): { results: string[]; failures: string[] } {
  let entries: unknown[];
  if (raw === undefined || raw === null) {
    entries = [];
  } else if (Array.isArray(raw)) {
    entries = raw;
  } else {
    // AddScheduledItem returns a bare string where EditUser returns an array.
    entries = [raw];
  }

  const results = entries.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)));
  return { results, failures: results.filter((r) => CIPP_FAILURE_RE.test(r)) };
}

/**
 * Offboarding actions `Invoke-CIPPOffboardingJob` reads as booleans, in CIPP's
 * own spelling. PowerShell property access is case-insensitive, but keeping
 * upstream's casing keeps this list auditable against the `$Options.<name>`
 * conditions it mirrors.
 *
 * `DisableOneDriveSharing` exists only on newer CIPP builds; older ones ignore
 * it rather than failing.
 */
const OFFBOARD_BOOLEAN_ACTIONS = [
  'ConvertToShared',
  'HideFromGAL',
  'removeCalendarInvites',
  'removePermissions',
  'removeCalendarPermissions',
  'RemoveRules',
  'RemoveMobile',
  'RemoveGroups',
  'RemoveLicenses',
  'RevokeSessions',
  'DisableSignIn',
  'ClearImmutableId',
  'ResetPass',
  'RemoveMFADevices',
  'RemoveTeamsPhoneDID',
  'DeleteUser',
  'DisableOneDriveSharing',
  'disableForwarding',
] as const;

/** Offboarding actions read as arrays of UPNs granted access to the mailbox / OneDrive. */
const OFFBOARD_COLLECTION_ACTIONS = ['AccessNoAutomap', 'AccessAutomap', 'OnedriveAccess'] as const;

/**
 * Convert an ISO 8601 datetime (or an already-epoch value) to Unix seconds.
 *
 * Both callers need this. `Add-CIPPScheduledTask` casts with
 * `[int64]$task.ScheduledTime` — an ISO string fails that cast and, because
 * `Invoke-AddScheduledItem` has no try/catch, surfaces as an unhandled HTTP
 * 500. `Invoke-ExecSetOoO` takes either, converting only when the value
 * matches `^\d+$`, so epoch is the unambiguous form to send.
 *
 * @param value - ISO 8601 datetime or Unix epoch seconds.
 * @param field - Parameter name, used only to make the error actionable.
 */
function toUnixSeconds(value: string, field: string): number {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `${field} must be an ISO 8601 datetime (e.g. "2026-06-01T09:00:00Z") or Unix epoch seconds; got "${value}".`
    );
  }
  return Math.floor(ms / 1000);
}

/** ISO 8601 date and time with an explicit `Z` or numeric offset. */
const ISO_WITH_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/** 2200-01-01. An "epoch seconds" value beyond this is really milliseconds. */
const MAX_SCHEDULE_EPOCH = 7_258_118_400;

/**
 * Parse the start time of a scheduled onboarding or offboarding.
 *
 * Stricter than {@link toUnixSeconds}, because CIPP runs an overdue task
 * straight away: a time in the past means "now", and one without a timezone
 * would be read in this server's timezone rather than the caller's.
 *
 * @param value - ISO 8601 datetime with a timezone, or Unix epoch seconds.
 * @returns Unix epoch seconds.
 */
export function parseFutureTime(value: string): number {
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed) && !ISO_WITH_OFFSET_RE.test(trimmed)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `scheduledTime must be an ISO 8601 datetime with a timezone (e.g. "2026-06-01T09:00:00Z" or ` +
        `"2026-06-01T09:00:00-05:00") or Unix epoch seconds; got "${value}".`
    );
  }
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})T/.exec(trimmed) ?? [];
  // Date.parse rolls 31 February over into March instead of refusing it.
  if (day !== undefined && Number(day) > new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()) {
    throw new McpError(ErrorCode.InvalidParams, `scheduledTime "${value}" is a date that does not exist.`);
  }
  const epoch = toUnixSeconds(trimmed, 'scheduledTime');
  if (epoch > MAX_SCHEDULE_EPOCH) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `scheduledTime "${value}" is too far ahead. An epoch value must be in seconds, not milliseconds.`
    );
  }
  if (epoch <= Date.now() / 1000) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `scheduledTime "${value}" is in the past; CIPP would run it immediately. Omit it to run now.`
    );
  }
  return epoch;
}

/** True when `value` is a string carrying something other than whitespace. */
function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Auto-reply states `Set-CIPPOutOfOffice` accepts (its own ValidateSet). */
const OOO_STATES = ['Enabled', 'Disabled', 'Scheduled'] as const;
type OutOfOfficeState = (typeof OOO_STATES)[number];

/**
 * Out-of-office fields `Invoke-ExecSetOoO` reads only inside its
 * `if ($State -eq 'Scheduled')` branch. Supplying them for any other state is
 * rejected rather than silently dropped — a caller passing a window clearly
 * meant to schedule.
 *
 * `timezone` is deliberately absent: upstream applies it outside that branch.
 */
const OOO_SCHEDULED_ONLY_FIELDS = [
  'startTime',
  'endTime',
  'createOOFEvent',
  'oofEventSubject',
  'autoDeclineFutureRequestsWhenOOF',
  'declineEventsForScheduledOOF',
  'declineMeetingMessage',
] as const;

/** Arguments accepted by {@link CippService.setOutOfOffice}. */
export interface OutOfOfficeInput {
  state: OutOfOfficeState;
  internalMessage?: string;
  externalMessage?: string;
  /** Newer CIPP only; older builds ignore it. */
  timezone?: string;
  // Scheduled-only below.
  startTime?: string;
  endTime?: string;
  createOOFEvent?: boolean;
  oofEventSubject?: string;
  autoDeclineFutureRequestsWhenOOF?: boolean;
  declineEventsForScheduledOOF?: boolean;
  declineMeetingMessage?: string;
}

/** SharePoint role groups `Set-CIPPSharePointSiteMember` accepts. */
const SHAREPOINT_SITE_ROLES = ['Owners', 'Members', 'Visitors'] as const;

/** Optional onboarding steps accepted by {@link CippService.createUser}. */
export interface OnboardingOptions {
  /** License SKU ids (GUIDs). */
  licenses?: string[];
  /** Two-letter country code. Required with `licenses`. */
  usageLocation?: string;
  mustChangePassword?: boolean;
  /** UPN or object id. */
  managerId?: string;
  /** UPN or object id of the user whose groups are copied. */
  copyGroupsFrom?: string;
  /** Group object ids. */
  groupIds?: string[];
  /** Local opt-in to bypass the role-assignable group check. */
  allowRoleAssignableGroups?: boolean;
  aliases?: string[];
  sharedMailboxes?: string[];
  sharedCalendars?: string[];
  /** Site URLs, as ListSites reports them. */
  sharePointSites?: string[];
  sharePointSiteRole?: (typeof SHAREPOINT_SITE_ROLES)[number];
  mobilePhone?: string;
  /** ISO 8601 with a timezone, or Unix epoch seconds. */
  scheduledTime?: string;
}

/** CIPP's own `AddUser` response, plus what it amounts to. */
export interface CreateUserResult extends Record<string, unknown> {
  status: 'created' | 'partial' | 'scheduled_unconfirmed' | 'failed' | 'unconfirmed';
  userPrincipalName: string;
  /** Requested steps CIPP reported as not done. */
  failures: string[];
  /** Groups CIPP deliberately left out of a group copy, with its reason. */
  skipped: string[];
  message: string;
}

/** A validated `AddUser` request, ready to send. */
interface PreparedCreateUser {
  userPrincipalName: string;
  scheduledFor?: string;
  body: Record<string, unknown>;
}

/**
 * Read an optional list of strings, refusing anything else. A model that
 * passes a bare string would otherwise be iterated one character at a time.
 */
function optionalStringList(
  value: unknown,
  field: string,
  isValid?: (v: string) => boolean,
  expected = ''
): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(nonEmpty)) {
    throw new McpError(ErrorCode.InvalidParams, `${field} must be an array of non-empty strings.`);
  }
  const list = value.map((v) => v.trim());
  const bad = isValid ? list.find((v) => !isValid(v)) : undefined;
  if (bad !== undefined) {
    throw new McpError(ErrorCode.InvalidParams, `${field} must contain ${expected}; got "${bad}".`);
  }
  return list;
}

/** The line that says the account itself was created. */
const USER_CREATED_RE = /created new user|user has been created/i;
/** Openings of the lines `New-CIPPUserTask` writes for a step that worked. */
const ONBOARDING_SUCCESS_RE = /^(success|created|added|scheduled|set )/i;
/** A requested mailbox or calendar grant that CIPP refused. */
const ONBOARDING_REFUSED_RE = /^skipped (mailbox|calendar) access/i;

/**
 * Pick out the onboarding steps that did not happen.
 *
 * {@link interpretResults} is too blunt here: the lines embed names, UPNs and
 * the new password, any of which can contain "error" or "fail". Entries with a
 * `copyField` are the username and password, so they are never inspected or
 * copied into `failures`.
 */
function onboardingFailures(raw: unknown, skipped: string[]): string[] {
  // PowerShell output nests when an upstream helper emits more than one value.
  const entries: unknown[] = [raw].flat(Infinity);
  const failures: string[] = [];
  for (const entry of entries) {
    let text: string;
    let failed = false;
    if (typeof entry === 'string') {
      text = entry;
    } else if (typeof entry === 'object' && entry !== null) {
      const row = entry as Record<string, unknown>;
      if ('copyField' in row) continue;
      text = typeof row.resultText === 'string' ? row.resultText : JSON.stringify(row);
      failed = row.state === 'error';
    } else {
      continue;
    }
    if (/^(username|password):/i.test(text) || skipped.includes(text)) continue;
    if (
      failed ||
      ONBOARDING_REFUSED_RE.test(text) ||
      (!ONBOARDING_SUCCESS_RE.test(text) && CIPP_FAILURE_RE.test(text))
    ) {
      failures.push(text);
    }
  }
  return failures;
}

/** Arguments accepted by {@link CippService.addScheduledItem}. */
export interface ScheduledItemInput {
  taskName: string;
  command: string;
  scheduledTime: string;
  recurrence?: string;
  tenantFilter?: string;
  parameters?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Mailbox usage
// ---------------------------------------------------------------------------

/** Normalised size figures for a primary mailbox or an online archive. */
export interface MailboxSizeReport {
  /** Bytes consumed. Absent when the source reported no usable figure. */
  bytes?: number;
  /** `bytes` rendered for humans, e.g. `"12.30 GB"`. */
  size?: string;
  itemCount?: number;
  quotaBytes?: number;
  quota?: string;
  /** Percentage of the quota consumed. Absent when the quota is unknown or unlimited. */
  percentOfQuota?: number;
}

/** A mailbox's online archive, which may not exist at all. */
export interface ArchiveSizeReport extends MailboxSizeReport {
  enabled: boolean;
  autoExpanding?: boolean;
  autoExpandingScope?: string;
}

/** Per-mailbox usage as returned by the usage tools. */
export interface MailboxUsageRow {
  userPrincipalName?: string;
  displayName?: string;
  recipientTypeDetails?: string;
  /** Only present for an `AllTenants` query. */
  tenant?: string;
  mailbox: MailboxSizeReport;
  archive: ArchiveSizeReport;
}

const TRACE_DEFAULT_LIMIT = 100;
const TRACE_MAX_LIMIT = 1000;

/**
 * Search message traces by default. Use either days or a startDate/endDate pair.
 * Detail mode requires messageTraceId and a single recipient string, excludes
 * all search filters, and accepts the same local row limit as search mode.
 */
export interface MessageTraceOptions {
  /** Search the last N days (positive, at most 10). Incompatible with explicit dates. */
  days?: number;
  /** Search start as an ISO date string or Unix seconds, at most 90 days ago. Requires endDate. */
  startDate?: string | number;
  /** Search end as an ISO date string or Unix seconds, within 10 days of the required startDate. */
  endDate?: string | number;
  /** Search for one or more sender addresses. */
  sender?: string | string[];
  /** One or more recipient addresses for search, or one required address string for details. */
  recipient?: string | string[];
  /** Search for one or more delivery statuses. */
  status?: string | string[];
  /** Search by the Internet Message-ID header. */
  messageId?: string;
  /** Optional trace identifier for search, required for details. */
  messageTraceId?: string;
  /** Sending IP search filter, applied only by Get-MessageTraceV2. */
  fromIP?: string;
  /** Receiving IP search filter. */
  toIP?: string;
  /** Text to match in the subject during search. */
  subject?: string;
  /** Subject search rule. Defaults to StartsWith. */
  subjectFilterType?: 'StartsWith' | 'Contains' | 'EndsWith';
  /** Set true to retrieve delivery events for a trace and recipient instead of searching. */
  traceDetail?: boolean;
  /** Local row cap for either mode. Integer from 1 to 1000, default 100. */
  limit?: number;
}

function traceTimestamp(value: string | number, field: string): number {
  let timestamp = NaN;
  if (/^\d+$/.test(String(value))) {
    timestamp = new Date(Number(value) * 1000).getTime();
  } else if (typeof value === 'string') {
    const date = /^(\d{4})-(\d{2})-(\d{2})(T|$)/.exec(value);
    if (date) {
      const year = Number(date[1]);
      const month = Number(date[2]);
      const day = Number(date[3]);
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1]) {
        throw new McpError(ErrorCode.InvalidParams, `${field} is not a valid calendar date.`);
      }
      // Date.parse accepts 24:00 as midnight on the following day.
      if (date[4] === 'T' && Number(value.slice(11, 13)) > 23) {
        throw new McpError(ErrorCode.InvalidParams, `${field} is not a valid time.`);
      }
      timestamp = Date.parse(value);
    }
  }
  if (!Number.isFinite(timestamp)) {
    throw new McpError(ErrorCode.InvalidParams, `${field} must be an ISO date or Unix seconds.`);
  }
  return timestamp;
}

/** Orderings `listMailboxUsage` can sort by, largest first. */
const MAILBOX_USAGE_SORTS = ['mailboxSize', 'archiveSize', 'totalSize', 'percentOfQuota'] as const;
export type MailboxUsageSort = (typeof MAILBOX_USAGE_SORTS)[number];

/** Tenant-wide totals accompanying a {@link MailboxUsageListing}. */
export interface MailboxUsageSummary {
  mailboxCount: number;
  archivesEnabled: number;
  mailboxBytes: number;
  mailboxSize?: string;
  archiveBytes: number;
  archiveSize?: string;
  totalBytes: number;
  totalSize?: string;
  /** Mailboxes at or above `nearQuotaPercent` of their primary quota. */
  nearQuotaCount: number;
  /** The threshold `nearQuotaCount` was counted against. */
  nearQuotaPercent: number;
}

/** What {@link CippService.getMailboxUsage} returns. */
export interface MailboxUsageReport {
  tenantFilter: string;
  source: 'live';
  userPrincipalName: string;
  displayName?: string;
  recipientTypeDetails?: string;
  mailbox: MailboxSizeReport;
  archive: ArchiveSizeReport;
}

/** What {@link CippService.listMailboxUsage} returns. */
export interface MailboxUsageListing {
  tenantFilter: string;
  source: 'reportDatabase';
  /** Timestamp of the newest cached row, so a caller can judge staleness. */
  cachedAt?: string;
  summary: MailboxUsageSummary;
  warnings?: string[];
  sortedBy: MailboxUsageSort;
  minSizeGB?: number;
  totalMatching: number;
  returned: number;
  mailboxes: MailboxUsageRow[];
}

/** Default page size for `listMailboxUsage`. A whole-tenant dump blows the tool-result limit. */
const MAILBOX_USAGE_DEFAULT_LIMIT = 50;
const MAILBOX_USAGE_MAX_LIMIT = 1000;

/**
 * Message `Get-CIPPMailboxesReport` throws when the reporting database has
 * never been synced for the tenant. `Invoke-ListMailboxes` serves it as the
 * body of an HTTP 500, so it reaches us inside the generic request error.
 */
const REPORT_DB_UNSYNCED_RE = /No mailbox data found in reporting database/i;

/**
 * A UPN replaced by a 32-character hex hash. Microsoft 365 substitutes these
 * throughout the usage reports when "conceal user, group, and site names" is
 * enabled in the admin centre, which also breaks CIPP's join between the
 * report and the mailbox list — see {@link summariseMailboxUsage}.
 */
const CONCEALED_NAME_RE = /^[0-9A-F]{32}$/i;

/** Percent-of-quota at which a mailbox is worth flagging in the summary. */
const NEAR_QUOTA_PERCENT = 90;

/** Build the normalised size block shared by primary mailboxes and archives. */
function sizeReport(
  bytes: number | undefined,
  quotaBytes: number | undefined,
  itemCount: number | undefined
): MailboxSizeReport {
  // A quota of 0 is the reporting database's "no quota data" default, not a
  // real limit of nothing — treating it as one would put every mailbox
  // infinitely over its quota.
  const quota = quotaBytes !== undefined && quotaBytes > 0 ? quotaBytes : undefined;
  return {
    bytes,
    size: formatBytes(bytes),
    itemCount,
    quotaBytes: quota,
    quota: formatBytes(quota),
    percentOfQuota: percentOfQuota(bytes, quota),
  };
}

/** Read a string field, treating blanks as absent. */
function stringField(value: unknown): string | undefined {
  return nonEmpty(value) ? value : undefined;
}

/**
 * Assemble a mailbox's archive block.
 *
 * Sizes are emitted only when the archive actually exists. Both sources
 * default an absent archive's figures to `0`, and passing that through would
 * read as "archive present but empty" — a different fact from "no archive".
 */
function archiveReport(
  enabled: boolean,
  bytes: number | undefined,
  quotaBytes: number | undefined,
  itemCount: number | undefined,
  autoExpanding: unknown,
  autoExpandingScope?: unknown
): ArchiveSizeReport {
  return {
    enabled,
    // Load-bearing: both sources default an absent archive's figures to 0, so
    // calling sizeReport unconditionally would emit a measured "0 B".
    ...(enabled ? sizeReport(bytes, quotaBytes, itemCount) : {}),
    ...(typeof autoExpanding === 'boolean' && { autoExpanding }),
    autoExpandingScope: stringField(autoExpandingScope),
  };
}

/**
 * Normalise one reporting-database mailbox row.
 *
 * `Set-CIPPDBCacheMailboxes` writes every size as an int64 byte count and
 * defaults each one to `0`, so a zero here means "nothing was merged in" just
 * as often as it means "empty mailbox". That ambiguity is unresolvable per
 * row; {@link summariseMailboxUsage} catches the systemic case instead.
 */
function normaliseReportRow(row: Record<string, unknown>): MailboxUsageRow {
  const archiveEnabled = row.ArchiveEnabled === true;
  const upn = stringField(row.UPN);
  const displayName = stringField(row.displayName);
  const recipientTypeDetails = stringField(row.recipientTypeDetails);
  const tenant = stringField(row.Tenant);

  return {
    userPrincipalName: upn,
    displayName,
    recipientTypeDetails,
    tenant,
    mailbox: sizeReport(
      toBytes(row.storageUsedInBytes),
      toBytes(row.prohibitSendReceiveQuotaInBytes),
      toFiniteNumber(row.MailboxItemCount)
    ),
    archive: archiveReport(
      archiveEnabled,
      toBytes(row.ArchiveSize),
      toBytes(row.ArchiveQuota),
      toFiniteNumber(row.ArchiveItemCount),
      row.AutoExpandingArchive
    ),
  };
}

/** Total bytes a mailbox occupies across its primary store and its archive. */
function totalMailboxBytes(row: MailboxUsageRow): number {
  return (row.mailbox.bytes ?? 0) + (row.archive.bytes ?? 0);
}

/** The figure a given sort orders on; `undefined` sorts last. */
function sortValue(row: MailboxUsageRow, sortBy: MailboxUsageSort): number | undefined {
  switch (sortBy) {
    case 'mailboxSize':
      return row.mailbox.bytes;
    case 'archiveSize':
      return row.archive.bytes;
    case 'totalSize':
      return totalMailboxBytes(row);
    case 'percentOfQuota':
      return row.mailbox.percentOfQuota;
  }
}

/**
 * Tenant-wide totals plus the warnings a caller needs to read them honestly.
 *
 * The concealment check is the important one. With "conceal user, group, and
 * site names" enabled in the M365 admin centre, Graph's usage reports return
 * 32-character hex hashes in place of UPNs. `Set-CIPPDBCacheMailboxes` joins
 * the report to the mailbox list *on the UPN*, so the join matches nothing and
 * every mailbox keeps its `0` default — a tenant that reads as empty rather
 * than one that failed. Returning that silently would be worse than returning
 * nothing at all.
 */
function summariseMailboxUsage(rows: MailboxUsageRow[]): {
  summary: MailboxUsageSummary;
  warnings: string[];
} {
  const warnings: string[] = [];

  if (rows.length > 0 && rows.every((r) => (r.mailbox.bytes ?? 0) === 0)) {
    warnings.push(
      'Every mailbox reports 0 bytes used. That is the signature of a failed usage merge, ' +
        'not an empty tenant: it happens when "conceal user, group, and site names" is enabled ' +
        'for reports in the Microsoft 365 admin centre, or when the CIPP report cache was ' +
        'synced before usage data was available. Re-sync the cache with concealment off, or ' +
        'use cipp_get_mailbox_usage, which reads one mailbox live and is unaffected.'
    );
  }
  if (rows.some((r) => r.userPrincipalName && CONCEALED_NAME_RE.test(r.userPrincipalName))) {
    warnings.push(
      'Some mailboxes are identified by a 32-character hash instead of a UPN, so this tenant ' +
        'conceals names in its Microsoft 365 usage reports. Sizes on those rows cannot be ' +
        'attributed back to a person.'
    );
  }

  const mailboxBytes = rows.reduce((sum, r) => sum + (r.mailbox.bytes ?? 0), 0);
  const archiveBytes = rows.reduce((sum, r) => sum + (r.archive.bytes ?? 0), 0);

  return {
    summary: {
      mailboxCount: rows.length,
      archivesEnabled: rows.filter((r) => r.archive.enabled).length,
      mailboxBytes,
      mailboxSize: formatBytes(mailboxBytes),
      archiveBytes,
      archiveSize: formatBytes(archiveBytes),
      totalBytes: mailboxBytes + archiveBytes,
      totalSize: formatBytes(mailboxBytes + archiveBytes),
      nearQuotaCount: rows.filter(
        (r) => (r.mailbox.percentOfQuota ?? 0) >= NEAR_QUOTA_PERCENT
      ).length,
      nearQuotaPercent: NEAR_QUOTA_PERCENT,
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Sign-in logs
// ---------------------------------------------------------------------------

/**
 * `Invoke-ListUserSigninLogs` defaults `top` to 50 and interpolates it straight
 * into Graph's `$top`. Graph caps `auditLogs/signIns` pages at 1000, and the
 * handler fetches a single page (`-noPagination $true`), so 1000 is the most a
 * single call can ever return.
 */
const SIGNIN_LOGS_DEFAULT_TOP = 50;
const SIGNIN_LOGS_MAX_TOP = 1000;

/**
 * Graph's reply when the tenant lacks the Entra ID P1/P2 licence that sign-in
 * log API access requires. Upstream wraps it in a generic "Failed to retrieve
 * Sign In report" string, which reads like a CIPP fault rather than a licence
 * gap. Matched narrowly: the error message embeds the request URL, so a bare
 * /premium/ would fire for any tenant whose domain contains the word.
 */
const SIGNIN_PREMIUM_REQUIRED_RE =
  /RequestFromNonPremiumTenant|(?:doesn't|does not|don't|do not) have (?:a |an )?premium licen[cs]e|premium licen[cs]e is required/i;

/** Applied Conditional Access policy outcomes that carry no information. */
const CA_POLICY_NOISE = new Set(['notApplied', 'notEnabled', 'unknownFutureValue']);

/** Risk values Graph uses to mean "nothing to report". */
const RISK_NOISE = new Set(['none', 'hidden', 'unknownFutureValue']);

/** One sign-in, flattened from a Graph `signIn` object to what a technician reads. */
export interface SignInLogRow {
  /** `createdDateTime`, ISO 8601 UTC. */
  time?: string;
  app?: string;
  /** The resource the token was issued for, e.g. "Microsoft Graph". */
  resource?: string;
  ipAddress?: string;
  /** "City, State, CC" — whichever parts Graph supplied. */
  location?: string;
  /** `success` when Graph's `status.errorCode` is 0, `failure` for any other code. */
  status?: 'success' | 'failure';
  errorCode?: number;
  failureReason?: string;
  additionalDetails?: string;
  /** e.g. "Browser", "Mobile Apps and Desktop clients", "Exchange ActiveSync". */
  clientApp?: string;
  /** `success`, `failure` or `notApplied`. */
  conditionalAccessStatus?: string;
  /** Policies that actually evaluated (applied or failed); not-applied noise is dropped. */
  conditionalAccessPolicies?: Array<{ name?: string; result?: string }>;
  /** `singleFactorAuthentication` or `multiFactorAuthentication`. */
  authenticationRequirement?: string;
  /**
   * Authentication steps Graph recorded, first factor included — a password-only
   * sign-in shows methods ["Password"]. Whether MFA was required is
   * `authenticationRequirement`, not the presence of this block.
   */
  authentication?: {
    methods?: string[];
    detail?: string;
    steps?: Array<{ method?: string; succeeded?: boolean; detail?: string }>;
  };
  device?: {
    name?: string;
    operatingSystem?: string;
    browser?: string;
    isCompliant?: boolean;
    isManaged?: boolean;
    trustType?: string;
  };
  /** Present only when Graph flagged risk on the sign-in. */
  risk?: { level?: string; state?: string; detail?: string };
  isInteractive?: boolean;
  userAgent?: string;
  correlationId?: string;
  id?: string;
}

/** What {@link CippService.listUserSigninLogs} returns. */
export interface UserSigninLogListing {
  tenantFilter: string;
  userId: string;
  userPrincipalName: string;
  /** The `top` sent upstream — the most rows this call could have returned. */
  requested: number;
  returned: number;
  summary: {
    successful: number;
    failed: number;
    distinctIpAddresses: number;
    countries: string[];
    /** Newest and oldest sign-in in this page. */
    newest?: string;
    oldest?: string;
  };
  warnings?: string[];
  signIns: SignInLogRow[];
}

/** Read a finite number field, else undefined. */
function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Read a boolean field, else undefined. */
function booleanField(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** Drop keys whose value is `undefined`; return `undefined` if nothing is left. */
function compact<T extends object>(obj: T): T | undefined {
  const entries = Object.entries(obj).filter(([, v]) => v !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as T) : undefined;
}

/** Treat a value as a plain object, or an empty one. */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Flatten one Graph beta `signIn` object.
 *
 * Only fields Graph actually populated are emitted; an absent MFA or risk block
 * means Graph recorded none, not that the check was skipped here.
 */
function normaliseSignIn(raw: Record<string, unknown>): SignInLogRow {
  const status = asRecord(raw.status);
  const location = asRecord(raw.location);
  const device = asRecord(raw.deviceDetail);
  const mfaDetail = asRecord(raw.mfaDetail);

  const errorCode = numberField(status.errorCode);
  const place = [location.city, location.state, location.countryOrRegion]
    .filter(nonEmpty)
    .join(', ');

  const policies = (Array.isArray(raw.appliedConditionalAccessPolicies)
    ? raw.appliedConditionalAccessPolicies
    : []
  )
    .map(asRecord)
    .filter((p) => !(typeof p.result === 'string' && CA_POLICY_NOISE.has(p.result)))
    .map((p) => ({ name: stringField(p.displayName), result: stringField(p.result) }));

  // authenticationDetails (beta) is the current record of each auth step;
  // mfaDetail is the older single-method summary. Keep whichever exists.
  const steps = (Array.isArray(raw.authenticationDetails) ? raw.authenticationDetails : [])
    .map(asRecord)
    .map((s) =>
      compact({
        method: stringField(s.authenticationMethod),
        succeeded: booleanField(s.succeeded),
        detail: stringField(s.authenticationStepResultDetail),
      })
    )
    .filter((s): s is NonNullable<typeof s> => s !== undefined);
  const methods = [
    ...new Set(
      [
        ...steps.map((s) => s.method),
        stringField(mfaDetail.authMethod),
      ].filter(nonEmpty)
    ),
  ];
  const authentication = compact({
    methods: methods.length > 0 ? methods : undefined,
    detail: stringField(mfaDetail.authDetail),
    steps: steps.length > 0 ? steps : undefined,
  });

  const riskValue = (v: unknown) =>
    nonEmpty(v) && !RISK_NOISE.has(v) ? v : undefined;
  const risk = compact({
    level: riskValue(raw.riskLevelDuringSignIn) ?? riskValue(raw.riskLevelAggregated),
    state: riskValue(raw.riskState),
    detail: riskValue(raw.riskDetail),
  });

  return {
    time: stringField(raw.createdDateTime),
    app: stringField(raw.appDisplayName),
    resource: stringField(raw.resourceDisplayName),
    ipAddress: stringField(raw.ipAddress),
    location: place || undefined,
    status: errorCode === undefined ? undefined : errorCode === 0 ? 'success' : 'failure',
    errorCode,
    failureReason: errorCode === 0 ? undefined : stringField(status.failureReason),
    additionalDetails: stringField(status.additionalDetails),
    clientApp: stringField(raw.clientAppUsed),
    conditionalAccessStatus: stringField(raw.conditionalAccessStatus),
    conditionalAccessPolicies: policies.length > 0 ? policies : undefined,
    authenticationRequirement: stringField(raw.authenticationRequirement),
    authentication,
    device: compact({
      name: stringField(device.displayName),
      operatingSystem: stringField(device.operatingSystem),
      browser: stringField(device.browser),
      isCompliant: booleanField(device.isCompliant),
      isManaged: booleanField(device.isManaged),
      trustType: stringField(device.trustType),
    }),
    risk,
    isInteractive: booleanField(raw.isInteractive),
    userAgent: stringField(raw.userAgent),
    correlationId: stringField(raw.correlationId),
    id: stringField(raw.id),
  };
}

// ---------------------------------------------------------------------------
// Microsoft Secure Score
//
// There is no Invoke-ListSecureScore. KelvinTegelaar/CIPP-API's only Secure
// Score HTTP entrypoint is Invoke-ExecUpdateSecureScore, which PATCHes a
// control profile — a write. CIPP's own Secure Score page
// (frontend/src/hooks/use-securescore.js) reads through ListGraphRequest:
//   security/secureScores                  $top=7  noPagination=true
//   security/secureScoreControlProfiles     $top=999  (pagination left on)
// and refuses AllTenants, because that view is the nightly cache.
//
// Invoke-ListGraphRequest treats $top as Graph's page size and follows
// @odata.nextLink to the end unless NoPagination is set. The query bag is
// case-insensitive; the UI sends `noPagination`, the script reads
// `NoPagination`. A caller that sends $top without NoPagination asks for one
// page size and receives the whole collection. $top=1 is the exception:
// upstream forces NoPagination, so it really does return one row.
//
// Success is `{ Results, Metadata }`. Failure is HTTP 400 with a string body
// `Graph Error: <reason> - Endpoint: <path>`, which `request` already throws.
// ---------------------------------------------------------------------------

/**
 * Readings to return when `top` is omitted. CIPP's Secure Score page charts
 * the last seven, one per day.
 */
const SECURE_SCORE_DEFAULT_TOP = 7;

/**
 * Microsoft Graph's secureScores collection covers about the last 90 days.
 * Past that, raising `top` does not produce older readings.
 */
const SECURE_SCORE_MAX_TOP = 90;

/**
 * Page size CIPP's control-profile call uses. Not a result limit: pagination
 * stays on, so a catalog larger than one page is still returned whole.
 */
const SECURE_SCORE_CONTROLS_PAGE_SIZE = 999;

/**
 * Graph replies that mean the CIPP app cannot read Secure Score in this
 * tenant. ListGraphRequest surfaces them as HTTP 400 `Graph Error: ...`.
 */
const GRAPH_ACCESS_DENIED_RE =
  /Authorization_RequestDenied|ErrorAccessDenied|Insufficient privileges|Access is denied|does not have the required permissions|Forbidden/i;

/** One daily Secure Score reading, without its control breakdown. */
export interface SecureScoreHistoryPoint {
  createdDateTime?: string;
  currentScore?: number;
  maxScore?: number;
  /** `currentScore / maxScore`, 0–100, rounded to two decimals. Absent when max is missing or 0. */
  percentage?: number;
}

/** Microsoft's comparative percentage. `averageScore` is already a percentage, not points. */
export interface SecureScoreComparison {
  /** `AllTenants`, `TotalSeats` (similar size), or `IndustryTypes`. */
  basis?: string;
  percentage?: number;
}

/** Movement from the reading before the latest one. Points are score points, not percent. */
export interface SecureScoreDelta {
  points: number;
  percentagePoints?: number;
  /** Whole days between the two readings, when both carry a parseable timestamp. */
  days?: number;
}

/** One control's achievement on the latest reading. Names match Graph's `controlScore`. */
export interface SecureScoreControlScore {
  controlName?: string;
  category?: string;
  /** Points achieved. Not the maximum — that lives on the control profile. */
  score?: number;
  scoreInPercentage?: number;
  description?: string;
  implementationStatus?: string;
}

/** Counts behind the achievement list. A control with no percentage is `unscored`, not zero. */
export interface SecureScoreControlSummary {
  total: number;
  /** `scoreInPercentage >= 100`. */
  completed: number;
  /** Between 0 and 100, exclusive. */
  inProgress: number;
  /** `scoreInPercentage <= 0`. */
  notStarted: number;
  /** No `scoreInPercentage` at all — not counted as a failure. */
  unscored: number;
  items: SecureScoreControlScore[];
}

/** The newest reading, plus the comparisons and control achievement Graph attaches to it. */
export interface SecureScoreLatest extends SecureScoreHistoryPoint {
  id?: string;
  activeUserCount?: number;
  licensedUserCount?: number;
  enabledServices?: string[];
  comparativeScores: SecureScoreComparison[];
  /** `basis === AllTenants`. Absent when Graph did not label a comparison that way. */
  comparedToAllTenants?: number;
  /** `basis === TotalSeats`, Microsoft's "similar tenants" figure. */
  comparedToSimilarTenants?: number;
  changeSincePrevious?: SecureScoreDelta;
  controls: SecureScoreControlSummary;
}

/** What {@link CippService.getSecureScore} returns. */
export interface SecureScoreReport {
  tenantFilter: string;
  /** Live Graph, not CIPP's nightly Secure Score cache. */
  source: 'live';
  requested: number;
  returned: number;
  latest?: SecureScoreLatest;
  /** Newest first. Includes the latest reading, so the series is complete on its own. */
  history: SecureScoreHistoryPoint[];
  warnings?: string[];
}

/** A non-default state change recorded against a control profile. */
export interface SecureScoreStateUpdate {
  state?: string;
  assignedTo?: string;
  comment?: string;
  updatedBy?: string;
  updatedDateTime?: string;
}

/** A compliance certification mapped onto a control, trimmed to names. */
export interface SecureScoreCompliance {
  name?: string;
  controls?: string[];
}

/** One recommendation from `security/secureScoreControlProfiles`. */
export interface SecureScoreControlProfile {
  id?: string;
  title?: string;
  category?: string;
  service?: string;
  maxScore?: number;
  rank?: number;
  deprecated?: boolean;
  implementationCost?: string;
  userImpact?: string;
  remediationImpact?: string;
  tier?: string;
  actionType?: string;
  threats?: string[];
  actionUrl?: string;
  remediation?: string;
  compliance?: SecureScoreCompliance[];
  lastModifiedDateTime?: string;
  /** `Default` updates are dropped; they only restate Microsoft's own detection. */
  stateUpdates?: SecureScoreStateUpdate[];
}

/** What {@link CippService.listSecureScoreControls} returns. */
export interface SecureScoreControlListing {
  tenantFilter: string;
  source: 'live';
  returned: number;
  deprecated: number;
  warnings?: string[];
  controls: SecureScoreControlProfile[];
}

/** Round to `places` decimal places. Secure Score figures are fractional. */
function roundTo(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

/** `current / max` as a 0–100 percentage. A missing or zero max yields nothing, not 0%. */
function percentageOf(current: number | undefined, max: number | undefined): number | undefined {
  if (current === undefined || max === undefined || max <= 0) return undefined;
  return roundTo((current / max) * 100, 2);
}

/** Parse a timestamp for sorting. Undated rows sort last. */
function scoreTimestamp(raw: Record<string, unknown>): number {
  const text = stringField(raw.createdDateTime);
  if (!text) return 0;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? 0 : ms;
}

/** Keep non-empty strings from a Graph collection. */
function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter(nonEmpty);
  return items.length > 0 ? items : undefined;
}

/**
 * Unwrap a ListGraphRequest body into row objects.
 *
 * Success is `{ Results, Metadata }`. A queued call comes back HTTP 200 with
 * an empty `Results` and `Metadata.Queued`, which would otherwise read as
 * "this tenant has no score". A string — bare, or inside `Results` — is
 * upstream failure text and is thrown rather than rendered as data.
 */
function graphCollectionRows(raw: unknown, endpoint: string): Record<string, unknown>[] {
  if (typeof raw === 'string') {
    throw new McpError(
      ErrorCode.InternalError,
      `CIPP ListGraphRequest returned a message instead of ${endpoint} records: ${raw}`
    );
  }

  let rows: unknown[];
  if (Array.isArray(raw)) {
    rows = raw;
  } else {
    const body = asRecord(raw);
    const metadata = asRecord(body.Metadata ?? body.metadata);
    if (metadata.Queued === true) {
      const message =
        stringField(metadata.QueueMessage) ??
        stringField(metadata.queueMessage) ??
        'CIPP queued the Graph request and returned no rows.';
      throw new McpError(
        ErrorCode.InvalidRequest,
        `CIPP queued the ${endpoint} request instead of returning Secure Score data: ${message}`
      );
    }
    const results = body.Results ?? body.results;
    if (Array.isArray(results)) {
      rows = results;
    } else if (results === undefined || results === null) {
      rows = [];
    } else {
      rows = [results];
    }
  }

  const strings = rows.filter((row): row is string => typeof row === 'string');
  if (strings.length > 0) {
    const { results, failures } = interpretResults(strings);
    throw new McpError(
      ErrorCode.InternalError,
      `CIPP ListGraphRequest returned a message instead of ${endpoint} records: ${(failures.length > 0 ? failures : results).join('; ')}`
    );
  }

  // `[null]` is what an empty PowerShell array can collapse to. Drop it.
  return rows.filter(
    (row): row is Record<string, unknown> => typeof row === 'object' && row !== null && !Array.isArray(row)
  );
}

/** What {@link CippService.getShadowAi} returns: CIPP's `ListShadowAI` body, plus warnings. */
export interface ShadowAiReport {
  tenantFilter: string;
  summary: Record<string, unknown>;
  byCategory: unknown[];
  byRisk: unknown[];
  topTools: unknown[];
  /** AI software found on managed devices (Intune detected apps). */
  detectedApps: Record<string, unknown>[];
  /** AI applications present in Entra (service principals), with last-7-day sign-in usage. */
  consentedApps: Record<string, unknown>[];
  warnings?: string[];
}

export type CopilotUsageType = 'Adoption' | 'Trend' | 'UserDetail';

/** What {@link CippService.listCopilotUsage} returns. */
export interface CopilotUsageReport {
  tenantFilter: string;
  type: CopilotUsageType;
  period: string;
  returned: number;
  /** Rows CIPP returned before `limit` was applied. */
  total: number;
  rows: Record<string, unknown>[];
  warnings?: string[];
}

const COPILOT_USAGE_TYPES: readonly CopilotUsageType[] = ['Adoption', 'Trend', 'UserDetail'];
const COPILOT_DEFAULT_PERIOD = 'D28';
const COPILOT_DEFAULT_LIMIT = 100;
const COPILOT_MAX_LIMIT = 1000;

/** Shadow AI and Copilot usage are read for one tenant; CIPP has no all-tenants branch for either. */
function assertSingleTenant(tenantFilter: string, tool: string): void {
  if (tenantFilter.trim().toLowerCase() === 'alltenants') {
    throw new McpError(
      ErrorCode.InvalidParams,
      `${tool} reads one tenant at a time; allTenants is not supported. Name the tenant domain or ID.`
    );
  }
}

/** Keep object rows from a CIPP array body; CIPP can collapse an empty PowerShell array to `[null]`. */
function objectRows(value: unknown): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : []).filter(
    (row): row is Record<string, unknown> => typeof row === 'object' && row !== null && !Array.isArray(row)
  );
}

/** Live Secure Score reads are per tenant. AllTenants is the nightly cache, which this does not call. */
function assertSecureScoreSingleTenant(tenantFilter: string, tool: string): void {
  if (tenantFilter.trim().toLowerCase() === 'alltenants') {
    throw new McpError(
      ErrorCode.InvalidParams,
      `${tool} reads one tenant live through ListGraphRequest. allTenants is not supported: ` +
        "CIPP's Secure Score page does not call Graph for All Tenants — that view is the nightly " +
        'cache, which these tools do not expose. Name the tenant domain or ID.'
    );
  }
}

function normaliseScorePoint(raw: Record<string, unknown>): SecureScoreHistoryPoint {
  const currentScore = numberField(raw.currentScore);
  const maxScore = numberField(raw.maxScore);
  return (
    compact({
      createdDateTime: stringField(raw.createdDateTime),
      currentScore,
      maxScore,
      percentage: percentageOf(currentScore, maxScore),
    }) ?? {}
  );
}

function normaliseComparative(raw: unknown): SecureScoreComparison[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => {
      const row = asRecord(entry);
      return compact<SecureScoreComparison>({
        basis: stringField(row.basis),
        percentage: numberField(row.averageScore),
      });
    })
    .filter((entry): entry is SecureScoreComparison => entry !== undefined);
}

function comparisonPercentage(rows: SecureScoreComparison[], basis: string): number | undefined {
  return rows.find((row) => row.basis?.toLowerCase() === basis.toLowerCase())?.percentage;
}

function scoreDelta(
  current: SecureScoreHistoryPoint,
  previous: SecureScoreHistoryPoint | undefined
): SecureScoreDelta | undefined {
  if (!previous || current.currentScore === undefined || previous.currentScore === undefined) {
    return undefined;
  }
  let days: number | undefined;
  if (current.createdDateTime && previous.createdDateTime) {
    const ms = Date.parse(current.createdDateTime) - Date.parse(previous.createdDateTime);
    if (!Number.isNaN(ms) && ms > 0) days = Math.round(ms / 86_400_000);
  }
  return compact({
    points: roundTo(current.currentScore - previous.currentScore, 2),
    percentagePoints:
      current.percentage !== undefined && previous.percentage !== undefined
        ? roundTo(current.percentage - previous.percentage, 2)
        : undefined,
    days,
  });
}

function compareControlScores(a: SecureScoreControlScore, b: SecureScoreControlScore): number {
  const ap = a.scoreInPercentage;
  const bp = b.scoreInPercentage;
  if (ap !== undefined && bp !== undefined && ap !== bp) return ap - bp;
  if (ap !== undefined && bp === undefined) return -1;
  if (ap === undefined && bp !== undefined) return 1;
  return (a.controlName ?? '').localeCompare(b.controlName ?? '');
}

/** Achievement on the latest reading. Lowest completion first, so the open items lead. */
function summariseControlScores(raw: unknown): SecureScoreControlSummary {
  const items = (Array.isArray(raw) ? raw : [])
    .map((entry) => {
      const row = asRecord(entry);
      return compact<SecureScoreControlScore>({
        controlName: stringField(row.controlName),
        category: stringField(row.controlCategory),
        score: numberField(row.score),
        scoreInPercentage: numberField(row.scoreInPercentage),
        description: stringField(row.description),
        implementationStatus: stringField(row.implementationStatus),
      });
    })
    .filter((entry): entry is SecureScoreControlScore => entry !== undefined)
    .sort(compareControlScores);

  let completed = 0;
  let inProgress = 0;
  let notStarted = 0;
  let unscored = 0;
  for (const item of items) {
    const pct = item.scoreInPercentage;
    if (pct === undefined) unscored += 1;
    else if (pct >= 100) completed += 1;
    else if (pct <= 0) notStarted += 1;
    else inProgress += 1;
  }
  return { total: items.length, completed, inProgress, notStarted, unscored, items };
}

function normaliseCompliance(raw: unknown): SecureScoreCompliance[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .map((entry) => {
      const row = asRecord(entry);
      const controlsRaw = row.certificationControls ?? row.controls;
      const controls = Array.isArray(controlsRaw)
        ? controlsRaw
            .map((control) => (typeof control === 'string' ? control : stringField(asRecord(control).name)))
            .filter(nonEmpty)
        : undefined;
      return compact<SecureScoreCompliance>({
        name: stringField(row.certificationName) ?? stringField(row.complianceName),
        controls: controls && controls.length > 0 ? controls : undefined,
      });
    })
    .filter((entry): entry is SecureScoreCompliance => entry !== undefined);
  return items.length > 0 ? items : undefined;
}

function normaliseStateUpdates(raw: unknown): SecureScoreStateUpdate[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .map(asRecord)
    // CIPP drops Default: it restates Microsoft's own detection and carries no decision.
    .filter((row) => stringField(row.state)?.toLowerCase() !== 'default')
    .map((row) =>
      compact<SecureScoreStateUpdate>({
        state: stringField(row.state),
        comment: stringField(row.comment),
        assignedTo: stringField(row.assignedTo),
        updatedBy: stringField(row.updatedBy),
        updatedDateTime: stringField(row.updatedDateTime),
      })
    )
    .filter((entry): entry is SecureScoreStateUpdate => entry !== undefined)
    .sort((a, b) => {
      const at = a.updatedDateTime ? Date.parse(a.updatedDateTime) : 0;
      const bt = b.updatedDateTime ? Date.parse(b.updatedDateTime) : 0;
      return (Number.isNaN(bt) ? 0 : bt) - (Number.isNaN(at) ? 0 : at);
    });
  return items.length > 0 ? items : undefined;
}

function normaliseControlProfile(raw: Record<string, unknown>): SecureScoreControlProfile | undefined {
  return compact({
    id: stringField(raw.id),
    title: stringField(raw.title),
    category: stringField(raw.controlCategory),
    service: stringField(raw.service),
    maxScore: numberField(raw.maxScore),
    rank: numberField(raw.rank),
    deprecated: booleanField(raw.deprecated),
    implementationCost: stringField(raw.implementationCost),
    userImpact: stringField(raw.userImpact),
    remediationImpact: stringField(raw.remediationImpact),
    tier: stringField(raw.tier),
    actionType: stringField(raw.actionType),
    threats: stringList(raw.threats),
    actionUrl: stringField(raw.actionUrl),
    remediation: stringField(raw.remediation),
    compliance: normaliseCompliance(raw.complianceInformation),
    lastModifiedDateTime: stringField(raw.lastModifiedDateTime),
    stateUpdates: normaliseStateUpdates(raw.controlStateUpdates),
  });
}

/** Higher rank first; unranked profiles sort after ranked ones, then by title. */
function compareControlProfiles(a: SecureScoreControlProfile, b: SecureScoreControlProfile): number {
  if (a.rank !== undefined && b.rank !== undefined && a.rank !== b.rank) return b.rank - a.rank;
  if (a.rank !== undefined && b.rank === undefined) return -1;
  if (a.rank === undefined && b.rank !== undefined) return 1;
  return (a.title ?? a.id ?? '').localeCompare(b.title ?? b.id ?? '');
}

// ---------------------------------------------------------------------------
// HTTP errors
// ---------------------------------------------------------------------------

/**
 * Non-2xx response from CIPP. The message is identical to a plain McpError
 * (including the response body); `status` and `responseBody` exist so callers
 * can classify failures without pattern-matching message text, which the SDK
 * prefixes with "MCP error <code>: " and which embeds the body. Never copy
 * `responseBody` into a new message: it may carry sensitive data.
 */
export class CippHttpError extends McpError {
  constructor(
    code: ErrorCode,
    message: string,
    readonly status: number,
    readonly responseBody: string
  ) {
    super(code, message);
    this.name = 'CippHttpError';
  }
}

function httpStatusSuffix(error: unknown): string {
  return error instanceof CippHttpError && Number.isInteger(error.status) ? ` (HTTP ${error.status})` : '';
}

const GRAPH_NOT_FOUND_CODE = 'Request_ResourceNotFound';
const GRAPH_NOT_FOUND_TEXT = /Resource '[^']*' does not exist or one of its queried reference-property objects are not present/i;

/** True when a parsed JSON value carries Graph's not-found code in a common spot. */
function jsonHasNotFoundCode(value: unknown, depth = 0): boolean {
  if (depth > 4 || value === null || value === undefined) return false;
  if (typeof value === 'string') return value.includes(GRAPH_NOT_FOUND_CODE);
  if (Array.isArray(value)) return value.some((v) => jsonHasNotFoundCode(v, depth + 1));
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj.code === GRAPH_NOT_FOUND_CODE) return true;
    return ['error', 'Error', 'Results', 'results'].some((k) => jsonHasNotFoundCode(obj[k], depth + 1));
  }
  return false;
}

/** Whether a response body indicates Graph's "resource does not exist". */
function bodyIndicatesGraphNotFound(body: string): boolean {
  try {
    if (jsonHasNotFoundCode(JSON.parse(body))) return true;
  } catch {
    // not JSON; fall through to the substring check
  }
  // Text fallback: Graph's code, or Graph's own resource-not-found sentence
  // ("Resource '<id>' does not exist or one of its queried reference-property
  // objects are not present."). A bare "does not exist" (e.g. a missing
  // license) is not enough.
  return body.toLowerCase().includes(GRAPH_NOT_FOUND_CODE.toLowerCase()) || GRAPH_NOT_FOUND_TEXT.test(body);
}

/**
 * A user lookup that may succeed shortly: HTTP 404, or a 5xx whose body is
 * Graph's not-found (Invoke-ListUsers rethrows Graph's error as a 500). Keyed
 * off the structured status and body, never the message text. Other 4xx and
 * non-HTTP errors are never retried.
 */
function isUserNotFoundYet(err: unknown): err is CippHttpError {
  if (!(err instanceof CippHttpError)) return false;
  if (err.status === 404) return true;
  return err.status >= 500 && err.status <= 599 && bodyIndicatesGraphNotFound(err.responseBody);
}

/**
 * `New-CIPPUserTask` copies groups and sets the manager outside any try/catch,
 * after the account exists, so an `AddUser` 5xx, a dropped connection or
 * an unreadable response does not mean nothing was created. Only its "Failed to
 * create user" does.
 */
function withAccountMayExistWarning(err: unknown, userPrincipalName: string): unknown {
  if (!(err instanceof McpError)) return err;
  const crashed =
    err instanceof CippHttpError && err.status >= 500 && !/failed to create user/i.test(err.responseBody);
  const outcomeLost =
    !(err instanceof CippHttpError) &&
    /Network error communicating with CIPP API|Failed to parse CIPP API response/.test(err.message);
  if (!crashed && !outcomeLost) return err;
  return new McpError(
    ErrorCode.InternalError,
    `${err.message} The account ${userPrincipalName} may already exist: look it up before trying again.`
  );
}

// ---------------------------------------------------------------------------
// Group membership
// ---------------------------------------------------------------------------

/** GUID shape `Resolve-CIPPDirectoryId` and Graph treat as an object id. */
const GUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** The four group kinds CIPP's `Get-CIPPGroupType` distinguishes. */
export type GroupKind = 'Microsoft 365' | 'Mail-Enabled Security' | 'Distribution List' | 'Security';

/** Most members one add/remove call may carry. Larger batches belong in CIPP's own UI. */
export const GROUP_MEMBERS_MAX_PER_CALL = 50;

/**
 * Graph's `$top` on `groups/{id}/members` in `Invoke-ListGroups`. The endpoint
 * does not page past it, so a result this size may be truncated.
 */
const GROUP_MEMBERS_PAGE_LIMIT = 999;

/** Group fields `Invoke-ListGroups` returns that this service reads. */
interface RawGroupInfo {
  id?: string;
  displayName?: string;
  mail?: string;
  mailNickname?: string;
  mailEnabled?: boolean;
  securityEnabled?: boolean;
  groupTypes?: string[];
  onPremisesSyncEnabled?: boolean | null;
  membershipRule?: string | null;
}

/** A group as the group-membership tools report it. */
export interface GroupSummary {
  id: string;
  displayName?: string;
  mail?: string;
  groupType: GroupKind | 'Unknown';
  dynamicMembership: boolean;
  onPremisesSynced: boolean;
  /** True when membership changes go through Exchange Online rather than Graph. */
  exchangeBacked: boolean;
}

/** One member of a group. */
export interface GroupMemberRow {
  id?: string;
  /** Directory object kind, e.g. `user`, `group`, `device`, `orgContact`. */
  type: string;
  displayName?: string;
  userPrincipalName?: string;
  mail?: string;
}

/** What {@link CippService.listGroupMembers} returns. */
export interface GroupMembersListing {
  tenantFilter: string;
  group: GroupSummary;
  memberCount: number;
  countsByType: Record<string, number>;
  members: GroupMemberRow[];
  warnings?: string[];
}

/** What {@link CippService.addGroupMembers} and {@link CippService.removeGroupMembers} return. */
export interface GroupMembershipChange {
  tenantFilter: string;
  action: 'add' | 'remove';
  group: GroupSummary;
  requested: string[];
  /** `completed` = CIPP reported no failures; `partial` = some members failed. */
  status: 'completed' | 'partial';
  results: string[];
  failures: string[];
  message: string;
}

/** Classify a group exactly as `Get-CIPPGroupType` does, from Graph's flags. */
function classifyGroup(g: RawGroupInfo): GroupKind | 'Unknown' {
  if (Array.isArray(g.groupTypes) && g.groupTypes.includes('Unified')) return 'Microsoft 365';
  if (g.mailEnabled && g.securityEnabled) return 'Mail-Enabled Security';
  if (g.mailEnabled) return 'Distribution List';
  if (g.securityEnabled) return 'Security';
  return 'Unknown';
}

function summariseGroup(g: RawGroupInfo): GroupSummary {
  const groupType = classifyGroup(g);
  return {
    id: String(g.id),
    ...(g.displayName !== undefined ? { displayName: g.displayName } : {}),
    ...(g.mail ? { mail: g.mail } : {}),
    groupType,
    dynamicMembership: Array.isArray(g.groupTypes) && g.groupTypes.includes('DynamicMembership'),
    onPremisesSynced: g.onPremisesSyncEnabled === true,
    exchangeBacked: groupType === 'Distribution List' || groupType === 'Mail-Enabled Security',
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * HTTP client for the CIPP Azure Function App API.
 *
 * All public methods map one-to-one to CIPP Azure Function endpoints.
 * Authentication is handled transparently using the Bearer token supplied
 * at construction time.
 *
 * @example
 * ```ts
 * const svc = new CippService(config, logger);
 * const tenants = await svc.listTenants();
 * ```
 */
export class CippService {
  private readonly baseUrl: string | undefined;
  private readonly apiKey: string | undefined;
  private readonly tokenProvider: TokenProvider | undefined;
  private readonly logger: Logger;

  /**
   * Waits between {@link resolveUserIdentity} attempts (one entry per retry, so
   * `length + 1` attempts in total). Graph can lag behind a just-created
   * account by several seconds. Overridable for tests.
   */
  protected userLookupRetryDelaysMs: readonly number[] = [1000, 3000, 6000];

  /** Overridable so tests can run the retry loop without real waiting. */
  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  constructor(config: CippServiceConfig, logger: Logger) {
    const { baseUrl, apiKey, tenantId, clientId, clientSecret, tokenScope, tokenUrl, tokenScopeFallback } =
      config.cipp;
    this.baseUrl = baseUrl ? baseUrl.replace(/\/$/, '') : undefined;
    this.apiKey = apiKey;
    this.logger = logger;

    // If a static apiKey was supplied, prefer it (backwards-compatible behaviour).
    // Otherwise, if OAuth client-credentials fields are present, build a token
    // provider that will mint CIPP access tokens on demand.
    if (!apiKey && tenantId && clientId && clientSecret) {
      this.tokenProvider = new TokenProvider(
        {
          tenantId,
          clientId,
          clientSecret,
          // `false` must survive; only an explicit false disables the fallback.
          scopeFallback: tokenScopeFallback !== false,
          ...(tokenScope !== undefined ? { scope: tokenScope } : {}),
          ...(tokenUrl !== undefined ? { tokenUrl } : {}),
        },
        logger
      );
    }
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Send an HTTP request to the CIPP API.
   *
   * For GET requests, `params` are serialised as query-string parameters.
   * For all other methods, `body` is serialised as JSON.
   *
   * @param method  - HTTP verb.
   * @param path    - CIPP Function name / path segment appended to `/api/`.
   * @param params  - Optional query parameters (GET) or ignored for non-GET.
   * @param body    - Optional request body (non-GET requests).
   * @returns Parsed JSON response typed as `T`.
   * @throws {McpError} On HTTP errors or network failures.
   */
  private async request<T>(
    method: HttpMethod,
    path: string,
    params?: Record<string, unknown>,
    body?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T> {
    if (!this.baseUrl) {
      throw new McpError(ErrorCode.InvalidParams, 'CIPP_BASE_URL is not configured. Set it in your environment or MCP client config.');
    }
    if (!this.apiKey && !this.tokenProvider) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'CIPP authentication is not configured. Set CIPP_API_KEY, or set CIPP_TENANT_ID + CIPP_CLIENT_ID + CIPP_CLIENT_SECRET for OAuth client-credentials auth.'
      );
    }

    const url = new URL(`${this.baseUrl}/api/${path}`);

    if (method === 'GET' && params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const requestInit: RequestInit = {
      method,
    };

    if (method !== 'GET' && body !== undefined) {
      requestInit.body = JSON.stringify(body);
    }

    if (timeoutMs !== undefined) {
      // Aborts the fetch if the response is not received in time. The abort
      // surfaces as a network error below, which callers can catch per request.
      requestInit.signal = AbortSignal.timeout(timeoutMs);
    }

    // Trace errors can echo message identifiers, addresses and other search fields.
    const isMessageTrace = path === 'ListMessageTrace';
    // Onboarding lookups include user identities in queries and may echo them in errors.
    const groupLookup = path === 'ListGraphRequest' && typeof params?.Endpoint === 'string' &&
      (params.Endpoint.startsWith('groups/') || params.Endpoint.startsWith('users/'));
    const sensitive = groupLookup || ['ListUsers', 'ListSites', 'AddUser'].includes(path);
    const logUrl = sensitive ? url.origin + url.pathname : url.toString();
    const hideErrorDetails = sensitive || isMessageTrace;
    const send = async (bearer: string): Promise<Response> => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
      };
      this.logger.debug('CIPP API request', { method, url: logUrl });
      try {
        return await fetch(url.toString(), { ...requestInit, headers });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error('CIPP API network error', { method, url: logUrl, error: hideErrorDetails ? undefined : message });
        throw new McpError(
          ErrorCode.InternalError,
          isMessageTrace
            ? `Network error communicating with CIPP API (${method} ${path}).`
            : `Network error communicating with CIPP API (${method} ${url.toString()}): ${message}`
        );
      }
    };

    // Captured before the send and passed into the mint, so a concurrent
    // request that pins the other audience cannot change which token this
    // call uses or which audience a 401 retries.
    let attemptedScope: string | undefined;
    let bearer: string;
    if (this.apiKey) {
      bearer = this.apiKey;
    } else {
      attemptedScope = this.tokenProvider!.activeScope;
      bearer = await this.tokenProvider!.getAccessToken(attemptedScope);
    }
    let response = await send(bearer);

    // One shot, and only for 401. The two automatic audiences are
    // api://<clientId>/.default and the legacy <clientId>/.default. A 401
    // clears any pin and retries the same request once with the other one,
    // chosen from the scope that was actually sent, then re-pins whichever
    // succeeds. Any other status is returned as-is. This is not a loop: the
    // alternate is computed once from `attemptedScope`, and the retry is a
    // single extra send even if that also returns 401.
    const fallbackScope =
      !response.ok && response.status === 401 && attemptedScope
        ? this.tokenProvider?.alternateScope(attemptedScope)
        : undefined;
    let retriedAlternate = false;
    if (fallbackScope) {
      retriedAlternate = true;
      // Release the rejected response body before opening the retry.
      await response.text().catch(() => undefined);
      // Drop the pin before the retry so a rejected audience cannot outlive
      // this call. `fallbackScope` was chosen from `attemptedScope`, not from
      // the pin, which another request may already have changed.
      this.tokenProvider!.clearPinnedScope();
      this.logger.warn('CIPP rejected the access token with HTTP 401; retrying once with the other scope', {
        method,
        url: logUrl,
        scope: fallbackScope,
      });
      const alternateBearer = await this.tokenProvider!.getAccessTokenForScope(fallbackScope);
      response = await send(alternateBearer);
      if (response.ok) {
        this.tokenProvider!.pinSuccessfulScope(fallbackScope);
      }
    } else if (response.ok && attemptedScope) {
      this.tokenProvider!.pinSuccessfulScope(attemptedScope);
    }

    if (!response.ok) {
      let responseBody = '';
      try {
        responseBody = await response.text();
      } catch {
        // ignore read errors; we already have the status code
      }
      this.logger.error('CIPP API HTTP error', {
        method,
        url: logUrl,
        status: response.status,
        body: hideErrorDetails ? undefined : responseBody,
      });
      const fallbackNote =
        retriedAlternate && response.status === 401
          ? ` Retried once with scope ${fallbackScope}; that token was also rejected.`
          : '';
      throw new CippHttpError(
        ErrorCode.InternalError,
        isMessageTrace
          ? `CIPP API returned HTTP ${response.status} for ${method} ${path}.`
          : `CIPP API returned HTTP ${response.status} for ${method} ${url.toString()}: ${responseBody}${fallbackNote}`,
        response.status,
        responseBody
      );
    }

    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      // The connection can drop after the status line, with the request already
      // applied upstream. Same class and prefix as a failed send.
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error('CIPP API network error reading response body', { method, url: logUrl, error: hideErrorDetails ? undefined : message });
      throw new McpError(
        ErrorCode.InternalError,
        isMessageTrace
          ? `Network error communicating with CIPP API (${method} ${path}).`
          : `Network error communicating with CIPP API (${method} ${url.toString()}): connection failed while reading the response: ${message}`
      );
    }
    if (text.trim() === '') {
      // Some CIPP endpoints legitimately return HTTP 200 with an empty body.
      // Treat that as "no content" rather than crashing on a JSON parse error.
      return undefined as T;
    }

    try {
      return JSON.parse(text) as T;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new McpError(
        ErrorCode.InternalError,
        // The parser quotes the text around the error, and an AddUser response
        // carries the new password.
        isMessageTrace || path === 'AddUser'
          ? `Failed to parse CIPP API response as JSON (${method} ${path}).`
          : `Failed to parse CIPP API response as JSON (${method} ${url.toString()}): ${message}`
      );
    }
  }

  // -------------------------------------------------------------------------
  // Core
  // -------------------------------------------------------------------------

  /**
   * Ping the CIPP API to verify connectivity and authentication.
   * Calls the `PublicPing` Azure Function.
   */
  async ping<T = unknown>(): Promise<T> {
    return this.request<T>('GET', 'PublicPing');
  }

  /**
   * Retrieve the current CIPP server version.
   * Calls the `GetVersion` Azure Function.
   */
  async getVersion<T = unknown>(): Promise<T> {
    return this.request<T>('GET', 'GetVersion');
  }

  /**
   * List CIPP server logs, optionally filtered by date.
   * Calls the `ListLogs` Azure Function.
   *
   * @param params - Optional filter parameters.
   * @param params.DateFilter - ISO 8601 date string to filter log entries.
   */
  async listLogs<T = unknown>(params?: { DateFilter?: string }): Promise<T> {
    return this.request<T>('GET', 'ListLogs', params as Record<string, unknown>);
  }

  // -------------------------------------------------------------------------
  // Tenants
  // -------------------------------------------------------------------------

  /**
   * List all managed tenants known to CIPP.
   * Calls the `ListTenants` Azure Function with GET.
   *
   * `Invoke-ListTenants` reads `AllTenantSelector` from the query string
   * (`$Request.Query.AllTenantSelector`). When it is `$true`, CIPP prepends
   * the `*All Tenants` row. The flag is not read from the body, so it has to
   * travel as a query parameter — which is also the method CIPP documents.
   *
   * @param params - Optional listing options.
   * @param params.allTenants - When `true`, includes the `*All Tenants` row.
   */
  async listTenants<T = unknown>(params?: { allTenants?: boolean }): Promise<T> {
    const query: Record<string, unknown> = {};
    if (typeof params?.allTenants === 'boolean') {
      query.AllTenantSelector = params.allTenants;
    }
    return this.request<T>('GET', 'ListTenants', query);
  }

  /**
   * Retrieve detailed information for a single tenant.
   * Calls the `ListTenantDetails` Azure Function.
   *
   * @param tenantFilter - The tenant's default domain name or identifier.
   */
  async getTenantDetails<T = unknown>(tenantFilter: string): Promise<T> {
    return this.request<T>('GET', 'ListTenantDetails', { tenantFilter });
  }

  // -------------------------------------------------------------------------
  // Users
  // -------------------------------------------------------------------------

  /**
   * List users within a tenant, with optional search filtering.
   * Calls the `ListUsers` Azure Function.
   *
   * `Invoke-ListUsers` reads only `tenantFilter`, `UserID` and `graphFilter`
   * from the query string — it has never read `searchField` / `searchValue`.
   * Passing those through returned the entire tenant while appearing to
   * filter, so search is translated into a Graph `$filter` instead.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param params       - Optional search parameters.
   * @param params.searchField - Azure AD attribute to search on (e.g. `displayName`).
   * @param params.searchValue - Value to match against the search field.
   */
  async listUsers<T = unknown>(
    tenantFilter: string,
    params?: { searchField?: string; searchValue?: string }
  ): Promise<T> {
    const field = params?.searchField;
    const value = params?.searchValue;

    if ((field === undefined) !== (value === undefined)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'searchField and searchValue must be supplied together. Supplying one alone would silently return every user in the tenant.'
      );
    }

    const query: Record<string, unknown> = { tenantFilter };
    if (field && value) {
      const escaped = value.replace(/'/g, "''");
      // Exact match on the identity fields — a partial UPN or address is
      // rarely what a caller means. displayName keeps prefix matching.
      // Upstream issues the request with -ComplexFilter (ConsistencyLevel:
      // eventual), so startsWith is supported.
      query.graphFilter =
        field === 'displayName'
          ? `startsWith(${field}, '${escaped}')`
          : `${field} eq '${escaped}'`;
    }

    return this.request<T>('GET', 'ListUsers', query);
  }

  /**
   * Create a new user in a tenant.
   * Calls the `AddUser` Azure Function.
   *
   * CIPP's `Invoke-AddUser` BUILDS the account's userPrincipalName by
   * concatenating the body's `username` and `Domain` fields
   * (`New-CippUser.ps1`):
   *
   * ```powershell
   * $UserPrincipalName = "$($UserObj.username)@$($UserObj.Domain ?
   *                        $UserObj.Domain : $UserObj.PrimDomain.value)"
   * ```
   *
   * It never reads a `userPrincipalName` field — the same contract as
   * `Invoke-EditUser` (see {@link resolveUserIdentity}). Forwarding a full
   * UPN therefore yields either `@` (both halves absent) or a doubled
   * `user@domain@domain`, and upstream 500s with "The domain portion of the
   * userPrincipalName property is invalid. You must use one of the verified
   * domain names in your organization." That message reads like a
   * tenant/verified-domain problem, so it sends you auditing domains, DNS and
   * GDAP instead of the request body.
   *
   * Split the UPN here so callers keep one natural `userPrincipalName`
   * argument.
   *
   * Except for the local group safety check, options map to fields `Invoke-AddUser`, `New-CIPPUser` or
   * `New-CIPPUserTask` reads. Upstream answers HTTP 200 even when a step after
   * account creation failed, so the outcome is read from `Results`. When a
   * later step crashes instead, it answers 500 with the account already
   * created; the error says so.
   *
   * @param tenantFilter - Tenant domain or identifier. `allTenants` is refused.
   * @param userData     - User properties to set (displayName, UPN, password, etc.).
   * @param options      - Optional onboarding steps and start time.
   */
  async createUser(
    tenantFilter: string,
    userData: Record<string, unknown>,
    options: OnboardingOptions = {}
  ): Promise<CreateUserResult> {
    const { userPrincipalName, scheduledFor, body } = await this.prepareCreateUser(
      tenantFilter,
      userData,
      options
    );

    let response: Record<string, unknown> | undefined;
    try {
      const raw = await this.request<unknown>('POST', 'AddUser', undefined, body);
      response =
        typeof raw === 'object' && raw !== null && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : { Results: raw };
    } catch (err) {
      throw scheduledFor === undefined ? withAccountMayExistWarning(err, userPrincipalName) : err;
    }

    const copyFrom = response.CopyFrom as { Skipped?: unknown } | null | undefined;
    const skipped = interpretResults(copyFrom?.Skipped).results;
    const failures = onboardingFailures(response.Results, skipped);
    const confirmed = interpretResults(response.Results).results.some((r) => USER_CREATED_RE.test(r));

    let status: CreateUserResult['status'];
    let message: string;
    if (scheduledFor !== undefined && failures.length === 0) {
      status = 'scheduled_unconfirmed';
      message =
        `CIPP was asked to create ${userPrincipalName} at ${scheduledFor}. It reports success even when its ` +
        `scheduler rejected the task, so check cipp_list_scheduled_items before reporting it as scheduled: find ` +
        `"New user creation: ${userPrincipalName}" and confirm its ScheduledTime and Parameters.UserObj match this ` +
        `request. If they differ, an older task with the same name is still in place and this request was discarded; ` +
        `remove the older task in CIPP, then try again. CIPP hides the ` +
        `generated password in the saved task result; after the account is created, use cipp_reset_password to get one.`;
    } else if (failures.length > 0 && confirmed) {
      status = 'partial';
      message =
        `The account ${userPrincipalName} exists, but ${failures.length} step(s) failed. Do NOT create the user ` +
        `again; fix these instead: ${failures.join(' | ')}`;
    } else if (failures.length > 0) {
      status = 'failed';
      message = `CIPP returned HTTP 200 but did not create ${userPrincipalName}: ${failures.join(' | ')}`;
    } else if (confirmed) {
      status = 'created';
      message = `User ${userPrincipalName} created in ${tenantFilter}.`;
    } else {
      status = 'unconfirmed';
      message =
        `CIPP returned HTTP 200 without saying whether ${userPrincipalName} was created. Look the user up before retrying.`;
    }

    return { ...response, status, userPrincipalName, failures, skipped, message };
  }

  /**
   * List the new-user templates saved in CIPP that apply to a tenant: its own,
   * plus those saved for all tenants. Calls the `ListNewUserDefaults` Azure
   * Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   */
  async listUserTemplates(tenantFilter: string): Promise<unknown[]> {
    return objectRows(
      await this.request<unknown>('GET', 'ListNewUserDefaults', { TenantFilter: tenantFilter })
    );
  }

  /** Validate a create request and resolve everything it refers to. Changes nothing. */
  private async prepareCreateUser(
    tenantFilter: string,
    userData: Record<string, unknown>,
    options: OnboardingOptions
  ): Promise<PreparedCreateUser> {
    const { userPrincipalName, ...rest } = userData;
    // PowerShell reads these keys case-insensitively. Only validated options
    // may supply group assignments, and checks must target the same tenant.
    if (Object.keys(rest).some((key) => /^(tenantFilter|AddToGroups|copyFrom|sharePointSites|sharePointSiteRole)$/i.test(key))) {
      throw new McpError(ErrorCode.InvalidParams, 'Use the tenant and onboarding arguments instead of raw CIPP fields.');
    }

    if (typeof userPrincipalName !== 'string' || !userPrincipalName.includes('@')) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `userPrincipalName must be a full UPN of the form user@domain (received ` +
          `${JSON.stringify(userPrincipalName)}). CIPP builds the account's UPN from ` +
          `separate username and Domain fields.`
      );
    }

    const at = userPrincipalName.lastIndexOf('@');
    const username = userPrincipalName.slice(0, at);
    const domain = userPrincipalName.slice(at + 1);

    if (!username || !domain) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `userPrincipalName "${userPrincipalName}" is missing a local part or a domain.`
      );
    }

    if (tenantFilter.trim().toLowerCase() === 'alltenants') {
      throw new McpError(
        ErrorCode.InvalidParams,
        'A user is created in one tenant; allTenants is not supported. Name the tenant domain or ID.'
      );
    }

    const isGuid = (v: string) => GUID_RE.test(v);
    const isAddress = (v: string) => /^[^\s@]+@[^\s@]+$/.test(v);
    const licenses = optionalStringList(options.licenses, 'licenses', isGuid, 'license SKU ids (GUIDs, see cipp_list_licenses)');
    const groupIds = optionalStringList(options.groupIds, 'groupIds', isGuid, 'group object ids (GUIDs, see cipp_list_groups)');
    const allowRoleGroups = options.allowRoleAssignableGroups ?? false;
    if (typeof allowRoleGroups !== 'boolean') {
      throw new McpError(ErrorCode.InvalidParams, 'allowRoleAssignableGroups must be true or false.');
    }
    const aliases = optionalStringList(options.aliases, 'aliases', isAddress, 'full email addresses');
    const sharedMailboxes = optionalStringList(options.sharedMailboxes, 'sharedMailboxes', isAddress, 'mailbox addresses');
    const sharedCalendars = optionalStringList(options.sharedCalendars, 'sharedCalendars', isAddress, 'mailbox addresses');
    const sharePointSites = optionalStringList(options.sharePointSites, 'sharePointSites');

    // Without one, Set-CIPPUserLicense quietly falls back to CIPP's default country.
    if (licenses.length > 0 && !nonEmpty(options.usageLocation)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'licenses requires usageLocation (a two-letter country code such as "US"): Microsoft 365 licenses are assigned per country.'
      );
    }
    if (options.sharePointSiteRole !== undefined) {
      if (sharePointSites.length === 0) {
        throw new McpError(ErrorCode.InvalidParams, 'sharePointSiteRole only applies together with sharePointSites.');
      }
      if (!SHAREPOINT_SITE_ROLES.includes(options.sharePointSiteRole)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `sharePointSiteRole must be one of ${SHAREPOINT_SITE_ROLES.join(', ')}.`
        );
      }
    }

    const hasPassword = nonEmpty(rest.password);
    if (!hasPassword) delete rest.password;

    const scheduled = options.scheduledTime !== undefined ? parseFutureTime(options.scheduledTime) : undefined;
    if (scheduled !== undefined && hasPassword) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Do not send a password with scheduledTime: CIPP keeps it readable in the scheduled task. ' +
          'Omit it, then use cipp_reset_password once the account exists.'
      );
    }

    const body: Record<string, unknown> = { tenantFilter, username, Domain: domain, ...rest };

    // `??` treats an explicit null as not given.
    const mustChange: unknown = options.mustChangePassword ?? undefined;
    if (mustChange !== undefined) {
      if (typeof mustChange !== 'boolean') {
        throw new McpError(ErrorCode.InvalidParams, 'mustChangePassword must be true or false.');
      }
      body.MustChangePass = mustChange;
    } else if (!hasPassword) {
      body.MustChangePass = true;
    }
    if (nonEmpty(options.usageLocation)) body.usageLocation = options.usageLocation.trim();
    if (nonEmpty(options.mobilePhone)) body.mobilePhone = options.mobilePhone.trim();
    if (licenses.length > 0) body.licenses = { value: licenses };
    if (groupIds.length > 0) body.AddToGroups = groupIds.map((value) => ({ value }));
    // Split on whitespace upstream.
    if (aliases.length > 0) body.AddedAliases = aliases.join(' ');
    if (sharedMailboxes.length > 0) body.sharedMailboxes = sharedMailboxes.map((value) => ({ value }));
    if (sharedCalendars.length > 0) body.sharedCalendars = sharedCalendars.map((value) => ({ value }));
    if (scheduled !== undefined) {
      body.Scheduled = { Enabled: true, date: scheduled };
      // Invoke-AddUser names the task from PrimDomain, not Domain.
      body.PrimDomain = { value: domain };
    }

    if (nonEmpty(options.managerId)) {
      const manager = await this.resolveUserIdentity(
        tenantFilter,
        options.managerId.trim(),
        'Nothing was created: the manager could not be found.'
      );
      body.setManager = { value: manager.id };
    }
    let copySourceId: string | undefined;
    if (nonEmpty(options.copyGroupsFrom)) {
      const name = options.copyGroupsFrom.trim();
      const refusal = 'Nothing was created or scheduled. Could not resolve the user given in copyGroupsFrom';
      try {
        const { id } = await this.resolveUserIdentity(tenantFilter, name, refusal);
        if (isGuid(id) && (!isGuid(name) || name.toLowerCase() === id.toLowerCase())) {
          copySourceId = id;
        }
      } catch (error) {
        throw new McpError(ErrorCode.InvalidParams, refusal + httpStatusSuffix(error) + '.');
      }
      if (!copySourceId) throw new McpError(ErrorCode.InvalidParams, refusal + '.');
      body.copyFrom = { value: copySourceId };
    }

    const assignmentIds = new Set(groupIds);
    if (sharePointSites.length > 0) {
      const sites = await this.resolveSharePointSites(tenantFilter, sharePointSites);
      // CIPP grants Visitors and communication site roles through SharePoint
      // REST. Treat unfamiliar templates as potentially group-backed.
      if (options.sharePointSiteRole !== 'Visitors') {
        for (const { addedFields } of sites) {
          const { rootWebTemplate, ownerPrincipalName } = addedFields;
          if (typeof rootWebTemplate === 'string' && /^communication( site)?$/i.test(rootWebTemplate)) continue;
          if (typeof ownerPrincipalName === 'string' && isGuid(ownerPrincipalName)) {
            assignmentIds.add(ownerPrincipalName);
          } else if (!allowRoleGroups) {
            throw new McpError(ErrorCode.InvalidParams,
              'Nothing was created or scheduled. Cannot verify a SharePoint group without its group ID. ' +
              'Set allowRoleAssignableGroups to true only if this access is intended.');
          }
        }
      }
      body.sharePointSites = sites;
      if (options.sharePointSiteRole !== undefined) {
        body.sharePointSiteRole = { value: options.sharePointSiteRole };
      }
    }

    if (!allowRoleGroups) {
      await this.checkOnboardingGroups(tenantFilter, assignmentIds, copySourceId);
    }

    const scheduledFor = scheduled !== undefined ? new Date(scheduled * 1000).toISOString() : undefined;
    if (allowRoleGroups) {
      let copiedGroupsIncomplete = false;
      if (copySourceId) {
        const { rows, complete } = await this.readOnboardingGroups(
          tenantFilter, `users/${copySourceId}/memberOf/microsoft.graph.group`
        );
        copiedGroupsIncomplete = !complete;
        for (const row of rows) {
          const { id, CippStatus } = asRecord(row);
          if (typeof id === 'string' && GUID_RE.test(id)) assignmentIds.add(id);
          else copiedGroupsIncomplete = true;
          if (CippStatus !== undefined && CippStatus !== 'Good') copiedGroupsIncomplete = true;
        }
      }
      this.logger.info('cipp_create_user allowRoleAssignableGroups enabled', {
        groupIds: [...assignmentIds],
        ...(copiedGroupsIncomplete ? { copiedGroupsIncomplete: true } : {}),
      });
    }

    return {
      userPrincipalName,
      ...(scheduledFor !== undefined ? { scheduledFor } : {}),
      body,
    };
  }

  private async readOnboardingGroups(
    tenantFilter: string, endpoint: string
  ): Promise<{ rows: unknown[]; complete: boolean; statusSuffix?: string }> {
    try {
      const response = await this.request<{ Results?: unknown; Metadata?: Record<string, unknown> }>(
        'GET', 'ListGraphRequest', { tenantFilter, Endpoint: endpoint, $select: 'id,displayName,isAssignableToRole' }
      );
      const rows = response?.Results;
      const metadata = response?.Metadata;
      if (!Array.isArray(rows)) return { rows: [], complete: false };
      const complete = !!metadata && typeof metadata === 'object' && !Array.isArray(metadata) &&
        (metadata.Queued === undefined || metadata.Queued === false) && metadata.nextLink == null;
      // PowerShell can serialize an empty membership collection as [null].
      return { rows: rows.length === 1 && rows[0] === null ? [] : rows, complete };
    } catch (error) {
      return { rows: [], complete: false, statusSuffix: httpStatusSuffix(error) };
    }
  }

  private async checkOnboardingGroups(
    tenantFilter: string,
    groupIds: Set<string>,
    sourceId?: string
  ): Promise<void> {
    const blocked = new Set<string>();
    const unknown = new Set<string>();

    const check = async (endpoint: string, target: string, expectedId?: string) => {
      const { rows, complete, statusSuffix = '' } = await this.readOnboardingGroups(tenantFilter, endpoint);
      if (!complete || (expectedId && rows.length !== 1)) {
        unknown.add(target + statusSuffix);
        return;
      }

      for (const row of rows) {
        const { id, displayName, CippStatus, isAssignableToRole } = asRecord(row);
        if (
          typeof id !== 'string' || !GUID_RE.test(id) ||
          (expectedId && id.toLowerCase() !== expectedId.toLowerCase())
        ) {
          unknown.add(target);
          continue;
        }
        const label = nonEmpty(displayName) ? `${displayName} (${id})` : id;
        // Graph's explicit null means the immutable flag was never set. A missing flag is unknown.
        if (
          (CippStatus !== undefined && CippStatus !== 'Good') ||
          (typeof isAssignableToRole !== 'boolean' && isAssignableToRole !== null)
        ) {
          unknown.add(expectedId ? label : `${label} from ${target}`);
        } else if (isAssignableToRole === true) {
          blocked.add(label);
        }
      }
    };

    for (const id of groupIds) await check(`groups/${id}`, id, id);
    if (sourceId) {
      await check(`users/${sourceId}/memberOf/microsoft.graph.group`, 'the user given in copyGroupsFrom');
    }
    if (blocked.size || unknown.size) {
      const reasons = [];
      if (blocked.size) reasons.push(`Role-assignable groups can grant admin roles: ${[...blocked].join(', ')}.`);
      if (unknown.size) reasons.push(`Could not verify role-assignability for ${[...unknown].join(', ')}. Check CIPP.Core.Read.`);
      throw new McpError(ErrorCode.InvalidParams,
        `Nothing was created or scheduled. ${reasons.join(' ')} Set allowRoleAssignableGroups to true only if this access is intended.`);
    }
  }

  /**
   * Look up SharePoint sites by URL and return them in the shape
   * `New-CIPPUserTask` reads. It needs the site's template to choose between
   * the Microsoft 365 group behind the site and the site's own role groups.
   *
   * `ownerPrincipalName` carries the group. ListSites' `groupId` is preferred
   * because its `ownerPrincipalName` comes from Graph's usage report, which is
   * a hash when the tenant conceals names in reports. A hash is left out, so
   * that CIPP looks the group up from the site URL instead.
   */
  private async resolveSharePointSites(
    tenantFilter: string,
    urls: string[]
  ): Promise<Array<{ value: string; addedFields: Record<string, unknown> }>> {
    const normalise = (url: string) => url.trim().replace(/\/+$/, '').toLowerCase();
    let rows: Record<string, unknown>[];
    try {
      rows = objectRows(
        await this.request<unknown>('GET', 'ListSites', { TenantFilter: tenantFilter, Type: 'SharePointSiteUsage' })
      );
    } catch (error) {
      throw new McpError(ErrorCode.InvalidParams,
        `Nothing was created or scheduled. Could not resolve SharePoint sites${httpStatusSuffix(error)}.`);
    }
    return urls.map((url) => {
      const matches = rows.filter((r) => typeof r.webUrl === 'string' && normalise(r.webUrl) === normalise(url));
      if (matches.length !== 1) {
        throw new McpError(
          ErrorCode.InvalidParams,
          'Nothing was created or scheduled. Could not resolve a unique SharePoint site. Pass the full site URL.'
        );
      }
      const [site] = matches;
      const groupId =
        typeof site.groupId === 'string' && GUID_RE.test(site.groupId) && !/^[0-]+$/.test(site.groupId)
          ? site.groupId
          : undefined;
      const owner =
        typeof site.ownerPrincipalName === 'string' && site.ownerPrincipalName.includes('@')
          ? site.ownerPrincipalName
          : undefined;
      return {
        value: site.webUrl as string,
        addedFields: {
          rootWebTemplate: site.rootWebTemplate ?? (groupId ? 'Group' : undefined),
          ownerPrincipalName: groupId ?? owner,
        },
      };
    });
  }

  /**
   * Resolve a user's full identity (object id + current UPN halves) from a
   * UPN or object id. Required by {@link editUser}: CIPP's `Invoke-EditUser`
   * REBUILDS the account's userPrincipalName on every call from the body's
   * `username` + `Domain` fields — it never reads a `userPrincipalName`
   * field. Editing without the current identity halves does not fail safe;
   * it renames the account (or 500s with "The domain portion of the
   * userPrincipalName property is invalid").
   *
   * Uses ListUsers' `UserID` / `graphFilter` params (the only two
   * Invoke-ListUsers actually reads) so this costs one narrow lookup, not a
   * tenant dump.
   */
  private async resolveUserIdentity(
    tenantFilter: string,
    upnOrId: string,
    reason: string
  ): Promise<{ id: string; userPrincipalName: string; username: string; domain: string }> {
    const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const byId = GUID_RE.test(upnOrId);

    const delays = this.userLookupRetryDelaysMs;
    const attempts = delays.length + 1;

    for (let attempt = 1; ; attempt++) {
      let list: Array<Record<string, unknown>> = [];
      let notFound = false;
      let lastStatus: number | undefined;
      try {
        const rows = await this.request<Array<Record<string, unknown>>>('GET', 'ListUsers', {
          tenantFilter,
          ...(byId
            ? { UserID: upnOrId }
            : { graphFilter: `userPrincipalName eq '${upnOrId.replace(/'/g, "''")}'` }),
        });
        list = Array.isArray(rows) ? rows : [];
      } catch (err) {
        // "Not there yet" is an HTTP 404, or a 5xx whose body is Graph's
        // not-found (see isUserNotFoundYet). Everything else bubbles on the
        // first attempt.
        if (isUserNotFoundYet(err)) {
          notFound = true;
          lastStatus = err.status;
        } else {
          throw err;
        }
      }

      const match = byId
        ? list[0]
        : list.find(
            (u) =>
              typeof u.userPrincipalName === 'string' &&
              u.userPrincipalName.toLowerCase() === upnOrId.toLowerCase()
          );

      const upn = typeof match?.userPrincipalName === 'string' ? match.userPrincipalName : undefined;
      const id = typeof match?.id === 'string' ? match.id : undefined;

      if (!notFound && upn && id && upn.includes('@')) {
        const at = upn.lastIndexOf('@');
        return { id, userPrincipalName: upn, username: upn.slice(0, at), domain: upn.slice(at + 1) };
      }

      if (attempt >= attempts) {
        const waitedSeconds = Math.round(delays.reduce((a, b) => a + b, 0) / 1000);
        throw new McpError(
          ErrorCode.InvalidParams,
          `Could not resolve user "${upnOrId}" to a current UPN in tenant ${tenantFilter}. ${reason} ` +
            `Tried ${attempts} times over ~${waitedSeconds}s. A just-created account can take longer to ` +
            `appear in Microsoft Graph; if this user was created moments ago, retry shortly.` +
            (lastStatus !== undefined ? ` Last upstream status: HTTP ${lastStatus}.` : '')
        );
      }

      const delay = delays[attempt - 1];
      this.logger.debug('User not yet visible in ListUsers; retrying', { attempt, delayMs: delay });
      await this.sleep(delay);
    }
  }

  /**
   * Update properties of an existing user, and optionally its licenses.
   * Calls the `EditUser` Azure Function.
   *
   * @param tenantFilter   - Tenant domain or identifier.
   * @param userId         - Object id or UPN of the user to update.
   * @param userData       - User properties to update.
   * @param licenseOptions - Optional license add/replace/remove. Upstream
   *                         reads licenses as `[{ value: skuId }]` objects
   *                         plus a `removeLicenses` boolean (Invoke-EditUser
   *                         line 25 / 104–144).
   */
  async editUser<T = unknown>(
    tenantFilter: string,
    userId: string,
    userData: Record<string, unknown>,
    licenseOptions?: { licenses?: string[]; removeLicenses?: boolean }
  ): Promise<T> {
    const identity = await this.resolveUserIdentity(
      tenantFilter,
      userId,
      'Refusing to edit: CIPP rebuilds and re-writes userPrincipalName on every EditUser call, so editing without the account\'s current UPN would rename it.'
    );

    const body: Record<string, unknown> = {
      tenantFilter,
      id: identity.id,
      username: identity.username,
      Domain: identity.domain,
      ...userData,
    };

    if (licenseOptions?.licenses && licenseOptions.licenses.length > 0) {
      if (licenseOptions.removeLicenses === true) {
        throw new McpError(
          ErrorCode.InvalidParams,
          'licenses and removeLicenses=true are mutually exclusive. removeLicenses strips every assigned SKU and ignores the licenses list.'
        );
      }
      body.licenses = licenseOptions.licenses.map((skuId) => ({ value: skuId }));
      body.removeLicenses = false;
    } else if (licenseOptions?.removeLicenses !== undefined) {
      body.removeLicenses = licenseOptions.removeLicenses;
    }

    const response = await this.request<{ Results?: unknown }>('PATCH', 'EditUser', undefined, body);

    // Set-CIPPUser swallows its own exceptions and reports them as strings in
    // Results, so EditUser returns HTTP 200 on failure. Parse, never assume.
    const { results, failures } = interpretResults(response?.Results);

    return {
      status: failures.length > 0 ? 'failed' : 'edited',
      userPrincipalName: identity.userPrincipalName,
      results,
      failures,
      message:
        failures.length > 0
          ? `CIPP returned HTTP 200 but reported failures editing ${identity.userPrincipalName}. Do NOT report success to the caller: ${failures.join(' | ')}`
          : `User ${identity.userPrincipalName} edited in ${tenantFilter}.`,
    } as T;
  }

  /**
   * Disable a user account, preventing sign-in.
   * Calls the `ExecDisableUser` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param userId       - Azure AD object ID of the user to disable.
   */
  async disableUser<T = unknown>(tenantFilter: string, userId: string): Promise<T> {
    return this.request<T>('POST', 'ExecDisableUser', undefined, {
      tenantFilter,
      ID: userId,
    });
  }

  /**
   * Reset a user's password.
   * Calls the `ExecResetPass` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param userId       - Azure AD object ID of the user.
   * @param mustChange   - When true, CIPP sets forceChangePasswordNextSignIn
   *                       (request body `MustChange`). Defaults to false to
   *                       match ExecResetPass when the flag is omitted.
   *
   * CIPP's `Set-CIPPResetPassword` always generates the password itself
   * (`New-passwordString`) and ignores any supplied one, so none is sent. The
   * response carries the generated password, or a PWPush link when PWPush is
   * enabled in CIPP; treat it as a secret.
   */
  async resetPassword<T = unknown>(
    tenantFilter: string,
    userId: string,
    mustChange = false
  ): Promise<T> {
    return this.request<T>('POST', 'ExecResetPass', undefined, {
      tenantFilter,
      ID: userId,
      MustChange: mustChange,
    });
  }

  /**
   * Reset all registered MFA methods for a user.
   * Calls the `ExecResetMFA` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param userId       - Azure AD object ID of the user.
   */
  async resetMFA<T = unknown>(tenantFilter: string, userId: string): Promise<T> {
    return this.request<T>('POST', 'ExecResetMFA', undefined, {
      tenantFilter,
      ID: userId,
    });
  }

  /**
   * Revoke all active sign-in sessions for a user.
   * Calls the `ExecRevokeSessions` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param userId       - Azure AD object ID of the user.
   */
  async revokeSessions<T = unknown>(tenantFilter: string, userId: string): Promise<T> {
    return this.request<T>('POST', 'ExecRevokeSessions', undefined, {
      tenantFilter,
      ID: userId,
    });
  }

  /**
   * Offboard a user by queueing CIPP's offboarding job.
   * Calls the `ExecOffboardUser` Azure Function.
   *
   * `Invoke-ExecOffboardUser` reads `$Request.Body.user.value` and hands every
   * remaining body property to `Invoke-CIPPOffboardingJob` as its options
   * object, so both the user list and the action names have to match CIPP
   * exactly. The previous payload (`ID` plus four invented option names)
   * matched nothing: newer CIPP rejects it with a 400, older CIPP returns
   * HTTP 200 having queued a job that runs no actions at all.
   *
   * The result reports `queued`, never `offboarded` — CIPP returns success on
   * task *creation* and never waits for the job to finish.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param userId       - Object id or UPN of the user to offboard.
   * @param options      - Offboarding actions, keyed by CIPP's own action names.
   */
  async offboardUser<T = unknown>(
    tenantFilter: string,
    userId: string,
    options?: Record<string, unknown>
  ): Promise<T> {
    // The offboarding tasks anchor Exchange and MFA operations on the UPN, so
    // resolve an object id to the account's current UPN before queueing.
    const identity = await this.resolveUserIdentity(
      tenantFilter,
      userId,
      'Refusing to queue offboarding: the offboarding job anchors its Exchange and MFA operations on the account\'s current UPN.'
    );
    const opts = options ?? {};

    const body: Record<string, unknown> = {
      tenantFilter,
      // Read as `$Request.Body.user.value`. Older CIPP resolves nothing from
      // bare UPN strings, so always send the { value } shape.
      user: [{ value: identity.userPrincipalName }],
    };
    const actions: string[] = [];

    for (const action of OFFBOARD_BOOLEAN_ACTIONS) {
      if (opts[action] === true) {
        body[action] = true;
        actions.push(action);
      }
    }
    for (const action of OFFBOARD_COLLECTION_ACTIONS) {
      const value = opts[action];
      if (Array.isArray(value) && value.length > 0) {
        body[action] = value;
        actions.push(action);
      }
    }
    if (nonEmpty(opts.forward)) {
      // Read as `$Options.forward.value` — a bare string forwards to nothing.
      body.forward = { value: opts.forward.trim() };
      body.KeepCopy = opts.KeepCopy === true;
      actions.push('forward');
    }
    if (nonEmpty(opts.OOO)) {
      body.OOO = opts.OOO;
      actions.push('OOO');
    }

    if (actions.length === 0) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'No offboarding actions were selected. CIPP queues the job and returns HTTP 200 either way, so an empty action set reports success while doing nothing. Enable at least one action (e.g. RemoveLicenses, DisableSignIn, RevokeSessions).'
      );
    }

    const response = await this.request<{ Results?: unknown }>(
      'POST',
      'ExecOffboardUser',
      undefined,
      body
    );
    const { results, failures } = interpretResults(response?.Results);

    return {
      status: failures.length > 0 ? 'failed' : 'queued',
      userPrincipalName: identity.userPrincipalName,
      actions,
      results,
      failures,
      message:
        failures.length > 0
          ? `CIPP returned HTTP 200 but reported failures queueing offboarding for ${identity.userPrincipalName}. Do NOT report success to the caller: ${failures.join(' | ')}`
          : `Offboarding QUEUED for ${identity.userPrincipalName} in ${tenantFilter} with ${actions.length} action(s): ${actions.join(', ')}. CIPP reports success on task creation, not completion — confirm the outcome in CIPP's Offboarding view before telling the caller the account is offboarded.`,
    } as T;
  }

  /**
   * List devices registered to a specific user.
   * Calls the `ListUserDevices` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param userId       - Azure AD object ID of the user.
   */
  async listUserDevices<T = unknown>(tenantFilter: string, userId: string): Promise<T> {
    return this.request<T>('GET', 'ListUserDevices', { tenantFilter, userId });
  }

  /**
   * List group memberships for a specific user.
   * Calls the `ListUserGroups` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param userId       - Azure AD object ID of the user.
   */
  async listUserGroups<T = unknown>(tenantFilter: string, userId: string): Promise<T> {
    return this.request<T>('GET', 'ListUserGroups', { tenantFilter, userId });
  }

  /**
   * List a user's most recent interactive sign-ins, newest first.
   * Calls the `ListUserSigninLogs` Azure Function.
   *
   * `Invoke-ListUserSigninLogs` reads exactly three query parameters —
   * `tenantFilter`, `UserID` and `top` — and interpolates `UserID` unescaped
   * into Graph's `$filter=(userId eq '<UserID>')`. Graph's `userId` is the
   * Entra *object id*: a UPN there matches nothing and comes back as an empty,
   * successful page, indistinguishable from "this user has not signed in".
   * So the user is always resolved first — a UPN to its object id, and an
   * object id checked to exist — and only the resolved GUID is sent.
   *
   * Upstream fetches one page (`-noPagination $true`), with no all-tenants
   * branch. On failure it returns HTTP 500 with the body
   * `["Failed to retrieve Sign In report for user <id> : Error: <reason>"]`.
   *
   * @param tenantFilter - Tenant domain or GUID. `allTenants` is not supported.
   * @param upnOrId      - UPN or Entra object id of the user.
   * @param params.top   - Sign-ins to return, 1–1000. Defaults to 50, as upstream does.
   */
  async listUserSigninLogs(
    tenantFilter: string,
    upnOrId: string,
    params: { top?: number } = {}
  ): Promise<UserSigninLogListing> {
    if (tenantFilter.trim().toLowerCase() === 'alltenants') {
      throw new McpError(
        ErrorCode.InvalidParams,
        "cipp_list_user_signin_logs reads one user's sign-ins in one tenant; allTenants is not " +
          "supported (Invoke-ListUserSigninLogs has no all-tenants branch). Name the user's own " +
          'tenant. For tenant-wide sign-ins, use the Sign-Ins report in CIPP ' +
          '(ListSignIns / ListGraphRequest with Endpoint=auditLogs/signIns).'
      );
    }

    const top = params.top ?? SIGNIN_LOGS_DEFAULT_TOP;
    if (!Number.isInteger(top) || top < 1 || top > SIGNIN_LOGS_MAX_TOP) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `top must be an integer between 1 and ${SIGNIN_LOGS_MAX_TOP}; got ${params.top}.`
      );
    }

    const identity = await this.resolveUserIdentity(
      tenantFilter,
      upnOrId,
      'Sign-in logs are filtered by Entra object id, which could not be determined — ' +
        'querying without it would return an empty page that reads as "no sign-ins".'
    );

    let raw: unknown;
    try {
      raw = await this.request<unknown>('GET', 'ListUserSigninLogs', {
        tenantFilter,
        UserID: identity.id,
        top,
      });
    } catch (err) {
      if (err instanceof McpError && SIGNIN_PREMIUM_REQUIRED_RE.test(err.message)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `Tenant ${tenantFilter} cannot serve sign-in logs through the API: Microsoft Graph ` +
            'requires an Entra ID P1 or P2 licence in the tenant for auditLogs/signIns. ' +
            `Upstream said: ${err.message}`
        );
      }
      throw err;
    }

    // Success is a bare array of Graph signIn objects. An empty page comes back
    // as `[]` or `[null]` (PowerShell's `@($null)`), so nulls are dropped
    // rather than read as rows. A string in the array is upstream failure text
    // under a 200 — never let that pass as "no sign-ins".
    const entries = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
    const strings = entries.filter((e) => typeof e === 'string');
    if (strings.length > 0) {
      const { results, failures } = interpretResults(strings);
      throw new McpError(
        ErrorCode.InternalError,
        `CIPP ListUserSigninLogs returned a message instead of sign-in records for user ` +
          `${identity.id}: ${(failures.length > 0 ? failures : results).join('; ')}`
      );
    }

    const signIns = entries
      .filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null)
      .map(normaliseSignIn);

    const countries = [
      ...new Set(
        entries
          .map((e) => asRecord(asRecord(e).location).countryOrRegion)
          .filter(nonEmpty)
      ),
    ].sort();
    const times = signIns.map((s) => s.time).filter(nonEmpty).sort();

    const warnings: string[] = [];
    if (signIns.length === 0) {
      warnings.push(
        `No interactive sign-ins were returned for ${identity.userPrincipalName}. Entra retains ` +
          'sign-in logs for 30 days, and this endpoint returns interactive sign-ins only — ' +
          'non-interactive, service-principal and managed-identity sign-ins are not included.'
      );
    } else if (signIns.length >= top) {
      warnings.push(
        `Returned the ${top} most recent sign-ins, which is the limit requested; older ` +
          `sign-ins may exist. Raise top (maximum ${SIGNIN_LOGS_MAX_TOP}) to see further back.`
      );
    }

    return {
      tenantFilter,
      userId: identity.id,
      userPrincipalName: identity.userPrincipalName,
      requested: top,
      returned: signIns.length,
      summary: {
        successful: signIns.filter((s) => s.status === 'success').length,
        failed: signIns.filter((s) => s.status === 'failure').length,
        distinctIpAddresses: new Set(signIns.map((s) => s.ipAddress).filter(nonEmpty)).size,
        countries,
        newest: times[times.length - 1],
        oldest: times[0],
      },
      ...(warnings.length > 0 && { warnings }),
      signIns,
    };
  }

  /**
   * Run a Business Email Compromise (BEC) check for a user.
   * Calls the `ExecBECCheck` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param userId       - Azure AD object ID of the user to check.
   */
  async becCheck<T = unknown>(tenantFilter: string, userId: string): Promise<T> {
    return this.request<T>('GET', 'ExecBECCheck', { tenantFilter, userId });
  }

  /**
   * List MFA registration status for all users in a tenant.
   * Calls the `ListMFAUsers` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   */
  async listMfaUsers<T = unknown>(tenantFilter: string): Promise<T> {
    return this.request<T>('GET', 'ListMFAUsers', { tenantFilter });
  }

  // -------------------------------------------------------------------------
  // Groups
  // -------------------------------------------------------------------------

  /**
   * List Azure AD groups in a tenant, with optional search filtering.
   * Calls the `ListGroups` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param params       - Optional search parameters.
   * @param params.search - Free-text search string to filter groups.
   */
  async listGroups<T = unknown>(
    tenantFilter: string,
    params?: { search?: string }
  ): Promise<T> {
    return this.request<T>('GET', 'ListGroups', { tenantFilter, ...params });
  }

  /**
   * Create a new Azure AD group in a tenant.
   * Calls the `AddGroup` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param groupData    - Group properties (displayName, groupType, etc.).
   */
  async createGroup<T = unknown>(
    tenantFilter: string,
    groupData: Record<string, unknown>
  ): Promise<T> {
    return this.request<T>('POST', 'AddGroup', undefined, { tenantFilter, ...groupData });
  }

  /**
   * Resolve a group reference to its object id.
   *
   * `Invoke-ListGroups?groupID=` and `Invoke-ExecGroupMembers` both address the
   * group by object id (Graph `groups/{id}`), so a display name or mail
   * address is looked up in the tenant's group list first. The match is exact
   * (case-insensitive), tried against display name, then mail address, then
   * mail nickname, and the first field that matches must match exactly one
   * group: guessing between two groups would change membership on the wrong
   * one.
   */
  private async resolveGroupId(tenantFilter: string, group: string): Promise<string> {
    if (!nonEmpty(group)) {
      throw new McpError(ErrorCode.InvalidParams, 'groupId is required: an object id, or an exact display name, mail address or mail nickname.');
    }
    const wanted = group.trim();
    if (GUID_RE.test(wanted)) return wanted;

    const listing = await this.request<unknown>('GET', 'ListGroups', { tenantFilter });
    const rows = (Array.isArray(listing) ? listing : []) as RawGroupInfo[];
    const needle = wanted.toLowerCase();
    const named = rows.filter((g) => g.id);
    // Tiered, so a group whose nickname happens to equal another group's name
    // cannot make a plain display-name lookup ambiguous: the first field that
    // matches anything decides.
    let matches: RawGroupInfo[] = [];
    for (const field of ['displayName', 'mail', 'mailNickname'] as const) {
      matches = named.filter((g) => {
        const v = g[field];
        return typeof v === 'string' && v.trim().toLowerCase() === needle;
      });
      if (matches.length > 0) break;
    }

    if (matches.length === 1) return String(matches[0].id);
    if (matches.length === 0) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `No group in ${tenantFilter} has the display name, mail address or mail nickname "${wanted}". ` +
          'Pass the group\'s object id, or find it with cipp_list_groups.'
      );
    }
    const candidates = matches
      .slice(0, 10)
      .map((g) => `${g.displayName ?? '(no name)'} [${classifyGroup(g)}] ${g.id}`)
      .join('; ');
    throw new McpError(
      ErrorCode.InvalidParams,
      `"${wanted}" matches ${matches.length} groups in ${tenantFilter}, so none was changed or read. ` +
        `Pass the object id of the one you mean: ${candidates}.`
    );
  }

  /**
   * Read one group (and, optionally, its members) through `ListGroups`.
   *
   * With `groupID` set, `Invoke-ListGroups` sends one Graph bulk request and
   * returns `{ groupInfo, members, owners, ... }`. A sub-request that fails
   * does not fail the call: a group that does not exist comes back as HTTP 200
   * with `groupInfo` holding Graph's error object and `members` empty, which
   * reads exactly like an empty group. The missing `id` is the only tell, so
   * it is checked here.
   *
   * `groupType` is deliberately not sent: upstream only uses it to make extra
   * Exchange calls this service has no use for.
   */
  private async readGroup(
    tenantFilter: string,
    groupId: string,
    withMembers: boolean
  ): Promise<{ group: RawGroupInfo; members: Record<string, unknown>[] }> {
    const raw = await this.request<unknown>('GET', 'ListGroups', {
      tenantFilter,
      groupID: groupId,
      ...(withMembers ? { members: true } : {}),
    });
    const body = (Array.isArray(raw) ? raw[0] : raw) as
      | { groupInfo?: RawGroupInfo & { error?: { message?: string; code?: string } }; members?: unknown }
      | undefined;
    const info = body?.groupInfo;
    if (!info || !info.id) {
      const reason = info?.error?.message ?? info?.error?.code;
      throw new McpError(
        ErrorCode.InvalidParams,
        `Group ${groupId} was not found in ${tenantFilter}` +
          (reason ? ` (Graph: ${reason})` : '') +
          '. An empty member list would be misleading, so nothing was returned. ' +
          'Check the id with cipp_list_groups.'
      );
    }
    // A real group always comes back with a members array (possibly empty). A
    // missing one means the members read did not return, which must not be
    // reported as "no members": that would pass an unverified revocation off as
    // a confirmed one. A lone object is how PowerShell may serialise one row.
    const rawMembers = body?.members;
    if (withMembers && (rawMembers === undefined || rawMembers === null || typeof rawMembers !== 'object')) {
      throw new McpError(
        ErrorCode.InternalError,
        `CIPP returned group ${groupId} without a usable member list, so its membership could not be read. ` +
          'An empty list would be misleading; retry, and check the group in the Microsoft 365 or Exchange admin centre if it persists.'
      );
    }
    const memberList = Array.isArray(rawMembers) ? rawMembers : rawMembers ? [rawMembers] : [];
    const members = (memberList as Record<string, unknown>[]).filter((m) => m && typeof m === 'object');
    return { group: info, members };
  }

  /**
   * List the members of a group, whatever its type.
   * Calls `ListGroups` with `groupID` and `members=true`
   * (`Invoke-ListGroups.ps1`, role Identity.Group.Read).
   *
   * Graph's `groups/{id}/members` answers for Microsoft 365 groups, security
   * groups, distribution lists and mail-enabled security groups alike; only
   * *writing* membership differs by type. Members can be users, contacts,
   * devices or nested groups, so each row carries its directory object type.
   *
   * @param tenantFilter - Tenant domain or id (`allTenants` is not supported).
   * @param group        - Group object id, or an exact display name / mail address.
   */
  async listGroupMembers(tenantFilter: string, group: string): Promise<GroupMembersListing> {
    this.assertSingleTenant(tenantFilter);
    const groupId = await this.resolveGroupId(tenantFilter, group);
    const { group: info, members } = await this.readGroup(tenantFilter, groupId, true);

    const rows: GroupMemberRow[] = members.map((m) => {
      const odataType = typeof m['@odata.type'] === 'string' ? (m['@odata.type'] as string) : '';
      const type = odataType.replace(/^#microsoft\.graph\./, '') || (m.userPrincipalName ? 'user' : 'directoryObject');
      const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
      return {
        ...(str(m.id) ? { id: str(m.id) } : {}),
        type,
        ...(str(m.displayName) ? { displayName: str(m.displayName) } : {}),
        ...(str(m.userPrincipalName) ? { userPrincipalName: str(m.userPrincipalName) } : {}),
        ...(str(m.mail) ? { mail: str(m.mail) } : {}),
      };
    });
    rows.sort((a, b) =>
      (a.displayName ?? a.userPrincipalName ?? '').localeCompare(b.displayName ?? b.userPrincipalName ?? '')
    );

    const countsByType: Record<string, number> = {};
    for (const r of rows) countsByType[r.type] = (countsByType[r.type] ?? 0) + 1;

    const summary = summariseGroup(info);
    const warnings: string[] = [];
    if (rows.length >= GROUP_MEMBERS_PAGE_LIMIT) {
      warnings.push(
        `CIPP reads at most ${GROUP_MEMBERS_PAGE_LIMIT} members in one request and does not page past it, ` +
          'so this list may be truncated. Confirm the full membership in the Microsoft 365 or Exchange admin centre.'
      );
    }
    if (summary.dynamicMembership) {
      warnings.push('This is a dynamic-membership group: members come from its rule and cannot be added or removed by hand.');
    }

    return {
      tenantFilter,
      group: summary,
      memberCount: rows.length,
      countsByType,
      members: rows,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /** `allTenants` has no meaning for a single group, and CIPP would mis-route it. */
  private assertSingleTenant(tenantFilter: string): void {
    if (!nonEmpty(tenantFilter)) {
      throw new McpError(ErrorCode.InvalidParams, 'tenantFilter is required.');
    }
    if (/^all\s*tenants$/i.test(tenantFilter.trim())) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'allTenants is not supported for group membership: a group belongs to exactly one tenant. Pass that tenant\'s domain or id.'
      );
    }
  }

  /**
   * Add members to a group.
   * Calls `ExecGroupMembers` with `action: "addMember"`.
   *
   * Upstream (`Invoke-ExecGroupMembers` -> `Add-CIPPGroupMember`, CIPP 10.9.0+)
   * classifies the group itself and routes by type: Microsoft 365 and plain
   * security groups go through Graph (`POST groups/{id}/members/$ref`);
   * distribution lists and mail-enabled security groups go through Exchange
   * Online (`Add-DistributionGroupMember`), because Graph refuses to change
   * them. Members are resolved from object id, UPN or mail address.
   *
   * @param tenantFilter - Tenant domain or id.
   * @param group        - Group object id, or an exact display name / mail address.
   * @param members      - Object ids, UPNs or mail addresses to add.
   */
  async addGroupMembers(tenantFilter: string, group: string, members: string[]): Promise<GroupMembershipChange> {
    return this.changeGroupMembers('add', tenantFilter, group, members);
  }

  /**
   * Remove members from a group.
   * Calls `ExecGroupMembers` with `action: "removeMember"` (`Remove-CIPPGroupMember`).
   * Routing by group type is the same as {@link addGroupMembers}.
   */
  async removeGroupMembers(tenantFilter: string, group: string, members: string[]): Promise<GroupMembershipChange> {
    return this.changeGroupMembers('remove', tenantFilter, group, members);
  }

  private async changeGroupMembers(
    action: 'add' | 'remove',
    tenantFilter: string,
    group: string,
    members: string[]
  ): Promise<GroupMembershipChange> {
    this.assertSingleTenant(tenantFilter);
    if (!nonEmpty(group)) {
      throw new McpError(ErrorCode.InvalidParams, 'group is required: an object id, or an exact display name or mail address.');
    }
    if (!Array.isArray(members) || members.some((m) => !nonEmpty(m))) {
      throw new McpError(ErrorCode.InvalidParams, 'members must be a list of object ids, UPNs or mail addresses.');
    }
    const requested = [...new Set(members.map((m) => m.trim()))];
    if (requested.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, 'members must name at least one user.');
    }
    if (requested.length > GROUP_MEMBERS_MAX_PER_CALL) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `At most ${GROUP_MEMBERS_MAX_PER_CALL} members per call; got ${requested.length}. Split the request.`
      );
    }

    // Resolve and classify the group before any write. A name resolves to a
    // unique id, a missing group is refused rather than reported as a change,
    // and the type tells the caller which path CIPP will take.
    const groupId = await this.resolveGroupId(tenantFilter, group);
    const { group: info } = await this.readGroup(tenantFilter, groupId, false);
    const summary = summariseGroup(info);
    const verb = action === 'add' ? 'add to' : 'remove from';

    if (summary.dynamicMembership) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `"${summary.displayName ?? groupId}" is a dynamic-membership group, so members cannot be ${action === 'add' ? 'added' : 'removed'} by hand: ` +
          'its rule decides who belongs. Change the membership rule in Entra instead. Nothing was changed.'
      );
    }

    let response: { Results?: unknown };
    try {
      response = await this.request<{ Results?: unknown }>('POST', 'ExecGroupMembers', undefined, {
        action: action === 'add' ? 'addMember' : 'removeMember',
        groupId: summary.id,
        tenantFilter,
        users: requested,
      });
    } catch (err) {
      throw this.explainGroupMembersError(err, summary, verb);
    }

    // Upstream throws when *every* member failed (HTTP 500, handled above) and
    // answers HTTP 200 with a combined sentence when at least one succeeded:
    // "Successfully added A to group G. Failed to add B (reason)."
    const { results } = interpretResults(response?.Results);
    const pastTense = action === 'add' ? 'added' : 'removed';
    if (results.length === 0) {
      throw new McpError(
        ErrorCode.InternalError,
        `CIPP returned HTTP 200 with no result for the ${action} request on "${summary.displayName ?? summary.id}". ` +
          'Check the membership with cipp_list_group_members before assuming it changed.'
      );
    }
    const text = results.join(' ');
    const failedPart = /Failed to (?:add|remove) (.*)$/s.exec(text);
    const failureDetails = failedPart ? failedPart[1].replace(/\.\s*$/, '').split(/;\s+/).filter(Boolean) : [];
    const acknowledged = new RegExp(`Successfully ${pastTense} .+? (?:to|from) group `, 'is').test(text);

    // `completed` needs CIPP's own acknowledgment sentence. A reply without
    // one is never reported as a change, whatever else it says.
    if (!acknowledged) {
      throw new McpError(
        ErrorCode.InternalError,
        `CIPP reported HTTP 200 but did not confirm that any member was ${pastTense} (${results.length} result ${results.length === 1 ? 'entry' : 'entries'} without CIPP's "Successfully ${pastTense} ..." sentence; see the CIPP logs for the text). ` +
          'Check the membership with cipp_list_group_members before retrying.'
      );
    }

    // Anything left after the acknowledgment sentence that still reads as a
    // failure (wording outside CIPP's documented "Failed to ..." sentence)
    // downgrades the result: `partial` makes the caller verify, `completed`
    // would let it report a grant or revocation that did not fully happen.
    const afterAck = text.replace(new RegExp(`Successfully ${pastTense} .+? (?:to|from) group .*?\\.(?:\\s|$)`, 'is'), '');
    const unrecognisedFailure = failureDetails.length === 0 && CIPP_FAILURE_RE.test(afterAck);
    const partial = failureDetails.length > 0 || unrecognisedFailure;
    return {
      tenantFilter,
      action,
      group: summary,
      requested,
      status: partial ? 'partial' : 'completed',
      results,
      failures: failureDetails.length > 0 ? failureDetails : unrecognisedFailure ? [afterAck.trim()] : [],
      message: partial
        ? `Only some members were ${pastTense}, or CIPP's reply carried unexpected failure wording. Do NOT report full success; verify with cipp_list_group_members: ${text}`
        : `${text}${summary.exchangeBacked ? ' (Exchange Online group: it can take a few minutes to show everywhere.)' : ''}`,
    };
  }

  /** Turn an ExecGroupMembers HTTP error into an actionable one. */
  private explainGroupMembersError(
    err: unknown,
    group: GroupSummary,
    verb: string
  ): unknown {
    const name = group.displayName ?? group.id;
    if (!(err instanceof CippHttpError)) {
      // A dropped connection or timeout can happen after CIPP received the
      // write, so the request may have applied, partly applied, or not at all.
      // CIPP gives no receipt to reconcile against: the caller must read the
      // membership back before deciding whether to retry.
      if (err instanceof McpError && /Network error/i.test(err.message)) {
        return new McpError(
          ErrorCode.InternalError,
          `${err.message} The outcome of the request to ${verb} "${name}" is unknown: it may have applied in full, in part, or not at all. ` +
            'Check cipp_list_group_members before retrying.'
        );
      }
      return err;
    }
    if (err.status === 404) {
      return new McpError(
        ErrorCode.InternalError,
        `CIPP returned HTTP 404: this host has no ExecGroupMembers endpoint, so it cannot ${verb} "${name}" (the endpoint ships in CIPP 10.9.0 and later). ` +
          'Upgrade CIPP, then retry. Nothing was changed.'
      );
    }
    if (err.status === 401 || err.status === 403) {
      return new McpError(
        ErrorCode.InternalError,
        `CIPP refused the request (HTTP ${err.status}). Changing group membership needs the Identity.Group.ReadWrite role on the CIPP API client; reading needs only Identity.Group.Read. Nothing was changed.`
      );
    }
    let detail = err.responseBody;
    try {
      const parsed = JSON.parse(err.responseBody) as { Results?: unknown };
      if (parsed?.Results !== undefined) detail = interpretResults(parsed.Results).results.join(' ');
    } catch {
      // body was not JSON; keep it as text
    }
    return new McpError(
      ErrorCode.InternalError,
      `CIPP could not ${verb} "${name}" [${group.groupType}] (HTTP ${err.status}): ${detail || 'no response body'}. ` +
        (err.status === 500
          ? 'CIPP answers 500 only when no member was changed.'
          : 'The outcome is unknown: check cipp_list_group_members before retrying.')
    );
  }

  // -------------------------------------------------------------------------
  // Mailboxes
  // -------------------------------------------------------------------------

  /**
   * List Exchange Online mailboxes in a tenant.
   * Calls the `ListMailboxes` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param params       - Optional filtering options.
   * @param params.type  - Mailbox type filter (e.g. `"SharedMailbox"`, `"UserMailbox"`).
   */
  async listMailboxes<T = unknown>(
    tenantFilter: string,
    params?: { type?: string }
  ): Promise<T> {
    return this.request<T>('GET', 'ListMailboxes', { tenantFilter, ...params });
  }

  /** Invoke-ListMessageTrace reads only the POST body and uses ID for detail lookups. */
  async listMessageTrace(tenantFilter: string, options: MessageTraceOptions = {}) {
    if (!nonEmpty(tenantFilter)) {
      throw new McpError(ErrorCode.InvalidParams, 'tenantFilter is required.');
    }
    assertSingleTenant(tenantFilter, 'cipp_list_message_trace');

    const { limit = TRACE_DEFAULT_LIMIT, traceDetail, messageTraceId, recipient, ...filters } = options;
    if (!Number.isInteger(limit) || limit < 1 || limit > TRACE_MAX_LIMIT) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `limit must be an integer between 1 and ${TRACE_MAX_LIMIT}; got ${String(limit)}.`
      );
    }
    const body: Record<string, unknown> = { tenantFilter, traceDetail, recipient };
    if (traceDetail !== undefined && typeof traceDetail !== 'boolean') {
      throw new McpError(ErrorCode.InvalidParams, 'traceDetail must be a boolean.');
    }
    if (traceDetail) {
      if (!nonEmpty(messageTraceId) || !nonEmpty(recipient)) {
        throw new McpError(ErrorCode.InvalidParams, 'traceDetail requires messageTraceId and a single recipient address.');
      }
      if (Object.values(filters).some(value => value !== undefined)) {
        throw new McpError(ErrorCode.InvalidParams, 'traceDetail cannot be combined with search filters.');
      }
      body.ID = messageTraceId;
    } else {
      const { days, startDate, endDate, sender, status, messageId, fromIP, toIP, subject, subjectFilterType } = filters;
      if (days !== undefined && (startDate !== undefined || endDate !== undefined)) {
        throw new McpError(ErrorCode.InvalidParams, 'Do not combine days with startDate or endDate.');
      }
      if (days !== undefined && (!Number.isFinite(days) || days <= 0 || days > 10)) {
        throw new McpError(ErrorCode.InvalidParams, 'days must be positive and the window cannot exceed 10 days.');
      }
      if (startDate !== undefined || endDate !== undefined) {
        if (startDate === undefined || endDate === undefined) {
          throw new McpError(ErrorCode.InvalidParams, 'Provide both startDate and endDate for a date range.');
        }
        const start = traceTimestamp(startDate, 'startDate');
        const end = traceTimestamp(endDate, 'endDate');
        const dayMs = 86_400_000;
        if (end < start) {
          throw new McpError(ErrorCode.InvalidParams, 'endDate cannot be before startDate.');
        }
        if (end - start > 10 * dayMs) {
          throw new McpError(ErrorCode.InvalidParams, 'Message trace windows cannot exceed 10 days.');
        }
        const now = Date.now();
        if (start > now) {
          throw new McpError(ErrorCode.InvalidParams, 'startDate cannot be in the future.');
        }
        if (now - start > 90 * dayMs) {
          throw new McpError(ErrorCode.InvalidParams, 'startDate cannot be older than 90 days.');
        }
      }
      Object.assign(body, {
        days, startDate, endDate, sender, status, messageId, messageTraceId, fromIP, toIP, subject, subjectFilterType,
      });
    }

    const response = await this.request<{
      Results: unknown[];
      Metadata?: { Source?: string; Note?: string; Returned?: number; TraceDetail?: boolean; Error?: string };
    }>('POST', 'ListMessageTrace', undefined, body);
    if (response?.Metadata?.Error !== undefined) {
      throw new McpError(ErrorCode.InternalError, 'CIPP reported a message trace error.');
    }
    if (!Array.isArray(response?.Results)) {
      throw new McpError(ErrorCode.InternalError, 'The message trace response was not in the expected shape.');
    }
    const matched = response.Results.length;
    const results = response.Results.slice(0, limit);
    const truncated = matched > limit;
    return {
      Results: results,
      Metadata: response.Metadata,
      matched,
      returned: results.length,
      truncated,
      ...(truncated && {
        warning: `Returned ${limit} of ${matched} rows. Raise limit (maximum ${TRACE_MAX_LIMIT}) or narrow the window or filters to see more.`,
      }),
    };
  }

  /**
   * List permissions granted on a specific mailbox.
   * Calls the `ListmailboxPermissions` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param upn          - User principal name / primary SMTP address of the mailbox.
   */
  async listMailboxPermissions<T = unknown>(tenantFilter: string, upn: string): Promise<T> {
    return this.request<T>('GET', 'ListmailboxPermissions', {
      tenantFilter,
      UserPrincipalName: upn,
    });
  }

  /**
   * List the trusted-sender and blocked-sender entries configured on a
   * mailbox's junk email settings (Exchange Online's safe/blocked senders
   * and domains list).
   * Calls the `ListUserTrustedBlockedSenders` Azure Function, which wraps
   * `Get-MailboxJunkEmailConfiguration -Identity <upn>`. `UserId` is used as
   * both the EXO request anchor and the `-Identity` value (a UPN is valid
   * for both, same as every other EXO-identity call in this service);
   * `userPrincipalName` is only echoed back into each returned row's label
   * and does not affect which mailbox is queried, so both query params
   * carry the same UPN. An empty response (`[]`) means the mailbox genuinely
   * has no trusted or blocked entries configured, not an error.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param upn          - User principal name of the mailbox to read.
   */
  async listTrustedBlockedSenders<T = unknown>(tenantFilter: string, upn: string): Promise<T> {
    return this.request<T>('GET', 'ListUserTrustedBlockedSenders', {
      tenantFilter,
      UserId: upn,
      userPrincipalName: upn,
    });
  }

  /**
   * Report primary-mailbox and online-archive sizes for one mailbox.
   * Calls the `ListUserMailboxDetails` Azure Function.
   *
   * Reads live rather than from CIPP's reporting database, which makes it the
   * reliable option in two situations the tenant-wide tool cannot cover: a
   * tenant whose report cache has never been synced, and a tenant that
   * conceals names in its Microsoft 365 usage reports. `Invoke-ListUser-
   * MailboxDetails` takes the primary size straight from the Exchange admin
   * API (`Mailbox('<id>')/Exchange.GetMailboxStatistics()`), never from the
   * Graph usage reports, so concealment cannot blank it.
   *
   * Upstream returns every size as a gigabyte figure rounded to two decimals,
   * so the byte counts here are accurate to roughly 10 MB. Quotas are the
   * exception: they are recovered exactly from the raw `Get-Mailbox` object
   * that CIPP includes in the response, whose Exchange-formatted string
   * carries the true byte count.
   *
   * @param tenantFilter - Tenant domain or GUID. `allTenants` is not supported.
   * @param upnOrId      - UPN or Entra object id of the mailbox owner.
   */
  async getMailboxUsage(
    tenantFilter: string,
    upnOrId: string
  ): Promise<MailboxUsageReport> {
    // `Invoke-ListUserMailboxDetails` reads a single tenant; it has no
    // all-tenants branch. Left to run, the call would first fan `ListUsers`
    // out across every managed tenant and then ask for one mailbox against a
    // tenantFilter upstream cannot resolve — slow, and wrong in a way that
    // reads like a CIPP fault. Reject it here, as the other tools do.
    if (tenantFilter.trim().toLowerCase() === 'alltenants') {
      throw new McpError(
        ErrorCode.InvalidParams,
        'cipp_get_mailbox_usage reads one mailbox in one tenant; allTenants is not supported. ' +
          "Name the mailbox's own tenant, or use cipp_list_mailbox_usage, which does support " +
          'AllTenants.'
      );
    }

    // The endpoint keys off the Entra object id — a UPN in `UserID` returns an
    // empty shell rather than an error, so resolve before asking.
    const identity = await this.resolveUserIdentity(
      tenantFilter,
      upnOrId,
      'Mailbox usage is looked up by Entra object id, which could not be determined.'
    );

    const details = await this.request<Record<string, unknown>>(
      'GET',
      'ListUserMailboxDetails',
      {
        tenantFilter,
        UserID: identity.id,
        userMail: identity.userPrincipalName,
      }
    );

    const raw = (details ?? {}) as Record<string, unknown>;
    const mailboxObject = (raw.Mailbox ?? {}) as Record<string, unknown>;
    const archiveEnabled = raw.ArchiveMailBox === true;

    // The top-level quota has had its unit stripped upstream
    // (`[float]($ProhibitSendReceiveQuota -split ' ')[0]`), so a mailbox with a
    // quota Exchange prints in TB would read as a handful of GB. The raw
    // Get-Mailbox string still carries "(N bytes)", so prefer it and keep the
    // stripped figure only as a fallback.
    const quotaBytes =
      toBytes(mailboxObject.ProhibitSendReceiveQuota) ??
      fromGigabytes(raw.ProhibitSendReceiveQuota);

    return {
      tenantFilter,
      source: 'live',
      userPrincipalName: identity.userPrincipalName,
      displayName: stringField(mailboxObject.DisplayName),
      recipientTypeDetails: stringField(raw.RecipientTypeDetails),
      mailbox: sizeReport(
        fromGigabytes(raw.TotalItemSize),
        quotaBytes,
        toFiniteNumber(raw.ItemCount)
      ),
      archive: archiveReport(
        archiveEnabled,
        fromGigabytes(raw.TotalArchiveItemSize),
        toBytes(mailboxObject.ArchiveQuota),
        toFiniteNumber(raw.TotalArchiveItemCount),
        raw.AutoExpandingArchive,
        raw.AutoExpandingArchiveScope
      ),
    };
  }

  /**
   * Report primary-mailbox and online-archive sizes across a whole tenant.
   * Calls `ListMailboxes` with `UseReportDB=true`.
   *
   * Sizes exist *only* on that cached path: `Invoke-ListMailboxes`' live
   * Exchange query selects no size fields at all, so this is the one
   * tenant-wide source. The cache in turn merges Graph's
   * `getMailboxUsageDetail` report (primary size, item count, quota) with
   * bulk `Get-MailboxStatistics -Archive` calls (archive size and count).
   *
   * The full row set is fetched and totalled before `limit` is applied, so the
   * summary describes the whole tenant even when only the top mailboxes are
   * returned. Returning every row of a large tenant would exceed the client's
   * tool-result limit — the same failure `cipp_list_users` hit.
   *
   * @param tenantFilter    - Tenant domain or GUID, or `AllTenants`.
   * @param params.sortBy   - Ordering, largest first. Defaults to `mailboxSize`.
   * @param params.limit    - Rows to return. Defaults to 50, maximum 1000.
   * @param params.minSizeGB - Drop mailboxes whose primary and archive stores
   *                           together fall below this size.
   */
  async listMailboxUsage(
    tenantFilter: string,
    params: { sortBy?: string; limit?: number; minSizeGB?: number } = {}
  ): Promise<MailboxUsageListing> {
    const sortBy = (params.sortBy ?? 'mailboxSize') as MailboxUsageSort;
    if (!MAILBOX_USAGE_SORTS.includes(sortBy)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `sortBy must be one of ${MAILBOX_USAGE_SORTS.join(', ')}; got "${params.sortBy}".`
      );
    }

    const limit = params.limit ?? MAILBOX_USAGE_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAILBOX_USAGE_MAX_LIMIT) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `limit must be an integer between 1 and ${MAILBOX_USAGE_MAX_LIMIT}; got ${params.limit}.`
      );
    }

    const minSizeGB = params.minSizeGB;
    if (minSizeGB !== undefined && (!Number.isFinite(minSizeGB) || minSizeGB < 0)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `minSizeGB must be a non-negative number; got ${minSizeGB}.`
      );
    }

    let raw: unknown;
    try {
      raw = await this.request<unknown>('GET', 'ListMailboxes', {
        tenantFilter,
        UseReportDB: true,
      });
    } catch (err) {
      // CIPP serves the unsynced-cache case as an HTTP 500 whose body is the
      // bare message, which would otherwise surface as an opaque server error.
      if (err instanceof McpError && REPORT_DB_UNSYNCED_RE.test(err.message)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `CIPP has no cached mailbox data for tenant ${tenantFilter}, so tenant-wide sizes ` +
            'are unavailable. Mailbox and archive sizes are only stored in CIPP\'s reporting ' +
            'database — the live Exchange query returns no size fields at all. Sync it from ' +
            'CIPP under Reports → Report Settings (or run the Mailboxes cache job), then retry. ' +
            'For a single mailbox, cipp_get_mailbox_usage reads live and needs no cache.'
        );
      }
      throw err;
    }

    // Non-paginated report reads return a bare array; the paginated form wraps
    // it as { Results, Metadata }. Accept either rather than assuming.
    const results = Array.isArray(raw) ? raw : (raw as { Results?: unknown })?.Results;
    const records = (Array.isArray(results) ? results : []).filter(
      (r): r is Record<string, unknown> => typeof r === 'object' && r !== null
    );

    // Newest cache timestamp, taken in one pass — a page can span tenants, so
    // the rows do not arrive in timestamp order.
    let cachedAt: string | undefined;
    for (const record of records) {
      const stamp = stringField(record.CacheTimestamp);
      if (stamp !== undefined && (cachedAt === undefined || stamp > cachedAt)) cachedAt = stamp;
    }

    const rows = records.map(normaliseReportRow);
    const { summary, warnings } = summariseMailboxUsage(rows);

    const threshold = minSizeGB === undefined ? undefined : minSizeGB * GIB;
    // Already a fresh array in both branches, so this sorts in place safely.
    const matching =
      threshold === undefined ? rows : rows.filter((r) => totalMailboxBytes(r) >= threshold);

    matching.sort((a, b) => {
      const left = sortValue(a, sortBy);
      const right = sortValue(b, sortBy);
      if (left === right) return 0;
      // Unknown figures sort last in either direction rather than reading as 0,
      // which would rank an unmeasured mailbox as the emptiest one.
      if (left === undefined) return 1;
      if (right === undefined) return -1;
      return right - left;
    });

    const mailboxes = matching.slice(0, limit);

    return {
      tenantFilter,
      source: 'reportDatabase',
      cachedAt,
      summary,
      // An empty array survives JSON.stringify where an undefined key does not,
      // so this one stays conditional.
      ...(warnings.length > 0 && { warnings }),
      sortedBy: sortBy,
      minSizeGB,
      totalMatching: matching.length,
      returned: mailboxes.length,
      mailboxes,
    };
  }

  /**
   * Configure an out-of-office auto-reply for a mailbox.
   * Calls the `ExecSetOoO` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param upn          - User principal name of the mailbox owner.
   * @param oooData      - OoO settings (enabled, internalMessage, externalMessage, etc.).
   */
  async setOutOfOffice<T = unknown>(
    tenantFilter: string,
    upn: string,
    oooData: OutOfOfficeInput
  ): Promise<T> {
    const state = oooData.state;
    if (!OOO_STATES.includes(state)) {
      // Also catches a stale caller still sending the old boolean `enabled`.
      // Failing loudly beats defaulting, which would silently disable the
      // auto-reply for someone who asked to turn it on.
      throw new McpError(
        ErrorCode.InvalidParams,
        `state must be one of ${OOO_STATES.map((s) => `"${s}"`).join(', ')} (got ${JSON.stringify(
          state
        )}). The boolean "enabled" parameter was replaced by "state" because it could not express a scheduled auto-reply.`
      );
    }

    if (state !== 'Scheduled') {
      const stray = OOO_SCHEDULED_ONLY_FIELDS.filter((f) => oooData[f] !== undefined);
      if (stray.length > 0) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `${stray.join(', ')} only applies when state is "Scheduled"; CIPP ignores these for state "${state}". Set state to "Scheduled" or drop them.`
        );
      }
    }

    // Invoke-ExecSetOoO reads `userId` and `AutoReplyState`, not
    // `UserPrincipalName` / `enabled`. Both of the old keys resolved to $null
    // upstream, so Set-CIPPOutOfOffice ran with no mailbox and no state and
    // failed with a blank username in the error.
    const body: Record<string, unknown> = {
      tenantFilter,
      userId: upn,
      AutoReplyState: state,
    };

    // CIPP applies a message only when it is non-empty, so the state can be
    // flipped without wiping the existing text. Omitting is correct, not a gap.
    if (nonEmpty(oooData.internalMessage)) body.InternalMessage = oooData.internalMessage;
    if (nonEmpty(oooData.externalMessage)) body.ExternalMessage = oooData.externalMessage;
    // Applied by upstream for every state, not just Scheduled. Newer CIPP only.
    if (nonEmpty(oooData.timezone)) body.timezone = oooData.timezone;

    if (state === 'Scheduled') {
      // Upstream converts a `^\d+$` value via FromUnixTimeSeconds and otherwise
      // passes the string through to Exchange, so epoch is the unambiguous form.
      const startTime =
        oooData.startTime !== undefined ? toUnixSeconds(oooData.startTime, 'startTime') : undefined;
      const endTime =
        oooData.endTime !== undefined ? toUnixSeconds(oooData.endTime, 'endTime') : undefined;

      if (startTime !== undefined && endTime !== undefined && endTime <= startTime) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `endTime (${oooData.endTime}) must be after startTime (${oooData.startTime}).`
        );
      }
      if (startTime !== undefined) body.StartTime = startTime;
      if (endTime !== undefined) body.EndTime = endTime;

      if (oooData.createOOFEvent !== undefined) body.CreateOOFEvent = oooData.createOOFEvent;
      if (nonEmpty(oooData.oofEventSubject)) body.OOFEventSubject = oooData.oofEventSubject;
      if (oooData.autoDeclineFutureRequestsWhenOOF !== undefined) {
        body.AutoDeclineFutureRequestsWhenOOF = oooData.autoDeclineFutureRequestsWhenOOF;
      }
      // Upstream fans this one out to DeclineAllEventsForScheduledOOF too.
      if (oooData.declineEventsForScheduledOOF !== undefined) {
        body.DeclineEventsForScheduledOOF = oooData.declineEventsForScheduledOOF;
      }
      if (nonEmpty(oooData.declineMeetingMessage)) {
        body.DeclineMeetingMessage = oooData.declineMeetingMessage;
      }
    }

    return this.request<T>('POST', 'ExecSetOoO', undefined, body);
  }

  /**
   * Configure email forwarding for a mailbox.
   * Calls the `ExecEmailForward` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param upn          - User principal name of the mailbox owner.
   * @param forwardData  - Forwarding settings (forwardTo, keepCopy, etc.).
   */
  async setEmailForwarding<T = unknown>(
    tenantFilter: string,
    upn: string,
    forwardData: Record<string, unknown>
  ): Promise<T> {
    const forwardTo =
      typeof forwardData.forwardTo === 'string' ? forwardData.forwardTo.trim() : '';
    const keepCopy = forwardData.keepCopy === true;

    // Invoke-ExecEmailForward switches on `forwardOption` and assigns a status
    // code only inside a matching branch. With none sent, no branch matched,
    // $StatusCode stayed $null, and the PowerShell worker crashed building the
    // response — an opaque 500 in every mode, not just disable. Note the
    // lowercase key but capital-E `ExternalAddress` value; both are CIPP's.
    // KeepCopy is compared against the string 'true' upstream.
    const body: Record<string, unknown> = {
      tenantFilter,
      userID: upn,
      KeepCopy: keepCopy ? 'true' : 'false',
    };

    if (!forwardTo) {
      body.forwardOption = 'disabled';
    } else {
      const at = forwardTo.lastIndexOf('@');
      if (at < 1) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `forwardTo must be a full email address (got "${forwardTo}"). Omit it entirely to disable forwarding.`
        );
      }
      // CIPP models internal and external forwarding as different Exchange
      // properties, so the mode is derived from whether the target sits on one
      // of the tenant's own domains. Costs one ListDomains GET on the set path
      // only; disabling skips it.
      const domain = forwardTo.slice(at + 1).toLowerCase();
      const domains = await this.listDomains<Array<{ id?: string }>>(tenantFilter);
      const isInternal = (Array.isArray(domains) ? domains : []).some(
        (d) => typeof d?.id === 'string' && d.id.toLowerCase() === domain
      );

      if (isInternal) {
        body.forwardOption = 'internalAddress';
        body.ForwardInternal = { value: forwardTo };
      } else {
        body.forwardOption = 'ExternalAddress';
        body.ForwardExternal = forwardTo;
      }
    }

    return this.request<T>('POST', 'ExecEmailForward', undefined, body);
  }

  // -------------------------------------------------------------------------
  // Security & Conditional Access
  // -------------------------------------------------------------------------

  /**
   * List all Conditional Access policies in a tenant.
   * Calls the `ListConditionalAccessPolicies` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   */
  async listConditionalAccessPolicies<T = unknown>(tenantFilter: string): Promise<T> {
    return this.request<T>('GET', 'ListConditionalAccessPolicies', { tenantFilter });
  }

  /**
   * List all named locations defined in a tenant's Conditional Access configuration.
   * Calls the `ListNamedLocations` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   */
  async listNamedLocations<T = unknown>(tenantFilter: string): Promise<T> {
    return this.request<T>('GET', 'ListNamedLocations', { tenantFilter });
  }

  /**
   * GET ListGraphRequest for one Graph collection.
   *
   * A permission failure is rewritten so it names `SecurityEvents.Read.All`
   * instead of relaying Graph's denial as a generic CIPP HTTP 400. Any other
   * failure is left as `request` threw it.
   */
  private async listGraphRequest(
    tenantFilter: string,
    endpoint: string,
    query: Record<string, unknown>
  ): Promise<unknown> {
    try {
      return await this.request<unknown>('GET', 'ListGraphRequest', {
        tenantFilter,
        Endpoint: endpoint,
        ...query,
      });
    } catch (err) {
      if (err instanceof McpError && GRAPH_ACCESS_DENIED_RE.test(err.message)) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          `Microsoft Graph refused ${endpoint} for ${tenantFilter}. Secure Score needs the ` +
            'SecurityEvents.Read.All application permission (SecurityEvents.ReadWrite.All also works) ' +
            `consented in that tenant, plus GDAP that can read security data. Upstream said: ${err.message}`
        );
      }
      throw err;
    }
  }

  /**
   * Latest Microsoft Secure Score for a tenant, plus recent history.
   *
   * Calls `ListGraphRequest` with `Endpoint=security/secureScores`. There is
   * no dedicated CIPP read endpoint. `NoPagination` is always sent: upstream
   * treats `$top` as a page size and would otherwise walk every next link,
   * so a request for 7 readings would return the whole 90-day series.
   *
   * @param tenantFilter - Tenant domain or GUID. `allTenants` is rejected.
   * @param params.top   - Readings to return, 1–90. Defaults to 7.
   */
  async getSecureScore(
    tenantFilter: string,
    params: { top?: number } = {}
  ): Promise<SecureScoreReport> {
    assertSecureScoreSingleTenant(tenantFilter, 'cipp_get_secure_score');

    const top = params.top ?? SECURE_SCORE_DEFAULT_TOP;
    if (!Number.isInteger(top) || top < 1 || top > SECURE_SCORE_MAX_TOP) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `top must be an integer between 1 and ${SECURE_SCORE_MAX_TOP} ` +
          `(Microsoft Graph keeps about 90 days of secureScores); got ${String(params.top)}.`
      );
    }

    const raw = await this.listGraphRequest(tenantFilter, 'security/secureScores', {
      $top: top,
      NoPagination: true,
    });
    const scores = graphCollectionRows(raw, 'security/secureScores').sort(
      (a, b) => scoreTimestamp(b) - scoreTimestamp(a)
    );

    const history = scores.map(normaliseScorePoint);
    const warnings: string[] = [];

    if (history.length === 0) {
      warnings.push(
        `No Secure Score readings were returned for ${tenantFilter}. Microsoft Graph's ` +
          'security/secureScores collection is empty for this tenant — a newly onboarded tenant ' +
          'can take a day to score, and the CIPP app needs SecurityEvents.Read.All consented there. ' +
          'This is not a score of zero.'
      );
      return { tenantFilter, source: 'live', requested: top, returned: 0, history, warnings };
    }

    const latestPoint = history[0];
    const comparativeScores = normaliseComparative(scores[0].averageComparativeScores);
    const latest: SecureScoreLatest = {
      ...latestPoint,
      ...(compact({
        id: stringField(scores[0].id),
        activeUserCount: numberField(scores[0].activeUserCount),
        licensedUserCount: numberField(scores[0].licensedUserCount),
        enabledServices: stringList(scores[0].enabledServices),
        comparedToAllTenants: comparisonPercentage(comparativeScores, 'AllTenants'),
        comparedToSimilarTenants: comparisonPercentage(comparativeScores, 'TotalSeats'),
        changeSincePrevious: scoreDelta(latestPoint, history[1]),
      }) ?? {}),
      comparativeScores,
      controls: summariseControlScores(scores[0].controlScores),
    };

    if (latest.percentage === undefined) {
      warnings.push(
        'The latest reading has no usable maximum score, so no percentage is reported. ' +
          'A percentage of 0 here would be invented.'
      );
    }
    if (history.length >= top) {
      warnings.push(
        `Returned the ${top} most recent readings, which is the limit requested; older readings ` +
          `may exist. Raise top (maximum ${SECURE_SCORE_MAX_TOP}) to see further back.`
      );
    }

    return {
      tenantFilter,
      source: 'live',
      requested: top,
      returned: history.length,
      latest,
      history,
      ...(warnings.length > 0 && { warnings }),
    };
  }

  /**
   * List Secure Score control profiles (the recommendation catalog) for a tenant.
   *
   * Calls `ListGraphRequest` with `Endpoint=security/secureScoreControlProfiles`.
   * `$top` is a page size here and `NoPagination` is deliberately not sent, so
   * upstream follows `@odata.nextLink` until the catalog is exhausted. This is
   * the catalog — titles, cost, remediation — not the achievement. Achievement
   * is on {@link CippService.getSecureScore}.
   *
   * @param tenantFilter - Tenant domain or GUID. `allTenants` is rejected.
   */
  async listSecureScoreControls(tenantFilter: string): Promise<SecureScoreControlListing> {
    assertSecureScoreSingleTenant(tenantFilter, 'cipp_list_secure_score_controls');

    const raw = await this.listGraphRequest(tenantFilter, 'security/secureScoreControlProfiles', {
      $top: SECURE_SCORE_CONTROLS_PAGE_SIZE,
    });
    const controls = graphCollectionRows(raw, 'security/secureScoreControlProfiles')
      .map(normaliseControlProfile)
      .filter((entry): entry is SecureScoreControlProfile => entry !== undefined)
      .sort(compareControlProfiles);

    const warnings: string[] = [];
    if (controls.length === 0) {
      warnings.push(
        `No Secure Score control profiles were returned for ${tenantFilter}. This is an empty ` +
          'catalog, not a fully remediated tenant. Graph security/secureScoreControlProfiles should ' +
          'list every control Microsoft scores; an empty page usually means SecurityEvents.Read.All ' +
          'is not consented, or the tenant has no Secure Score data yet.'
      );
    }

    return {
      tenantFilter,
      source: 'live',
      returned: controls.length,
      deprecated: controls.filter((control) => control.deprecated === true).length,
      ...(warnings.length > 0 && { warnings }),
      controls,
    };
  }

  // -------------------------------------------------------------------------
  // Shadow AI and Copilot usage
  // -------------------------------------------------------------------------

  /**
   * Shadow AI overview for a tenant. Calls `ListShadowAI`
   * (`Get-CIPPShadowAIReport`), which matches CIPP's CACHED Intune detected
   * apps, service principals and OAuth grants against its curated AI catalog.
   * Nothing is enumerated live except a bounded 7-day sign-in lookup.
   *
   * @param tenantFilter   - Tenant domain or GUID. `allTenants` is rejected.
   * @param params.detail  - Keep per-device and per-user rows (`managedDevices`,
   *                         `applicationUsers`). Off by default: they grow with
   *                         the tenant and the counts are already in each row.
   */
  async getShadowAi(
    tenantFilter: string,
    params: { detail?: boolean } = {}
  ): Promise<ShadowAiReport> {
    assertSingleTenant(tenantFilter, 'cipp_get_shadow_ai');

    const body = asRecord(await this.request<unknown>('GET', 'ListShadowAI', { tenantFilter }));
    const summary = asRecord(body.summary);
    const without = (field: string) => (row: Record<string, unknown>) => {
      if (params.detail) return row;
      const { [field]: _omitted, ...rest } = row;
      return rest;
    };

    const warnings: string[] = [];
    if (summary.intuneSynced === false) {
      warnings.push(
        "CIPP's cached Intune detected-apps dataset has no rows for this tenant (it may never have been synced, " +
          'or the sync may have returned nothing), so detectedApps being empty is not evidence that no AI software is installed.'
      );
    }
    if (summary.entraSynced === false) {
      warnings.push(
        "CIPP's cached service-principal dataset has no rows for this tenant (it may never have been synced, " +
          'or the sync may have returned nothing), so consentedApps being empty is not evidence that no AI apps are consented.'
      );
    }
    const consentedApps = objectRows(body.consentedApps).map(without('applicationUsers'));
    if (consentedApps.length > 0) {
      warnings.push(
        'activeUsersLast7Days and signInsLast7Days default to 0 and are only filled when the best-effort sign-in ' +
          'lookup succeeds (it is skipped without Entra P1 and covers only the first 15 matched apps), so 0 does not establish zero activity.'
      );
    }

    return {
      tenantFilter,
      summary,
      byCategory: Array.isArray(body.byCategory) ? body.byCategory : [],
      byRisk: Array.isArray(body.byRisk) ? body.byRisk : [],
      topTools: Array.isArray(body.topTools) ? body.topTools : [],
      detectedApps: objectRows(body.detectedApps).map(without('managedDevices')),
      consentedApps,
      ...(warnings.length > 0 && { warnings }),
    };
  }

  /**
   * Microsoft 365 Copilot usage reports for a tenant. Calls `ListCopilotUsage`,
   * which flattens Graph's `copilot/reports/getMicrosoft365Copilot*` reports:
   * `Adoption` (enabled vs active users per product), `Trend` (per-date counts)
   * or `UserDetail` (last activity per user per app).
   *
   * @param tenantFilter   - Tenant domain or GUID. `allTenants` is rejected.
   * @param params.type    - Report to read. Defaults to `Adoption`.
   * @param params.period  - Graph period such as `D28` (default) or `D90`.
   * @param params.limit   - Maximum rows returned, 1-1000. Defaults to 100.
   */
  async listCopilotUsage(
    tenantFilter: string,
    params: { type?: CopilotUsageType; period?: string; limit?: number } = {}
  ): Promise<CopilotUsageReport> {
    assertSingleTenant(tenantFilter, 'cipp_list_copilot_usage');

    const type = params.type ?? 'Adoption';
    if (!COPILOT_USAGE_TYPES.includes(type)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `type must be one of ${COPILOT_USAGE_TYPES.join(', ')}; got ${String(type)}.`
      );
    }
    const period = params.period ?? COPILOT_DEFAULT_PERIOD;
    if (!/^D\d{1,3}$/.test(period)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `period must look like D7, D28, D30 or D90; got ${String(params.period)}.`
      );
    }
    const limit = params.limit ?? COPILOT_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > COPILOT_MAX_LIMIT) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `limit must be an integer between 1 and ${COPILOT_MAX_LIMIT}; got ${String(params.limit)}.`
      );
    }

    // ListCopilotUsage replies with a bare array; accept { Results } as other list endpoints do.
    const raw = await this.request<unknown>('GET', 'ListCopilotUsage', {
      tenantFilter,
      Type: type,
      period,
    });
    const all = objectRows(Array.isArray(raw) ? raw : asRecord(raw).Results);

    // CIPP always answers Adoption with one row per product; with no Graph summary every count is null.
    const noData =
      all.length === 0 ||
      (type === 'Adoption' && all.every((row) => row.enabledUsers == null && row.activeUsers == null));

    const warnings: string[] = [];
    if (noData) {
      warnings.push(
        `No Copilot ${type} data was returned for ${tenantFilter} (${period}). This is not zero usage: ` +
          'the tenant may have no Microsoft 365 Copilot licences or report data, or CIPP may lack ' +
          'Reports.Read.All via GDAP.'
      );
    } else if (all.length > limit) {
      warnings.push(
        `Returned ${limit} of ${all.length} rows. Raise limit (maximum ${COPILOT_MAX_LIMIT}) to see more.`
      );
    }

    return {
      tenantFilter,
      type,
      period,
      returned: Math.min(all.length, limit),
      total: all.length,
      rows: all.slice(0, limit),
      ...(warnings.length > 0 && { warnings }),
    };
  }

  // -------------------------------------------------------------------------
  // Standards
  // -------------------------------------------------------------------------

  /**
   * List CIPP standards (best-practice policies) configured for a tenant.
   * Calls the `ListStandards` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   */
  async listStandards<T = unknown>(tenantFilter: string): Promise<T> {
    return this.request<T>('GET', 'ListStandards', { tenantFilter });
  }

  /**
   * Trigger a standards compliance check run for a tenant.
   * Calls the `ExecStandardsRun` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   */
  async runStandardsCheck<T = unknown>(tenantFilter: string): Promise<T> {
    return this.request<T>('GET', 'ExecStandardsRun', { tenantFilter });
  }

  /**
   * List the CIPP Standards Templates configured across the partner tenant.
   * Calls the `listStandardTemplates` Azure Function.
   */
  async listStandardTemplates<T = unknown>(): Promise<T> {
    // CIPP names this function with a lowercase 'l' — do not capitalise.
    return this.request<T>('GET', 'listStandardTemplates');
  }

  /**
   * Report standards drift for a tenant, or for every tenant when no
   * `tenantFilter` is given. Calls the `ListTenantDrift` Azure Function.
   *
   * @param tenantFilter - Optional tenant domain or identifier.
   */
  async getTenantDrift<T = unknown>(tenantFilter?: string): Promise<T> {
    return this.request<T>(
      'GET',
      'ListTenantDrift',
      tenantFilter ? { tenantFilter } : undefined
    );
  }

  /**
   * Report each tenant's alignment percentage against its assigned
   * Standards Templates, or for every tenant when no `tenantFilter` is
   * given. Calls the `ListTenantAlignment` Azure Function.
   *
   * @param tenantFilter - Optional tenant domain or identifier.
   */
  async getTenantAlignment<T = unknown>(tenantFilter?: string): Promise<T> {
    return this.request<T>(
      'GET',
      'ListTenantAlignment',
      tenantFilter ? { tenantFilter } : undefined
    );
  }

  /**
   * Create or update a CIPP Standards Template (CIPP upserts by GUID).
   * Calls the `AddStandardsTemplate` Azure Function.
   *
   * The template object is passed through to CIPP unchanged — cipp-mcp
   * does not model CIPP's template schema, which keeps this tool stable
   * across CIPP versions. Validation is intentionally light: the object
   * must exist and carry a `tenantFilter` assigning it to at least one
   * tenant (CIPP itself rejects templates without one).
   *
   * @param template - The full Standards Template JSON object.
   */
  async createStandardTemplate<T = unknown>(
    template: Record<string, unknown>
  ): Promise<T> {
    if (template === null || typeof template !== 'object' || Array.isArray(template)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Standards template must be a JSON object.'
      );
    }
    if (template.tenantFilter === undefined || template.tenantFilter === null) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Standards template must include a "tenantFilter" assigning it to at least one tenant.'
      );
    }
    return this.request<T>('POST', 'AddStandardsTemplate', undefined, template);
  }

  /**
   * Delete a CIPP Standards Template by ID.
   * Calls the `RemoveStandardTemplate` Azure Function.
   *
   * @param templateId - The GUID of the Standards Template to delete.
   */
  async deleteStandardTemplate<T = unknown>(templateId: string): Promise<T> {
    return this.request<T>('POST', 'RemoveStandardTemplate', undefined, {
      ID: templateId,
    });
  }

  /**
   * Retrieve Best Practice Analyser (BPA) results for a tenant.
   * Calls the `ListBPA` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   */
  async listBPA<T = unknown>(tenantFilter: string): Promise<T> {
    return this.request<T>('GET', 'ListBPA', { tenantFilter });
  }

  /**
   * List the DNS domains registered in a tenant.
   * Calls the `ListDomains` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   */
  async listDomains<T = unknown>(tenantFilter: string): Promise<T> {
    return this.request<T>('GET', 'ListDomains', { tenantFilter });
  }

  /**
   * Check DNS health (SPF, DMARC, DKIM) for every domain in a tenant.
   *
   * The CIPP `ListDomainHealth` Azure Function is a per-domain DNS helper: it
   * requires `Action` + `Domain` query parameters and ignores `tenantFilter`.
   * Called with only `tenantFilter` it returns HTTP 200 with an empty body.
   * This method therefore enumerates the tenant's domains via `ListDomains`
   * first, then runs the SPF / DMARC / DKIM checks per domain.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @returns One {@link DomainHealthCheck} per domain in the tenant.
   */
  async listDomainHealth(tenantFilter: string): Promise<DomainHealthCheck[]> {
    const domains = await this.listDomains<Array<{ id?: string }>>(tenantFilter);
    const domainNames = (Array.isArray(domains) ? domains : [])
      .map((d) => d?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
      // Skip the tenant's `.onmicrosoft.com` routing domain: it carries no
      // real customer mail DNS, so SPF/DMARC/DKIM checks against it only
      // ever hang or fail with no actionable result.
      .filter((id) => !id.toLowerCase().endsWith('.onmicrosoft.com'));

    return Promise.all(
      domainNames.map(async (domain) => {
        const [spf, dmarc, dkim] = await Promise.all([
          this.checkDomainRecord(domain, 'ReadSpfRecord'),
          this.checkDomainRecord(domain, 'ReadDmarcPolicy'),
          this.checkDomainRecord(domain, 'ReadDkimRecord'),
        ]);
        return { domain, spf, dmarc, dkim };
      })
    );
  }

  /**
   * Run a single `ListDomainHealth` DNS check for one domain. Per-check
   * failures are captured so one bad lookup does not sink the whole tenant.
   */
  private async checkDomainRecord(domain: string, action: string): Promise<unknown> {
    try {
      return await this.request(
        'GET',
        'ListDomainHealth',
        { Action: action, Domain: domain },
        undefined,
        DOMAIN_HEALTH_CHECK_TIMEOUT_MS
      );
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  // -------------------------------------------------------------------------
  // Licenses
  // -------------------------------------------------------------------------

  /**
   * List Microsoft 365 license assignments within a tenant.
   * Calls the `ListLicenses` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   */
  async listLicenses<T = unknown>(tenantFilter: string): Promise<T> {
    return this.request<T>('GET', 'ListLicenses', { tenantFilter });
  }

  /**
   * List all CSP-level license subscriptions across the partner account.
   * Calls the `ListCSPLicenses` Azure Function.
   */
  async listCSPLicenses<T = unknown>(): Promise<T> {
    return this.request<T>('GET', 'ListCSPLicenses');
  }

  // -------------------------------------------------------------------------
  // Alerts
  // -------------------------------------------------------------------------

  /**
   * List audit log entries for a tenant, optionally filtered by date and type.
   * Calls the `ListAuditLogs` Azure Function.
   *
   * @param tenantFilter - Tenant domain or identifier.
   * @param params       - Optional filter parameters.
   * @param params.Days  - Number of past days to include in the results.
   * @param params.Type  - Audit log category to filter by (e.g. `"AzureActiveDirectory"`).
   */
  async listAuditLogs<T = unknown>(
    tenantFilter: string,
    params?: { Days?: number; Type?: string }
  ): Promise<T> {
    return this.request<T>('GET', 'ListAuditLogs', { tenantFilter, ...params });
  }

  /**
   * Retrieve the current CIPP alert queue.
   * Calls the `ListAlertsQueue` Azure Function.
   */
  async listAlertQueue<T = unknown>(): Promise<T> {
    return this.request<T>('GET', 'ListAlertsQueue');
  }

  // -------------------------------------------------------------------------
  // GDAP
  // -------------------------------------------------------------------------

  /**
   * List available Granular Delegated Admin Privileges (GDAP) roles.
   * Calls the `ListGDAPRoles` Azure Function.
   */
  async listGDAPRoles<T = unknown>(): Promise<T> {
    return this.request<T>('GET', 'ListGDAPRoles');
  }

  /**
   * List pending and accepted GDAP relationship invitations.
   * Calls the `ListGDAPInvite` Azure Function.
   */
  async listGDAPInvites<T = unknown>(): Promise<T> {
    return this.request<T>('GET', 'ListGDAPInvite');
  }

  // -------------------------------------------------------------------------
  // Scheduler
  // -------------------------------------------------------------------------

  /**
   * List scheduled items (recurring jobs) managed by CIPP.
   * Calls the `ListScheduledItems` Azure Function.
   *
   * @param params - Optional filter / paging parameters passed as the POST body.
   */
  async listScheduledItems<T = unknown>(params?: Record<string, unknown>): Promise<T> {
    return this.request<T>('POST', 'ListScheduledItems', undefined, params ?? {});
  }

  /**
   * Add a new scheduled item (recurring job) to CIPP.
   * Calls the `AddScheduledItem` Azure Function.
   *
   * Three upstream contracts drive the mapping here: `Add-CIPPScheduledTask`
   * stores `$task.Name` (not `taskName`), casts `ScheduledTime` with
   * `[int64]` (so an ISO string throws into an unhandled 500), and *returns*
   * error strings rather than throwing for blocked/unknown/duplicate commands
   * — which `Invoke-AddScheduledItem` then serves with a hardcoded HTTP 200.
   *
   * @param itemData - Scheduled item properties.
   */
  async addScheduledItem<T = unknown>(itemData: ScheduledItemInput): Promise<T> {
    const body: Record<string, unknown> = {
      Name: itemData.taskName,
      // Older CIPP stores `[string]$task.Command.value` with no bare-string
      // fallback, so always send the { value } shape.
      Command: { value: itemData.command },
      ScheduledTime: toUnixSeconds(itemData.scheduledTime, 'scheduledTime'),
    };
    if (itemData.recurrence !== undefined) body.Recurrence = itemData.recurrence;
    if (itemData.tenantFilter !== undefined) body.TenantFilter = itemData.tenantFilter;
    if (itemData.parameters !== undefined) body.Parameters = itemData.parameters;

    const response = await this.request<{ Results?: unknown }>(
      'POST',
      'AddScheduledItem',
      undefined,
      body
    );
    const { results, failures } = interpretResults(response?.Results);

    return {
      status: failures.length > 0 ? 'failed' : 'added',
      taskName: itemData.taskName,
      results,
      failures,
      message:
        failures.length > 0
          ? `CIPP returned HTTP 200 but reported a failure adding scheduled task "${itemData.taskName}". Do NOT report success to the caller: ${failures.join(' | ')}`
          : `Scheduled task "${itemData.taskName}" added.`,
    } as T;
  }

  // -------------------------------------------------------------------------
  // Applications
  // -------------------------------------------------------------------------

  /**
   * List enterprise applications (service principals) in a tenant.
   * Calls the `ListGraphRequest` Azure Function with the `/servicePrincipals` Graph endpoint.
   *
   * Used to discover third-party SaaS apps customers have integrated via OAuth
   * (Slack, Salesforce, Zoom, etc.) — the foundation of the data-driven catalog
   * audit that ranks customer SaaS apps by tenant-frequency.
   *
   * @param tenantFilter - Tenant domain or identifier, or 'allTenants' for cross-tenant fan-out.
   * @param params - Optional filter parameters.
   * @param params.includeBuiltIn - When true, includes Microsoft-built-in service principals
   *   (owner org f8cdef31-a31e-4b4a-93e4-5f571e91255a). Defaults to false (third-party only).
   *
   * @remarks
   * For `tenantFilter='allTenants'`, CIPP's `ListGraphRequest` backend handles the fan-out
   * across all managed tenants server-side and represents per-tenant errors (e.g. 403 from a
   * tenant that hasn't granted GDAP delegated admin) as inline error rows in the response —
   * one opt-out does NOT fail the whole call.
   */
  async listEnterpriseApps<T = unknown>(
    tenantFilter: string,
    params?: { includeBuiltIn?: boolean }
  ): Promise<T> {
    const MICROSOFT_OWNER_ORG_ID = 'f8cdef31-a31e-4b4a-93e4-5f571e91255a';
    const query: Record<string, unknown> = {
      tenantFilter,
      Endpoint: '/servicePrincipals',
      $select:
        'appId,displayName,publisherName,appOwnerOrganizationId,signInAudience,tags,createdDateTime',
    };
    if (!params?.includeBuiltIn) {
      query.$filter = `appOwnerOrganizationId ne ${MICROSOFT_OWNER_ORG_ID}`;
    }
    return this.request<T>('GET', 'ListGraphRequest', query);
  }
}
