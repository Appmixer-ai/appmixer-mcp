import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppmixerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { defaultRange, groupRuns, logQuery } from '../src/tools/runs.js';
import { asText, contentTypeFor, describeFile } from '../src/tools/files.js';
import { futureJwt, jsonResponse } from './helpers.js';

const BASE_URL = 'https://api.tenant.appmixer.cloud';

async function connectedClient() {
    const config = loadConfig({ APPMIXER_BASE_URL: BASE_URL, APPMIXER_ACCESS_TOKEN: futureJwt(), TOOLS: 'api' });
    const app = createAppmixerServer(config, () => {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([app.server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
}

type Content = { type: string; text?: string; data?: string; mimeType?: string }[];
const json = (result: unknown) => JSON.parse(((result as { content: Content }).content)[0].text!);

describe('run helpers', () => {

    it('groups log records into runs, newest first, counting errors', () => {
        const runs = groupRuns([
            { correlationId: 'b', gridTimestamp: '2026-11-30T10:00:05Z', componentType: 'x.y.z.Send', severity: 'error' },
            { correlationId: 'b', gridTimestamp: '2026-11-30T10:00:01Z', componentType: 'x.y.z.Trigger' },
            { correlationId: 'a', gridTimestamp: '2026-11-30T09:00:00Z', componentType: 'x.y.z.Trigger' },
            { gridTimestamp: '2026-11-30T11:00:00Z', componentType: 'no.correlation.id.Log' }
        ]);
        expect(runs.map(run => run.correlationId)).toEqual(['b', 'a']);
        expect(runs[0]).toEqual({
            correlationId: 'b',
            startedAt: '2026-11-30T10:00:01Z',
            endedAt: '2026-11-30T10:00:05Z',
            records: 2,
            errors: 1,
            components: ['x.y.z.Send', 'x.y.z.Trigger']
        });
    });

    it('defaults the usage range to the last 30 days, because core 6.5 needs both dates', () => {
        const now = new Date('2026-11-30T12:00:00Z');
        expect(defaultRange(undefined, undefined, now)).toEqual({ from: '2026-10-31', to: '2026-11-30' });
        expect(defaultRange(undefined, '2026-03-01', now)).toEqual({ from: '2026-01-30', to: '2026-03-01' });
        expect(defaultRange('2026-01-01', '2026-01-31', now)).toEqual({ from: '2026-01-01', to: '2026-01-31' });
    });

    it('builds the Lucene query from the filters, quoting the correlation id', () => {
        expect(logQuery({})).toBeUndefined();
        expect(logQuery({ correlationId: 'c-1', errorsOnly: true, query: 'port:out OR port:in' }))
            .toBe('correlationId:"c-1" AND severity:error AND (port:out OR port:in)');
        expect(logQuery({ correlationId: 'a"b' })).toBe('correlationId:"a\\"b"');
    });
});

describe('file helpers', () => {

    it('tells text from binary and picks content types', () => {
        expect(asText(Buffer.from('a,b\n1,2'))).toBe('a,b\n1,2');
        expect(asText(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]))).toBeUndefined();
        expect(contentTypeFor('orders.csv')).toBe('text/csv');
        expect(contentTypeFor('logo.PNG')).toBe('image/png');
        expect(contentTypeFor('blob.bin')).toBe('application/octet-stream');
    });

    it('describes a file from core\'s record', () => {
        expect(describeFile({
            fileId: 'f1', filename: 'a.csv', length: 12, uploadDate: '2026-11-30',
            metadata: { archived: true, userId: 'u1' }
        })).toEqual({ fileId: 'f1', filename: 'a.csv', bytes: 12, uploadDate: '2026-11-30', kept: true, flowId: undefined });
    });
});

describe('run, log and file tools', () => {

    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('get_flow_logs asks for newest first, filters a run and returns logIds and paging', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({
            hits: [{ _index: 'logstash-1', _id: 'x1', correlationId: 'c1', msg: 'm'.repeat(800), severity: 'error' }]
        }));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'get_flow_logs', arguments: { id: 'f1', correlation_id: 'c1', errors_only: true, size: 1 }
        }));

        const query = new URL(fetchMock.mock.calls[0][0]).searchParams;
        expect(query.get('sort')).toBe('gridTimestamp:desc');
        expect(query.get('query')).toBe('correlationId:"c1" AND severity:error');
        expect(result.logs[0].logId).toBe('logstash-1/x1');
        expect(result.logs[0].message.length).toBeLessThan(800);
        expect(result.nextFrom).toBe(1);
    });

    it('list_flow_runs groups the latest records', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({
            hits: [
                { correlationId: 'c2', gridTimestamp: '2026-11-30T10:00:00Z', severity: 'error' },
                { correlationId: 'c1', gridTimestamp: '2026-11-30T09:00:00Z' }
            ]
        }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'list_flow_runs', arguments: { id: 'f1' } }));

        expect(result.runs.map((run: { correlationId: string; status: string }) => [run.correlationId, run.status]))
            .toEqual([['c2', 'error'], ['c1', 'ok']]);
        expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('size')).toBe('200');
    });

    it('get_log reads one record by its logId and parses the message', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ _source: { msg: '{"a":1}', severity: 'info' } }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'get_log', arguments: { log_id: 'logstash-1/x1' } }));

        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/logs/logstash-1/x1`);
        expect(result).toMatchObject({ logId: 'logstash-1/x1', msg: { a: 1 }, severity: 'info' });
    });

    it('list_files narrows the listing to the token\'s own user', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ id: 'u1', username: 'me' }))
            .mockResolvedValueOnce(jsonResponse([{ fileId: 'f1', filename: 'a.csv', length: 3, metadata: {} }]))
            .mockResolvedValueOnce(jsonResponse({ count: 1 }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'list_files', arguments: {} }));

        expect(result).toMatchObject({ total: 1, files: [{ fileId: 'f1', filename: 'a.csv' }] });
        const listUrl = new URL(fetchMock.mock.calls[1][0]);
        expect(listUrl.pathname).toBe('/files');
        expect(listUrl.searchParams.get('filter')).toBe('userId:u1');
        expect(listUrl.searchParams.get('sort')).toBe('uploadDate:-1');
    });

    it('read_file returns text, and describes large files without downloading', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ fileId: 'f1', filename: 'a.csv', length: 7, metadata: {} }))
            .mockResolvedValueOnce(new Response('a,b\n1,2', { headers: { 'Content-Type': 'application/octet-stream' } }))
            .mockResolvedValueOnce(jsonResponse({ fileId: 'f2', filename: 'big.csv', length: 5_000_000, metadata: {} }));
        const client = await connectedClient();

        const small = await client.callTool({ name: 'read_file', arguments: { file_id: 'f1' } });
        expect((small.content as Content)[0].text).toContain('a,b\n1,2');

        const big = json(await client.callTool({ name: 'read_file', arguments: { file_id: 'f2' } }));
        expect(big).toMatchObject({ fileId: 'f2', content: null });
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('upload_file sends one multipart chunk with the uploader headers', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({
            fileId: 'f9', filename: 'orders.csv', length: 7, metadata: { archived: true }
        }));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'upload_file', arguments: { filename: 'orders.csv', content: 'a,b\n1,2' }
        }));

        expect(result).toMatchObject({ fileId: 'f9', kept: true });
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(`${BASE_URL}/files`);
        expect(init.method).toBe('POST');
        expect(init.body).toBeInstanceOf(FormData);
        expect(init.headers).toMatchObject({
            'uploader-file-name': 'orders.csv',
            'uploader-chunk-number': '0',
            'uploader-chunks-total': '1',
            'uploader-chunk-size': '7'
        });
        expect(init.headers['Content-Type']).toBeUndefined();
        const part = (init.body as FormData).get('file') as File;
        expect(await part.text()).toBe('a,b\n1,2');
    });

    it('upload_file wants exactly one kind of content', async () => {
        const client = await connectedClient();
        const result = await client.callTool({ name: 'upload_file', arguments: { filename: 'x.txt' } });
        expect(result.isError).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
