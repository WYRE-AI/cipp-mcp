import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { CippService, GroupMembershipChange } from '../src/services/cipp.service.js';
import { CippToolHandler } from '../src/handlers/tool.handler.js';
import { TOOL_CATEGORIES, TOOL_DEFINITIONS } from '../src/mcp/tool.definitions.js';
import { Logger } from '../src/utils/logger.js';
import { jsonResponse, errorResponse, bodyOf, queryOf, calledEndpoint } from './helpers.js';

const logger = new Logger('error');

function service(): CippService {
  return new CippService({ cipp: { baseUrl: 'https://cipp.example', apiKey: 'test-key' } }, logger);
}

type FetchMock = jest.Mock<Promise<Response>, [string, RequestInit]>;

// ---------------------------------------------------------------------------
// Upstream shapes, read from CyberDrain/CIPP `dev`:
//
//  - Invoke-ListGroups?groupID=<id>&members=true answers { groupInfo, members, owners, ... }.
//    The group and its members are separate Graph bulk sub-requests, so a group that
//    does not exist is HTTP 200 with groupInfo = Graph's error object and members = [].
//  - Invoke-ExecGroupMembers takes { action, groupId, tenantFilter, users[] } and
//    routes by group type itself (Graph, or Exchange for distribution lists and
//    mail-enabled security groups). All members failing is HTTP 500 {Results: "<msg>"};
//    some succeeding is HTTP 200 {Results: "Successfully added A to group G. Failed to add B (why)."}.
// ---------------------------------------------------------------------------

const TENANT = 'contoso.com';
const GROUP_ID = 'aaaaaaaa-1111-2222-3333-444444444444';
const OTHER_ID = 'bbbbbbbb-1111-2222-3333-444444444444';

interface GroupFixture {
  id?: string;
  displayName?: string;
  mail?: string | null;
  mailNickname?: string;
  mailEnabled: boolean;
  securityEnabled: boolean;
  groupTypes: string[];
  onPremisesSyncEnabled?: boolean | null;
}

const KINDS: Record<string, GroupFixture> = {
  m365: { id: GROUP_ID, displayName: 'Finance', mail: 'finance@contoso.com', mailNickname: 'finance', mailEnabled: true, securityEnabled: false, groupTypes: ['Unified'] },
  security: { id: GROUP_ID, displayName: 'Finance', mail: null, mailNickname: 'finance', mailEnabled: false, securityEnabled: true, groupTypes: [] },
  distribution: { id: GROUP_ID, displayName: 'Finance', mail: 'finance@contoso.com', mailNickname: 'finance', mailEnabled: true, securityEnabled: false, groupTypes: [] },
  mailEnabledSecurity: { id: GROUP_ID, displayName: 'Finance', mail: 'finance@contoso.com', mailNickname: 'finance', mailEnabled: true, securityEnabled: true, groupTypes: [] },
};

const USER = (id: string, upn: string, name: string) => ({
  '@odata.type': '#microsoft.graph.user',
  id,
  userPrincipalName: upn,
  displayName: name,
  mail: upn,
});

interface Mocks {
  group?: GroupFixture | { error: { code: string; message: string } };
  members?: Array<Record<string, unknown>>;
  list?: GroupFixture[];
  exec?: () => Response;
}

function mockCipp(m: Mocks): FetchMock {
  const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>((url, init) => {
    if (url.includes('/api/ListGroups')) {
      const hasGroup = new URL(url).searchParams.has('groupID');
      if (hasGroup) {
        return Promise.resolve(
          jsonResponse({ groupInfo: m.group, members: m.members ?? [], owners: [], allowExternal: true })
        );
      }
      return Promise.resolve(jsonResponse(m.list ?? []));
    }
    if (url.includes('/api/ExecGroupMembers')) {
      if (m.exec) return Promise.resolve(m.exec());
      const adding = (JSON.parse(init.body as string) as { action: string }).action === 'addMember';
      return Promise.resolve(
        jsonResponse({ Results: adding ? 'Successfully added x to group Finance.' : 'Successfully removed x from group Finance.' })
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('cipp_list_group_members', () => {
  it.each([
    ['m365', 'Microsoft 365', false],
    ['security', 'Security', false],
    ['distribution', 'Distribution List', true],
    ['mailEnabledSecurity', 'Mail-Enabled Security', true],
  ] as const)('reads a %s group and reports its type', async (kind, label, exchange) => {
    const fetchMock = mockCipp({
      group: KINDS[kind],
      members: [USER('u2', 'zed@contoso.com', 'Zed'), USER('u1', 'amy@contoso.com', 'Amy')],
    });

    const out = await service().listGroupMembers(TENANT, GROUP_ID);

    const q = queryOf(fetchMock, 'ListGroups');
    expect(q.get('tenantFilter')).toBe(TENANT);
    expect(q.get('groupID')).toBe(GROUP_ID);
    expect(q.get('members')).toBe('true');
    // groupType would only make upstream issue extra Exchange calls.
    expect(q.has('groupType')).toBe(false);

    expect(out.group).toMatchObject({ id: GROUP_ID, groupType: label, exchangeBacked: exchange, dynamicMembership: false });
    expect(out.memberCount).toBe(2);
    expect(out.members.map((r) => r.displayName)).toEqual(['Amy', 'Zed']);
    expect(out.members[0]).toEqual({ id: 'u1', type: 'user', displayName: 'Amy', userPrincipalName: 'amy@contoso.com', mail: 'amy@contoso.com' });
    expect(out.warnings).toBeUndefined();
  });

  it('labels non-user members and counts them by type', async () => {
    mockCipp({
      group: KINDS.security,
      members: [
        USER('u1', 'amy@contoso.com', 'Amy'),
        { '@odata.type': '#microsoft.graph.group', id: 'g1', displayName: 'Nested' },
        { '@odata.type': '#microsoft.graph.device', id: 'd1', displayName: 'LAPTOP-1' },
        { '@odata.type': '#microsoft.graph.orgContact', id: 'c1', displayName: 'Vendor', mail: 'v@ext.com' },
      ],
    });

    const out = await service().listGroupMembers(TENANT, GROUP_ID);

    expect(out.countsByType).toEqual({ user: 1, group: 1, device: 1, orgContact: 1 });
  });

  it('returns an empty list for a real group with no members', async () => {
    mockCipp({ group: KINDS.security, members: [] });
    const out = await service().listGroupMembers(TENANT, GROUP_ID);
    expect(out.memberCount).toBe(0);
    expect(out.members).toEqual([]);
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['a string', 'oops'],
  ])('refuses a group whose member list is %s instead of reporting it as empty', async (_label, members) => {
    const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>(() =>
      Promise.resolve(jsonResponse({ groupInfo: KINDS.security, members }))
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(service().listGroupMembers(TENANT, GROUP_ID)).rejects.toThrow(/without a usable member list/);
  });

  it('accepts a lone member object as a one-member list', async () => {
    const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>(() =>
      Promise.resolve(jsonResponse({ groupInfo: KINDS.security, members: USER('u1', 'amy@contoso.com', 'Amy') }))
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const out = await service().listGroupMembers(TENANT, GROUP_ID);

    expect(out.memberCount).toBe(1);
    expect(out.members[0].userPrincipalName).toBe('amy@contoso.com');
  });

  it('refuses a missing group instead of reporting it as empty', async () => {
    // Upstream answers HTTP 200 with Graph's error object as groupInfo.
    mockCipp({ group: { error: { code: 'Request_ResourceNotFound', message: "Resource '" + GROUP_ID + "' does not exist" } }, members: [] });

    await expect(service().listGroupMembers(TENANT, GROUP_ID)).rejects.toThrow(/was not found.*does not exist.*misleading/s);
  });

  it('warns when the result is as large as upstream reads in one request', async () => {
    const members = Array.from({ length: 999 }, (_, i) => USER(`u${i}`, `u${i}@contoso.com`, `User ${i}`));
    mockCipp({ group: KINDS.m365, members });

    const out = await service().listGroupMembers(TENANT, GROUP_ID);

    expect(out.memberCount).toBe(999);
    expect(out.warnings?.join(' ')).toMatch(/may be truncated/);
  });

  it('flags a dynamic-membership group', async () => {
    mockCipp({ group: { ...KINDS.m365, groupTypes: ['Unified', 'DynamicMembership'] }, members: [] });
    const out = await service().listGroupMembers(TENANT, GROUP_ID);
    expect(out.group.dynamicMembership).toBe(true);
    expect(out.warnings?.join(' ')).toMatch(/dynamic-membership/);
  });

  it('resolves a unique display name through the tenant group list', async () => {
    const fetchMock = mockCipp({
      list: [KINDS.m365, { ...KINDS.security, id: OTHER_ID, displayName: 'Other', mailNickname: 'other' }],
      group: KINDS.m365,
      members: [],
    });

    await service().listGroupMembers(TENANT, 'finance');

    const listCall = fetchMock.mock.calls.find(([u]) => u.includes('ListGroups') && !u.includes('groupID'));
    expect(listCall).toBeDefined();
    const detailCall = fetchMock.mock.calls.find(([u]) => u.includes('groupID'));
    expect(new URL(detailCall![0]).searchParams.get('groupID')).toBe(GROUP_ID);
  });

  it('lets a display-name match win over another group\'s nickname', async () => {
    const fetchMock = mockCipp({
      list: [
        { ...KINDS.security, id: OTHER_ID, displayName: 'Something else', mailNickname: 'finance' },
        KINDS.m365,
      ],
      group: KINDS.m365,
      members: [],
    });

    await service().listGroupMembers(TENANT, 'Finance');

    const detail = fetchMock.mock.calls.find(([u]) => u.includes('groupID'))!;
    expect(new URL(detail[0]).searchParams.get('groupID')).toBe(GROUP_ID);
  });

  it('falls back to the mail nickname when no name or mail matches', async () => {
    const fetchMock = mockCipp({ list: [KINDS.security], group: KINDS.security, members: [] });

    await service().listGroupMembers(TENANT, 'FINANCE');

    const detail = fetchMock.mock.calls.find(([u]) => u.includes('groupID'))!;
    expect(new URL(detail[0]).searchParams.get('groupID')).toBe(GROUP_ID);
  });

  it('resolves a group by mail address', async () => {
    mockCipp({ list: [KINDS.distribution], group: KINDS.distribution, members: [] });
    const out = await service().listGroupMembers(TENANT, 'Finance@Contoso.com');
    expect(out.group.groupType).toBe('Distribution List');
  });

  it('refuses a name that matches no group', async () => {
    const fetchMock = mockCipp({ list: [KINDS.m365] });
    await expect(service().listGroupMembers(TENANT, 'Nope')).rejects.toThrow(/No group in contoso\.com/);
    expect(fetchMock.mock.calls.some(([u]) => u.includes('groupID'))).toBe(false);
  });

  it('refuses a name that matches several groups and lists the candidates', async () => {
    const fetchMock = mockCipp({
      list: [KINDS.m365, { ...KINDS.security, id: OTHER_ID }],
    });
    await expect(service().listGroupMembers(TENANT, 'Finance')).rejects.toThrow(
      new RegExp(`matches 2 groups.*Microsoft 365.*${GROUP_ID}.*Security.*${OTHER_ID}`, 's')
    );
    expect(fetchMock.mock.calls.some(([u]) => u.includes('groupID'))).toBe(false);
  });

  it('rejects a missing or non-string groupId with InvalidParams, not a TypeError', async () => {
    const fetchMock = mockCipp({ group: KINDS.m365 });
    await expect(service().listGroupMembers(TENANT, undefined as unknown as string)).rejects.toThrow(/groupId is required/);
    await expect(service().listGroupMembers(TENANT, 42 as unknown as string)).rejects.toThrow(/groupId is required/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects allTenants and a blank tenant without calling CIPP', async () => {
    const fetchMock = mockCipp({ group: KINDS.m365 });
    await expect(service().listGroupMembers('allTenants', GROUP_ID)).rejects.toBeInstanceOf(McpError);
    await expect(service().listGroupMembers(' ', GROUP_ID)).rejects.toBeInstanceOf(McpError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe.each([
  ['add', 'addMember', 'addGroupMembers', 'added', 'to'],
  ['remove', 'removeMember', 'removeGroupMembers', 'removed', 'from'],
] as const)('cipp_%s_group_member', (action, upstreamAction, method, past, prep) => {
  const run = (svc: CippService, tenant: string, group: string, members: string[]): Promise<GroupMembershipChange> =>
    svc[method](tenant, group, members);

  it.each(Object.keys(KINDS))('sends one ExecGroupMembers request for a %s group', async (kind) => {
    const fetchMock = mockCipp({
      group: KINDS[kind],
      exec: () => jsonResponse({ Results: `Successfully ${past} Amy ${prep} group Finance.` }),
    });

    const out = await run(service(), TENANT, GROUP_ID, ['amy@contoso.com']);

    expect(bodyOf(fetchMock, 'ExecGroupMembers')).toEqual({
      action: upstreamAction,
      groupId: GROUP_ID,
      tenantFilter: TENANT,
      users: ['amy@contoso.com'],
    });
    expect(fetchMock.mock.calls.filter(([u]) => u.includes('ExecGroupMembers'))).toHaveLength(1);
    expect(fetchMock.mock.calls.find(([u]) => u.includes('ExecGroupMembers'))![1].method).toBe('POST');
    expect(out.status).toBe('completed');
    expect(out.action).toBe(action);
    expect(out.group.exchangeBacked).toBe(kind === 'distribution' || kind === 'mailEnabledSecurity');
    expect(out.failures).toEqual([]);
  });

  it('never sends groupType: CIPP classifies the group itself', async () => {
    const fetchMock = mockCipp({ group: KINDS.distribution });
    await run(service(), TENANT, GROUP_ID, ['amy@contoso.com']);
    expect(bodyOf(fetchMock, 'ExecGroupMembers')).not.toHaveProperty('groupType');
  });

  it('resolves a group name to its id before writing', async () => {
    const fetchMock = mockCipp({ list: [KINDS.m365], group: KINDS.m365 });
    await run(service(), TENANT, 'Finance', ['amy@contoso.com']);
    expect(bodyOf(fetchMock, 'ExecGroupMembers').groupId).toBe(GROUP_ID);
  });

  it('trims and de-duplicates members', async () => {
    const fetchMock = mockCipp({ group: KINDS.security });
    const out = await run(service(), TENANT, GROUP_ID, [' amy@contoso.com ', 'amy@contoso.com', 'bob@contoso.com']);
    expect(bodyOf(fetchMock, 'ExecGroupMembers').users).toEqual(['amy@contoso.com', 'bob@contoso.com']);
    expect(out.requested).toEqual(['amy@contoso.com', 'bob@contoso.com']);
  });

  it('reports a partial result when some members failed', async () => {
    mockCipp({
      group: KINDS.distribution,
      exec: () =>
        jsonResponse({
          Results: `Successfully ${past} Amy ${prep} group Finance. Failed to ${action} ghost@contoso.com (directory object not found); Bob (already exists).`,
        }),
    });

    const out = await run(service(), TENANT, GROUP_ID, ['amy@contoso.com', 'ghost@contoso.com', 'bob@contoso.com']);

    expect(out.status).toBe('partial');
    expect(out.failures).toEqual(['ghost@contoso.com (directory object not found)', 'Bob (already exists)']);
    expect(out.message).toMatch(/Do NOT report full success/);
  });

  it('turns CIPP\'s HTTP 500 (every member failed) into an error carrying the reason', async () => {
    mockCipp({
      group: KINDS.security,
      exec: () => errorResponse(500, JSON.stringify({ Results: `Failed to ${action} ghost@contoso.com to group Finance - directory object not found` })),
    });

    await expect(run(service(), TENANT, GROUP_ID, ['ghost@contoso.com'])).rejects.toThrow(
      /HTTP 500.*directory object not found.*500 only when no member was changed/s
    );
  });

  it('does not treat HTTP 200 carrying only a failure as success', async () => {
    mockCipp({ group: KINDS.security, exec: () => jsonResponse({ Results: `Failed to ${action} Amy (boom)` }) });
    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(/did not confirm that any member was/);
  });

  it('does not treat a reply with no acknowledgment sentence as success', async () => {
    mockCipp({ group: KINDS.security, exec: () => jsonResponse({ Results: 'OK' }) });
    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(/did not confirm/);
  });

  it('does not accept the other action\'s acknowledgment', async () => {
    const wrong = action === 'add' ? 'removed' : 'added';
    mockCipp({ group: KINDS.security, exec: () => jsonResponse({ Results: `Successfully ${wrong} Amy ${action === 'add' ? 'from' : 'to'} group Finance.` }) });
    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(/did not confirm/);
  });

  it('downgrades to partial when failure wording follows the acknowledgment outside CIPP\'s documented sentence', async () => {
    mockCipp({
      group: KINDS.distribution,
      exec: () => jsonResponse({ Results: `Successfully ${past} Amy ${prep} group Finance. Error: Bob could not be resolved.` }),
    });

    const out = await run(service(), TENANT, GROUP_ID, ['amy@contoso.com', 'bob@contoso.com']);

    expect(out.status).toBe('partial');
    expect(out.failures).toEqual(['Error: Bob could not be resolved.']);
    expect(out.message).toMatch(/Do NOT report full success/);
  });

  it('does not mistake a member whose name contains "fail" for a failure', async () => {
    mockCipp({
      group: KINDS.security,
      exec: () => jsonResponse({ Results: `Successfully ${past} Failover Admin, Error Handler ${prep} group Finance.` }),
    });

    const out = await run(service(), TENANT, GROUP_ID, ['failover@contoso.com']);

    expect(out.status).toBe('completed');
    expect(out.failures).toEqual([]);
  });

  it('says the outcome is unknown when the connection drops while reading the write response', async () => {
    const fetchMock = mockCipp({ group: KINDS.security });
    const real = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => {
      if (url.includes('/api/ExecGroupMembers')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.reject(new Error('aborted')),
        } as unknown as Response);
      }
      return real(url, init);
    });

    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(
      /Network error.*reading the response: aborted.*is unknown.*cipp_list_group_members/s
    );
  });

  it('does not echo vendor text or member names in the unacknowledged-reply error', async () => {
    mockCipp({ group: KINDS.security, exec: () => jsonResponse({ Results: 'secret-user@contoso.com ok' }) });
    const err = await run(service(), TENANT, GROUP_ID, ['secret-user@contoso.com']).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/1 result entry/);
    expect((err as Error).message).not.toMatch(/secret-user/);
  });

  it('says the outcome is unknown when the connection drops mid-write', async () => {
    const fetchMock = mockCipp({ group: KINDS.security });
    const real = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => {
      if (url.includes('/api/ExecGroupMembers')) return Promise.reject(new Error('socket hang up'));
      return real(url, init);
    });

    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(
      /socket hang up.*outcome.*is unknown.*in full, in part, or not at all.*cipp_list_group_members/s
    );
  });

  it('does not treat an empty HTTP 200 as success', async () => {
    mockCipp({ group: KINDS.security, exec: () => jsonResponse({}) });
    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(/no result/);
  });

  it('says what to do when the CIPP host predates ExecGroupMembers', async () => {
    mockCipp({ group: KINDS.security, exec: () => errorResponse(404, '') });
    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(/HTTP 404.*no ExecGroupMembers endpoint.*10\.9\.0/s);
  });

  it('names the CIPP role when the API client lacks write access', async () => {
    mockCipp({ group: KINDS.security, exec: () => errorResponse(403, 'forbidden') });
    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(/Identity\.Group\.ReadWrite/);
  });

  it('reports an unknown outcome on a gateway error rather than claiming nothing changed', async () => {
    mockCipp({ group: KINDS.security, exec: () => errorResponse(504, 'timeout') });
    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(/HTTP 504.*outcome is unknown/s);
  });

  it('refuses a dynamic-membership group without writing', async () => {
    const fetchMock = mockCipp({ group: { ...KINDS.security, groupTypes: ['DynamicMembership'] } });
    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(/dynamic-membership/);
    expect(calledEndpoint(fetchMock, 'ExecGroupMembers')).toBe(false);
  });

  it('refuses a missing group without writing', async () => {
    const fetchMock = mockCipp({ group: { error: { code: 'Request_ResourceNotFound', message: 'gone' } } });
    await expect(run(service(), TENANT, GROUP_ID, ['amy@contoso.com'])).rejects.toThrow(/was not found/);
    expect(calledEndpoint(fetchMock, 'ExecGroupMembers')).toBe(false);
  });

  it('refuses an ambiguous group name without writing', async () => {
    const fetchMock = mockCipp({ list: [KINDS.m365, { ...KINDS.security, id: OTHER_ID }] });
    await expect(run(service(), TENANT, 'Finance', ['amy@contoso.com'])).rejects.toThrow(/matches 2 groups/);
    expect(calledEndpoint(fetchMock, 'ExecGroupMembers')).toBe(false);
  });

  it.each([
    ['an empty list', []],
    ['a blank member', ['   ']],
    ['more than 50 members', Array.from({ length: 51 }, (_, i) => `u${i}@contoso.com`)],
  ])('rejects %s without calling CIPP', async (_label, members) => {
    const fetchMock = mockCipp({ group: KINDS.security });
    await expect(run(service(), TENANT, GROUP_ID, members as string[])).rejects.toBeInstanceOf(McpError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects allTenants and a missing group without calling CIPP', async () => {
    const fetchMock = mockCipp({ group: KINDS.security });
    await expect(run(service(), 'allTenants', GROUP_ID, ['a@contoso.com'])).rejects.toBeInstanceOf(McpError);
    await expect(run(service(), TENANT, '  ', ['a@contoso.com'])).rejects.toBeInstanceOf(McpError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('group membership tool registration', () => {
  it('lists the three tools in the groups category, read-only only for the list tool', () => {
    const byName = (n: string) => TOOL_DEFINITIONS.find((t) => t.name === n);
    expect(TOOL_CATEGORIES.groups).toEqual(
      expect.arrayContaining(['cipp_list_group_members', 'cipp_add_group_member', 'cipp_remove_group_member'])
    );
    expect(byName('cipp_list_group_members')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName('cipp_add_group_member')?.annotations?.readOnlyHint).toBe(false);
    expect(byName('cipp_remove_group_member')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    for (const n of ['cipp_list_group_members', 'cipp_add_group_member', 'cipp_remove_group_member']) {
      expect(byName(n)?.inputSchema.required).toContain('tenantFilter');
      expect(byName(n)?.inputSchema.required).toContain('groupId');
    }
    expect(byName('cipp_add_group_member')?.inputSchema.required).toContain('members');
    expect(byName('cipp_remove_group_member')?.inputSchema.required).toContain('members');
  });

  it('dispatches each tool through the handler', async () => {
    const fetchMock = mockCipp({
      group: KINDS.distribution,
      members: [USER('u1', 'amy@contoso.com', 'Amy')],
    });
    const handler = new CippToolHandler(service(), logger);

    const listed = await handler.handleToolCall('cipp_list_group_members', { tenantFilter: TENANT, groupId: GROUP_ID });
    expect(JSON.parse(listed.content[0].text)).toMatchObject({ memberCount: 1, group: { groupType: 'Distribution List' } });

    const added = await handler.handleToolCall('cipp_add_group_member', {
      tenantFilter: TENANT,
      groupId: GROUP_ID,
      members: ['amy@contoso.com'],
    });
    expect(JSON.parse(added.content[0].text)).toMatchObject({ status: 'completed', action: 'add' });
    expect(bodyOf(fetchMock, 'ExecGroupMembers').action).toBe('addMember');

    fetchMock.mockClear();
    await handler.handleToolCall('cipp_remove_group_member', {
      tenantFilter: TENANT,
      groupId: GROUP_ID,
      members: ['amy@contoso.com'],
    });
    expect(bodyOf(fetchMock, 'ExecGroupMembers').action).toBe('removeMember');
  });
});
