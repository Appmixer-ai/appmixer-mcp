import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { withCallSignal } from './cancellation.js';
import { describeError } from './errors.js';

export const MAX_RESULT_CHARS = 20_000;

export function truncate(text: string, max: number): string {
    if (text.length <= max) return text;
    return `${text.slice(0, max)}\n… [truncated, ${text.length - max} characters omitted]`;
}

export function textResult(value: unknown, maxChars = MAX_RESULT_CHARS): CallToolResult {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    return { content: [{ type: 'text', text: truncate(text, maxChars) }] };
}

export function errorResult(err: unknown): CallToolResult {
    return { isError: true, content: [{ type: 'text', text: describeError(err) }] };
}

/** Extra argument the SDK passes to a tool handler: the cancellation signal and the call's ID. */
export interface HandlerExtra {
    signal?: AbortSignal;
    /** Lets a server-to-client request (elicitation) travel on this call's stream over HTTP. */
    requestId?: string | number;
    /** The call's metadata; a client that wants progress notifications sets progressToken. */
    _meta?: { progressToken?: string | number };
    /** Sends a notification tied to this call (progress). */
    sendNotification?: (notification: {
        method: 'notifications/progress';
        params: { progressToken: string | number; progress: number; total?: number; message?: string };
    }) => Promise<void>;
}

/**
 * Wrap a tool handler so any thrown error becomes an actionable isError result,
 * and the client's cancellation signal reaches the HTTP layer (see
 * `cancellation.ts`) without every handler having to pass it along.
 */
export function safeHandler<A>(
    handler: (args: A, extra: HandlerExtra) => Promise<CallToolResult>
): (args: A, extra?: HandlerExtra) => Promise<CallToolResult> {
    return async (args: A, extra?: HandlerExtra) => {
        try {
            return await withCallSignal(extra?.signal, () => handler(args, extra ?? {}));
        } catch (err) {
            if (extra?.signal?.aborted) {
                return errorResult(new Error('The call was cancelled by the client.'));
            }
            return errorResult(err);
        }
    };
}
