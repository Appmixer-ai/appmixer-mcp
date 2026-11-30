import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppmixerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { AppmixerClient } from '../src/client.js';
import { diffDescriptors, nestByPath } from '../src/tools/data.js';
import { expiredJwt, futureJwt, jsonResponse } from './helpers.js';

const BASE_URL = 'https://api.tenant.appmixer.cloud';

async function connectedClient(tools = 'api') {
    const config = loadConfig({ APPMIXER_BASE_URL: BASE_URL, APPMIXER_ACCESS_TOKEN: futureJwt(), TOOLS: tools });
    const app = createAppmixerServer(config, () => {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([app.server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
}

const text = (result: unknown) => ((result as { content: { text: string }[] }).content)[0].text;
const json = (result: unknown) => JSON.parse(text(result));
const authHeader = (call: unknown[]) => ((call[1] as RequestInit).headers as Record<string, string>).Authorization;

describe('helpers', () => {

    it('diffs flow descriptors by component, ignoring layout', () => {
        const before = {
            a: { type: 'x.A', x: 1, y: 1, config: { v: 1 } },
            b: { type: 'x.B', config: {} }
        };
        const after = {
            a: { type: 'x.A', x: 9, y: 9, config: { v: 2 } },
            c: { type: 'x.C', label: 'New' }
        };
        expect(diffDescriptors(before, after)).toEqual({
            identical: false,
            added: [{ componentId: 'c', type: 'x.C', label: 'New' }],
            removed: [{ componentId: 'b', type: 'x.B', label: undefined }],
            changed: [{ componentId: 'a', type: 'x.A', label: undefined }]
        });
        expect(diffDescriptors({ a: { x: 1 } }, { a: { x: 2 } }).identical).toBe(true);
    });

    it('nests sample values by variable path', () => {
        expect(nestByPath({ '$.c1.out.email': 'a@b.test', '$.c1.out.n': 2 }))
            .toEqual({ $: { c1: { out: { email: 'a@b.test', n: 2 } } } });
    });
});

describe('group context', () => {

    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('uses the group token after switching and back again', async () => {
        const groupToken = futureJwt(7200);
        fetchMock
            .mockResolvedValueOnce(jsonResponse({
                token: groupToken,
                user: { id: 'gu1', contextType: 'group', groupId: 'g1', groupName: 'Sales' }
            }))
            .mockResolvedValueOnce(jsonResponse([]));
        const client = await connectedClient();

        const switched = json(await client.callTool({ name: 'switch_context', arguments: { group_id: 'g1' } }));
        await client.callTool({ name: 'list_flows', arguments: {} });

        expect(switched.current).toEqual({ type: 'group', groupId: 'g1', groupName: 'Sales' });
        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/auth/switch-context`);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ groupId: 'g1' });
        expect(authHeader(fetchMock.mock.calls[1])).toBe(`Bearer ${groupToken}`);
    });

    it('returns to the group after a re-login', async () => {
        const personal = futureJwt(100);
        const group = futureJwt(200);
        const client = new AppmixerClient({ baseUrl: BASE_URL, accessToken: expiredJwt(), username: 'u', password: 'p' });
        fetchMock
            // switch_context: the expired token is renewed first, then switched
            .mockResolvedValueOnce(jsonResponse({ token: personal }))
            .mockResolvedValueOnce(jsonResponse({ token: group, user: { id: 'gu1', contextType: 'group', groupId: 'g1' } }));
        await client.switchContext('g1');
        expect(client.contextKey).toBe('g1');

        // The group token is rejected: log in again, land in the group again.
        const regroup = futureJwt(300);
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ message: 'expired' }, 401))
            .mockResolvedValueOnce(jsonResponse({ token: futureJwt(400) }))
            .mockResolvedValueOnce(jsonResponse({ token: regroup, user: { id: 'gu1', contextType: 'group', groupId: 'g1' } }))
            .mockResolvedValueOnce(jsonResponse([]));
        await client.getFlows();

        const calls = fetchMock.mock.calls.slice(2).map(call => call[0]);
        expect(calls).toEqual([
            expect.stringContaining('/flows'),
            `${BASE_URL}/user/auth`,
            `${BASE_URL}/auth/switch-context`,
            expect.stringContaining('/flows')
        ]);
        expect(authHeader(fetchMock.mock.calls[5])).toBe(`Bearer ${regroup}`);
    });
});

describe('remaining tenant tools', () => {

    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('set_url_alias creates an alias and returns its public URL', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ aliasId: 'al1', alias: 'new-orders', flowId: 'f1', componentId: 'c1' }, 201));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'set_url_alias', arguments: { flow_id: 'f1', component_id: 'c1', alias: 'new-orders' }
        }));

        expect(fetchMock.mock.calls[0][1].method).toBe('POST');
        expect(result.url).toBe(`${BASE_URL}/invoke/webhook/al1/new-orders`);
    });

    it('set_url_alias repoints an existing alias', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ aliasId: 'al1', alias: 'new-orders', flowId: 'f2', componentId: 'c9' }));
        const client = await connectedClient();

        await client.callTool({ name: 'set_url_alias', arguments: { alias_id: 'al1', flow_id: 'f2', component_id: 'c9' } });

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(`${BASE_URL}/url-aliases/al1`);
        expect(init.method).toBe('PUT');
        expect(JSON.parse(init.body)).toEqual({ flowId: 'f2', componentId: 'c9' });
    });

    it('connect_account signs in with the user\'s own OAuth app when asked', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ ticket: 'tk' }))
            .mockResolvedValueOnce(jsonResponse({ authUrl: 'https://slack.com/oauth' }));
        const client = await connectedClient();

        await client.callTool({ name: 'connect_account', arguments: { type: 'appmixer.slack', oauth_app: 'my-app' } });

        expect(new URL(fetchMock.mock.calls[1][0]).searchParams.get('configName')).toBe('my-app');
    });

    it('list_oauth_apps never shows secrets', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse([
            { serviceId: 'appmixer:slack', configName: 'my-app', userId: 'u1', clientId: '1.2', signingSecret: 'nope' }
        ]));
        const client = await connectedClient();

        const result = text(await client.callTool({ name: 'list_oauth_apps', arguments: {} }));

        expect(result).not.toContain('nope');
        expect(JSON.parse(result).apps[0]).toMatchObject({ service: 'appmixer:slack', oauthApp: 'my-app', settings: { clientId: '1.2' } });
    });

    it('export_store can save the export to the file storage', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response('key,value\na,1\n', { headers: { 'Content-Type': 'text/csv' } }))
            .mockResolvedValueOnce(jsonResponse({ fileId: 'file1', filename: 'x.csv' }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'export_store', arguments: { store_id: 's1', save_to_files: true } }));

        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/store/download/s1?format=csv`);
        expect(fetchMock.mock.calls[1][0]).toBe(`${BASE_URL}/files`);
        expect(result).toMatchObject({ fileId: 'file1', bytes: 14 });
    });

    it('try_modifier sends the sample data nested by path', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ result: 'HELLO' }));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'try_modifier',
            arguments: {
                flow_id: 'f1',
                template: '{{{u1}}}',
                modifiers: { u1: { variable: '$.c1.out.text', functions: [{ name: 'g_uppercase' }] } },
                sample: { '$.c1.out.text': 'hello' }
            }
        }));

        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(body.data).toEqual({ $: { c1: { out: { text: 'hello' } } } });
        expect(body.context).toEqual({ flowId: 'f1' });
        expect(result).toEqual({ result: 'HELLO' });
    });

    it('clone_flow copies a saved version when given one', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ cloneId: 'f2' }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'clone_flow', arguments: { id: 'f1', version_id: 'v3' } }));

        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/flows/f1/versions/v3/clone`);
        expect(result).toMatchObject({ flowId: 'f2', fromVersion: 'v3' });
    });
});
