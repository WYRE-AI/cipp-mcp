// CIPP Tool Handler
// Dispatches MCP tool calls to the correct CippService method.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { CippService, CopilotUsageType, MessageTraceOptions, OnboardingOptions, OutOfOfficeInput } from '../services/cipp.service.js';
import { Logger } from '../utils/logger.js';
import { TOOL_DEFINITIONS } from '../mcp/tool.definitions.js';

export interface McpToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

function messageTraceLogMetadata(args: Record<string, unknown>) {
  return {
    hasSenderFilter: args.sender !== undefined,
    hasRecipientFilter: args.recipient !== undefined,
    hasSubjectFilter: args.subject !== undefined,
    hasFromIPFilter: args.fromIP !== undefined,
    hasToIPFilter: args.toIP !== undefined,
    hasMessageId: args.messageId !== undefined,
    hasMessageTraceId: args.messageTraceId !== undefined,
    hasStatusFilter: args.status !== undefined,
    traceDetail: args.traceDetail === true,
    days: typeof args.days === 'number' ? args.days : undefined,
    hasDateWindow: args.startDate !== undefined || args.endDate !== undefined,
    limit: typeof args.limit === 'number' ? args.limit : undefined,
  };
}

/** Tool arguments safe to log: the initial password is a credential. */
function redactPassword(args: Record<string, unknown>): Record<string, unknown> {
  return args.password === undefined ? args : { ...args, password: '(redacted)' };
}

/**
 * Returns error metadata to log for a tool failure. Returns `undefined` for
 * `cipp_list_message_trace`. For `cipp_create_user`, returns only the numeric
 * error `code`, or `undefined` if there is none. For these two tools, the result
 * deliberately excludes PII, passwords and caller-supplied identifiers. All other
 * tools return `fallback` unchanged (the original error by default).
 */
export function toolErrorLogMetadata(name: string, error: unknown, fallback: unknown = error) {
  if (name === 'cipp_list_message_trace') return undefined;
  if (name === 'cipp_create_user') {
    return error && typeof error === 'object' && 'code' in error && typeof error.code === 'number'
      ? { code: error.code } : undefined;
  }
  return fallback;
}

export class CippToolHandler {
  private cippService: CippService;
  private logger: Logger;
  private mcpServer: Server | null = null;

  constructor(cippService: CippService, logger: Logger) {
    this.cippService = cippService;
    this.logger = logger;
  }

  setServer(server: Server): void {
    this.mcpServer = server;
  }

  getServer(): Server | null {
    return this.mcpServer;
  }

  getToolDefinitions() {
    return TOOL_DEFINITIONS;
  }

  async handleToolCall(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const isMessageTrace = name === 'cipp_list_message_trace';
    this.logger.debug(`Dispatching tool call: ${name}`,
      name === 'cipp_create_user' ? { argKeys: Object.keys(args) } :
        isMessageTrace ? messageTraceLogMetadata(args) : { args: redactPassword(args) }
    );

    try {
      let result: unknown;

      switch (name) {
        // -----------------------------------------------------------------------
        // Tenants
        // -----------------------------------------------------------------------
        case 'cipp_list_tenants': {
          const { allTenants } = args as { allTenants?: boolean };
          result = await this.cippService.listTenants({ allTenants });
          break;
        }

        case 'cipp_get_tenant_details': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.getTenantDetails(tenantFilter);
          break;
        }

        // -----------------------------------------------------------------------
        // Users
        // -----------------------------------------------------------------------
        case 'cipp_list_users': {
          const { tenantFilter, searchField, searchValue } = args as {
            tenantFilter: string;
            searchField?: string;
            searchValue?: string;
          };
          result = await this.cippService.listUsers(tenantFilter, { searchField, searchValue });
          break;
        }

        case 'cipp_create_user': {
          const {
            tenantFilter,
            displayName,
            userPrincipalName,
            password,
            givenName,
            surname,
            jobTitle,
            department,
            country,
            ...onboarding
          } = args as unknown as {
            tenantFilter: string;
            displayName: string;
            userPrincipalName: string;
            password?: string;
            givenName?: string;
            surname?: string;
            jobTitle?: string;
            department?: string;
            country?: string;
          } & OnboardingOptions;
          const userData: Record<string, unknown> = {
            displayName,
            userPrincipalName,
          };
          if (password !== undefined) userData.password = password;
          if (givenName !== undefined) userData.givenName = givenName;
          if (surname !== undefined) userData.surname = surname;
          if (jobTitle !== undefined) userData.jobTitle = jobTitle;
          if (department !== undefined) userData.department = department;
          if (country !== undefined) userData.country = country;
          // The service reads only the onboarding options it knows.
          result = await this.cippService.createUser(tenantFilter, userData, onboarding);
          break;
        }

        case 'cipp_list_user_templates': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.listUserTemplates(tenantFilter);
          break;
        }

        case 'cipp_edit_user': {
          const {
            tenantFilter,
            userId,
            displayName,
            jobTitle,
            department,
            usageLocation,
            licenses,
            removeLicenses,
          } = args as {
            tenantFilter: string;
            userId: string;
            displayName?: string;
            jobTitle?: string;
            department?: string;
            usageLocation?: string;
            licenses?: string[];
            removeLicenses?: boolean;
          };
          const editData: Record<string, unknown> = {};
          if (displayName !== undefined) editData.displayName = displayName;
          if (jobTitle !== undefined) editData.jobTitle = jobTitle;
          if (department !== undefined) editData.department = department;
          if (usageLocation !== undefined) editData.usageLocation = usageLocation;
          const licenseOptions =
            licenses !== undefined || removeLicenses !== undefined
              ? {
                  ...(licenses !== undefined ? { licenses } : {}),
                  ...(removeLicenses !== undefined ? { removeLicenses } : {}),
                }
              : undefined;
          result = await this.cippService.editUser(tenantFilter, userId, editData, licenseOptions);
          break;
        }

        case 'cipp_disable_user': {
          const { tenantFilter, userId } = args as { tenantFilter: string; userId: string };
          result = await this.cippService.disableUser(tenantFilter, userId);
          break;
        }

        case 'cipp_reset_password': {
          const { tenantFilter, userId, mustChange } = args as {
            tenantFilter: string;
            userId: string;
            mustChange?: boolean;
          };
          result = await this.cippService.resetPassword(tenantFilter, userId, mustChange ?? false);
          break;
        }

        case 'cipp_reset_mfa': {
          const { tenantFilter, userId } = args as { tenantFilter: string; userId: string };
          result = await this.cippService.resetMFA(tenantFilter, userId);
          break;
        }

        case 'cipp_revoke_sessions': {
          const { tenantFilter, userId } = args as { tenantFilter: string; userId: string };
          result = await this.cippService.revokeSessions(tenantFilter, userId);
          break;
        }

        case 'cipp_offboard_user': {
          // Offboarding actions are named exactly as CIPP reads them, so the
          // whole argument bag passes through untouched; the service selects
          // the keys it recognises and rejects an empty action set.
          const { tenantFilter, userId, ...offboardOptions } = args as {
            tenantFilter: string;
            userId: string;
          } & Record<string, unknown>;
          result = await this.cippService.offboardUser(tenantFilter, userId, offboardOptions);
          break;
        }

        case 'cipp_bec_check': {
          const { tenantFilter, userId } = args as { tenantFilter: string; userId: string };
          result = await this.cippService.becCheck(tenantFilter, userId);
          break;
        }

        case 'cipp_list_mfa_users': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.listMfaUsers(tenantFilter);
          break;
        }

        case 'cipp_list_user_devices': {
          const { tenantFilter, userId } = args as { tenantFilter: string; userId: string };
          result = await this.cippService.listUserDevices(tenantFilter, userId);
          break;
        }

        case 'cipp_list_user_groups': {
          const { tenantFilter, userId } = args as { tenantFilter: string; userId: string };
          result = await this.cippService.listUserGroups(tenantFilter, userId);
          break;
        }

        case 'cipp_list_user_signin_logs': {
          const { tenantFilter, userId, top } = args as {
            tenantFilter: string;
            userId: string;
            top?: number;
          };
          result = await this.cippService.listUserSigninLogs(tenantFilter, userId, { top });
          break;
        }

        // -----------------------------------------------------------------------
        // Groups
        // -----------------------------------------------------------------------
        case 'cipp_list_groups': {
          const { tenantFilter, search } = args as { tenantFilter: string; search?: string };
          result = await this.cippService.listGroups(tenantFilter, { search });
          break;
        }

        case 'cipp_create_group': {
          const {
            tenantFilter,
            displayName,
            description,
            securityEnabled,
            mailEnabled,
            mailNickname,
          } = args as {
            tenantFilter: string;
            displayName: string;
            description?: string;
            securityEnabled?: boolean;
            mailEnabled?: boolean;
            mailNickname?: string;
          };
          const groupData: Record<string, unknown> = { displayName };
          if (description !== undefined) groupData.description = description;
          if (securityEnabled !== undefined) groupData.securityEnabled = securityEnabled;
          if (mailEnabled !== undefined) groupData.mailEnabled = mailEnabled;
          if (mailNickname !== undefined) groupData.mailNickname = mailNickname;
          result = await this.cippService.createGroup(tenantFilter, groupData);
          break;
        }

        case 'cipp_list_group_members': {
          const { tenantFilter, groupId } = args as { tenantFilter: string; groupId: string };
          result = await this.cippService.listGroupMembers(tenantFilter, groupId);
          break;
        }

        case 'cipp_add_group_member': {
          const { tenantFilter, groupId, members } = args as {
            tenantFilter: string;
            groupId: string;
            members: string[];
          };
          result = await this.cippService.addGroupMembers(tenantFilter, groupId, members);
          break;
        }

        case 'cipp_remove_group_member': {
          const { tenantFilter, groupId, members } = args as {
            tenantFilter: string;
            groupId: string;
            members: string[];
          };
          result = await this.cippService.removeGroupMembers(tenantFilter, groupId, members);
          break;
        }

        // -----------------------------------------------------------------------
        // Mailboxes
        // -----------------------------------------------------------------------
        case 'cipp_list_mailboxes': {
          const { tenantFilter, type } = args as { tenantFilter: string; type?: string };
          result = await this.cippService.listMailboxes(tenantFilter, { type });
          break;
        }

        case 'cipp_list_message_trace': {
          const { tenantFilter, ...options } = args;
          result = await this.cippService.listMessageTrace(tenantFilter as string, options as MessageTraceOptions);
          break;
        }

        case 'cipp_list_mailbox_permissions': {
          const { tenantFilter, upn } = args as { tenantFilter: string; upn: string };
          result = await this.cippService.listMailboxPermissions(tenantFilter, upn);
          break;
        }

        case 'cipp_list_trusted_blocked_senders': {
          const { tenantFilter, upn } = args as { tenantFilter: string; upn: string };
          result = await this.cippService.listTrustedBlockedSenders(tenantFilter, upn);
          break;
        }

        case 'cipp_list_mailbox_usage': {
          const { tenantFilter, sortBy, limit, minSizeGB } = args as {
            tenantFilter: string;
            sortBy?: string;
            limit?: number;
            minSizeGB?: number;
          };
          result = await this.cippService.listMailboxUsage(tenantFilter, {
            sortBy,
            limit,
            minSizeGB,
          });
          break;
        }

        case 'cipp_get_mailbox_usage': {
          const { tenantFilter, upn } = args as { tenantFilter: string; upn: string };
          result = await this.cippService.getMailboxUsage(tenantFilter, upn);
          break;
        }

        case 'cipp_set_out_of_office': {
          // The optional fields are named as the service expects, so they pass
          // through as-is. The cast reflects the declared schema; the service
          // validates `state` at runtime and rejects scheduled-only fields
          // supplied for any other state.
          const { tenantFilter, upn, ...oooData } = args as unknown as {
            tenantFilter: string;
            upn: string;
          } & OutOfOfficeInput;
          result = await this.cippService.setOutOfOffice(tenantFilter, upn, oooData);
          break;
        }

        case 'cipp_set_email_forwarding': {
          const { tenantFilter, upn, forwardTo, keepCopy } = args as {
            tenantFilter: string;
            upn: string;
            forwardTo?: string;
            keepCopy?: boolean;
          };
          const forwardData: Record<string, unknown> = {};
          if (forwardTo !== undefined) forwardData.forwardTo = forwardTo;
          if (keepCopy !== undefined) forwardData.keepCopy = keepCopy;
          result = await this.cippService.setEmailForwarding(tenantFilter, upn, forwardData);
          break;
        }

        // -----------------------------------------------------------------------
        // Security
        // -----------------------------------------------------------------------
        case 'cipp_list_conditional_access_policies': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.listConditionalAccessPolicies(tenantFilter);
          break;
        }

        case 'cipp_list_named_locations': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.listNamedLocations(tenantFilter);
          break;
        }

        case 'cipp_get_secure_score': {
          const { tenantFilter, top } = args as { tenantFilter: string; top?: number };
          result = await this.cippService.getSecureScore(tenantFilter, { top });
          break;
        }

        case 'cipp_list_secure_score_controls': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.listSecureScoreControls(tenantFilter);
          break;
        }

        // -----------------------------------------------------------------------
        // Applications
        // -----------------------------------------------------------------------
        case 'cipp_list_enterprise_apps': {
          const { tenantFilter, includeBuiltIn } = args as {
            tenantFilter: string;
            includeBuiltIn?: boolean;
          };
          result = await this.cippService.listEnterpriseApps(tenantFilter, { includeBuiltIn });
          break;
        }

        // -----------------------------------------------------------------------
        // Shadow AI and Copilot usage
        // -----------------------------------------------------------------------
        case 'cipp_get_shadow_ai': {
          const { tenantFilter, detail } = args as { tenantFilter: string; detail?: boolean };
          result = await this.cippService.getShadowAi(tenantFilter, { detail });
          break;
        }

        case 'cipp_list_copilot_usage': {
          const { tenantFilter, type, period, limit } = args as {
            tenantFilter: string;
            type?: CopilotUsageType;
            period?: string;
            limit?: number;
          };
          result = await this.cippService.listCopilotUsage(tenantFilter, { type, period, limit });
          break;
        }

        // -----------------------------------------------------------------------
        // Standards
        // -----------------------------------------------------------------------
        case 'cipp_list_standards': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.listStandards(tenantFilter);
          break;
        }

        case 'cipp_run_standards_check': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.runStandardsCheck(tenantFilter);
          break;
        }

        case 'cipp_list_standard_templates': {
          result = await this.cippService.listStandardTemplates();
          break;
        }

        // `tenantFilter` is optional for these two tools: omit it to report
        // across all tenants. This diverges intentionally from other Standards
        // cases that require it.
        case 'cipp_get_tenant_drift': {
          const { tenantFilter } = args as { tenantFilter?: string };
          result = await this.cippService.getTenantDrift(tenantFilter);
          break;
        }

        case 'cipp_get_tenant_alignment': {
          const { tenantFilter } = args as { tenantFilter?: string };
          result = await this.cippService.getTenantAlignment(tenantFilter);
          break;
        }

        case 'cipp_create_standard_template': {
          const { template } = args as { template: Record<string, unknown> };
          result = await this.cippService.createStandardTemplate(template);
          break;
        }

        case 'cipp_delete_standard_template': {
          const { templateId } = args as { templateId: string };
          result = await this.cippService.deleteStandardTemplate(templateId);
          break;
        }

        case 'cipp_list_bpa': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.listBPA(tenantFilter);
          break;
        }

        case 'cipp_list_domain_health': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.listDomainHealth(tenantFilter);
          break;
        }

        // -----------------------------------------------------------------------
        // Licenses
        // -----------------------------------------------------------------------
        case 'cipp_list_licenses': {
          const { tenantFilter } = args as { tenantFilter: string };
          result = await this.cippService.listLicenses(tenantFilter);
          break;
        }

        case 'cipp_list_csp_licenses': {
          result = await this.cippService.listCSPLicenses();
          break;
        }

        // -----------------------------------------------------------------------
        // Alerts
        // -----------------------------------------------------------------------
        case 'cipp_list_audit_logs': {
          const { tenantFilter, days, type } = args as {
            tenantFilter: string;
            days?: number;
            type?: string;
          };
          result = await this.cippService.listAuditLogs(tenantFilter, {
            Days: days,
            Type: type,
          });
          break;
        }

        case 'cipp_list_alert_queue': {
          result = await this.cippService.listAlertQueue();
          break;
        }

        // -----------------------------------------------------------------------
        // GDAP
        // -----------------------------------------------------------------------
        case 'cipp_list_gdap_roles': {
          result = await this.cippService.listGDAPRoles();
          break;
        }

        case 'cipp_list_gdap_invites': {
          result = await this.cippService.listGDAPInvites();
          break;
        }

        // -----------------------------------------------------------------------
        // Scheduler
        // -----------------------------------------------------------------------
        case 'cipp_list_scheduled_items': {
          result = await this.cippService.listScheduledItems();
          break;
        }

        case 'cipp_add_scheduled_item': {
          const { taskName, command, scheduledTime, recurrence, tenantFilter, parameters } =
            args as {
              taskName: string;
              command: string;
              scheduledTime: string;
              recurrence?: string;
              tenantFilter?: string;
              parameters?: Record<string, unknown>;
            };
          result = await this.cippService.addScheduledItem({
            taskName,
            command,
            scheduledTime,
            ...(recurrence !== undefined && { recurrence }),
            ...(tenantFilter !== undefined && { tenantFilter }),
            ...(parameters !== undefined && { parameters }),
          });
          break;
        }

        // -----------------------------------------------------------------------
        // Core
        // -----------------------------------------------------------------------
        case 'cipp_ping': {
          result = await this.cippService.ping();
          break;
        }

        case 'cipp_get_version': {
          result = await this.cippService.getVersion();
          break;
        }

        case 'cipp_list_logs': {
          const { dateFilter } = args as { dateFilter?: string };
          result = await this.cippService.listLogs(
            dateFilter !== undefined ? { DateFilter: dateFilter } : undefined
          );
          break;
        }

        default:
          throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      if (error instanceof McpError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Tool call failed: ${name}`, toolErrorLogMetadata(name, error, { error: message }));
      throw new McpError(ErrorCode.InternalError, `Tool ${name} failed: ${message}`);
    }
  }
}
