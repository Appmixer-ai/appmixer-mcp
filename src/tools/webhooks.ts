import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient, UrlAlias } from '../client.js';
import { safeHandler, textResult } from '../format.js';

/**
 * URL aliases: a stable public webhook URL that forwards to a trigger
 * component. A trigger's own URL (get_trigger_url) changes when the flow is
 * rebuilt or cloned; an alias can be pointed at the new trigger instead, so
 * the services calling it need no change.
 */
export function registerWebhookTools(server: McpServer, client: AppmixerClient): void {

    const describe = (alias: UrlAlias) => ({
        aliasId: alias.aliasId,
        alias: alias.alias,
        url: client.urlAliasUrl(alias),
        flowId: alias.flowId,
        componentId: alias.componentId
    });

    server.registerTool('list_url_aliases', {
        title: 'List URL Aliases',
        description: 'List the user\'s URL aliases: stable public webhook URLs, each forwarding to a ' +
            'trigger component of a flow.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
    }, safeHandler(async () => {
        const aliases = await client.listUrlAliases();
        return textResult({ count: aliases.length, aliases: aliases.map(describe) });
    }));

    server.registerTool('set_url_alias', {
        title: 'Set URL Alias',
        description: 'Create a stable public webhook URL for a trigger component (e.g. a Webhook ' +
            'trigger), or point an existing alias (alias_id) at another trigger, for example after ' +
            'cloning or rebuilding the flow, so callers keep using the same URL. Anyone with the URL ' +
            'can trigger the flow.',
        inputSchema: {
            flow_id: z.string().min(1).describe('The flow with the trigger component.'),
            component_id: z.string().min(1).describe('The trigger component (see get_flow).'),
            alias: z.string().min(5).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional()
                .describe('The readable part of the URL: lowercase letters, digits and dashes, at least ' +
                    '5 characters, e.g. "new-orders". Required when creating.'),
            alias_id: z.string().min(1).optional()
                .describe('An existing alias to repoint (see list_url_aliases); its URL stays unless alias changes it.')
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, safeHandler(async ({ flow_id, component_id, alias, alias_id }) => {
        if (alias_id) {
            const updated = await client.updateUrlAlias(alias_id,
                { flowId: flow_id, componentId: component_id, ...(alias ? { alias } : {}) });
            return textResult(describe({ ...updated, aliasId: updated.aliasId ?? alias_id }));
        }
        if (!alias) throw new Error('Give `alias` (the readable part of the new URL) to create an alias.');
        return textResult(describe(await client.createUrlAlias({ alias, flowId: flow_id, componentId: component_id })));
    }));

    server.registerTool('delete_url_alias', {
        title: 'Delete URL Alias',
        description: 'Delete a URL alias; calls to its URL fail from then on. The flow is not ' +
            'changed. Confirm with the user first.',
        inputSchema: {
            alias_id: z.string().min(1).describe('The alias to delete (see list_url_aliases).')
        },
        annotations: { destructiveHint: true }
    }, safeHandler(async ({ alias_id }) => {
        await client.deleteUrlAlias(alias_id);
        return textResult(`URL alias ${alias_id} deleted.`);
    }));
}
