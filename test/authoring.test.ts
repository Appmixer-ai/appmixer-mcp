import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppmixerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { futureJwt, jsonResponse } from './helpers.js';

const BASE_URL = 'https://api.tenant.appmixer.cloud';

async function connectedClient() {
    const config = loadConfig({
        APPMIXER_BASE_URL: BASE_URL,
        APPMIXER_ACCESS_TOKEN: futureJwt(),
        TOOLS: 'api'
    });
    const app = createAppmixerServer(config, () => {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([app.server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
}

function firstText(result: Awaited<ReturnType<Client['callTool']>>): string {
    return (result.content as { text: string }[])[0].text;
}

describe('authoring tools', () => {

    const fetchMock = vi.fn();

    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('validate_flow reports a failed validation call as invalid instead of shrugging', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'boom' }, 500));
        const client = await connectedClient();

        const text = firstText(await client.callTool({ name: 'validate_flow', arguments: { id: 'f1' } }));

        expect(text).toContain('"valid": false');
        expect(text).toContain('500');
        expect(text).toContain('build_flow');
    });

    it('test_flow parses the SSE result stream into outputs', async () => {
        const sse = [
            'event: test:start\ndata: {"testRunId":"t1"}\n\n',
            'event: component:output\ndata: {"componentId":"c1","port":"out","data":{"msg":"direct"}}\n\n',
            'event: component:done\ndata: {"componentId":"c1"}\n\n',
            'event: test:done\ndata: {"testRunId":"t1","status":"completed"}\n\n'
        ].join('');
        fetchMock.mockResolvedValueOnce(new Response(sse, {
            status: 200, headers: { 'Content-Type': 'text/event-stream' }
        }));
        const client = await connectedClient();

        const result = await client.callTool({
            name: 'test_flow',
            arguments: { id: 'f1', component_id: 'c1', input_data: { in: { msg: 'direct' } } }
        });

        const text = firstText(result);
        expect(result.isError).toBeFalsy();
        expect(text).toContain('"status": "completed"');
        expect(text).toContain('"msg": "direct"');
        const [, init] = fetchMock.mock.calls[0];
        expect(JSON.parse(init.body)).toMatchObject({
            componentId: 'c1',
            inputData: { in: { msg: 'direct' } }
        });
    });

    it('test_flow reports a server-side test:error as an error, not a timeout', async () => {
        const sse = 'event: test:error\ndata: {"message":"Unknown componentId"}\n\n';
        fetchMock.mockResolvedValueOnce(new Response(sse, {
            status: 200, headers: { 'Content-Type': 'text/event-stream' }
        }));
        const client = await connectedClient();

        const result = await client.callTool({
            name: 'test_flow', arguments: { id: 'f1', component_id: 'nope' }
        });

        const text = firstText(result);
        expect(text).toContain('"status": "error"');
        expect(text).toContain('Unknown componentId');
        expect(text).not.toContain('timeout');
    });

    it('test_flow parses CRLF event streams', async () => {
        const sse = 'event: component:output\r\ndata: {"componentId":"c1","port":"out","data":{"ok":true}}\r\n\r\n'
            + 'event: test:done\r\ndata: {"status":"completed"}\r\n\r\n';
        fetchMock.mockResolvedValueOnce(new Response(sse, {
            status: 200, headers: { 'Content-Type': 'text/event-stream' }
        }));
        const client = await connectedClient();

        const result = await client.callTool({
            name: 'test_flow', arguments: { id: 'f1', component_id: 'c1' }
        });

        const text = firstText(result);
        expect(text).toContain('"status": "completed"');
        expect(text).toContain('"ok": true');
    });

    it('get_trigger_url GETs the trigger url endpoint', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ response: 'https://api.tenant/flows/f1/components/c1' }));
        const client = await connectedClient();

        const result = await client.callTool({
            name: 'get_trigger_url', arguments: { flow_id: 'f1', component_id: 'c1' }
        });

        expect(result.isError).toBeFalsy();
        expect(firstText(result)).toContain('/flows/f1/components/c1');
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toContain('/triggers/c1/url');
        expect(init.method ?? 'GET').toBe('GET');
    });

    it('get_trigger_url falls back to the constructed URL when the endpoint 500s', async () => {
        // Current platform versions 500 on /triggers/:id/url (missing return in
        // the route's pre-step); the deterministic URL keeps the tool useful.
        fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'method method did not return a value' }, 500));
        const client = await connectedClient();

        const result = await client.callTool({
            name: 'get_trigger_url', arguments: { flow_id: 'f1', component_id: 'c1' }
        });

        expect(result.isError).toBeFalsy();
        expect(firstText(result)).toContain(`${BASE_URL}/flows/f1/components/c1`);
    });

    it('assign_account PUTs to the auth component endpoint', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({}));
        const client = await connectedClient();

        const result = await client.callTool({
            name: 'assign_account', arguments: { component_id: 'c1', account_id: 'a1' }
        });

        expect(result.isError).toBeFalsy();
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toContain('/auth/component/c1/a1');
        expect(init.method).toBe('PUT');
    });

    it('validate_flow reports success for a clean flow', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ errors: [] }));
        const client = await connectedClient();
        const result = await client.callTool({ name: 'validate_flow', arguments: { id: 'f1' } });
        expect(firstText(result)).toContain('"valid": true');
    });
});
