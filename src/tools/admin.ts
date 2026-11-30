import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient } from '../client.js';
import { ApiError } from '../errors.js';
import { safeHandler, textResult } from '../format.js';

/**
 * Backoffice tasks (toolset `admin`, off by default; every route needs the
 * admin scope). Secrets never pass through the chat (decided 2026-11-30):
 * connector secrets are never returned and cannot be written here, and a new
 * user gets a password nobody sees plus an email to set their own.
 */

/** Configuration keys treated as secrets, by name: connectors do not mark them. */
export const SECRET_KEY = /secret|password|passwd|pwd|token|private|credential|signing|cert|salt|key/i;

const SECRET_HINT = 'Set secrets in the Backoffice (connector configuration); they never go ' +
    'through the chat.';

/** Connector IDs are stored with colons; accept the dotted form the catalogue uses too. */
export function serviceId(value: string): string {
    return value.trim().replace(/\./g, ':');
}

/**
 * A configuration as the model may see it: booleans and numbers as they are,
 * strings only under keys that do not look secret, everything else as "set".
 */
export function maskConfig(values: Record<string, unknown> | undefined): Record<string, unknown> {
    const masked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values ?? {})) {
        if (key === 'serviceId' || key === '_id') continue;
        if (value === null || value === undefined || value === '') {
            masked[key] = '(empty)';
        } else if (typeof value === 'boolean' || typeof value === 'number') {
            masked[key] = value;
        } else if (typeof value === 'string' && !SECRET_KEY.test(key)) {
            masked[key] = value;
        } else {
            masked[key] = '(set, hidden)';
        }
    }
    return masked;
}

/** A user record without anything the model does not need. */
export function describeUser(user: Record<string, unknown>) {
    return {
        id: user.id ?? user._id,
        username: user.username,
        email: user.email,
        scope: user.scope,
        type: user.type,
        sso: Boolean(user.sso),
        isActive: user.isActive,
        created: user.created
    };
}

function forbiddenHint(err: unknown): never {
    if (err instanceof ApiError && err.status === 403) {
        throw new Error('The tenant refused: this needs an Appmixer user with the admin scope.');
    }
    throw err;
}

export function registerAdminTools(server: McpServer, client: AppmixerClient): void {

    const admin = <A>(handler: (args: A) => Promise<ReturnType<typeof textResult>>) =>
        safeHandler<A>(args => handler(args).catch(forbiddenHint));

    // ---- Connector configuration ----------------------------------------

    server.registerTool('list_connector_configs', {
        title: 'List Connector Configurations',
        description: 'List the tenant-wide connector configurations (OAuth client IDs and other ' +
            'per-connector settings that let users connect accounts). Secret values are never ' +
            'shown, only that they are set. Admin only.',
        inputSchema: {
            search: z.string().optional().describe('Only connectors whose ID contains this text.')
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ search }) => {
        const configs = await client.listServiceConfigs();
        const rows = configs
            .filter(config => !search || String(config.serviceId).includes(search))
            .map(config => ({ serviceId: config.serviceId, values: maskConfig(config) }));
        return textResult({ count: rows.length, configs: rows });
    }));

    server.registerTool('get_connector_config', {
        title: 'Get Connector Configuration',
        description: 'Show one connector\'s tenant-wide configuration: which settings it declares, ' +
            'which are set, and what is missing or invalid. Use it when users cannot connect an ' +
            'account of that connector. Secret values are never shown. Admin only.',
        inputSchema: {
            service: z.string().min(1).describe('Connector ID, e.g. "appmixer:slack" or "appmixer.slack".')
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ service }) => {
        const id = serviceId(service);
        const status = await client.getServiceConfigStatus(id);
        const properties = (status.configurationSchema?.properties ?? {}) as Record<string, unknown>;
        const required = (status.configurationSchema?.required ?? []) as string[];
        const values = status.configurationValues ?? {};
        const missing = required.filter(key => values[key] === undefined || values[key] === '');
        return textResult({
            serviceId: id,
            values: maskConfig(values),
            declaredSettings: Object.keys(properties).length ? Object.keys(properties) : undefined,
            missingRequired: missing.length ? missing : undefined,
            errors: status.errors ?? undefined,
            note: status.configurationSchema
                ? undefined
                : 'This connector declares no configuration schema; OAuth connectors usually need ' +
                  'clientId and clientSecret.'
        });
    }));

    server.registerTool('set_connector_config', {
        title: 'Set Connector Configuration',
        description: 'Set non-secret settings of a connector\'s tenant-wide configuration, e.g. a ' +
            'clientId, a base URL or a sandbox flag. Merges into the existing configuration. ' +
            'Settings whose names look secret (secret, password, token, key, …) are refused: ' +
            `${SECRET_HINT} It changes how every user of the tenant connects to this service. Admin only.`,
        inputSchema: {
            service: z.string().min(1).describe('Connector ID, e.g. "appmixer:slack".'),
            values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
                .describe('Settings to set, e.g. {"clientId": "123.456"}.')
        },
        annotations: { destructiveHint: true, idempotentHint: true }
    }, admin(async ({ service, values }) => {
        const secret = Object.keys(values).filter(key => SECRET_KEY.test(key));
        if (secret.length) {
            throw new Error(`Refused: ${secret.join(', ')} look${secret.length === 1 ? 's' : ''} like ` +
                `a secret. ${SECRET_HINT} Nothing was changed.`);
        }
        const id = serviceId(service);
        await client.updateServiceConfig(id, values);
        return textResult({ serviceId: id, set: Object.keys(values) });
    }));

    server.registerTool('delete_connector_config', {
        title: 'Delete Connector Configuration',
        description: 'Remove a connector\'s tenant-wide configuration, secrets included. Users can no ' +
            'longer connect new accounts of that connector until it is configured again. Confirm ' +
            'with the user first. Admin only.',
        inputSchema: {
            service: z.string().min(1).describe('Connector ID, e.g. "appmixer:slack".')
        },
        annotations: { destructiveHint: true }
    }, admin(async ({ service }) => {
        const id = serviceId(service);
        await client.deleteServiceConfig(id);
        return textResult(`Configuration of ${id} deleted.`);
    }));

    // ---- Users ------------------------------------------------------------

    server.registerTool('list_users', {
        title: 'List Users',
        description: 'List the tenant\'s users with their scopes. Admin only.',
        inputSchema: {
            search: z.string().optional().describe('Text in the username or email.'),
            limit: z.number().int().min(1).max(100).default(20),
            offset: z.number().int().min(0).default(0)
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ search, limit, offset }) => {
        const { users, total } = await client.listUsers({ pattern: search, limit, offset });
        return textResult({ total, returned: users.length, offset, users: users.map(describeUser) });
    }));

    server.registerTool('create_user', {
        title: 'Create User',
        description: 'Create a tenant user. The user sets their own password from an email Appmixer ' +
            'sends them; no password is chosen or shown here. If the tenant cannot send email, the ' +
            'result says so and the password has to be set in the Backoffice. Admin only.',
        inputSchema: {
            email: z.string().email().describe('The user\'s email address.'),
            username: z.string().min(1).optional().describe('Defaults to the email address.'),
            scope: z.array(z.string()).optional()
                .describe('Scopes to grant, e.g. ["user"] or ["user", "admin"]. Defaults to the tenant\'s.')
        },
        annotations: { destructiveHint: false }
    }, admin(async ({ email, username, scope }) => {
        // A password nobody sees: the user replaces it through the reset email.
        const created = await client.createUser({
            email,
            username: username ?? email,
            password: randomBytes(24).toString('base64url')
        });
        const user = (created.user ?? created) as Record<string, unknown>;
        const id = String(user.id ?? user._id ?? '');
        if (scope?.length && id) {
            await client.updateUser(id, { scope });
        }
        let passwordEmail: string;
        try {
            await client.requestPasswordReset(email);
            passwordEmail = 'sent';
        } catch (err) {
            passwordEmail = err instanceof ApiError && err.status === 503
                ? 'not sent: the tenant has no email service configured. Set a password in the Backoffice.'
                : `not sent: ${(err as Error).message}`;
        }
        // The response also carries the new user's token; it is deliberately left out.
        return textResult({ user: describeUser({ ...user, scope: scope ?? user.scope }), passwordEmail });
    }));

    server.registerTool('update_user', {
        title: 'Update User',
        description: 'Change a user\'s email, username or scopes. Granting or removing "admin" changes ' +
            'what the user can do across the whole tenant: confirm with the user first. Admin only.',
        inputSchema: {
            user_id: z.string().min(1).describe('The user\'s ID (see list_users).'),
            email: z.string().email().optional(),
            username: z.string().min(1).optional(),
            scope: z.array(z.string()).optional().describe('The complete new list of scopes.')
        },
        annotations: { destructiveHint: true, idempotentHint: true }
    }, admin(async ({ user_id, email, username, scope }) => {
        if (email === undefined && username === undefined && scope === undefined) {
            throw new Error('Nothing to change: give email, username or scope.');
        }
        const updated = await client.updateUser(user_id, { email, username, scope });
        return textResult(describeUser(updated));
    }));

    server.registerTool('delete_user', {
        title: 'Delete User',
        description: 'Delete a user together with everything they own: flows (stopped first), ' +
            'connected accounts, data stores and files. This cannot be undone. Confirm with the ' +
            'user first and say what will be lost. Admin only.',
        inputSchema: {
            user_id: z.string().min(1).describe('The user\'s ID (see list_users).')
        },
        annotations: { destructiveHint: true }
    }, admin(async ({ user_id }) => {
        const result = await client.deleteUser(user_id);
        return textResult({ userId: user_id, deleted: true, ...result });
    }));

    // ---- User groups --------------------------------------------------------

    server.registerTool('list_user_groups', {
        title: 'List User Groups',
        description: 'List user groups with their members. A group is a shared space whose flows, ' +
            'accounts and data its members work on together. Admin only.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
    }, admin(async () => {
        const groups = await client.listUserGroups();
        return textResult({ count: groups.length, groups });
    }));

    server.registerTool('create_user_group', {
        title: 'Create User Group',
        description: 'Create a user group. Add members with add_group_members. Admin only.',
        inputSchema: { name: z.string().min(1).describe('The group\'s name.') },
        annotations: { destructiveHint: false }
    }, admin(async ({ name }) => textResult(await client.createUserGroup(name))));

    server.registerTool('add_group_members', {
        title: 'Add Group Members',
        description: 'Add users to a user group, giving them access to its flows, accounts and data. ' +
            'Admin only.',
        inputSchema: {
            group_id: z.string().min(1).describe('The group\'s ID (see list_user_groups).'),
            user_ids: z.array(z.string().min(1)).min(1).describe('IDs of users to add (see list_users).')
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, admin(async ({ group_id, user_ids }) => {
        const added = await client.addUserGroupMembers(group_id, user_ids);
        return textResult({ groupId: group_id, added });
    }));

    server.registerTool('remove_group_member', {
        title: 'Remove Group Member',
        description: 'Remove a user from a user group; they lose access to its flows, accounts and ' +
            'data. Admin only.',
        inputSchema: {
            group_id: z.string().min(1).describe('The group\'s ID.'),
            user_id: z.string().min(1).describe('The member\'s user ID.')
        },
        annotations: { destructiveHint: true, idempotentHint: true }
    }, admin(async ({ group_id, user_id }) => {
        await client.removeUserGroupMember(group_id, user_id);
        return textResult(`User ${user_id} removed from group ${group_id}.`);
    }));

    server.registerTool('delete_user_group', {
        title: 'Delete User Group',
        description: 'Delete an empty user group. Appmixer refuses while the group still owns flows, ' +
            'accounts, stores or files; the error lists them. Admin only.',
        inputSchema: {
            group_id: z.string().min(1).describe('The group\'s ID.')
        },
        annotations: { destructiveHint: true }
    }, admin(async ({ group_id }) => {
        const result = await client.deleteUserGroup(group_id);
        return textResult({ groupId: group_id, deleted: true, result });
    }));
}
