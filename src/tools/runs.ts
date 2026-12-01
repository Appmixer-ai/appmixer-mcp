import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient } from '../client.js';
import { safeHandler, textResult, truncate } from '../format.js';

const FLOW_ID = z.string().min(1).describe('The ID of the flow (see list_flows).');

/** Newest first: when debugging, the latest records are the ones that matter. */
export const NEWEST_FIRST = 'gridTimestamp:desc';

/** A search hit's reference for get_log: "<index>/<id>". */
export function logId(hit: Record<string, unknown>): string | undefined {
    return typeof hit._index === 'string' && typeof hit._id === 'string'
        ? `${hit._index}/${hit._id}`
        : undefined;
}

function timestampOf(hit: Record<string, unknown>): string | undefined {
    const value = hit.gridTimestamp ?? hit['@timestamp'];
    return typeof value === 'string' ? value : undefined;
}

export interface FlowRun {
    correlationId: string;
    startedAt?: string;
    endedAt?: string;
    records: number;
    errors: number;
    components: string[];
}

/**
 * Group log records into runs. One message entering a flow and everything it
 * causes shares a correlationId, which is what Studio's Insights shows as one
 * execution. Runs come out newest first.
 */
export function groupRuns(hits: Record<string, unknown>[]): FlowRun[] {
    const runs = new Map<string, FlowRun & { componentSet: Set<string> }>();
    for (const hit of hits) {
        const correlationId = hit.correlationId;
        if (typeof correlationId !== 'string' || !correlationId) continue;
        let run = runs.get(correlationId);
        if (!run) {
            run = { correlationId, records: 0, errors: 0, components: [], componentSet: new Set() };
            runs.set(correlationId, run);
        }
        run.records++;
        if (hit.severity === 'error') run.errors++;
        const at = timestampOf(hit);
        if (at && (!run.startedAt || at < run.startedAt)) run.startedAt = at;
        if (at && (!run.endedAt || at > run.endedAt)) run.endedAt = at;
        const component = hit.componentType;
        if (typeof component === 'string' && !run.componentSet.has(component)) {
            run.componentSet.add(component);
            run.components.push(component);
        }
    }
    return [...runs.values()]
        .map(({ componentSet: _unused, ...run }) => run)
        .sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
}

/** Build the Lucene query get_flow_logs sends, from its convenience filters and the raw query. */
export function logQuery(options: { query?: string; correlationId?: string; errorsOnly?: boolean }): string | undefined {
    const parts: string[] = [];
    if (options.correlationId) parts.push(`correlationId:"${options.correlationId.replace(/(["\\])/g, '\\$1')}"`);
    if (options.errorsOnly) parts.push('severity:error');
    if (options.query) parts.push(`(${options.query})`);
    return parts.length ? parts.join(' AND ') : undefined;
}

/**
 * What Insights shows in Studio: a flow's runs, one log record in full, and
 * usage numbers. Searching logs is get_flow_logs (api.ts).
 */
export function registerRunTools(server: McpServer, client: AppmixerClient): void {

    server.registerTool('list_flow_runs', {
        title: 'List Flow Runs',
        description: 'List recent runs (executions) of a flow, newest first: when each started and ' +
            'ended, how many log records and errors it produced, and which components it passed ' +
            'through. A run is everything one incoming message caused; it is identified by its ' +
            'correlationId, which get_flow_logs and list_unprocessed_messages accept to drill in. ' +
            'Built from the latest `scan` log records, so very old runs may be missing.',
        inputSchema: {
            id: FLOW_ID,
            limit: z.number().int().min(1).max(50).default(10).describe('Maximum number of runs.'),
            scan: z.number().int().min(10).max(500).default(200)
                .describe('How many of the latest log records to group into runs.')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ id, limit, scan }) => {
        const logs = await client.getLogs(id, {
            size: scan,
            sort: NEWEST_FIRST,
            includes: ['correlationId', 'gridTimestamp', '@timestamp', 'severity', 'componentType']
        });
        const hits = logs.hits || [];
        const runs = groupRuns(hits).slice(0, limit).map(run => ({
            ...run,
            status: run.errors ? 'error' : 'ok'
        }));
        return textResult({
            count: runs.length,
            scannedRecords: hits.length,
            runs,
            note: runs.length
                ? 'get_flow_logs with correlation_id shows one run\'s records; errors_only narrows to failures.'
                : 'No runs in the latest log records. A flow that has not received any message has no runs.'
        });
    }));

    server.registerTool('get_log', {
        title: 'Get Log Record',
        description: 'Read one log record in full: the whole message a component received or sent, ' +
            'and the error with its details. get_flow_logs shortens messages; use this when you need ' +
            'all of one.',
        inputSchema: {
            log_id: z.string().min(3).describe('The logId of a record from get_flow_logs.')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ log_id }) => {
        const slash = log_id.indexOf('/');
        if (slash <= 0 || slash === log_id.length - 1) {
            throw new Error('Invalid log_id: expected "<index>/<id>" as returned by get_flow_logs.');
        }
        const record = await client.getLog(log_id.slice(0, slash), log_id.slice(slash + 1));
        const source = { ...(record._source || {}) };
        // Messages are stored as JSON strings; parsed, they read better and truncate more usefully.
        for (const key of ['msg', 'err']) {
            if (typeof source[key] === 'string') {
                try {
                    source[key] = JSON.parse(source[key] as string);
                } catch {
                    // Plain text; keep it.
                }
            }
        }
        return textResult({ logId: log_id, ...source });
    }));

    server.registerTool('get_usage', {
        title: 'Get Usage',
        description: 'Usage numbers of the user\'s tenant account: messages processed in a period, ' +
            'running flows, active connectors and the apps used. With `flow_id`, the total number ' +
            'and size of messages that flow has processed.',
        inputSchema: {
            flow_id: z.string().min(1).optional().describe('Only this flow.'),
            from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
                .describe('Start date, YYYY-MM-DD; defaults to 30 days before `to` (not used with flow_id).'),
            to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
                .describe('End date, YYYY-MM-DD; defaults to today (not used with flow_id).')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ flow_id, from, to }) => {
        if (flow_id) {
            const stats = await client.getFlowTelemetry(flow_id);
            return textResult({ flowId: flow_id, messages: stats.totalCount, bytes: stats.totalSize });
        }
        // Core 6.5 answers 500 when either date is missing (Telemetry.getUsedApps
        // asserts both), so default to the last 30 days.
        const range = defaultRange(from, to);
        return textResult(await client.getTelemetry(range));
    }));

    server.registerTool('get_limits', {
        title: 'Get Limits',
        description: 'The limits that apply to the user and how much is used: storage quota ' +
            '(stores, files) and the number of flows and running flows. Check it when creating or ' +
            'starting a flow fails with a limit error.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
    }, safeHandler(async () => {
        const [storage, flows] = await Promise.all([
            client.getStorageQuota().catch(err => ({ unavailable: (err as Error).message })),
            client.getFlowLimits().catch(err => ({ unavailable: (err as Error).message }))
        ]);
        return textResult({ storage, flows });
    }));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Fill in a missing end (today) and start (30 days before the end), as YYYY-MM-DD in UTC. */
export function defaultRange(from?: string, to?: string, now = new Date()): { from: string; to: string } {
    const end = to ?? now.toISOString().slice(0, 10);
    const start = from ?? new Date(Date.parse(`${end}T00:00:00Z`) - 30 * DAY_MS).toISOString().slice(0, 10);
    return { from: start, to: end };
}

/** Shorten a log message for listings; get_log returns it whole. */
export function shortMessage(msg: unknown, max = 500): unknown {
    if (typeof msg === 'string') return truncate(msg, max);
    if (msg && typeof msg === 'object') {
        const text = JSON.stringify(msg);
        return text.length > max ? truncate(text, max) : msg;
    }
    return msg;
}
