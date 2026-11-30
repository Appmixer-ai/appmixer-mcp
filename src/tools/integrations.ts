import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient, IntegrationTask } from '../client.js';
import { currentCallSignal, pause } from '../cancellation.js';
import { safeHandler, textResult } from '../format.js';

/**
 * Integrations: flows a tenant offers its own users through the Integrations
 * marketplace. Each one is three kinds of flow:
 *
 * - integration-draft: what the author edits in Studio
 * - integration-template: the published version; its `originFlowId` is the draft
 * - integration-instance: a user's activated copy; its `templateId` is the template
 *
 * Publishing a draft (draft → template, with wizard and shared accounts) is
 * done by Studio's client code and has no API of its own, so it is not here.
 */

export const INTEGRATION_KINDS = {
    drafts: 'integration-draft',
    templates: 'integration-template',
    instances: 'integration-instance'
} as const;

const POLL_INTERVAL_MS = 2_000;

function isoTime(value: unknown) {
    return typeof value === 'number' ? new Date(value).toISOString() : value;
}

export function describeIntegration(flow: Record<string, unknown>) {
    return {
        flowId: flow.flowId,
        name: flow.name,
        type: flow.type,
        stage: flow.stage,
        templateId: flow.templateId,
        draftId: flow.type === INTEGRATION_KINDS.templates ? flow.originFlowId : undefined,
        owner: flow.userId,
        // Templates are offered to users the author shared them with; empty means nobody yet.
        sharedWith: Array.isArray(flow.sharedWith) ? flow.sharedWith.length : undefined,
        updated: isoTime(flow.mtime)
    };
}

/** Wait for a background task to leave in_progress, up to `waitMs` or until the call is cancelled. */
async function waitForTask(client: AppmixerClient, ticket: string, waitMs: number): Promise<IntegrationTask> {
    const deadline = Date.now() + waitMs;
    for (;;) {
        const task = await client.getIntegrationTask(ticket);
        if (task.status !== 'in_progress' || Date.now() + POLL_INTERVAL_MS > deadline || currentCallSignal()?.aborted) {
            return task;
        }
        await pause(POLL_INTERVAL_MS);
    }
}

export function describeTask(ticket: string, task: IntegrationTask) {
    return {
        ticket,
        status: task.status ?? 'unknown',
        progress: task.stepsTotal ? `${task.stepsDone ?? 0}/${task.stepsTotal}` : undefined,
        error: task.err,
        details: task.data,
        next: task.status === 'in_progress'
            ? 'Still running; check again with get_integration_task.'
            : undefined
    };
}

const waitSeconds = z.number().int().min(0).max(60).default(20)
    .describe('How long to wait for the task to finish before returning its ticket.');

export function registerIntegrationTools(server: McpServer, client: AppmixerClient): void {

    server.registerTool('list_integrations', {
        title: 'List Integrations',
        description: 'List the tenant\'s integrations (flows offered to users in the Integrations ' +
            'marketplace): drafts the author edits, published templates, or the instances users ' +
            'activated. Give template_id to list the instances of one template. Drafts and ' +
            'templates are edited and published in Studio; get_flow, update_flow and the other ' +
            'flow tools work on a draft like on any flow.',
        inputSchema: {
            kind: z.enum(['templates', 'drafts', 'instances']).default('templates'),
            template_id: z.string().min(1).optional().describe('Only instances of this template.'),
            search: z.string().optional().describe('Text in the name.'),
            limit: z.number().int().min(1).max(100).default(20),
            offset: z.number().int().min(0).default(0)
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ kind, template_id, search, limit, offset }) => {
        const filters = [`type:${INTEGRATION_KINDS[template_id ? 'instances' : kind]}`];
        if (template_id) filters.push(`templateId:${template_id}`);
        const flows = await client.getFlows({ pattern: search, filter: filters.join(','), limit, offset });
        return textResult({
            kind: template_id ? 'instances' : kind,
            returned: flows.length,
            offset,
            note: flows.length === limit ? 'More may exist; increase offset to page.' : undefined,
            integrations: flows.map(describeIntegration)
        });
    }));

    server.registerTool('update_integration_instances', {
        title: 'Update Integration Instances',
        description: 'Roll a published template\'s current version out to every instance users ' +
            'activated from it (Studio: "Update instances"). Instances keep their wizard settings; ' +
            'running instances the new version would not validate for are skipped. Per-instance ' +
            'results are logged under the draft (get_flow_logs on the draft ID). Updating other ' +
            'users\' flows needs an admin token. Give the draft or the template ID. Confirm with ' +
            'the user first: it changes flows of other users.',
        inputSchema: {
            flow_id: z.string().min(1).describe('The integration draft or template ID (see list_integrations).'),
            wait_seconds: waitSeconds
        },
        annotations: { destructiveHint: true, idempotentHint: true }
    }, safeHandler(async ({ flow_id, wait_seconds }) => {
        const { ticket } = await client.updateIntegrationInstances(flow_id);
        return textResult(describeTask(ticket, await waitForTask(client, ticket, wait_seconds * 1000)));
    }));

    server.registerTool('delete_integration', {
        title: 'Delete Integration',
        description: 'Delete an integration completely: its draft, its published template and every ' +
            'instance users activated, which stops their flows. This cannot be undone. Give the ' +
            'draft or the template ID. Confirm with the user first and say how many instances ' +
            'will be removed (list_integrations with template_id).',
        inputSchema: {
            flow_id: z.string().min(1).describe('The integration draft or template ID.'),
            wait_seconds: waitSeconds
        },
        annotations: { destructiveHint: true }
    }, safeHandler(async ({ flow_id, wait_seconds }) => {
        const { ticket } = await client.deleteIntegration(flow_id);
        return textResult(describeTask(ticket, await waitForTask(client, ticket, wait_seconds * 1000)));
    }));

    server.registerTool('get_integration_task', {
        title: 'Get Integration Task',
        description: 'Check a running update_integration_instances or delete_integration task by its ticket.',
        inputSchema: {
            ticket: z.string().min(1),
            wait_seconds: waitSeconds
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ ticket, wait_seconds }) =>
        textResult(describeTask(ticket, await waitForTask(client, ticket, wait_seconds * 1000)))));
}
