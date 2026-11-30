import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient } from '../client.js';
import { safeHandler, textResult } from '../format.js';

/**
 * Group context: a user group owns flows, accounts and data through a shared
 * group user. Switching makes every later tool call act as that group user,
 * as Studio's context switcher does. Registered with every toolset.
 */
export function registerContextTools(server: McpServer, client: AppmixerClient): void {

    let current: { type: 'personal' | 'group'; groupId?: string; groupName?: string } = { type: 'personal' };

    server.registerTool('get_context', {
        title: 'Get Context',
        description: 'Show whether tools act in the user\'s personal space or in a user group\'s ' +
            'shared space, and the groups the user can switch to.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
    }, safeHandler(async () => {
        const groups = await client.getAvailableContexts();
        return textResult({
            current,
            groups: groups.map(group => ({ groupId: group.id, name: group.name, isDefault: group.isDefault }))
        });
    }));

    server.registerTool('switch_context', {
        title: 'Switch Context',
        description: 'Act in a user group\'s shared space, or back in the personal one. Every later ' +
            'call in this session then lists, creates and changes the flows, accounts, stores and ' +
            'files of that space. Tell the user which space you are in after switching.',
        inputSchema: {
            group_id: z.string().min(1).optional()
                .describe('The group to switch to (see get_context); omit to go back to the personal space.')
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, safeHandler(async ({ group_id }) => {
        const switched = await client.switchContext(group_id ?? null);
        current = switched.user.contextType === 'group'
            ? { type: 'group', groupId: switched.user.groupId, groupName: switched.user.groupName }
            : { type: 'personal' };
        return textResult({ current });
    }));
}
