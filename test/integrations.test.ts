import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppmixerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { futureJwt, jsonResponse } from './helpers.js';

const BASE_URL = 'https://api.tenant.appmixer.cloud';

async function connectedClient() {
    const config = loadConfig({ APPMIXER_BASE_URL: BASE_URL, APPMIXER_ACCESS_TOKEN: futureJwt(), TOOLS: 'integrations' });
    const app = createAppmixerServer(config, () => {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([app.server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
}

const json = (result: unknown) => JSON.parse(((result as { content: { text: string }[] }).content)[0].text);

describe('integration tools', () => {

    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('list_integrations lists the instances of one template', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse([
            { flowId: 'i1', name: 'Sync', type: 'integration-instance', templateId: 't1', stage: 'running', userId: 'u2', mtime: 0 }
        ]));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'list_integrations', arguments: { template_id: 't1' } }));

        const url = new URL(fetchMock.mock.calls[0][0]);
        expect(url.pathname).toBe('/flows');
        expect(url.searchParams.get('filter')).toBe('type:integration-instance,templateId:t1');
        expect(result).toMatchObject({ kind: 'instances', integrations: [{ flowId: 'i1', templateId: 't1', owner: 'u2' }] });
    });

    it('update_integration_instances returns the finished task', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ ticket: 'tk' }))
            .mockResolvedValueOnce(jsonResponse({ status: 'completed', stepsDone: 3, stepsTotal: 3 }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'update_integration_instances', arguments: { flow_id: 'd1' } }));

        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/integrations/d1/update-integration-instances`);
        expect(fetchMock.mock.calls[0][1].method).toBe('POST');
        expect(fetchMock.mock.calls[1][0]).toBe(`${BASE_URL}/integrations/status/tk`);
        expect(result).toMatchObject({ ticket: 'tk', status: 'completed', progress: '3/3' });
    });

    it('delete_integration hands back the ticket when told not to wait', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ ticket: 'tk' }))
            .mockResolvedValueOnce(jsonResponse({ status: 'in_progress', stepsDone: 1, stepsTotal: 4 }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'delete_integration', arguments: { flow_id: 't1', wait_seconds: 0 } }));

        expect(fetchMock.mock.calls[0][1].method).toBe('DELETE');
        expect(result).toMatchObject({ status: 'in_progress', progress: '1/4' });
        expect(result.next).toMatch(/get_integration_task/);
    });
});
