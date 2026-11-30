import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppmixerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { maskConfig, serviceId } from '../src/tools/admin.js';
import { futureJwt, jsonResponse } from './helpers.js';

const BASE_URL = 'https://api.tenant.appmixer.cloud';

async function connectedClient(tools = 'admin') {
    const config = loadConfig({ APPMIXER_BASE_URL: BASE_URL, APPMIXER_ACCESS_TOKEN: futureJwt(), TOOLS: tools });
    const app = createAppmixerServer(config, () => {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([app.server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
}

const text = (result: unknown) => ((result as { content: { text: string }[] }).content)[0].text;

describe('admin helpers', () => {

    it('never shows values under secret-looking keys', () => {
        expect(maskConfig({
            serviceId: 'appmixer:slack',
            clientId: '123.456',
            clientSecret: 's3cr3t',
            apiKey: 'k',
            signingSecret: 'x',
            sandbox: true,
            retries: 3,
            empty: '',
            nested: { a: 1 }
        })).toEqual({
            clientId: '123.456',
            clientSecret: '(set, hidden)',
            apiKey: '(set, hidden)',
            signingSecret: '(set, hidden)',
            sandbox: true,
            retries: 3,
            empty: '(empty)',
            nested: '(set, hidden)'
        });
    });

    it('accepts dotted connector IDs', () => {
        expect(serviceId(' appmixer.slack ')).toBe('appmixer:slack');
    });
});

describe('admin toolset', () => {

    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('is not part of the default toolsets', async () => {
        const client = await connectedClient('api,mcpgateway');
        const { tools } = await client.listTools();
        expect(tools.map(tool => tool.name)).not.toContain('list_users');
    });

    it('get_connector_config hides secrets and reports what is missing', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({
            configurationSchema: { properties: { clientId: {}, clientSecret: {} }, required: ['clientId', 'clientSecret'] },
            configurationValues: { clientId: 'abc', clientSecret: 'do-not-leak' },
            errors: null
        }));
        const client = await connectedClient();

        const result = text(await client.callTool({ name: 'get_connector_config', arguments: { service: 'appmixer.smartsheet' } }));

        expect(result).not.toContain('do-not-leak');
        expect(JSON.parse(result)).toMatchObject({ serviceId: 'appmixer:smartsheet', values: { clientId: 'abc' } });
        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/service-config/status/appmixer%3Asmartsheet`);
    });

    it('set_connector_config refuses secrets and sends nothing', async () => {
        const client = await connectedClient();

        const result = await client.callTool({
            name: 'set_connector_config',
            arguments: { service: 'appmixer:slack', values: { clientId: 'abc', clientSecret: 'nope' } }
        });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/clientSecret.*secret.*Nothing was changed/s);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('set_connector_config merges non-secret settings', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ serviceId: 'appmixer:slack', clientId: 'abc' }));
        const client = await connectedClient();

        await client.callTool({ name: 'set_connector_config', arguments: { service: 'appmixer:slack', values: { clientId: 'abc' } } });

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(`${BASE_URL}/service-config/appmixer%3Aslack`);
        expect(init.method).toBe('PUT');
        expect(JSON.parse(init.body)).toEqual({ clientId: 'abc' });
    });

    it('create_user sets an unseen password, emails a reset link and drops the new user\'s token', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ user: { id: 'u9', username: 'ann@acme.test', email: 'ann@acme.test' }, token: 'NEW-USER-TOKEN' }))
            .mockResolvedValueOnce(jsonResponse({ scope: ['user'] }))
            .mockResolvedValueOnce(jsonResponse({ message: 'If provided email exists…' }));
        const client = await connectedClient();

        const result = text(await client.callTool({
            name: 'create_user', arguments: { email: 'ann@acme.test', scope: ['user'] }
        }));

        const sentPassword = JSON.parse(fetchMock.mock.calls[0][1].body).password as string;
        expect(sentPassword.length).toBeGreaterThanOrEqual(30);
        expect(result).not.toContain(sentPassword);
        expect(result).not.toContain('NEW-USER-TOKEN');
        expect(JSON.parse(result)).toMatchObject({ user: { id: 'u9', scope: ['user'] }, passwordEmail: 'sent' });
        expect(fetchMock.mock.calls[1][0]).toBe(`${BASE_URL}/users/u9`);
        expect(fetchMock.mock.calls[2][0]).toBe(`${BASE_URL}/user/forgot-password`);
    });

    it('create_user says when the tenant cannot send the email', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ user: { id: 'u9', email: 'ann@acme.test' }, token: 't' }))
            .mockResolvedValueOnce(jsonResponse({ message: 'Forgot Password Service is not available' }, 503));
        const client = await connectedClient();

        const result = JSON.parse(text(await client.callTool({ name: 'create_user', arguments: { email: 'ann@acme.test' } })));

        expect(result.passwordEmail).toMatch(/no email service.*Backoffice/);
    });

    it('explains a 403 as a missing admin scope', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'Insufficient scope' }, 403));
        const client = await connectedClient();

        const result = await client.callTool({ name: 'list_users', arguments: {} });

        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/admin scope/);
    });
});
