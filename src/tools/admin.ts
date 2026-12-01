import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AclRule, AppmixerClient } from '../client.js';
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

    // ---- Tenant settings (Backoffice → System configuration) ----------------

    server.registerTool('list_tenant_settings', {
        title: 'List Tenant Settings',
        description: 'List the tenant\'s system settings changed from their defaults (limits, quotas, ' +
            'Copilot, SSO and others), plus the current flow and store limit rules. Values of ' +
            'secret-looking settings (API keys, tokens, secrets) are never shown. Admin only.',
        inputSchema: {
            search: z.string().optional().describe('Only settings whose key contains this text.')
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ search }) => {
        const settings = (await client.listTenantSettings())
            .filter(setting => !search || setting.key.toLowerCase().includes(search.toLowerCase()))
            .map(setting => ({ key: setting.key, value: maskSetting(setting.key, setting.value) }));
        return textResult({ count: settings.length, settings });
    }));

    server.registerTool('set_tenant_setting', {
        title: 'Set Tenant Setting',
        description: 'Set one system setting of the tenant, e.g. FLOW_LIMIT_RULES_ENABLED or ' +
            'STORAGE_QUOTA_RULES; keys are those of the Appmixer "System configuration" ' +
            'documentation. Appmixer validates known keys; an unknown key is stored but has no ' +
            'effect. Secrets (API keys, tokens, SSO certificates) are refused: set them in the ' +
            'Backoffice. Changes apply to the whole tenant at once: confirm with the user first. ' +
            'Admin only.',
        inputSchema: {
            key: z.string().min(1).describe('The setting\'s key, e.g. "FLOW_LIMIT_RULES_ENABLED".'),
            value: z.union([z.string(), z.number(), z.boolean(), z.record(z.string(), z.unknown()), z.array(z.unknown())])
                .describe('The new value. Objects and arrays are stored as JSON.')
        },
        annotations: { destructiveHint: true, idempotentHint: true }
    }, admin(async ({ key, value }) => {
        const name = key.trim();
        const plain = typeof value === 'boolean' || typeof value === 'number';
        const secrets = SECRET_KEY.test(name) && !plain ? [name] : secretFields(value);
        if (secrets.length) {
            throw new Error(`Refused: ${secrets.join(', ')} look${secrets.length === 1 ? 's' : ''} like ` +
                'a secret. Set it in the Backoffice (System configuration); secrets never go through ' +
                'the chat. Nothing was changed.');
        }
        const stored = await client.setTenantSetting(name, typeof value === 'string' ? value : JSON.stringify(value));
        return textResult({ key: stored.key ?? name, value: maskSetting(name, stored.value) });
    }));

    server.registerTool('delete_tenant_setting', {
        title: 'Reset Tenant Setting',
        description: 'Remove a system setting\'s stored value, so it falls back to its default. ' +
            'Confirm with the user first. Admin only.',
        inputSchema: {
            key: z.string().min(1).describe('The setting\'s key (see list_tenant_settings).')
        },
        annotations: { destructiveHint: true, idempotentHint: true }
    }, admin(async ({ key }) => {
        await client.deleteTenantSetting(key.trim());
        return textResult(`Setting ${key.trim()} reset to its default.`);
    }));

    // ---- Access control (Backoffice → ACL) ----------------------------------

    const aclType = z.enum(['routes', 'components'])
        .describe('"routes": what each role may do with flows; "components": which connectors and ' +
            'components each role may use.');

    server.registerTool('get_acl', {
        title: 'Get Access Rules',
        description: 'Show the tenant\'s access rules of one type: per role (a user scope such as ' +
            'admin, user, tester), the resource and the allowed or denied ("!" prefix) actions. ' +
            'Admin only.',
        inputSchema: { type: aclType },
        annotations: { readOnlyHint: true }
    }, admin(async ({ type }) => {
        const rules = await client.getAclRules(type);
        return textResult({ type, rules, vocabulary: ACL_VOCABULARY[type] });
    }));

    server.registerTool('update_acl', {
        title: 'Update Access Rules',
        description: 'Add, replace or remove access rules of one type. A rule is identified by its ' +
            'role and resource: an added rule replaces the existing one for the same pair. Changes ' +
            'apply to every user with that role: show the user the resulting rules and confirm ' +
            'first. Rules for the admin role cannot all be removed. Admin only.',
        inputSchema: {
            type: aclType,
            set: z.array(z.object({
                role: z.string().min(1),
                resource: z.string().min(1).describe('"flows" or "*" for routes; a component or ' +
                    'connector pattern such as "appmixer.slack.*" or "*" for components.'),
                action: z.array(z.string().min(1)).min(1).describe('E.g. ["read", "!delete"] or ["use"].'),
                attributes: z.array(z.string().min(1)).min(1).optional()
            })).default([]).describe('Rules to add or replace.'),
            remove: z.array(z.object({ role: z.string().min(1), resource: z.string().min(1) }))
                .default([]).describe('Rules to remove, by role and resource.')
        },
        annotations: { destructiveHint: true }
    }, admin(async ({ type, set, remove }) => {
        if (!set.length && !remove.length) throw new Error('Nothing to change: give `set` or `remove`.');
        const current = await client.getAclRules(type);
        const next = mergeAclRules(current, set, remove);
        if (!next.some(rule => rule.role === 'admin')) {
            throw new Error('Refused: no rule would be left for the admin role, which would lock ' +
                'administrators out. Nothing was changed.');
        }
        await client.setAclRules(type, next);
        return textResult({ type, before: current.length, after: next.length, rules: next });
    }));
}

/** What the Backoffice offers for each rule type (core's /acl/{type}/actions and /resources). */
const ACL_VOCABULARY = {
    routes: {
        resources: ['flows', '*'],
        actions: ['*', 'read', '!read', 'create', '!create', 'update', '!update', 'delete', '!delete', 'clone'],
        attributes: ['*']
    },
    components: {
        resources: 'a component or connector pattern, e.g. "*", "appmixer.slack.*", "appmixer.utils.http.GET"',
        actions: ['*', 'use', '!use'],
        attributes: ['non-private', 'private']
    }
};

/** `current` with the rules of `remove` dropped and those of `set` added or replaced (by role and resource). */
export function mergeAclRules(current: AclRule[], set: AclRule[], remove: { role: string; resource: string }[]): AclRule[] {
    const id = (rule: { role: string; resource: string }) => `${rule.role}\u0000${rule.resource}`;
    const drop = new Set([...remove, ...set].map(id));
    const kept = current.filter(rule => !drop.has(id(rule)));
    return [...kept, ...set.map(rule => ({ ...rule }))];
}

/** Paths of non-empty string values under secret-looking keys, anywhere in a JSON value. */
export function secretFields(value: unknown, path = ''): string[] {
    if (Array.isArray(value)) return value.flatMap((item, i) => secretFields(item, `${path}[${i}]`));
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, item]) => {
        const at = path ? `${path}.${key}` : key;
        if (SECRET_KEY.test(key) && typeof item === 'string' && item !== '') return [at];
        return secretFields(item, at);
    });
}

function maskDeep(value: unknown, key = ''): unknown {
    if (Array.isArray(value)) return value.map(item => maskDeep(item, key));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, maskDeep(item, k)]));
    }
    return typeof value === 'string' && value !== '' && SECRET_KEY.test(key) ? '(set, hidden)' : value;
}

/**
 * A stored tenant setting (always a string in core) as the model may see it.
 * Under a secret-looking key only flags and small numbers show; JSON values
 * are shown with their secret-looking fields hidden.
 */
export function maskSetting(key: string, value: unknown): unknown {
    if (typeof value !== 'string') return maskDeep(value, key);
    if (SECRET_KEY.test(key)) {
        return /^(true|false|\d{1,9})$/.test(value.trim()) ? value : value ? '(set, hidden)' : '(empty)';
    }
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
            return maskDeep(JSON.parse(trimmed));
        } catch {
            return value;
        }
    }
    return value;
}
