import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient } from '../client.js';
import { describeError } from '../errors.js';
import { safeHandler, textResult, truncate } from '../format.js';

async function validationSummary(client: AppmixerClient, flowId: string): Promise<unknown> {
    try {
        const result = await client.validateFlow(flowId);
        const errors = result?.errors || [];
        if (errors.length === 0) return { valid: true };
        return {
            valid: false,
            errors,
            hint: 'Ask build_flow (with this flow_id) to fix the reported errors.'
        };
    } catch (err) {
        // A validation call that fails is itself a problem — most often an
        // unknown component type, which the platform accepts on write and then
        // cannot validate. Report it as invalid rather than as a shrug.
        return {
            valid: false,
            error: describeError(err),
            hint: 'The flow could not be validated; most often a component type does not exist ' +
                'on this tenant. Ask build_flow (with this flow_id) to repair the flow.'
        };
    }
}

export function registerAuthoringTools(server: McpServer, client: AppmixerClient): void {

    server.registerTool('list_apps', {
        title: 'List Apps',
        description: 'List apps (connectors) available on this Appmixer tenant, e.g. "appmixer.utils", ' +
            '"appmixer.slack". To build a flow with them, use build_flow.',
        inputSchema: {
            search: z.string().optional().describe('Text in the app\'s name, label or description, e.g. "slack".'),
            category: z.string().optional().describe('Filter by category, e.g. "applications" or "utilities".'),
            limit: z.number().int().min(1).max(200).default(50),
            offset: z.number().int().min(0).default(0)
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ search, category, limit, offset }) => {
        const apps = await client.getApps();
        const needle = search?.toLowerCase();
        const matching = Object.values(apps)
            .filter(app => !category || app.category === category)
            .filter(app => !needle || [app.name, app.label, app.description]
                .some(text => typeof text === 'string' && text.toLowerCase().includes(needle)));
        const rows = matching.slice(offset, offset + limit).map(app => ({
            name: app.name,
            label: app.label,
            category: app.category,
            description: app.description ? truncate(app.description, 80) : undefined
        }));
        return textResult({ total: matching.length, returned: rows.length, offset, apps: rows });
    }));

    server.registerTool('list_accounts', {
        title: 'List Accounts',
        description: 'List third-party accounts (Slack, Google, …) connected by the authenticated ' +
            'Appmixer user. Components of connected apps need an account; connect a new one with ' +
            'connect_account, check one with test_account.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
    }, safeHandler(async () => {
        const accounts = await client.getAccounts();
        const rows = accounts.map(account => ({
            accountId: account.accountId ?? account.id,
            service: account.service,
            name: account.displayName ?? account.name,
            profile: account.profileInfo
        }));
        return textResult({ count: rows.length, accounts: rows });
    }));

    server.registerTool('test_flow', {
        title: 'Test Flow',
        description: 'Test-run a single component (and its downstream graph) of a flow without ' +
            'starting the flow. Provide the input data the component should receive; returns the ' +
            'outputs each component produced. The flow does not need to be running. Use this to ' +
            'verify a flow works before start_flow.',
        inputSchema: {
            id: z.string().min(1).describe('The ID of the flow.'),
            component_id: z.string().min(1)
                .describe('The component to inject test input into (typically the first action after the trigger, or the trigger itself with `payload`).'),
            input_data: z.record(z.string(), z.unknown()).optional()
                .describe('Input for the tested component, keyed by its inPort name, e.g. {"in": {"to": "x@example.com"}}.'),
            payload: z.record(z.string(), z.unknown()).optional()
                .describe('Webhook-style payload when testing a trigger component.'),
            timeout_seconds: z.number().int().min(5).max(120).default(30)
                .describe('How long to wait for the test to finish.')
        },
        annotations: { destructiveHint: false, openWorldHint: true }
    }, safeHandler(async ({ id, component_id, input_data, payload, timeout_seconds }) => {
        const events = await client.runFlowTest(id, {
            componentId: component_id,
            inputData: input_data,
            payload,
            options: { timeout: timeout_seconds * 1000 }
        }, timeout_seconds * 1000 + 10_000);

        const outputs = events
            .filter(e => e.event === 'component:output')
            .map(e => e.data as Record<string, unknown>)
            .map(d => ({ componentId: d.componentId, port: d.port, data: d.data }));
        const errors = events
            .filter(e => e.event === 'component:error' || e.event === 'test:error')
            .map(e => e.data);

        const doneEvent = events.find(e => e.event === 'test:done');
        const errorEvent = events.find(e => e.event === 'test:error');
        let status: unknown;
        if (doneEvent) {
            status = (doneEvent.data as Record<string, unknown>).status;
        } else if (errorEvent) {
            // The run failed server-side; reporting this as a timeout would send
            // the caller after the wrong fix.
            status = 'error';
        } else if (events.some(e => e.event === 'client:timeout')) {
            status = 'timeout';
        } else {
            status = 'incomplete';
        }
        return textResult({
            status,
            outputs,
            errors: errors.length ? errors : undefined,
            events: events.map(e => e.event)
        });
    }));

    server.registerTool('get_trigger_url', {
        title: 'Get Trigger URL',
        description: 'Get the public webhook URL of a trigger component (e.g. WebhookTrigger) in ' +
            'one of your flows. Use it to chain flows: another flow POSTs to this URL via ' +
            'appmixer.utils.http.Post — no credentials needed, the endpoint is public. The flow ' +
            'must be running for the webhook to actually accept requests.',
        inputSchema: {
            flow_id: z.string().min(1).describe('The ID of the flow the trigger belongs to.'),
            component_id: z.string().min(1).describe('The ID of the trigger component.')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ flow_id, component_id }) => {
        try {
            return textResult(await client.getTriggerUrl(component_id));
        } catch {
            // GET /triggers/:componentId/url 500s on current platform versions
            // (missing `return` in the route's pre-step, gridd/routes/trigger.js).
            // The URL is deterministic, so fall back to constructing it.
            return textResult({
                url: `${client.baseUrl}/flows/${encodeURIComponent(flow_id)}/components/${encodeURIComponent(component_id)}`
            });
        }
    }));

    server.registerTool('get_flow_accounts', {
        title: 'Get Flow Accounts',
        description: 'List which components of a flow require a connected third-party account and ' +
            'which account (if any) is assigned to them.',
        inputSchema: { id: z.string().min(1).describe('The ID of the flow.') },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ id }) => {
        return textResult(await client.getFlowAccounts(id));
    }));

    server.registerTool('assign_account', {
        title: 'Assign Account',
        description: 'Assign a connected third-party account (see list_accounts) to a component of ' +
            'a flow, so the component can authenticate against its service. The account must belong ' +
            'to the authenticated user and match the component\'s service.',
        inputSchema: {
            component_id: z.string().min(1).describe('The ID of the component (see get_flow).'),
            account_id: z.string().min(1).describe('The ID of the account (see list_accounts).')
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, safeHandler(async ({ component_id, account_id }) => {
        await client.assignAccount(component_id, account_id);
        return textResult(`Account ${account_id} assigned to component ${component_id}.`);
    }));

    server.registerTool('validate_flow', {
        title: 'Validate Flow',
        description: 'Validate an Appmixer flow server-side. Returns per-component errors (wrong ' +
            'port names, missing required fields, invalid variables). A flow must be valid to start.',
        inputSchema: { id: z.string().min(1).describe('The ID of the flow to validate.') },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ id }) => {
        return textResult(await validationSummary(client, id));
    }));
}
