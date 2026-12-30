import { CippService } from '../src/services/cipp.service.js';
import { CippToolHandler } from '../src/handlers/tool.handler.js';
import { TOOL_CATEGORIES, TOOL_DEFINITIONS } from '../src/mcp/tool.definitions.js';
import { Logger } from '../src/utils/logger.js';
import { jsonResponse, queryOf } from './helpers.js';

const logger = new Logger('error');

// Invoke-ListNewUserDefaults reads `TenantFilter` and returns that tenant's
// templates plus the ones saved for all tenants.
describe('CippService listUserTemplates', () => {
  let svc: CippService;

  beforeEach(() => {
    svc = new CippService({ cipp: { baseUrl: 'https://cipp.example', apiKey: 'test-key' } }, logger);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockCipp(payload: unknown) {
    const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>(async () => jsonResponse(payload));
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  it('requests templates for the tenant', async () => {
    const template = { templateName: 'Standard user', tenantFilter: 'contoso.com', usageLocation: 'US' };
    const fetchMock = mockCipp([template]);
    expect(await svc.listUserTemplates('contoso.com')).toEqual([template]);
    expect(queryOf(fetchMock, '/api/ListNewUserDefaults').get('TenantFilter')).toBe('contoso.com');
  });

  it.each([[null], [[null]], [[]]])('returns [] when CIPP has none (%j)', async (payload) => {
    mockCipp(payload);
    expect(await svc.listUserTemplates('contoso.com')).toEqual([]);
  });

  it('is exposed as a read-only tool', async () => {
    mockCipp([{ templateName: 'Standard user' }]);
    const tool = TOOL_DEFINITIONS.find((t) => t.name === 'cipp_list_user_templates');
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(TOOL_CATEGORIES.users).toContain('cipp_list_user_templates');
    const result = await new CippToolHandler(svc, logger).handleToolCall('cipp_list_user_templates', {
      tenantFilter: 'contoso.com',
    });
    expect(result.content[0]!.text).toContain('Standard user');
  });
});
