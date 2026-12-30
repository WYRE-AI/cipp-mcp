import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { CippService } from '../src/services/cipp.service.js';
import { CippToolHandler, toolErrorLogMetadata } from '../src/handlers/tool.handler.js';
import { Logger } from '../src/utils/logger.js';
import { bodyOf, calledEndpoint, errorResponse, queryOf, withNoLookupDelay } from './helpers.js';

const logger = new Logger('error');

function jsonResponse(payload: unknown): Response {
  const text = JSON.stringify(payload);
  return {
    ok: true,
    status: 200,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

/**
 * CIPP's Invoke-AddUser rebuilds the UPN from `username` + `Domain`
 * (New-CippUser.ps1) and ignores `userPrincipalName`. Forwarding a full UPN
 * produced `@` or `user@domain@domain` upstream, surfacing as a misleading
 * "The domain portion of the userPrincipalName property is invalid" 500.
 */
describe('CippService createUser', () => {
  let svc: CippService;

  beforeEach(() => {
    svc = new CippService({ cipp: { baseUrl: 'https://cipp.example', apiKey: 'test-key' } }, logger);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('splits userPrincipalName into username + Domain and drops the UPN field', async () => {
    const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>((url) => {
      if (url.includes('/api/AddUser')) {
        return Promise.resolve(jsonResponse({ Results: ['Success. The user has been created.'] }));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await svc.createUser('contoso.com', {
      displayName: 'Alice Smith',
      userPrincipalName: 'alice@contoso.com',
      password: 'P@ssw0rd!',
    });

    const [, init] = fetchMock.mock.calls.find(([u]) => u.includes('/api/AddUser'))!;
    const body = JSON.parse(init.body as string);
    expect(body.username).toBe('alice');
    expect(body.Domain).toBe('contoso.com');
    expect(body.userPrincipalName).toBeUndefined();
    expect(body.displayName).toBe('Alice Smith');
    expect(body.tenantFilter).toBe('contoso.com');
  });

  it('splits on the LAST @ so local parts containing @ do not corrupt the domain', async () => {
    const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>(() =>
      Promise.resolve(jsonResponse({ Results: ['ok'] }))
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    await svc.createUser('contoso.com', {
      displayName: 'Odd Name',
      userPrincipalName: 'weird@name@contoso.com',
      password: 'P@ssw0rd!',
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.username).toBe('weird@name');
    expect(body.Domain).toBe('contoso.com');
  });

  it('rejects a bare username with no domain rather than sending "user@" upstream', async () => {
    const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>(() =>
      Promise.resolve(jsonResponse({ Results: ['ok'] }))
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      svc.createUser('contoso.com', {
        displayName: 'Alice Smith',
        userPrincipalName: 'alice',
        password: 'P@ssw0rd!',
      })
    ).rejects.toBeInstanceOf(McpError);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a UPN with an empty domain half', async () => {
    const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>(() =>
      Promise.resolve(jsonResponse({ Results: ['ok'] }))
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      svc.createUser('contoso.com', {
        displayName: 'Alice Smith',
        userPrincipalName: 'alice@',
        password: 'P@ssw0rd!',
      })
    ).rejects.toBeInstanceOf(McpError);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// Every field name below is read by Invoke-AddUser, New-CIPPUser or
// New-CIPPUserTask (CyberDrain/CIPP, dev). A misspelt one is ignored upstream
// and the account is created without it.
describe('CippService createUser onboarding options', () => {
  const MANAGER_ID = '11111111-1111-1111-1111-111111111111';
  const TEMPLATE_ID = '22222222-2222-2222-2222-222222222222';
  const GROUP_ID = '33333333-3333-3333-3333-333333333333';
  const SKU_ID = '44444444-4444-4444-4444-444444444444';
  const SITE_GROUP_ID = '55555555-5555-5555-5555-555555555555';
  const SITE_URL = 'https://contoso.sharepoint.com/sites/Sales';
  const TENANT = 'contoso.com';
  const BASE = { displayName: 'Alice Smith', userPrincipalName: 'alice@contoso.com' };
  const PASSWORD = 'Sup3r-Secret!';

  // What Invoke-AddUser answers for a run-now create.
  const CREATED = [
    'Created New User.',
    { resultText: 'Username: alice@contoso.com', copyField: 'alice@contoso.com', state: 'success' },
    { resultText: 'Password: Generated1!', copyField: 'Generated1!', state: 'success' },
  ];

  let svc: CippService;

  beforeEach(() => {
    svc = withNoLookupDelay(
      new CippService({ cipp: { baseUrl: 'https://cipp.example', apiKey: 'test-key' } }, logger)
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockCipp(
    addUser: () => Response | Promise<Response> = () => jsonResponse({ Results: CREATED }),
    extraSites: unknown[] = [],
    graph: (endpoint: string) => Response = (endpoint) => jsonResponse({
      Results: endpoint.startsWith('groups/') ? [{ id: endpoint.slice('groups/'.length), isAssignableToRole: false }] : [],
      Metadata: {},
    })
  ) {
    const users = [
      { id: MANAGER_ID, userPrincipalName: 'boss@contoso.com' },
      { id: TEMPLATE_ID, userPrincipalName: 'peer@contoso.com' },
    ];
    const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>(async (url) => {
      if (url.includes('/api/ListGraphRequest')) return graph(new URL(url).searchParams.get('Endpoint')!);
      if (url.includes('/api/ListUsers')) {
        const filter = new URL(url).searchParams.get('graphFilter') ?? '';
        return jsonResponse(users.filter((u) => filter.includes(u.userPrincipalName)));
      }
      if (url.includes('/api/ListSites')) {
        return jsonResponse([
          {
            webUrl: SITE_URL,
            rootWebTemplate: 'Group',
            ownerPrincipalName: 'sales@contoso.com',
            groupId: SITE_GROUP_ID,
          },
          {
            webUrl: 'https://contoso.sharepoint.com/sites/News',
            rootWebTemplate: 'Communication Site',
            ownerPrincipalName: 'admin@contoso.com',
          },
          ...extraSites,
        ]);
      }
      if (url.includes('/api/AddUser')) return addUser();
      throw new Error(`unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  it('sends the original body when no options are given', async () => {
    const fetchMock = mockCipp();
    await svc.createUser(TENANT, { ...BASE, password: PASSWORD });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodyOf(fetchMock, '/api/AddUser')).toEqual({
      tenantFilter: TENANT,
      username: 'alice',
      Domain: 'contoso.com',
      displayName: 'Alice Smith',
      password: PASSWORD,
    });
  });

  const peer = 'peer@contoso.com';
  const copiedId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const safe = { id: GROUP_ID, isAssignableToRole: false, CippStatus: 'Good' };
  const privileged = { id: GROUP_ID, displayName: 'Admins', isAssignableToRole: true };

  it.each([undefined, '2099-01-01T09:00:00Z'])('reports all privileged groups before AddUser (scheduledTime %s)', async (scheduledTime) => {
    const fetchMock = mockCipp(undefined, [], (endpoint) => jsonResponse({
      Results: endpoint.startsWith('groups/') ? [privileged] : [
        safe, { ...privileged, id: copiedId, displayName: 'Operators' },
      ],
      Metadata: {},
    }));
    const call = svc.createUser(TENANT, BASE, { groupIds: [GROUP_ID], copyGroupsFrom: peer, scheduledTime });
    await expect(call).rejects.toThrow(new RegExp(`Role-assignable.*Admins.*${GROUP_ID}.*Operators.*${copiedId}.*allowRoleAssignableGroups`));
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
    const queries = fetchMock.mock.calls.filter(([url]) => url.includes('/api/ListGraphRequest'))
      .map(([url]) => Object.fromEntries(new URL(url).searchParams));
    const params = { tenantFilter: TENANT, $select: 'id,displayName,isAssignableToRole' };
    expect(queries).toEqual([
      { ...params, Endpoint: `groups/${GROUP_ID}` },
      { ...params, Endpoint: `users/${TEMPLATE_ID}/memberOf/microsoft.graph.group` },
    ]);
  });

  it('refuses direct role-assignable groups without a copy source', async () => {
    const fetchMock = mockCipp(undefined, [], () => jsonResponse({ Results: [privileged], Metadata: {} }));
    await expect(svc.createUser(TENANT, BASE, { groupIds: [GROUP_ID] })).rejects.toThrow(/Admins/);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  it('refuses a different user returned for the requested copy source id', async () => {
    const fetchMock = mockCipp();
    fetchMock.mockResolvedValueOnce(jsonResponse([{ id: MANAGER_ID, userPrincipalName: peer }]));
    const call = svc.createUser(TENANT, BASE, { copyGroupsFrom: TEMPLATE_ID });
    await expect(call).rejects.toThrow(/Nothing was created or scheduled.*copyGroupsFrom/);
    await expect(call).rejects.not.toThrow(new RegExp(`${TEMPLATE_ID}|${MANAGER_ID}`));
    expect(calledEndpoint(fetchMock, '/api/ListGraphRequest')).toBe(false);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  it.each([false, null])('checks a copied group even with allowRoleAssignableGroups=%s', async (value) => {
    const fetchMock = mockCipp(undefined, [], () => jsonResponse({ Results: [privileged], Metadata: {} }));
    await expect(svc.createUser(TENANT, BASE, {
      copyGroupsFrom: peer, allowRoleAssignableGroups: value as boolean,
    })).rejects.toThrow(/Admins/);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  it('accepts explicit null on a matching group and an empty PowerShell membership collection', async () => {
    const fetchMock = mockCipp(undefined, [], (endpoint) => jsonResponse({
      Results: endpoint.startsWith('groups/') ? [{ id: copiedId.toUpperCase(), isAssignableToRole: null }] : [null],
      Metadata: {},
    }));
    await svc.createUser(TENANT, BASE, { groupIds: [copiedId], copyGroupsFrom: peer });
    expect(bodyOf(fetchMock, '/api/AddUser')).toMatchObject({
      AddToGroups: [{ value: copiedId }], copyFrom: { value: TEMPLATE_ID },
    });
  });

  it.each([
    { Results: [] }, { Results: [null] }, { Results: [safe, safe] },
    { Results: [{ id: GROUP_ID }] }, { Results: [{ ...safe, isAssignableToRole: 'false' }] },
    { Results: [{ ...safe, id: copiedId }] }, { Results: [{ ...safe, CippStatus: 'Error', isAssignableToRole: null }] },
    { Results: [safe], Metadata: null },
  ])('fails closed for an unverifiable direct group %j', async (response) => {
    const fetchMock = mockCipp(undefined, [], () => jsonResponse({ Metadata: {}, ...response }));
    await expect(svc.createUser(TENANT, BASE, { groupIds: [GROUP_ID] })).rejects.toThrow(GROUP_ID);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  it.each([
    errorResponse(403, 'Forbidden'), jsonResponse({}), jsonResponse({ Results: null, Metadata: {} }),
    jsonResponse({ Results: [], Metadata: { Queued: true } }),
    jsonResponse({ Results: [safe], Metadata: { nextLink: 'more' } }),
    jsonResponse({ Results: [safe, null], Metadata: {} }),
    jsonResponse({ Results: [{ isAssignableToRole: null }], Metadata: {} }),
    jsonResponse({ Results: [{ id: GROUP_ID }], Metadata: {} }),
  ])('redacts the source when memberships cannot be verified (case %#)', async (response) => {
    const fetchMock = mockCipp(undefined, [], () => response);
    const call = svc.createUser(TENANT, BASE, { copyGroupsFrom: peer });
    await expect(call).rejects.toThrow(/the user given in copyGroupsFrom/);
    await expect(call).rejects.not.toThrow(new RegExp(`${peer}|${TEMPLATE_ID}`));
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  const audit = 'cipp_create_user allowRoleAssignableGroups enabled';

  it('audits only direct and copied IDs before AddUser and keeps the opt-in local', async () => {
    const info = jest.spyOn(logger, 'info');
    const debug = jest.spyOn(logger, 'debug');
    const fetchMock = mockCipp(undefined, [], () => jsonResponse({
      Results: [{ ...privileged, id: copiedId }], Metadata: {},
    }));
    const result = await new CippToolHandler(svc, logger).handleToolCall('cipp_create_user', {
      tenantFilter: TENANT, ...BASE, groupIds: [GROUP_ID], copyGroupsFrom: peer, allowRoleAssignableGroups: true,
    });
    expect(result.isError).toBeFalsy();
    expect(info.mock.calls).toEqual([[audit, { groupIds: [GROUP_ID, copiedId] }]]);
    expect(info.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[2]);
    expect(queryOf(fetchMock, '/api/ListGraphRequest').get('Endpoint')).toBe(
      `users/${TEMPLATE_ID}/memberOf/microsoft.graph.group`
    );
    expect(queryOf(fetchMock, '/api/ListGraphRequest').get('$select')).toBe('id,displayName,isAssignableToRole');
    for (const value of [TENANT, BASE.displayName, TEMPLATE_ID, 'Admins', 'Generated1!']) {
      expect(JSON.stringify(debug.mock.calls)).not.toContain(value);
    }
    const body = bodyOf(fetchMock, '/api/AddUser');
    expect(body).toMatchObject({ AddToGroups: [{ value: GROUP_ID }], copyFrom: { value: TEMPLATE_ID } });
    expect(body).not.toHaveProperty('allowRoleAssignableGroups');
  });

  it.each([{ groupIds: [] }, { groupIds: [GROUP_ID] }])('audits opt-in without a copy source (%j)', async ({ groupIds }) => {
    const info = jest.spyOn(logger, 'info');
    const fetchMock = mockCipp();
    await svc.createUser(TENANT, BASE, { allowRoleAssignableGroups: true, groupIds });
    expect(info.mock.calls).toEqual([[audit, { groupIds }]]);
    expect(calledEndpoint(fetchMock, '/api/ListGraphRequest')).toBe(false);
  });

  it('does not audit absent, false or invalidated opt-ins', async () => {
    const info = jest.spyOn(logger, 'info');
    mockCipp();
    for (const allowRoleAssignableGroups of [undefined, false]) {
      await svc.createUser(TENANT, BASE, { groupIds: [GROUP_ID], allowRoleAssignableGroups });
    }
    await expect(svc.createUser(TENANT, BASE, {
      allowRoleAssignableGroups: true, sharePointSites: [SITE_URL + 'Missing'],
    })).rejects.toThrow();
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    { response: errorResponse(403, peer + TEMPLATE_ID), known: [GROUP_ID] },
    { response: jsonResponse({ Results: [{ id: copiedId }], Metadata: { nextLink: peer } }), known: [GROUP_ID, copiedId] },
    { response: jsonResponse({ Results: [{ id: copiedId }, { id: peer }], Metadata: {} }), known: [GROUP_ID, copiedId] },
  ])('audits known IDs and continues after incomplete membership lookup %#', async ({ response, known }) => {
    const info = jest.spyOn(logger, 'info');
    const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const debug = jest.spyOn(logger, 'debug');
    mockCipp(undefined, [], () => response);
    const result = await svc.createUser(TENANT, BASE, {
      allowRoleAssignableGroups: true, groupIds: [GROUP_ID], copyGroupsFrom: peer,
    });
    expect(result.status).toBe('created');
    expect(info.mock.calls).toEqual([[audit, { groupIds: known, copiedGroupsIncomplete: true }]]);
    const logs = JSON.stringify([debug.mock.calls, error.mock.calls]);
    expect(logs).not.toContain(TEMPLATE_ID);
    expect(logs).not.toContain(TENANT);
  });

  it.each([jsonResponse([]), errorResponse(403, peer + TEMPLATE_ID), jsonResponse([{ id: 'invalid', userPrincipalName: peer }])])(
    'redacts copy source resolution failures (case %#)', async (response) => {
      const fetchMock = mockCipp();
      fetchMock.mockResolvedValue(response);
      const call = svc.createUser(TENANT, BASE, { copyGroupsFrom: peer });
      await expect(call).rejects.toThrow(/Nothing was created or scheduled.*copyGroupsFrom/);
      await expect(call).rejects.not.toThrow(new RegExp(`${peer}|${TEMPLATE_ID}|invalid`));
      expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
    }
  );

  it('keeps only HTTP statuses from failed group lookups', async () => {
    const fetchMock = mockCipp(undefined, [], endpoint =>
      errorResponse(endpoint.startsWith('groups/') ? 403 : 502, 'private ' + peer + TEMPLATE_ID));
    const call = svc.createUser(TENANT, BASE, { groupIds: [GROUP_ID], copyGroupsFrom: peer });
    await expect(call).rejects.toThrow(`${GROUP_ID} (HTTP 403)`);
    await expect(call).rejects.toThrow('the user given in copyGroupsFrom (HTTP 502)');
    await expect(call).rejects.not.toThrow(new RegExp(`private|https:|${peer}|${TEMPLATE_ID}`));
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  const otherSite = SITE_URL + 'Other';
  it.each([
    { role: 'Owners' as const, scheduledTime: '2099-01-01T09:00:00Z' },
    { role: 'Members' as const, scheduledTime: undefined },
    { role: undefined, scheduledTime: undefined },
  ])('refuses privileged SharePoint groups for $role', async ({ role, scheduledTime }) => {
    const fetchMock = mockCipp(undefined, [
      { webUrl: otherSite, rootWebTemplate: 'gRoUp', groupId: SITE_GROUP_ID },
    ], () => jsonResponse({ Results: [{ ...privileged, id: SITE_GROUP_ID }], Metadata: {} }));
    const call = svc.createUser(TENANT, BASE, { sharePointSites: [otherSite], sharePointSiteRole: role, scheduledTime });
    await expect(call).rejects.toThrow(/Role-assignable.*Admins/);
    expect(queryOf(fetchMock, '/api/ListGraphRequest').get('Endpoint')).toBe(`groups/${SITE_GROUP_ID}`);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  it('checks a safe site without adding it to AddToGroups', async () => {
    const fetchMock = mockCipp();
    await svc.createUser(TENANT, BASE, { sharePointSites: [SITE_URL] });
    expect(queryOf(fetchMock, '/api/ListGraphRequest').get('Endpoint')).toBe(`groups/${SITE_GROUP_ID}`);
    const body = bodyOf(fetchMock, '/api/AddUser');
    expect(body).not.toHaveProperty('AddToGroups');
    expect(body.sharePointSites).toEqual([
      { value: SITE_URL, addedFields: { rootWebTemplate: 'Group', ownerPrincipalName: SITE_GROUP_ID } },
    ]);
  });

  it.each([
    { sharePointSites: [SITE_URL], sharePointSiteRole: 'Visitors' as const },
    { sharePointSites: ['https://contoso.sharepoint.com/sites/News'], sharePointSiteRole: 'Owners' as const },
  ])('skips Graph for native site grants %j', async (options) => {
    const fetchMock = mockCipp();
    await svc.createUser(TENANT, BASE, options);
    expect(calledEndpoint(fetchMock, '/api/ListGraphRequest')).toBe(false);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(true);
  });

  it.each([
    { rootWebTemplate: 'Group', ownerPrincipalName: peer, groupId: '00000000-0000-0000-0000-000000000000' },
    { rootWebTemplate: 'Group' }, { rootWebTemplate: 'Unknown' }, {},
  ])('refuses unresolved site groups %j without looking up owner mail', async (site) => {
    const fetchMock = mockCipp(undefined, [{ webUrl: otherSite, ...site }]);
    const call = svc.createUser(TENANT, BASE, { sharePointSites: [otherSite] });
    await expect(call).rejects.toThrow(/Nothing was created or scheduled.*SharePoint.*allowRoleAssignableGroups/);
    await expect(call).rejects.not.toThrow(peer);
    expect(calledEndpoint(fetchMock, '/api/ListGraphRequest')).toBe(false);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  it('refuses ambiguous site matches before choosing a group', async () => {
    const fetchMock = mockCipp(undefined, [{ webUrl: SITE_URL + '/', rootWebTemplate: 'Group', groupId: GROUP_ID }]);
    await expect(svc.createUser(TENANT, BASE, { sharePointSites: [SITE_URL] })).rejects.toThrow(/unique SharePoint site/);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  it('retains only the HTTP status when the site lookup fails', async () => {
    const fetchMock = mockCipp();
    fetchMock.mockResolvedValueOnce(errorResponse(403, SITE_URL + peer));
    const call = svc.createUser(TENANT, BASE, { sharePointSites: [SITE_URL] });
    await expect(call).rejects.toThrow(/Nothing was created or scheduled.*HTTP 403/);
    await expect(call).rejects.not.toThrow(/https:|@/);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  it('refuses a failed site group check before scheduling', async () => {
    const fetchMock = mockCipp(undefined, [], () => errorResponse(403, peer));
    const call = svc.createUser(TENANT, BASE, { sharePointSites: [SITE_URL], scheduledTime: '2099-01-01T09:00:00Z' });
    await expect(call).rejects.toThrow(`${SITE_GROUP_ID} (HTTP 403)`);
    await expect(call).rejects.not.toThrow(peer);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  it('audits only known group IDs when opting into SharePoint fallbacks', async () => {
    const info = jest.spyOn(logger, 'info');
    const fetchMock = mockCipp(undefined, [{ webUrl: otherSite, rootWebTemplate: 'Group', ownerPrincipalName: peer }]);
    await svc.createUser(TENANT, BASE, {
      sharePointSites: [SITE_URL, otherSite], groupIds: [GROUP_ID], allowRoleAssignableGroups: true,
    });
    expect(info.mock.calls).toEqual([[audit, { groupIds: [GROUP_ID, SITE_GROUP_ID] }]]);
    expect(calledEndpoint(fetchMock, '/api/ListGraphRequest')).toBe(false);
    expect(bodyOf(fetchMock, '/api/AddUser').sharePointSites).toContainEqual({
      value: otherSite, addedFields: { rootWebTemplate: 'Group', ownerPrincipalName: peer },
    });
  });

  it.each(['addToGroups', 'CopyFrom', 'SharePointSites', 'sharePointSiteRole', 'TenantFilter'])(
    'refuses raw %s in userData', async (key) => {
      const fetchMock = mockCipp();
      await expect(svc.createUser(TENANT, { ...BASE, [key]: [{ value: GROUP_ID }] })).rejects.toThrow(/raw CIPP/);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('does not forward raw CIPP assignments from MCP arguments', async () => {
    const fetchMock = mockCipp();
    await new CippToolHandler(svc, logger).handleToolCall('cipp_create_user', {
      tenantFilter: TENANT, ...BASE, AddToGroups: [{ value: GROUP_ID }], copyFrom: { value: TEMPLATE_ID }, SharePointSites: [],
    });
    const body = bodyOf(fetchMock, '/api/AddUser');
    expect(Object.keys(body).join(' ')).not.toMatch(/AddToGroups|copyFrom|sharePointSites/i);
  });

  it('maps every onboarding option to the field CIPP reads', async () => {
    const fetchMock = mockCipp();
    await svc.createUser(TENANT, { ...BASE, password: PASSWORD }, {
      licenses: [SKU_ID],
      usageLocation: 'US',
      mustChangePassword: false,
      managerId: 'boss@contoso.com',
      copyGroupsFrom: 'peer@contoso.com',
      groupIds: [GROUP_ID],
      aliases: ['a.smith@contoso.com', 'asmith@contoso.com'],
      sharedMailboxes: ['info@contoso.com'],
      sharedCalendars: ['rooms@contoso.com'],
      sharePointSites: [`${SITE_URL.toLowerCase()}/`, 'https://contoso.sharepoint.com/sites/News'],
      sharePointSiteRole: 'Visitors',
      mobilePhone: '+1 555 0100',
    });

    const body = bodyOf(fetchMock, '/api/AddUser');
    expect(body.licenses).toEqual({ value: [SKU_ID] });
    expect(body.usageLocation).toBe('US');
    expect(body.MustChangePass).toBe(false);
    expect(body.setManager).toEqual({ value: MANAGER_ID });
    expect(body.copyFrom).toEqual({ value: TEMPLATE_ID });
    expect(body.AddToGroups).toEqual([{ value: GROUP_ID }]);
    expect(body.AddedAliases).toBe('a.smith@contoso.com asmith@contoso.com');
    expect(body.sharedMailboxes).toEqual([{ value: 'info@contoso.com' }]);
    expect(body.sharedCalendars).toEqual([{ value: 'rooms@contoso.com' }]);
    expect(body.sharePointSites).toEqual([
      { value: SITE_URL, addedFields: { rootWebTemplate: 'Group', ownerPrincipalName: SITE_GROUP_ID } },
      {
        value: 'https://contoso.sharepoint.com/sites/News',
        addedFields: { rootWebTemplate: 'Communication Site', ownerPrincipalName: 'admin@contoso.com' },
      },
    ]);
    expect(body.sharePointSiteRole).toEqual({ value: 'Visitors' });
    expect(body.mobilePhone).toBe('+1 555 0100');
    expect(body.Scheduled).toBeUndefined();
    expect(queryOf(fetchMock, '/api/ListSites').get('Type')).toBe('SharePointSiteUsage');
  });

  it('treats a null mustChangePassword as not given', async () => {
    const fetchMock = mockCipp();
    await svc.createUser(TENANT, BASE, { mustChangePassword: null as unknown as undefined });
    expect(bodyOf(fetchMock, '/api/AddUser').MustChangePass).toBe(true);
  });

  // ListSites' ownerPrincipalName is a hash when the tenant conceals names in
  // reports, and sending one stops CIPP looking the group up from the URL.
  it('leaves out a site owner that is not an address', async () => {
    const site = 'https://contoso.sharepoint.com/sites/Hidden';
    const fetchMock = mockCipp(undefined, [
      { webUrl: site, rootWebTemplate: 'Group', ownerPrincipalName: '0A1B2C3D4E5F60718293A4B5C6D7E8F9' },
    ]);
    await svc.createUser(TENANT, BASE, { sharePointSites: [site], allowRoleAssignableGroups: true });
    expect(bodyOf(fetchMock, '/api/AddUser').sharePointSites).toEqual([
      { value: site, addedFields: { rootWebTemplate: 'Group' } },
    ]);
  });

  it('omits password and forces a change when none is supplied', async () => {
    const fetchMock = mockCipp();
    await svc.createUser(TENANT, BASE);
    const body = bodyOf(fetchMock, '/api/AddUser');
    expect(body.password).toBeUndefined();
    expect(body.MustChangePass).toBe(true);
  });

  it('schedules with an epoch date and the PrimDomain CIPP names the task from', async () => {
    const fetchMock = mockCipp(() => jsonResponse({ Results: ['Successfully created scheduled task to create user Alice Smith'] }));
    await svc.createUser(TENANT, BASE, { scheduledTime: '2099-01-01T09:00:00Z' });
    const body = bodyOf(fetchMock, '/api/AddUser');
    expect(body.Scheduled).toEqual({ Enabled: true, date: 4070941200 });
    expect(body.PrimDomain).toEqual({ value: 'contoso.com' });
  });

  it.each<[string, string, Record<string, unknown>, Record<string, unknown>, RegExp]>([
    ['licenses without usageLocation', TENANT, {}, { licenses: [SKU_ID] }, /usageLocation/],
    ['a license name instead of a SKU id', TENANT, {}, { licenses: ['Business Premium'], usageLocation: 'US' }, /licenses/],
    ['a group name instead of an id', TENANT, {}, { groupIds: ['Sales'] }, /groupIds/],
    ['a list passed as a string', TENANT, {}, { aliases: 'a@contoso.com' }, /aliases/],
    ['an alias containing whitespace', TENANT, {}, { aliases: ['a@contoso.com b@contoso.com'] }, /aliases/],
    ['allTenants', 'AllTenants', {}, {}, /allTenants/],
    ['an unknown SharePoint site', TENANT, {}, { sharePointSites: ['https://contoso.sharepoint.com/sites/Nope'] }, /unique SharePoint site/],
    ['a site role without sites', TENANT, {}, { sharePointSiteRole: 'Owners' }, /sharePointSites/],
    ['an unknown site role', TENANT, {}, { sharePointSites: [SITE_URL], sharePointSiteRole: 'Admins' }, /Owners/],
    ['an unresolvable manager', TENANT, {}, { managerId: 'ghost@contoso.com' }, /ghost@contoso.com/],
    ['a past scheduledTime', TENANT, {}, { scheduledTime: '2020-01-01T00:00:00Z' }, /past/],
    ['a scheduledTime without a timezone', TENANT, {}, { scheduledTime: '2099-01-01T09:00:00' }, /timezone/],
    ['a scheduledTime in milliseconds', TENANT, {}, { scheduledTime: '4070941200000' }, /seconds/],
    ['a date that does not exist', TENANT, {}, { scheduledTime: '2099-02-31T09:00:00Z' }, /does not exist/],
    ['a string opt-in', TENANT, {}, { allowRoleAssignableGroups: 'true' }, /allowRoleAssignableGroups/],
    ['a numeric opt-in', TENANT, {}, { allowRoleAssignableGroups: 1 }, /allowRoleAssignableGroups/],
    ['a non-boolean mustChangePassword', TENANT, {}, { mustChangePassword: 'true' }, /mustChangePassword/],
    ['a password on a scheduled create', TENANT, { password: PASSWORD }, { scheduledTime: '2099-01-01T09:00:00Z' }, /password/],
  ])('refuses %s before creating anything', async (_name, tenant, userData, options, message) => {
    const fetchMock = mockCipp();
    const call = svc.createUser(tenant, { ...BASE, ...userData }, options);
    await expect(call).rejects.toBeInstanceOf(McpError);
    await expect(call).rejects.toThrow(message);
    await expect(call).rejects.not.toThrow(PASSWORD);
    expect(calledEndpoint(fetchMock, '/api/AddUser')).toBe(false);
  });

  it('reports created, keeping the password CIPP returned', async () => {
    mockCipp();
    const result = await svc.createUser(TENANT, BASE);
    expect(result.status).toBe('created');
    expect(result.failures).toEqual([]);
    expect(result.Results).toEqual(CREATED);
    expect(result.message).not.toContain('Generated1!');
  });

  it('reports partial when the license step fails', async () => {
    mockCipp(() => jsonResponse({ Results: ['Created New User.', 'Failed to assign the license. No seats'] }));
    const result = await svc.createUser(TENANT, BASE);
    expect(result.status).toBe('partial');
    expect(result.failures).toEqual(['Failed to assign the license. No seats']);
    expect(result.message).toMatch(/exists/);
  });

  it('counts a refused shared mailbox as a failure, not a success', async () => {
    const line = 'Skipped mailbox access to bob@contoso.com: it is not a shared mailbox in this tenant.';
    mockCipp(() => jsonResponse({ Results: [...CREATED, line] }));
    const result = await svc.createUser(TENANT, BASE);
    expect(result.status).toBe('partial');
    expect(result.failures).toEqual([line]);
  });

  it('is not misled by success lines whose names contain failure words', async () => {
    mockCipp(() =>
      jsonResponse({
        Results: [
          'Created New User.',
          { resultText: 'Username: terror@contoso.com', copyField: 'terror@contoso.com', state: 'success' },
          { resultText: 'Password: fail-Error1', copyField: 'fail-Error1', state: 'success' },
          'Added user to group: Error Reports',
          ['', '', 'Added Aliases: terror@contoso.com'],
        ],
      })
    );
    const result = await svc.createUser(TENANT, BASE);
    expect(result.status).toBe('created');
    expect(result.failures).toEqual([]);
  });

  it('surfaces skipped groups', async () => {
    const line = 'Skipped Error Watch: its membership is set by a dynamic rule, so members cannot be added directly.';
    mockCipp(() =>
      jsonResponse({ Results: [...CREATED, line], CopyFrom: { Success: [], Error: [], Skipped: [line] } })
    );
    const result = await svc.createUser(TENANT, BASE);
    expect(result.skipped).toEqual([line]);
    expect(result.failures).toEqual([]);
    expect(result.status).toBe('created');
  });

  it('marks a scheduled create as unconfirmed', async () => {
    mockCipp(() => jsonResponse({ Results: ['Successfully created scheduled task to create user Alice Smith'] }));
    const result = await svc.createUser(TENANT, BASE, { scheduledTime: '2099-01-01T09:00:00Z' });
    expect(result.status).toBe('scheduled_unconfirmed');
    expect(result.message).toContain('cipp_list_scheduled_items');
    expect(result.message).toContain('cipp_reset_password');
    // A rejected duplicate leaves the older task, with the same name, in the
    // list. Only the time and options tell the two apart.
    expect(result.message).toContain('2099-01-01T09:00:00.000Z');
    expect(result.message).toMatch(/ScheduledTime/);
    expect(result.message).toMatch(/older task/);
  });

  it('does not claim success for a 200 that never says the user was created', async () => {
    mockCipp(() => jsonResponse({ Results: ['Failed to create user. Error: domain not verified'] }));
    expect((await svc.createUser(TENANT, BASE)).status).toBe('failed');
    mockCipp(() => jsonResponse({}));
    expect((await svc.createUser(TENANT, BASE)).status).toBe('unconfirmed');
  });

  it('warns that the account may exist when a later step crashes CIPP', async () => {
    mockCipp(() => errorResponse(500, '{"Results":["Cannot index into a null array."]}'));
    await expect(svc.createUser(TENANT, BASE)).rejects.toThrow(/may already exist/);
  });

  it('warns that the account may exist when the connection drops', async () => {
    mockCipp(() => Promise.reject(new Error('socket hang up')));
    await expect(svc.createUser(TENANT, BASE)).rejects.toThrow(/may already exist/);
  });

  it('warns, without quoting the body, when the response cannot be parsed', async () => {
    mockCipp(() => ({ ok: true, status: 200, text: async () => `{"Password": ${PASSWORD}}` }) as unknown as Response);
    const call = svc.createUser(TENANT, BASE);
    await expect(call).rejects.toThrow(/may already exist/);
    await expect(call).rejects.not.toThrow('Sup3r');
  });

  it('gives no such warning when CIPP says creation itself failed', async () => {
    mockCipp(() => errorResponse(500, '{"Results":["Failed to create user. Error:UPN in use"]}'));
    await expect(svc.createUser(TENANT, BASE)).rejects.toThrow(/UPN in use/);
    await expect(svc.createUser(TENANT, BASE)).rejects.not.toThrow(/may already exist/);
  });

  it('passes the options through the tool and keeps the password out of the log', async () => {
    const fetchMock = mockCipp();
    const debug = jest.spyOn(logger, 'debug');
    const handler = new CippToolHandler(svc, logger);
    const result = await handler.handleToolCall('cipp_create_user', {
      tenantFilter: TENANT,
      ...BASE,
      password: PASSWORD,
      managerId: 'boss@contoso.com',
      mobilePhone: '+1 555 0100',
    });
    expect(result.isError).toBeFalsy();
    const body = bodyOf(fetchMock, '/api/AddUser');
    expect(body.setManager).toEqual({ value: MANAGER_ID });
    expect(body.mobilePhone).toBe('+1 555 0100');
    expect(body.password).toBe(PASSWORD);
    expect(debug.mock.calls).toEqual([
      ['Dispatching tool call: cipp_create_user', {
        argKeys: ['tenantFilter', 'displayName', 'userPrincipalName', 'password', 'managerId', 'mobilePhone'],
      }],
      ['CIPP API request', { method: 'GET', url: 'https://cipp.example/api/ListUsers' }],
      ['CIPP API request', { method: 'POST', url: 'https://cipp.example/api/AddUser' }],
    ]);
  });

  it('keeps AddUser error details available to callers and out of service and transport logs', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
    mockCipp(() => errorResponse(400, JSON.stringify(CREATED)));
    const call = new CippToolHandler(svc, logger).handleToolCall('cipp_create_user', { tenantFilter: TENANT, ...BASE });
    await expect(call).rejects.toThrow('Generated1!');
    const thrown = await call.catch(err => err);
    expect(toolErrorLogMetadata('cipp_create_user', thrown)).toEqual({ code: thrown.code });
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/Generated1|alice|contoso/);
  });

  it('keeps unexpected error text out of handler logs', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(svc, 'createUser').mockRejectedValue(new Error('Generated1!'));
    const call = new CippToolHandler(svc, logger).handleToolCall('cipp_create_user', { tenantFilter: TENANT, ...BASE });
    await expect(call).rejects.toThrow('Generated1!');
    expect(error.mock.calls).toEqual([['Tool call failed: cipp_create_user', undefined]]);
  });

  it('omits an absent password from the tool call', async () => {
    const fetchMock = mockCipp();
    await new CippToolHandler(svc, logger).handleToolCall('cipp_create_user', { tenantFilter: TENANT, ...BASE });
    expect(bodyOf(fetchMock, '/api/AddUser').MustChangePass).toBe(true);
  });
});
