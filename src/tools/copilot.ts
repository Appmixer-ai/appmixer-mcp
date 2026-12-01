import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient, CopilotEvent, CopilotRun } from '../client.js';
import { currentCallSignal, pause } from '../cancellation.js';
import { ApiError } from '../errors.js';
import { safeHandler, textResult, truncate, type HandlerExtra } from '../format.js';

const MAX_REPLY_CHARS = 8_000;
const POLL_INTERVAL_MS = 3_000;

/** Lists in a flow result that only matter when they have entries. */
const WARNING_FIELDS = [
    'removedOptionValues', 'unknownPorts', 'orphanComponents', 'unavailableComponents', 'hiddenComponents'
] as const;

/**
 * What a Copilot turn did to the flow, from its `flow-result` (core
 * route.ts onFlowResult). The descriptor itself is left out: get_flow shows it.
 */
export function describeFlowResult(result: Record<string, unknown> | undefined) {
    if (!result) return undefined;
    const described: Record<string, unknown> = {
        flowId: result.flowId ?? null,
        flowName: result.flowName,
        saved: result.flowId != null && !result.saveError
    };
    if (result.saveError) described.saveError = result.saveError;
    if (Array.isArray(result.followUpQuestions) && result.followUpQuestions.length) {
        described.followUpQuestions = result.followUpQuestions;
    }
    if (result.snapshotVersionId) {
        described.snapshotVersionId = result.snapshotVersionId;
        described.undo = 'restore_flow_version with this snapshotVersionId returns the flow to how it was before the turn.';
    }
    if (result.snapshotError) described.snapshotError = result.snapshotError;
    if (result.validationUnavailable) described.validationUnavailable = true;
    const warnings: Record<string, unknown> = {};
    for (const field of WARNING_FIELDS) {
        if (Array.isArray(result[field]) && (result[field] as unknown[]).length) warnings[field] = result[field];
    }
    if (Object.keys(warnings).length) described.warnings = warnings;
    return described;
}

export interface BuildOutcome {
    threadId: string;
    status: 'running' | 'done' | 'stopped' | 'error';
    reply?: string;
    flowResult?: Record<string, unknown>;
    error?: string;
}

/** Fold a turn's SSE events into its outcome. */
export function outcomeFromEvents(threadId: string, events: CopilotEvent[], ended: boolean): BuildOutcome {
    // Copilot writes in stretches between its tool calls; keep them apart as paragraphs.
    const paragraphs: string[] = [''];
    for (const e of events) {
        if (e.event === 'text-delta') {
            paragraphs[paragraphs.length - 1] += String((e.data as { content?: unknown }).content ?? '');
        } else if (e.event === 'tool-call' && paragraphs[paragraphs.length - 1].trim()) {
            paragraphs.push('');
        }
    }
    const reply = paragraphs.map(p => p.trim()).filter(Boolean).join('\n\n');
    const flowResult = [...events].reverse().find(e => e.event === 'flow-result')?.data as Record<string, unknown> | undefined;
    const last = events[events.length - 1];
    let status: BuildOutcome['status'] = 'running';
    let error: string | undefined;
    if (ended && last) {
        if (last.event === 'done') status = 'done';
        else if (last.event === 'stopped') status = 'stopped';
        else {
            status = 'error';
            error = String((last.data as { message?: unknown }).message ?? last.data);
        }
    }
    return { threadId, status, reply: reply || undefined, flowResult, error };
}

/** The outcome of a thread's latest turn, from the stored conversation. */
export function outcomeFromConversation(
    threadId: string,
    messages: { role: string; content: string }[],
    run: CopilotRun | null
): BuildOutcome {
    if (!run) return { threadId, status: 'error', error: 'No Copilot turn is known for this thread.' };
    if (run.status === 'running') return { threadId, status: 'running' };
    const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
    return {
        threadId,
        status: run.stopped ? 'stopped' : run.status,
        reply: lastAssistant?.content,
        flowResult: run.flowResult,
        error: run.error
    };
}

function present(outcome: BuildOutcome) {
    return {
        threadId: outcome.threadId,
        status: outcome.status,
        reply: outcome.reply ? truncate(outcome.reply, MAX_REPLY_CHARS) : undefined,
        flow: describeFlowResult(outcome.flowResult),
        error: outcome.error,
        next: outcome.status === 'running'
            ? 'Copilot is still working. Tell the user, then call get_build with this threadId.'
            : 'Relay the reply and any followUpQuestions to the user. Send their answer or the next ' +
              'change with build_flow and the same thread_id. The flow is not started.'
    };
}

/** Explain the answers that mean Copilot cannot be used, instead of a bare status code. */
function copilotUnavailable(err: unknown): Error | undefined {
    if (!(err instanceof ApiError)) return undefined;
    if (err.status === 404) {
        return new Error('This Appmixer tenant has no Copilot, so flows cannot be built through this ' +
            'server. Build the flow in Appmixer Studio.');
    }
    if (err.status === 403 || err.status === 503) {
        return new Error(`Appmixer Copilot is not available to this user: ${err.message}. An ` +
            'administrator enables it in the Backoffice (Copilot settings).');
    }
    return undefined;
}

/** Send an MCP progress notification when the client asked for them. */
function progressReporter(extra: HandlerExtra) {
    const token = extra._meta?.progressToken;
    let step = 0;
    return (message: string) => {
        if (token === undefined || !extra.sendNotification) return;
        step += 1;
        extra.sendNotification({
            method: 'notifications/progress',
            params: { progressToken: token, progress: step, message }
        }).catch(() => undefined);
    };
}

/**
 * Flow authoring through the tenant's Appmixer Copilot: the model describes
 * the flow in words and Copilot builds it with the same component catalog,
 * validation and saving as in Studio. Threads are Copilot's own, so a
 * conversation started here can be continued in Studio's Copilot panel.
 */
export function registerCopilotTools(server: McpServer, client: AppmixerClient): void {

    server.registerTool('build_flow', {
        title: 'Build Flow',
        description: 'Create or change a flow by describing it in plain language. Appmixer Copilot ' +
            '(the assistant in Studio) picks the components, wires and configures them, and saves ' +
            'the flow validated. Give flow_id to change an existing flow; without it a new flow is ' +
            'created. Copilot may reply with questions or with things the user still has to do ' +
            '(connect an account, fill a value): relay them and send the answer with the same ' +
            'thread_id. A turn can take minutes; if it is still running when wait_seconds pass, ' +
            'call get_build. The flow is not started.',
        inputSchema: {
            request: z.string().min(1).max(20_000)
                .describe('What the flow should do, or what to change, in the user\'s words. Include ' +
                    'concrete details you know (apps, channels, fields, schedule).'),
            flow_id: z.string().min(1).optional()
                .describe('The flow to change (see list_flows). Omit to create a new flow.'),
            thread_id: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).optional()
                .describe('Continue an earlier build conversation (threadId from build_flow).'),
            wait_seconds: z.number().int().min(1).max(300).default(45)
                .describe('How long to wait for Copilot before returning with status "running".')
        },
        annotations: { destructiveHint: false, openWorldHint: false }
    }, safeHandler(async ({ request, flow_id, thread_id, wait_seconds }, extra) => {
        // Minted here, so the thread can be followed even when the stream breaks before core names it.
        const threadId = thread_id ?? randomUUID();
        const progress = progressReporter(extra);
        try {
            const { events, ended } = await client.copilotChat(
                { message: request, threadId, ...(flow_id ? { flowId: flow_id } : {}) },
                wait_seconds * 1000,
                event => {
                    if (event.event === 'tool-call') {
                        progress(`Copilot: ${String((event.data as { name?: unknown }).name ?? 'working')}`);
                    }
                });
            return textResult(present(outcomeFromEvents(threadId, events, ended)));
        } catch (err) {
            if (err instanceof ApiError && err.status === 409) {
                return textResult({
                    threadId,
                    status: 'running',
                    note: 'Copilot is still working on an earlier request in this thread.',
                    next: 'Call get_build with this threadId, then send the new request.'
                });
            }
            throw copilotUnavailable(err) ?? err;
        }
    }));

    server.registerTool('get_build', {
        title: 'Get Build',
        description: 'The outcome of the latest build_flow request in a thread: Copilot\'s reply and ' +
            'what it did to the flow. Waits while Copilot is still working, up to wait_seconds.',
        inputSchema: {
            thread_id: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)
                .describe('The threadId from build_flow.'),
            wait_seconds: z.number().int().min(0).max(300).default(30)
                .describe('How long to wait for a running request to finish.')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ thread_id, wait_seconds }) => {
        const deadline = Date.now() + wait_seconds * 1000;
        for (;;) {
            const { messages, run } = await client.getCopilotConversation(thread_id);
            const outcome = outcomeFromConversation(thread_id, messages ?? [], run);
            if (outcome.status !== 'running' || Date.now() + POLL_INTERVAL_MS > deadline
                || currentCallSignal()?.aborted) {
                return textResult(present(outcome));
            }
            await pause(POLL_INTERVAL_MS);
        }
    }));

    server.registerTool('stop_build', {
        title: 'Stop Build',
        description: 'Stop Copilot\'s running build_flow request in a thread. What it saved so far ' +
            'stays; get_build shows the result.',
        inputSchema: {
            thread_id: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)
                .describe('The threadId from build_flow.')
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, safeHandler(async ({ thread_id }) => {
        const result = await client.stopCopilotRun(thread_id);
        return textResult({ threadId: thread_id, ...result, next: 'Call get_build to see where it stopped.' });
    }));
}
