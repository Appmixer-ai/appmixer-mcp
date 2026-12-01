import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppmixerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { describeFlowResult } from '../src/tools/copilot.js';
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

const text = (result: unknown) => ((result as { content: { text: string }[] }).content)[0].text;
const json = (result: unknown) => JSON.parse(text(result));

const sse = (events: [string, unknown][]) =>
    events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');

const FLOW_RESULT = {
    flowId: 'f1',
    flowName: 'Daily digest',
    flow: { a: { type: 'appmixer.utils.timers.Scheduler' } },
    followUpQuestions: ['Connect a Slack account.'],
    snapshotVersionId: 'v1',
    removedOptionValues: [],
    unknownPorts: [{ componentId: 'b', errors: [] }]
};

describe('build_flow', () => {

    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('streams a Copilot turn and reports the reply and what it did to the flow', async () => {
        fetchMock.mockResolvedValueOnce(new Response(sse([
            ['connected', { threadId: 't1', runId: 'r1' }],
            ['text-delta', { content: 'I\'ll build it.' }],
            ['tool-call', { name: 'getApps', status: 'started' }],
            ['tool-result', { name: 'getApps', status: 'complete' }],
            ['text-delta', { content: 'Built the ' }],
            ['text-delta', { content: 'flow.' }],
            ['flow-result', FLOW_RESULT],
            ['done', { threadId: 't1', usage: { inputTokens: 1, outputTokens: 1 } }]
        ]), { headers: { 'Content-Type': 'text/event-stream' } }));
        const client = await connectedClient();
        const progress: unknown[] = [];

        const result = json(await client.callTool(
            { name: 'build_flow', arguments: { request: 'Post a daily digest', flow_id: 'f1', thread_id: 't1' } },
            undefined,
            { onprogress: p => progress.push(p) }));

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(`${BASE_URL}/system-plugins/copilot/chat`);
        expect(JSON.parse(init.body)).toEqual({ message: 'Post a daily digest', threadId: 't1', flowId: 'f1' });
        expect(result).toMatchObject({
            threadId: 't1',
            status: 'done',
            reply: 'I\'ll build it.\n\nBuilt the flow.',
            flow: {
                flowId: 'f1',
                saved: true,
                followUpQuestions: ['Connect a Slack account.'],
                snapshotVersionId: 'v1',
                warnings: { unknownPorts: [{ componentId: 'b', errors: [] }] }
            }
        });
        expect(result.flow.flow).toBeUndefined();
        expect(result.flow.warnings.removedOptionValues).toBeUndefined();
        expect(progress).toEqual([expect.objectContaining({ progress: 1, message: 'Copilot: getApps' })]);
    });

    it('starts a new thread when none is given', async () => {
        fetchMock.mockResolvedValueOnce(new Response(sse([['done', {}]])));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'build_flow', arguments: { request: 'x' } }));

        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(body.threadId).toMatch(/^[0-9a-f-]{36}$/);
        expect(body.flowId).toBeUndefined();
        expect(result.threadId).toBe(body.threadId);
    });

    it('returns "running" when Copilot is not done within wait_seconds', async () => {
        fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => Promise.resolve(new Response(
            new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode(sse([['connected', { threadId: 't1' }]])));
                    init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
                }
            }))));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'build_flow', arguments: { request: 'x', thread_id: 't1', wait_seconds: 1 }
        }));

        expect(result.status).toBe('running');
        expect(result.next).toContain('get_build');
    });

    it('reports a Copilot error event as an error', async () => {
        fetchMock.mockResolvedValueOnce(new Response(sse([['error', { message: 'The model is overloaded.' }]])));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'build_flow', arguments: { request: 'x' } }));

        expect(result).toMatchObject({ status: 'error', error: 'The model is overloaded.' });
    });

    it('says a thread is busy instead of failing on 409', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'A Copilot request is already in progress' }, 409));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'build_flow', arguments: { request: 'x', thread_id: 't1' } }));

        expect(result).toMatchObject({ threadId: 't1', status: 'running' });
    });

    it('explains that Copilot is not enabled', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Copilot is not enabled for your account.' }, 403));
        const client = await connectedClient();

        const result = await client.callTool({ name: 'build_flow', arguments: { request: 'x' } });

        expect(result.isError).toBe(true);
        expect(text(result)).toContain('Backoffice');
    });

    it('get_build reads the outcome of the latest turn from the conversation', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({
            threadId: 't1',
            messages: [
                { role: 'user', content: 'x' },
                { role: 'assistant', content: 'Done.' }
            ],
            run: { runId: 'r1', status: 'done', flowResult: FLOW_RESULT }
        }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'get_build', arguments: { thread_id: 't1' } }));

        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/system-plugins/copilot/conversations/t1`);
        expect(result).toMatchObject({ status: 'done', reply: 'Done.', flow: { flowId: 'f1' } });
    });

    it('get_build does not show the previous reply while a turn is running', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({
            threadId: 't1',
            messages: [{ role: 'assistant', content: 'Old answer' }],
            run: { runId: 'r2', status: 'running' }
        }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'get_build', arguments: { thread_id: 't1', wait_seconds: 0 } }));

        expect(result.status).toBe('running');
        expect(result.reply).toBeUndefined();
    });

    it('stop_build asks core to stop the thread', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'stopping' }, 202));
        const client = await connectedClient();

        await client.callTool({ name: 'stop_build', arguments: { thread_id: 't1' } });

        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/system-plugins/copilot/chat/t1/stop`);
        expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    });

    it('describes a turn that created nothing as not saved', () => {
        expect(describeFlowResult({ flowId: null, flowName: 'x', saveError: 'Flow is running.' }))
            .toEqual({ flowId: null, flowName: 'x', saved: false, saveError: 'Flow is running.' });
    });
});
