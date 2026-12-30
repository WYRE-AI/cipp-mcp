// CIPP MCP Tool Definitions
// Defines every MCP tool the CIPP MCP server exposes, including name,
// description, and JSON Schema for input validation.

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

/**
 * A single MCP tool definition as required by the MCP protocol.
 */
export interface McpToolDefinition {
  /** Unique, snake_case identifier for the tool. */
  name: string;
  /** Human-readable description surfaced to MCP clients and LLM tool-selectors. */
  description: string;
  /** JSON Schema (object type) describing the tool's accepted input parameters. */
  inputSchema: {
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
  };
  /** Optional annotations providing hints about the tool's behavior. */
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

// ---------------------------------------------------------------------------
// Shared property snippets (reused across tools)
// ---------------------------------------------------------------------------

const TENANT_FILTER_PROP = {
  type: 'string',
  description:
    "Tenant domain name or ID to scope the operation. Use 'allTenants' to target every managed tenant.",
};

const TRACE_FILTER = {
  oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }],
};

const TRACE_DATE = {
  oneOf: [{ type: 'string' }, { type: 'integer' }],
};

const USER_ID_PROP = {
  type: 'string',
  description:
    "The target user's Azure AD object ID or User Principal Name (UPN, e.g. alice@contoso.com).",
};

const GROUP_ID_PROP = {
  type: 'string',
  description:
    "The group's object ID (a GUID, from cipp_list_groups), or its exact display name, mail address or mail nickname. " +
    'A name that matches more than one group is refused.',
};

const GROUP_MEMBERS_PROP = {
  type: 'array',
  items: { type: 'string', minLength: 1 },
  minItems: 1,
  maxItems: 50,
  description:
    'Users to change, each as a User Principal Name, mail address or Entra object ID (up to 50 per call).',
};

// ---------------------------------------------------------------------------
// Tool Definitions
// ---------------------------------------------------------------------------

export const TOOL_DEFINITIONS: McpToolDefinition[] = [
  // -------------------------------------------------------------------------
  // Tenant tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_tenants',
    description: 'List all tenants managed in CIPP',
    inputSchema: {
      type: 'object',
      properties: {
        allTenants: {
          type: 'boolean',
          description:
            'When true, forces retrieval of every managed tenant regardless of any default filter.',
        },
      },
    },
  },
  {
    name: 'cipp_get_tenant_details',
    description: 'Get detailed information about a specific tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description: "Tenant domain name or ID, use 'allTenants' for all",
        },
      },
      required: ['tenantFilter'],
    },
  },

  // -------------------------------------------------------------------------
  // User tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_users',
    description: 'List users in a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        searchField: {
          type: 'string',
          enum: ['displayName', 'userPrincipalName', 'mail'],
          description:
            'The user attribute to search on. Must be provided together with searchValue.',
        },
        searchValue: {
          type: 'string',
          description:
            'Value to match against the chosen searchField. displayName matches on prefix; userPrincipalName and mail must match exactly. Omit both search parameters to list every user in the tenant.',
        },
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_create_user',
    description:
      '⚠ HIGH-IMPACT. Creates a new user account in the tenant, which grants ' +
      'directory presence and may include initial credentials and license/role ' +
      'eligibility. Reversible by deleting or disabling the user. ' +
      'Confirm with the user before invoking. Can also assign licenses, groups, a manager, ' +
      'aliases and shared access, now or at scheduledTime. ' +
      'Before creation or scheduling, groupIds, copyGroupsFrom and SharePoint group assignments require CIPP.Core.Read and ' +
      'refuse the whole call for role-assignable or unverifiable groups by default. ' +
      'The response can contain the new password (or a PWPush link): treat it as a secret. ' +
      'status "partial" means the account EXISTS but the steps in failures did not happen; fix those, ' +
      'never create the user again. "scheduled_unconfirmed" must be verified as its message describes.',
    annotations: {
      title: 'Create user (high-impact)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        displayName: {
          type: 'string',
          description:
            "The user's full display name as it will appear in the directory (e.g. 'Alice Smith').",
        },
        userPrincipalName: {
          type: 'string',
          description:
            "The user's sign-in address / UPN (e.g. alice@contoso.com). Must be unique within the tenant.",
        },
        password: {
          type: 'string',
          description:
            'Initial password for the account. Should meet the tenant password complexity policy. ' +
            'Omit it to have CIPP generate one. Not allowed with scheduledTime.',
        },
        givenName: {
          type: 'string',
          description: "The user's first (given) name.",
        },
        surname: {
          type: 'string',
          description: "The user's last name (surname).",
        },
        jobTitle: {
          type: 'string',
          description: "The user's job title as it appears in the directory.",
        },
        department: {
          type: 'string',
          description: 'The department the user belongs to.',
        },
        country: {
          type: 'string',
          description:
            "Two-letter ISO 3166-1 alpha-2 country code representing the user's location (e.g. 'US', 'GB').",
        },
        licenses: {
          type: 'array',
          items: { type: 'string' },
          description: 'License SKU ids (GUIDs) to assign, from cipp_list_licenses. Requires usageLocation.',
        },
        usageLocation: {
          type: 'string',
          description: 'Two-letter country code where the licenses are used (e.g. US).',
        },
        mustChangePassword: {
          type: 'boolean',
          description: 'Require a new password at first sign-in. Defaults to true when CIPP generates the password.',
        },
        managerId: {
          type: 'string',
          description: 'UPN or object id of the manager.',
        },
        copyGroupsFrom: {
          type: 'string',
          description: 'UPN or object id of an existing user whose groups are copied. Dynamic, on-premises-synced and public groups are left out and listed in skipped.',
        },
        groupIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Object ids (GUIDs) of groups to add the user to, from cipp_list_groups.',
        },
        allowRoleAssignableGroups: {
          type: 'boolean',
          description: 'Set true only with explicit approval to bypass group checks for groupIds, copyGroupsFrom and sharePointSites. Membership can grant Entra admin roles. Defaults to false.',
        },
        aliases: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional email addresses for the mailbox.',
        },
        sharedMailboxes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Addresses of shared mailboxes to grant Full Access to. CIPP grants this about 15 minutes after creation.',
        },
        sharedCalendars: {
          type: 'array',
          items: { type: 'string' },
          description: 'Addresses of shared mailboxes whose calendar the user can edit. CIPP grants this about 15 minutes after creation.',
        },
        sharePointSites: {
          type: 'array',
          items: { type: 'string' },
          description: 'Full URLs of SharePoint sites. Owners and Members require a verifiable Entra group GUID by default, including for unknown templates. Communication sites and Visitors use SharePoint-only permissions. CIPP grants access about 15 minutes after creation.',
        },
        sharePointSiteRole: {
          type: 'string',
          enum: ['Owners', 'Members', 'Visitors'],
          description: 'Role on every site in sharePointSites. Defaults to Members.',
        },
        mobilePhone: {
          type: 'string',
          description: 'Mobile phone number.',
        },
        scheduledTime: {
          type: 'string',
          description: 'When to create the account: ISO 8601 with a timezone (e.g. 2026-06-01T09:00:00Z) or Unix epoch seconds. Omit to create it now.',
        },
      },
      required: ['tenantFilter', 'displayName', 'userPrincipalName'],
    },
  },
  {
    name: 'cipp_list_user_templates',
    description:
      'List the new-user templates saved in CIPP for a tenant, including those saved for all tenants. ' +
      'Use one to fill in cipp_create_user. CIPP saves form choices as { label, value }: pass the value. Read-only.',
    annotations: {
      title: 'List new-user templates',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_edit_user',
    description:
      "⚠ HIGH-IMPACT. Edits an existing user's properties, which can include " +
      'directory attributes, usage location, and may grant or revoke roles or ' +
      'license eligibility. Reversible by editing again. ' +
      'Confirm with the user before invoking. CIPP rebuilds the UPN from the ' +
      "account's current username + domain on every edit, so the current UPN " +
      'is always resolved first (editing without it would rename the account). ' +
      'That lookup is retried for ~10s when the user is not found yet, because ' +
      'a just-created account can lag in Microsoft Graph.',
    annotations: {
      title: 'Edit user (high-impact)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        userId: {
          type: 'string',
          description: "The user's Azure AD object ID or UPN to identify the account to modify.",
        },
        displayName: {
          type: 'string',
          description: 'Updated full display name for the user.',
        },
        jobTitle: {
          type: 'string',
          description: 'Updated job title for the user.',
        },
        department: {
          type: 'string',
          description: 'Updated department for the user.',
        },
        usageLocation: {
          type: 'string',
          description:
            "Two-letter ISO 3166-1 alpha-2 country code for license assignment eligibility (e.g. 'US'). Required before assigning most Microsoft 365 licences.",
        },
        licenses: {
          type: 'array',
          items: { type: 'string' },
          description:
            'License SKU GUIDs the user should hold after the edit (CIPP reconciles: missing SKUs are added, extra assigned SKUs are removed). Use cipp_list_licenses to discover SKU ids. Mutually exclusive with removeLicenses=true.',
        },
        removeLicenses: {
          type: 'boolean',
          description:
            '⚠ When true, strips EVERY license assigned to the user. Mutually exclusive with a non-empty licenses list.',
        },
      },
      required: ['tenantFilter', 'userId'],
    },
  },
  {
    name: 'cipp_disable_user',
    description:
      '⚠ HIGH-IMPACT. Disables a user account, blocking sign-in. Reversible by ' +
      're-enabling the account. Confirm with the user before invoking.',
    annotations: {
      title: 'Disable user (reversible)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        userId: USER_ID_PROP,
      },
      required: ['tenantFilter', 'userId'],
    },
  },
  {
    name: 'cipp_reset_password',
    description:
      '⚠ HIGH-IMPACT. Resets a user\'s password, invalidating their current ' +
      'password. CIPP always generates the new password itself (a caller cannot choose one) and returns it ' +
      'in the response, or a PWPush link if PWPush is enabled in CIPP, so treat the response as a secret. ' +
      'Optional mustChange (default false) sets forceChangePasswordNextSignIn so the user must change the password at next sign-in. ' +
      'The previous password cannot be restored; resetting again issues another new one. Confirm with the user before invoking.',
    annotations: {
      title: 'Reset password (reversible)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        userId: USER_ID_PROP,
        mustChange: {
          type: 'boolean',
          description:
            'When true, the user must change the password at next sign-in (CIPP MustChange / forceChangePasswordNextSignIn). Defaults to false.',
        },
      },
      required: ['tenantFilter', 'userId'],
    },
  },
  {
    name: 'cipp_reset_mfa',
    description:
      '⚠ HIGH-IMPACT. Resets all MFA methods for a user, requiring them to ' +
      're-register their authentication methods. Reversible by re-enabling MFA. Confirm with the user before invoking.',
    annotations: {
      title: 'Reset MFA (reversible)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        userId: USER_ID_PROP,
      },
      required: ['tenantFilter', 'userId'],
    },
  },
  {
    name: 'cipp_revoke_sessions',
    description:
      '⚠ HIGH-IMPACT. Revokes all active sessions for a user, forcing them to ' +
      're-authenticate. Reversible by the user signing in again. Confirm with the user before invoking.',
    annotations: {
      title: 'Revoke sessions (reversible)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        userId: USER_ID_PROP,
      },
      required: ['tenantFilter', 'userId'],
    },
  },
  {
    name: 'cipp_offboard_user',
    description:
      '⚠ DESTRUCTIVE — IRREVERSIBLE. Queues CIPP\'s offboarding job for a user. ' +
      'Every action is opt-in: at least one must be enabled or the call is rejected. ' +
      'Returns once the job is QUEUED — CIPP reports success on task creation, not ' +
      'completion, so confirm the outcome in CIPP\'s Offboarding view before ' +
      'reporting the account as offboarded. Confirm with the user before invoking.',
    annotations: {
      title: 'Offboard user (irreversible)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        userId: USER_ID_PROP,
        DisableSignIn: {
          type: 'boolean',
          description: 'Disable the account so the user can no longer sign in.',
        },
        RevokeSessions: {
          type: 'boolean',
          description: 'Revoke all active sign-in sessions and refresh tokens.',
        },
        ResetPass: {
          type: 'boolean',
          description: 'Reset the account password to a new random value.',
        },
        RemoveLicenses: {
          type: 'boolean',
          description: 'Remove every license assigned to the user.',
        },
        RemoveGroups: {
          type: 'boolean',
          description: 'Remove the user from all groups they are a member of.',
        },
        RemoveMFADevices: {
          type: 'boolean',
          description: 'Remove all registered MFA methods for the user.',
        },
        RemoveMobile: {
          type: 'boolean',
          description: 'Remove the user\'s registered mobile devices.',
        },
        RemoveRules: {
          type: 'boolean',
          description: 'Remove all inbox rules from the mailbox.',
        },
        RemoveTeamsPhoneDID: {
          type: 'boolean',
          description: 'Release the Teams phone number (DID) assigned to the user.',
        },
        removeCalendarInvites: {
          type: 'boolean',
          description: 'Cancel calendar invites the user organised.',
        },
        removePermissions: {
          type: 'boolean',
          description:
            "Remove the user's delegated access to other mailboxes across the tenant.",
        },
        removeCalendarPermissions: {
          type: 'boolean',
          description:
            "Remove the user's permissions on other users' calendars across the tenant.",
        },
        ConvertToShared: {
          type: 'boolean',
          description:
            'Convert the mailbox to a shared mailbox so it can be retained without a license.',
        },
        HideFromGAL: {
          type: 'boolean',
          description: 'Hide the mailbox from the Global Address List.',
        },
        disableForwarding: {
          type: 'boolean',
          description: 'Remove any existing forwarding configured on the mailbox.',
        },
        DisableOneDriveSharing: {
          type: 'boolean',
          description:
            "Revoke sharing links on the user's OneDrive. Requires a recent CIPP build; older ones ignore it.",
        },
        ClearImmutableId: {
          type: 'boolean',
          description:
            'Clear the immutable ID, breaking the link to an on-premises AD object.',
        },
        DeleteUser: {
          type: 'boolean',
          description:
            '⚠ Delete the account outright. Do not combine with actions that need the account to exist afterwards.',
        },
        forward: {
          type: 'string',
          description:
            "UPN to forward the user's incoming mail to. Omit to leave forwarding unchanged.",
        },
        KeepCopy: {
          type: 'boolean',
          description:
            'When forwarding, keep a copy of each message in the original mailbox. Only meaningful alongside forward.',
        },
        OOO: {
          type: 'string',
          description:
            'Out-of-office auto-reply message to set on the mailbox. Omit to leave the auto-reply unchanged.',
        },
        AccessAutomap: {
          type: 'array',
          items: { type: 'string' },
          description:
            "UPNs to grant full access to the user's mailbox, automapped into their Outlook.",
        },
        AccessNoAutomap: {
          type: 'array',
          items: { type: 'string' },
          description:
            "UPNs to grant full access to the user's mailbox without automapping.",
        },
        OnedriveAccess: {
          type: 'array',
          items: { type: 'string' },
          description: "UPNs to grant access to the user's OneDrive.",
        },
      },
      required: ['tenantFilter', 'userId'],
    },
  },
  {
    name: 'cipp_bec_check',
    description: 'Run a Business Email Compromise check on a user',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        userId: USER_ID_PROP,
      },
      required: ['tenantFilter', 'userId'],
    },
  },
  {
    name: 'cipp_list_mfa_users',
    description: 'List users and their MFA status in a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_list_user_devices',
    description: 'List devices enrolled by a user',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        userId: USER_ID_PROP,
      },
      required: ['tenantFilter', 'userId'],
    },
  },
  {
    name: 'cipp_list_user_groups',
    description: 'List groups a user is a member of',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        userId: USER_ID_PROP,
      },
      required: ['tenantFilter', 'userId'],
    },
  },
  {
    name: 'cipp_list_user_signin_logs',
    description:
      "List one user's most recent interactive Entra ID sign-ins, newest first. Each row " +
      'gives the time, app and resource, IP address, location, success/failure with the ' +
      'error code and failure reason, client app, Conditional Access status and the ' +
      'policies that evaluated, authentication requirement (whether MFA was required) and ' +
      'the authentication methods/steps Graph recorded, first factor included, device, and risk when flagged — plus a summary of failures, ' +
      'distinct IPs and countries. Answers "why can\'t this user sign in", "was this ' +
      'account used from somewhere unexpected", and "did MFA/CA apply". Accepts a UPN or ' +
      'Entra object id; a UPN is resolved to the object id first, because the upstream ' +
      'filter matches object ids only. One tenant and one user per call. Requires Entra ' +
      'ID P1/P2 in the tenant. For tenant-wide sign-ins this is the wrong tool — use ' +
      "CIPP's Sign-Ins report (ListSignIns).",
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description:
            "Tenant domain name or ID that owns the user. 'allTenants' is not supported — " +
            'the upstream endpoint reads one tenant.',
        },
        userId: {
          type: 'string',
          description:
            "The user's Entra object ID or User Principal Name (e.g. alice@contoso.com).",
        },
        top: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
          description:
            'Number of most recent sign-ins to return (default 50, maximum 1000). A result ' +
            'that fills the limit carries a warning that older sign-ins may exist.',
        },
      },
      required: ['tenantFilter', 'userId'],
    },
    annotations: {
      title: 'List user sign-in logs',
      readOnlyHint: true,
      destructiveHint: false,
    },
  },

  // -------------------------------------------------------------------------
  // Group tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_groups',
    description: 'List groups in a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        search: {
          type: 'string',
          description:
            'Optional text to filter results by group display name. Partial matches are supported.',
        },
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_create_group',
    description:
      '⚠ HIGH-IMPACT. Creates a new group in the tenant, which can be used for ' +
      'security policy assignments (RBAC, Conditional Access) or mail distribution. ' +
      'Reversible by deleting the group. Confirm with the user before invoking.',
    annotations: {
      title: 'Create group (high-impact)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        displayName: {
          type: 'string',
          description: 'Human-readable name for the new group.',
        },
        description: {
          type: 'string',
          description: 'Optional free-text description of the group purpose.',
        },
        securityEnabled: {
          type: 'boolean',
          description:
            'When true, the group can be used for security policy assignments (RBAC, Conditional Access, etc.).',
        },
        mailEnabled: {
          type: 'boolean',
          description:
            'When true, the group is mail-enabled and can receive email. Required for Microsoft 365 groups.',
        },
        mailNickname: {
          type: 'string',
          description:
            'The mail alias used as the local part of the group email address (e.g. "finance-team" for finance-team@contoso.com). Required when mailEnabled is true.',
        },
      },
      required: ['tenantFilter', 'displayName'],
    },
  },

  {
    name: 'cipp_list_group_members',
    description:
      "List the members of one group: Microsoft 365 groups, security groups, distribution lists and mail-enabled security groups all work. " +
      'Each row has the directory object type (user, group, device, orgContact), display name, UPN and mail. ' +
      'The result also reports the group\'s type, whether it is dynamic-membership, and whether it is synced from on-premises. ' +
      'The group is addressed by object id (from cipp_list_groups) or by an exact display name, mail address or mail nickname; ' +
      'a name that matches several groups is refused, never guessed. A group that does not exist is an error, not an empty list. ' +
      'CIPP reads at most 999 members in one request and does not page, so a result that size carries a truncation warning. ' +
      'One tenant per call. Read-only.',
    annotations: {
      title: 'List group members',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description: "Tenant domain name or ID that owns the group. 'allTenants' is not supported.",
        },
        groupId: GROUP_ID_PROP,
      },
      required: ['tenantFilter', 'groupId'],
    },
  },
  {
    name: 'cipp_add_group_member',
    description:
      '⚠ HIGH-IMPACT. Adds one or more users to a group, which can grant access (shared mailboxes, SharePoint and Teams sites, ' +
      'Conditional Access and licensing groups) or change who receives mail. To undo, remove only the users this call actually added (see the status and failures in the result; someone who was already a member would lose access if removed). ' +
      'Works for Microsoft 365 groups, security groups, distribution lists and mail-enabled security groups: CIPP picks the path itself ' +
      '(Graph for Microsoft 365 and security groups, Exchange Online for distribution lists and mail-enabled security groups, which Graph cannot change). ' +
      'Members are given as UPN, mail address or object id. Dynamic-membership groups are refused. ' +
      'If only some members could be added the result status is "partial" and lists the failures: do not report full success. ' +
      'Adding someone who is already a member is reported as a failure by CIPP. ' +
      'Exchange-backed groups can take a few minutes to show the change everywhere. Needs the Identity.Group.ReadWrite role in CIPP and CIPP 10.9.0 or later. ' +
      'Confirm with the user before invoking.',
    annotations: {
      title: 'Add group member (high-impact)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description: "Tenant domain name or ID that owns the group. 'allTenants' is not supported.",
        },
        groupId: GROUP_ID_PROP,
        members: GROUP_MEMBERS_PROP,
      },
      required: ['tenantFilter', 'groupId', 'members'],
    },
  },
  {
    name: 'cipp_remove_group_member',
    description:
      '⚠ HIGH-IMPACT. Removes one or more users from a group, which can revoke access (shared mailboxes, SharePoint and Teams sites, ' +
      'Conditional Access and licensing groups) or stop mail delivery to them. To undo, add back only the users this call actually removed (see the status and failures in the result). ' +
      'Works for Microsoft 365 groups, security groups, distribution lists and mail-enabled security groups: CIPP picks the path itself ' +
      '(Graph for Microsoft 365 and security groups, Exchange Online for distribution lists and mail-enabled security groups). ' +
      'Members are given as UPN, mail address or object id. Dynamic-membership groups are refused. ' +
      'If only some members could be removed the result status is "partial" and lists the failures: do not report full success. ' +
      'Removing someone who is not a member is reported as a failure by CIPP. ' +
      'Exchange-backed groups can take a few minutes to show the change everywhere. Needs the Identity.Group.ReadWrite role in CIPP and CIPP 10.9.0 or later. ' +
      'Confirm with the user before invoking.',
    annotations: {
      title: 'Remove group member (high-impact)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description: "Tenant domain name or ID that owns the group. 'allTenants' is not supported.",
        },
        groupId: GROUP_ID_PROP,
        members: GROUP_MEMBERS_PROP,
      },
      required: ['tenantFilter', 'groupId', 'members'],
    },
  },

  // -------------------------------------------------------------------------
  // Mailbox tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_mailboxes',
    description: 'List mailboxes in a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        type: {
          type: 'string',
          enum: ['UserMailbox', 'SharedMailbox', 'RoomMailbox', 'EquipmentMailbox'],
          description:
            'Filter mailboxes by recipient type. Omit to return all mailbox types.',
        },
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_list_message_trace',
    description:
      'Trace Exchange Online mail delivery for one tenant. This is a write-tier operation because upstream CIPP ' +
      'ListMessageTrace may automatically provision the Transport Data Platform service principal if the tenant lacks it. ' +
      'Use days or both startDate and endDate ' +
      'for a window of up to 10 days starting within the last 90 days. Without a window, a messageId ' +
      'or messageTraceId search checks up to 90 days in 10-day pages until a match. For delivery events, ' +
      'set traceDetail=true with messageTraceId and one recipient, without search filters. ' +
      'Both modes return Results (limit defaults to 100, maximum 1000) and Metadata including Source and any fallback Note. ' +
      'matched counts rows received from CIPP before limiting. returned counts rows shown. If truncated is true, check warning.',
    annotations: {
      title: 'Message trace (may provision service principal)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: { type: 'string', description: 'One tenant domain or ID. allTenants is unsupported.' },
        days: { type: 'number', exclusiveMinimum: 0, maximum: 10, description: 'Days back from now.' },
        startDate: { ...TRACE_DATE, description: 'Range start as an ISO date string or Unix seconds.' },
        endDate: { ...TRACE_DATE, description: 'Range end as an ISO date string or Unix seconds.' },
        sender: { ...TRACE_FILTER, description: 'One or more sender addresses.' },
        recipient: { ...TRACE_FILTER, description: 'Recipient addresses. Use a single string for detail mode.' },
        status: { ...TRACE_FILTER, description: 'One or more delivery statuses, such as Delivered or Failed.' },
        messageId: { type: 'string', description: 'Internet Message-ID header value.' },
        messageTraceId: { type: 'string', description: 'MessageTraceId from a trace result. Required for details.' },
        fromIP: { type: 'string', description: 'Sending IP address. Only Get-MessageTraceV2 applies this filter.' },
        toIP: { type: 'string', description: 'Receiving IP address.' },
        subject: { type: 'string', description: 'Text to match in the message subject.' },
        subjectFilterType: {
          type: 'string',
          enum: ['StartsWith', 'Contains', 'EndsWith'],
          description: 'Subject matching rule. Defaults to StartsWith.',
        },
        traceDetail: { type: 'boolean', description: 'Get delivery events for one trace and recipient.' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, default: 100, description: 'Maximum rows to return locally in either mode.' },
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_list_mailbox_permissions',
    description: 'List permissions on a specific mailbox',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        upn: {
          type: 'string',
          description: 'User Principal Name of the mailbox whose permissions should be listed.',
        },
      },
      required: ['tenantFilter', 'upn'],
    },
  },
  {
    name: 'cipp_list_trusted_blocked_senders',
    description:
      "List a mailbox's safe-sender (trusted) and blocked-sender entries from its Exchange Online junk email settings. Read-only; returns an empty list when the mailbox has none configured, which is normal, not an error.",
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        upn: {
          type: 'string',
          description: 'User Principal Name of the mailbox whose safe/blocked sender lists should be read.',
        },
      },
      required: ['tenantFilter', 'upn'],
    },
  },
  {
    name: 'cipp_list_mailbox_usage',
    description:
      'Report mailbox and online-archive sizes across a tenant, largest first, with ' +
      'tenant-wide totals. Each mailbox reports bytes used, a human-readable size, item ' +
      'count, quota and percent-of-quota, for both the primary store and the archive. ' +
      "Answers 'who is near quota', 'which mailboxes need archiving', and 'how much " +
      "Exchange storage does this tenant use'. Sizes come from CIPP's reporting database, " +
      'which must have been synced — the live Exchange query carries no size data at all. ' +
      'For one mailbox, or when the cache is unavailable, use cipp_get_mailbox_usage.',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        sortBy: {
          type: 'string',
          enum: ['mailboxSize', 'archiveSize', 'totalSize', 'percentOfQuota'],
          description:
            'Ordering, largest first. `mailboxSize` (default) ranks by the primary store, ' +
            '`archiveSize` by the online archive, `totalSize` by the two combined, and ' +
            '`percentOfQuota` by how full the primary store is relative to its quota — ' +
            'the one to use when hunting for mailboxes about to stop receiving mail.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
          description:
            'Number of mailboxes to return (default 50, maximum 1000). The summary totals ' +
            'always cover every mailbox in the tenant, not just the ones returned — including ' +
            '`nearQuotaCount`, how many mailboxes sit at or above `nearQuotaPercent` of their ' +
            'quota, which answers the "who is about to stop receiving mail" question without ' +
            'reading a single row.',
        },
        minSizeGB: {
          type: 'number',
          minimum: 0,
          description:
            'Only return mailboxes whose primary store and archive together reach this ' +
            'size in GB. Omit to return every mailbox.',
        },
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_get_mailbox_usage',
    description:
      'Report the primary mailbox size and online-archive size for a single mailbox, with ' +
      'item counts, quotas and percent-of-quota. Reads live from Exchange, so unlike ' +
      "cipp_list_mailbox_usage it needs no CIPP report-cache sync and still returns real " +
      'sizes for a tenant that conceals names in its Microsoft 365 usage reports.',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description:
            "Tenant domain name or ID that owns the mailbox. 'allTenants' is not supported " +
            'here — this tool reads one mailbox at a time.',
        },
        upn: {
          type: 'string',
          description:
            "User Principal Name or Entra object ID of the mailbox owner (e.g. alice@contoso.com).",
        },
      },
      required: ['tenantFilter', 'upn'],
    },
  },
  {
    name: 'cipp_set_out_of_office',
    description:
      '⚠ HIGH-IMPACT. Configures the out-of-office / auto-reply for a mailbox, ' +
      'which causes automated messages to be sent to internal and/or external ' +
      'senders. Reversible by disabling the auto-reply. ' +
      'Confirm with the user before invoking.',
    annotations: {
      title: 'Set out-of-office (high-impact)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        upn: {
          type: 'string',
          description: 'User Principal Name of the mailbox to configure.',
        },
        state: {
          type: 'string',
          enum: ['Enabled', 'Disabled', 'Scheduled'],
          description:
            "Auto-reply state. 'Scheduled' replies only between startTime and endTime — useful during offboarding.",
        },
        internalMessage: {
          type: 'string',
          description:
            'HTML or plain-text auto-reply message sent to senders within the same organisation. Omit to leave the existing message untouched.',
        },
        externalMessage: {
          type: 'string',
          description:
            'HTML or plain-text auto-reply message sent to senders outside the organisation. Omit to leave the existing message untouched.',
        },
        startTime: {
          type: 'string',
          description:
            "When the scheduled auto-reply starts — ISO 8601 datetime or Unix epoch seconds. Only valid when state is 'Scheduled'; CIPP defaults to now if omitted.",
        },
        endTime: {
          type: 'string',
          description:
            "When the scheduled auto-reply ends — ISO 8601 datetime or Unix epoch seconds. Only valid when state is 'Scheduled'; CIPP defaults to 7 days after startTime if omitted.",
        },
        timezone: {
          type: 'string',
          description:
            "Timezone the schedule is interpreted in (e.g. 'Eastern Standard Time'). Requires a recent CIPP build; older ones ignore it.",
        },
        createOOFEvent: {
          type: 'boolean',
          description:
            "Create a calendar event covering the out-of-office window. Only valid when state is 'Scheduled'.",
        },
        oofEventSubject: {
          type: 'string',
          description:
            "Subject line for the calendar event created by createOOFEvent. Only valid when state is 'Scheduled'.",
        },
        autoDeclineFutureRequestsWhenOOF: {
          type: 'boolean',
          description:
            "Automatically decline meeting requests that arrive for the out-of-office window. Only valid when state is 'Scheduled'.",
        },
        declineEventsForScheduledOOF: {
          type: 'boolean',
          description:
            "Decline existing meetings that fall inside the out-of-office window. Only valid when state is 'Scheduled'.",
        },
        declineMeetingMessage: {
          type: 'string',
          description:
            "Message sent when a meeting is declined. Only valid when state is 'Scheduled'.",
        },
      },
      required: ['tenantFilter', 'upn', 'state'],
    },
  },
  {
    name: 'cipp_set_email_forwarding',
    description:
      '⚠ HIGH-IMPACT. Configures email forwarding on a mailbox, silently ' +
      "redirecting the user's incoming mail to another address. This is a common " +
      'data-exfiltration vector. Reversible by removing the forwarding rule. ' +
      'Confirm with the user before invoking.',
    annotations: {
      title: 'Set email forwarding (high-impact)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        upn: {
          type: 'string',
          description: 'User Principal Name of the mailbox to configure forwarding on.',
        },
        forwardTo: {
          type: 'string',
          description:
            'Email address to forward incoming messages to. Omit this parameter to disable forwarding.',
        },
        keepCopy: {
          type: 'boolean',
          description:
            'When true (default), a copy of each forwarded message is retained in the original mailbox.',
          default: true,
        },
      },
      required: ['tenantFilter', 'upn'],
    },
  },

  // -------------------------------------------------------------------------
  // Security tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_conditional_access_policies',
    description: 'List Conditional Access policies for a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_list_named_locations',
    description: 'List named locations (trusted IPs) for a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_get_secure_score',
    description:
      "Read a tenant's Microsoft Secure Score live: latest points, percentage of the " +
      'maximum, comparison with all tenants (basis AllTenants) and similarly sized tenants ' +
      '(basis TotalSeats), the control-by-control achievement on that latest reading ' +
      '(lowest completion first), and the recent daily history newest-first. There is no ' +
      'dedicated CIPP list endpoint — this calls ListGraphRequest with Endpoint ' +
      'security/secureScores. top defaults to 7 and caps at 90; it is sent with ' +
      'NoPagination so it limits the series instead of only setting Graph\'s page size. ' +
      "allTenants is rejected (CIPP's estate view is the nightly cache, not this call). " +
      'An empty collection is reported as no reading, never as a score of zero. ' +
      'Changing a control\'s state is not this tool.',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description:
            "Tenant domain name or ID. 'allTenants' is not supported — Secure Score is read " +
            'live for one tenant. The estate view is CIPP\'s nightly cache.',
        },
        top: {
          type: 'integer',
          minimum: 1,
          maximum: 90,
          description:
            'How many of the most recent daily readings to return (default 7, the window ' +
            "CIPP's Secure Score page charts; maximum 90). Sent as Graph $top together with " +
            'NoPagination. A result that fills the limit carries a warning that older readings may exist.',
        },
      },
      required: ['tenantFilter'],
    },
    annotations: {
      title: 'Get Microsoft Secure Score',
      readOnlyHint: true,
      destructiveHint: false,
    },
  },
  {
    name: 'cipp_list_secure_score_controls',
    description:
      'List a tenant\'s Microsoft Secure Score control profiles — the recommendation ' +
      'catalog, not the achievement. Each profile includes title, category, rank, max ' +
      'points, implementation cost, user impact, remediation, threats, compliance mappings, ' +
      'and any non-default state updates (resolved by a third party, or ignored / risk ' +
      'accepted). Calls ListGraphRequest with Endpoint security/secureScoreControlProfiles. ' +
      'Use cipp_get_secure_score for the current score and which controls are complete. ' +
      "allTenants is rejected. Read-only; CIPP's ExecUpdateSecureScore write is not exposed.",
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description:
            "Tenant domain name or ID. 'allTenants' is not supported — control profiles are " +
            'read live for one tenant.',
        },
      },
      required: ['tenantFilter'],
    },
    annotations: {
      title: 'List Secure Score controls',
      readOnlyHint: true,
      destructiveHint: false,
    },
  },
  {
    name: 'cipp_get_shadow_ai',
    description:
      'Shadow AI overview for one tenant: which AI tools and apps CIPP can see, how risky its catalog ' +
      "rates them, and whether they are sanctioned. Calls ListShadowAI, which matches CIPP's CACHED " +
      'Intune detected apps (AI software on managed devices), Entra service principals and OAuth grants ' +
      'against its curated AI catalog; only a 7-day sign-in lookup for matched apps is live (best effort: skipped without Entra P1, and limited to the first 15 matched apps, so activeUsersLast7Days and signInsLast7Days of 0 are not proof of no usage). Returns a ' +
      'summary, counts by category and risk, topTools, detectedApps and consentedApps. If a cached ' +
      'dataset has no rows (never synced, or a sync that returned nothing) the summary says so and a warning is added: empty lists then mean no data, not no AI. Whenever consentedApps is non-empty a warning also notes that zero sign-in counters do not establish zero activity. ' +
      'By default per-device and per-user rows are dropped (counts stay); set detail=true to keep them. ' +
      'allTenants is rejected. Read-only; needs the Tenant.AI.Read role in CIPP. ' +
      'Marking a tool sanctioned (ExecShadowAISanction) is not exposed.',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description: "Tenant domain name or ID. 'allTenants' is not supported.",
        },
        detail: {
          type: 'boolean',
          description:
            'Keep managedDevices (per detected app) and applicationUsers (per consented app). ' +
            'Defaults to false because both grow with the tenant.',
        },
      },
      required: ['tenantFilter'],
    },
    annotations: {
      title: 'Get Shadow AI overview',
      readOnlyHint: true,
      destructiveHint: false,
    },
  },
  {
    name: 'cipp_list_copilot_usage',
    description:
      'Microsoft 365 Copilot usage for one tenant, from CIPP ListCopilotUsage (Graph Copilot usage ' +
      'reports). type=Adoption (default) gives enabled vs active users per product (Any App, Microsoft Teams, ' +
      'Word, Excel, PowerPoint, Outlook, OneNote, Loop, Copilot Chat); type=Trend gives per-date ' +
      "active/enabled user counts; type=UserDetail gives each user's last Copilot activity per app. " +
      'period is a Graph period such as D28 (default) or D90; CIPP falls back between D28 and D30 automatically. ' +
      'An empty result, or an Adoption report whose counts are all null, is reported with a warning and is not zero usage. allTenants is rejected. ' +
      'Read-only; needs the Tenant.AI.Read role in CIPP. Copilot admin settings are not covered.',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description: "Tenant domain name or ID. 'allTenants' is not supported.",
        },
        type: {
          type: 'string',
          enum: ['Adoption', 'Trend', 'UserDetail'],
          description: 'Which report to read. Defaults to Adoption.',
        },
        period: {
          type: 'string',
          pattern: '^D\\d{1,3}$',
          description: 'Graph report period, e.g. D7, D28 (default), D30, D90.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
          description:
            'Maximum rows returned (default 100). Mostly matters for UserDetail, which has one row per licensed user.',
        },
      },
      required: ['tenantFilter'],
    },
    annotations: {
      title: 'List Copilot usage',
      readOnlyHint: true,
      destructiveHint: false,
    },
  },

  // -------------------------------------------------------------------------
  // Applications tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_enterprise_apps',
    description:
      "List enterprise applications (service principals) in a tenant — including third-party SaaS apps that customers have integrated via OAuth (Slack, Salesforce, Zoom, etc.). Returns appId, displayName, publisher, owner-org, signInAudience, tags, and creation date. Use tenantFilter='allTenants' for cross-tenant fan-out — CIPP handles per-tenant errors inline, so a 403 from one opt-out tenant returns as an error row rather than failing the call. Excludes Microsoft-built-in apps by default (owner org f8cdef31-…); pass includeBuiltIn=true to include them.",
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        includeBuiltIn: {
          type: 'boolean',
          description:
            "When true, includes Microsoft-built-in service principals (owner org f8cdef31-a31e-4b4a-93e4-5f571e91255a). Defaults to false (third-party / customer-installed apps only).",
        },
      },
      required: ['tenantFilter'],
    },
  },

  // -------------------------------------------------------------------------
  // Standards tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_standards',
    description: 'List compliance standards configured for a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_run_standards_check',
    description: 'Trigger a standards compliance check for a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_list_standard_templates',
    description: 'List the CIPP Standards Templates configured across the partner tenant.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    annotations: {
      title: 'List standards templates',
      readOnlyHint: true,
      destructiveHint: false,
    },
  },
  {
    name: 'cipp_get_tenant_drift',
    description:
      'Report standards drift — settings that deviate from a tenant\'s assigned ' +
      'Standards Template. Omit tenantFilter to report drift across all tenants.',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description:
            'Optional tenant domain or ID. Omit to report drift across all managed tenants.',
        },
      },
    },
    annotations: {
      title: 'Get tenant standards drift',
      readOnlyHint: true,
      destructiveHint: false,
    },
  },
  {
    name: 'cipp_get_tenant_alignment',
    description:
      "Report each tenant's alignment percentage against its assigned Standards " +
      'Templates — the key signal for deciding which standards are safe to ' +
      'promote to Remediate. Omit tenantFilter to report on all tenants.',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: {
          type: 'string',
          description:
            'Optional tenant domain or ID. Omit to report alignment across all managed tenants.',
        },
      },
    },
    annotations: {
      title: 'Get tenant standards alignment',
      readOnlyHint: true,
      destructiveHint: false,
    },
  },
  {
    name: 'cipp_create_standard_template',
    description:
      '⚠ HIGH-IMPACT. Creates or updates a CIPP Standards Template (upsert by ' +
      'GUID). A template assigned to tenants with any Remediate-action standard ' +
      'WILL modify those tenants on the next standards run. ' +
      'Confirm with the user before invoking.',
    inputSchema: {
      type: 'object',
      properties: {
        template: {
          type: 'object',
          description:
            'The full Standards Template JSON object. Must include a "tenantFilter" ' +
            'assigning it to at least one tenant.',
        },
      },
      required: ['template'],
    },
    annotations: {
      title: 'Create/update standards template (high-impact)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'cipp_delete_standard_template',
    description:
      '⚠ HIGH-IMPACT. Permanently deletes a CIPP Standards Template by ID. ' +
      'Tenants assigned to it lose the standards it enforced. ' +
      'Confirm with the user before invoking.',
    inputSchema: {
      type: 'object',
      properties: {
        templateId: {
          type: 'string',
          description: 'The GUID of the Standards Template to delete.',
        },
      },
      required: ['templateId'],
    },
    annotations: {
      title: 'Delete standards template (high-impact)',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'cipp_list_bpa',
    description: 'Get Best Practice Analyser results for a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_list_domain_health',
    description: 'Check domain health (DMARC, DKIM, SPF) for a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
      },
      required: ['tenantFilter'],
    },
  },

  // -------------------------------------------------------------------------
  // License tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_licenses',
    description: 'List license assignments and usage for a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_list_csp_licenses',
    description: 'List all CSP licenses across tenants',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },

  // -------------------------------------------------------------------------
  // Alert tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_audit_logs',
    description: 'List audit log entries for a tenant',
    inputSchema: {
      type: 'object',
      properties: {
        tenantFilter: TENANT_FILTER_PROP,
        days: {
          type: 'number',
          description:
            'Number of days to look back when retrieving log entries. Defaults to 7 when omitted.',
        },
        type: {
          type: 'string',
          description:
            'Filter results to a specific log type (e.g. "AzureActiveDirectory", "Exchange", "SharePoint").',
        },
      },
      required: ['tenantFilter'],
    },
  },
  {
    name: 'cipp_list_alert_queue',
    description: 'List queued alerts across all tenants',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },

  // -------------------------------------------------------------------------
  // GDAP tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_gdap_roles',
    description: 'List available GDAP (Granular Delegated Admin Privileges) roles',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'cipp_list_gdap_invites',
    description: 'List pending GDAP relationship invites',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },

  // -------------------------------------------------------------------------
  // Scheduler tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_list_scheduled_items',
    description: 'List scheduled tasks in CIPP',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'cipp_add_scheduled_item',
    description: 'Create a new scheduled task',
    inputSchema: {
      type: 'object',
      properties: {
        taskName: {
          type: 'string',
          description: 'Human-readable name to identify this scheduled task in the CIPP UI.',
        },
        command: {
          type: 'string',
          description:
            'The CIPP function or command to execute on the schedule (e.g. "Get-CIPPAlerts").',
        },
        scheduledTime: {
          type: 'string',
          description:
            'When the task should first run — an ISO 8601 datetime (e.g. "2026-06-01T09:00:00Z") or Unix epoch seconds. Converted to epoch seconds before it is sent to CIPP.',
        },
        recurrence: {
          type: 'string',
          description:
            'Cron expression or friendly recurrence interval (e.g. "0 9 * * 1" for every Monday at 09:00, or "Daily"). Omit for a one-off task.',
        },
        tenantFilter: {
          type: 'string',
          description:
            "Optional tenant domain name or ID to scope the scheduled task. Use 'allTenants' to run across every managed tenant.",
        },
        parameters: {
          type: 'object',
          description:
            'Arguments passed to the scheduled command, keyed by parameter name. Omit only when the command genuinely takes no arguments — without it the command runs bare.',
          additionalProperties: true,
        },
      },
      required: ['taskName', 'command', 'scheduledTime'],
    },
  },

  // -------------------------------------------------------------------------
  // Core tools
  // -------------------------------------------------------------------------
  {
    name: 'cipp_ping',
    description: 'Check CIPP API connectivity',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'cipp_get_version',
    description: 'Get CIPP version information',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'cipp_list_logs',
    description: 'List CIPP application logs',
    inputSchema: {
      type: 'object',
      properties: {
        dateFilter: {
          type: 'string',
          description:
            'ISO 8601 date string used to filter log entries to a specific day (e.g. "2024-06-01"). Omit to retrieve recent logs.',
        },
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Tool Categories
// ---------------------------------------------------------------------------

/**
 * Maps a human-readable category label to the names of all tools in that group.
 * Useful for selectively registering or describing subsets of tools.
 */
export const TOOL_CATEGORIES: Record<string, string[]> = {
  tenants: ['cipp_list_tenants', 'cipp_get_tenant_details'],
  users: [
    'cipp_list_users',
    'cipp_create_user',
    'cipp_list_user_templates',
    'cipp_edit_user',
    'cipp_disable_user',
    'cipp_reset_password',
    'cipp_reset_mfa',
    'cipp_revoke_sessions',
    'cipp_offboard_user',
    'cipp_bec_check',
    'cipp_list_mfa_users',
    'cipp_list_user_devices',
    'cipp_list_user_groups',
    'cipp_list_user_signin_logs',
  ],
  groups: [
    'cipp_list_groups',
    'cipp_create_group',
    'cipp_list_group_members',
    'cipp_add_group_member',
    'cipp_remove_group_member',
  ],
  mailboxes: [
    'cipp_list_mailboxes',
    'cipp_list_message_trace',
    'cipp_list_mailbox_permissions',
    'cipp_list_mailbox_usage',
    'cipp_get_mailbox_usage',
    'cipp_set_out_of_office',
    'cipp_set_email_forwarding',
  ],
  security: [
    'cipp_list_conditional_access_policies',
    'cipp_list_named_locations',
    'cipp_get_secure_score',
    'cipp_list_secure_score_controls',
  ],
  applications: ['cipp_list_enterprise_apps'],
  ai: ['cipp_get_shadow_ai', 'cipp_list_copilot_usage'],
  standards: [
    'cipp_list_standards',
    'cipp_run_standards_check',
    'cipp_list_standard_templates',
    'cipp_get_tenant_drift',
    'cipp_get_tenant_alignment',
    'cipp_create_standard_template',
    'cipp_delete_standard_template',
    'cipp_list_bpa',
    'cipp_list_domain_health',
  ],
  licenses: ['cipp_list_licenses', 'cipp_list_csp_licenses'],
  alerts: ['cipp_list_audit_logs', 'cipp_list_alert_queue'],
  gdap: ['cipp_list_gdap_roles', 'cipp_list_gdap_invites'],
  scheduler: ['cipp_list_scheduled_items', 'cipp_add_scheduled_item'],
  core: ['cipp_ping', 'cipp_get_version', 'cipp_list_logs'],
};
