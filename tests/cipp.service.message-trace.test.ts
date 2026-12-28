import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { CippToolHandler } from '../src/handlers/tool.handler.js';
import { CippService } from '../src/services/cipp.service.js';
import { Logger } from '../src/utils/logger.js';
import { bodyOf, errorResponse, jsonResponse } from './helpers.js';

const tenant = 'tenant.example';
const recipient = 'inbox@tenant.example';
const messageTraceId = '00000000-0000-4000-8000-000000000001';
const logger = new Logger('error');
const service = new CippService({ cipp: { baseUrl: 'https://cipp.example', apiKey: 'test' } }, logger);
const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>();
const originalFetch = global.fetch;
const day = 86400;
const now = Math.floor(Date.now() / 1000);

beforeEach(() => {
  global.fetch = fetchMock.mockReset() as unknown as typeof fetch;
});

afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});

describe('cipp_list_message_trace', () => {
  it('dispatches a JSON POST with all search filters and preserves fallback metadata', async () => {
    const input = {
      tenantFilter: tenant, days: 10, sender: ['outbox@tenant.example'], recipient,
      status: ['Delivered', 'Failed'], subject: 'report', subjectFilterType: 'Contains',
      messageId: '<id@tenant.example>', messageTraceId, fromIP: '192.0.2.1', toIP: '192.0.2.2',
    };
    const response = {
      Results: [{ MessageTraceId: messageTraceId }],
      Metadata: { Returned: 1, Source: 'Get-MessageTraceV2', Note: 'Fallback active' },
    };
    fetchMock.mockResolvedValue(jsonResponse(response));
    const handler = new CippToolHandler(service, logger);
    const result = await handler.handleToolCall('cipp_list_message_trace', input);
    expect(JSON.parse(result.content[0].text)).toEqual({ ...response, matched: 1, returned: 1, truncated: false });
    expect(fetchMock).toHaveBeenCalledWith('https://cipp.example/api/ListMessageTrace',
      expect.objectContaining({ method: 'POST' }));
    expect(bodyOf(fetchMock, 'ListMessageTrace')).toEqual(input);
  });

  it('logs filter presence without exposing trace arguments', async () => {
    const debugLogger = new Logger('debug');
    const debug = jest.spyOn(debugLogger, 'debug').mockImplementation(() => {});
    const handler = new CippToolHandler(
      new CippService({ cipp: { baseUrl: 'https://cipp.example', apiKey: 'test' } }, debugLogger),
      debugLogger
    );
    const sensitive = {
      tenantFilter: tenant, sender: 'sender@example.test', recipient, subject: 'private subject',
      fromIP: '192.0.2.1', toIP: '192.0.2.2', messageId: '<private@example.test>', messageTraceId,
    };
    fetchMock.mockResolvedValue(jsonResponse({ Results: [] }));
    await handler.handleToolCall('cipp_list_message_trace', { ...sensitive, days: 2, limit: 10 });
    expect(debug).toHaveBeenCalledWith('Dispatching tool call: cipp_list_message_trace',
      expect.objectContaining({ hasSenderFilter: true, hasRecipientFilter: true, days: 2, limit: 10 }));
    const output = JSON.stringify(debug.mock.calls);
    for (const value of Object.values(sensitive)) {
      expect(output).not.toContain(value);
    }
  });

  it('keeps upstream error bodies out of trace logs', async () => {
    const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(errorResponse(500, recipient));
    const result = service.listMessageTrace(tenant, { recipient });
    await expect(result).rejects.toMatchObject({ status: 500, responseBody: recipient });
    await expect(result).rejects.toThrow('HTTP 500');
    await expect(result).rejects.not.toThrow(recipient);
    expect(JSON.stringify(error.mock.calls)).not.toContain(recipient);
  });

  it('caps results at 100 by default and preserves the upstream count', async () => {
    const rows = Array.from({ length: 150 }, (_, index) => ({ index }));
    const Metadata = { Returned: 150 };
    fetchMock.mockResolvedValue(jsonResponse({ Results: rows, Metadata }));
    await expect(service.listMessageTrace(tenant)).resolves.toEqual({
      Results: rows.slice(0, 100), Metadata, matched: 150, returned: 100, truncated: true,
      warning: expect.stringContaining('Returned 100 of 150 rows'),
    });
  });

  it('applies an explicit limit locally', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ Results: [{ index: 1 }, { index: 2 }] }));
    await expect(service.listMessageTrace(tenant, { limit: 1 })).resolves.toMatchObject({
      Results: [{ index: 1 }], matched: 2, returned: 1, truncated: true,
    });
    expect(bodyOf(fetchMock, 'ListMessageTrace')).toEqual({ tenantFilter: tenant });
  });

  it.each([0, 1001, 1.5, '5'])('rejects limit %j before fetching', async limit => {
    await expect(service.listMessageTrace(tenant, { limit: limit as number })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams, message: expect.stringContaining('integer between 1 and 1000'),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps the trace ID only in detail mode', async () => {
    const response = { Results: [], Metadata: { TraceDetail: true, Source: 'Graph' } };
    fetchMock.mockResolvedValue(jsonResponse(response));
    await expect(service.listMessageTrace(tenant, { traceDetail: true, messageTraceId, recipient, limit: 5 }))
      .resolves.toEqual({ ...response, matched: 0, returned: 0, truncated: false });
    expect(bodyOf(fetchMock, 'ListMessageTrace')).toEqual({
      tenantFilter: tenant, traceDetail: true, ID: messageTraceId, recipient,
    });
  });

  it.each([
    { messageTraceId },
    { startDate: new Date((now - 10 * day) * 1000).toISOString(), endDate: now },
  ])('keeps supplied search fields without adding defaults', async options => {
    fetchMock.mockResolvedValue(jsonResponse({ Results: [], Metadata: { Returned: 0, Source: 'Graph' } }));
    await service.listMessageTrace(tenant, options);
    expect(bodyOf(fetchMock, 'ListMessageTrace')).toEqual({ tenantFilter: tenant, ...options });
  });

  it('accepts a leap day within the date window', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2024-03-02T00:00:00Z'));
    fetchMock.mockResolvedValue(jsonResponse({ Results: [] }));
    await service.listMessageTrace(tenant, { startDate: '2024-02-29', endDate: '2024-03-01T00:00:00' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [' ', {}, /tenantFilter/],
    ['AllTenants', {}, /allTenants/],
    [tenant, { days: 11 }, /10 days/],
    [tenant, { days: 1, endDate: now }, /combine/],
    [tenant, { startDate: now }, /both/],
    [tenant, { startDate: '2026-11-31', endDate: '2026-12-01' }, /startDate is not a valid calendar date/],
    [tenant, { startDate: '2026-02-28', endDate: '2026-02-29' }, /endDate is not a valid calendar date/],
    [tenant, { startDate: '2026-02-28T24:00Z', endDate: '2026-03-01' }, /startDate is not a valid time/],
    [tenant, { startDate: now + day, endDate: now + 2 * day }, /startDate cannot be in the future/],
    [tenant, { startDate: now - 11 * day, endDate: now }, /10 days/],
    [tenant, { startDate: String(now - 91 * day), endDate: now - 90 * day }, /90 days/],
    [tenant, { startDate: now, endDate: now - day }, /before/],
    [tenant, { traceDetail: true, messageTraceId }, /recipient/],
    [tenant, { traceDetail: true, recipient }, /messageTraceId/],
    [tenant, { traceDetail: true, recipient, messageTraceId, days: 2 }, /search filters/],
  ] as const)('rejects %s %j before fetching', async (filter, options, message) => {
    const result = service.listMessageTrace(filter, options);
    await expect(result).rejects.toBeInstanceOf(McpError);
    await expect(result).rejects.toMatchObject({ code: ErrorCode.InvalidParams, message: expect.stringMatching(message) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('omits response text from JSON parsing errors', async () => {
    fetchMock.mockResolvedValue(new Response(recipient));
    const result = service.listMessageTrace(tenant);
    await expect(result).rejects.toThrow('Failed to parse');
    await expect(result).rejects.not.toThrow(recipient);
  });

  it.each([200, 500])('redacts Metadata.Error on HTTP %i', async status => {
    const payload = { Results: [], Metadata: { Error: 'Failed to retrieve message trace: access denied' } };
    fetchMock.mockResolvedValue(status === 200 ? jsonResponse(payload) : errorResponse(status, JSON.stringify(payload)));
    const result = service.listMessageTrace(tenant);
    await expect(result).rejects.toThrow(status === 200 ? 'CIPP reported a message trace error' : 'HTTP 500');
    await expect(result).rejects.not.toThrow('access denied');
  });

  it.each([{ Results: 'Trace unavailable' }, { Message: 'Trace unavailable' }])(
    'rejects missing or malformed Results without exposing the upstream message', async payload => {
      fetchMock.mockResolvedValue(jsonResponse(payload));
      const result = service.listMessageTrace(tenant);
      await expect(result).rejects.toThrow('not in the expected shape');
      await expect(result).rejects.not.toThrow('Trace unavailable');
    }
  );
});
