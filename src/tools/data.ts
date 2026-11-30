import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient } from '../client.js';
import { MAX_RESULT_CHARS, safeHandler, textResult, truncate } from '../format.js';

/**
 * Tools for the data a flow works with rather than the flow itself: data
 * stores, flow version snapshots and the modifier catalogue.
 */
export function registerDataTools(server: McpServer, client: AppmixerClient): void {

    // ---- Data stores ----------------------------------------------------

    server.registerTool('list_stores', {
        title: 'List Data Stores',
        description: 'List the user\'s Appmixer data stores. Flows read and write these through ' +
            'the appmixer.utils.storage components, which need the store\'s ID — look it up here ' +
            'rather than guessing it.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
    }, safeHandler(async () => {
        const stores = await client.listStores();
        return textResult({ count: stores.length, stores });
    }));

    server.registerTool('create_store', {
        title: 'Create Data Store',
        description: 'Create a data store the flows of this user can read and write.',
        inputSchema: { name: z.string().min(1).describe('Name of the new store.') },
        annotations: { destructiveHint: false }
    }, safeHandler(async ({ name }) => {
        return textResult(await client.createStore(name));
    }));

    server.registerTool('rename_store', {
        title: 'Rename Data Store',
        description: 'Rename a data store. Its ID does not change, so flows that use it keep working.',
        inputSchema: {
            store_id: z.string().min(1).describe('The ID of the store (see list_stores).'),
            name: z.string().min(1).describe('The new name.')
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, safeHandler(async ({ store_id, name }) => {
        await client.renameStore(store_id, name);
        return textResult(`Store ${store_id} renamed to "${name}".`);
    }));

    server.registerTool('delete_store', {
        title: 'Delete Data Store',
        description: 'Delete a data store with all its records. This cannot be undone, and flows ' +
            'that read or write the store will fail. Confirm with the user first, telling them how ' +
            'many records it holds (get_store_records returns `total`).',
        inputSchema: {
            store_id: z.string().min(1).describe('The ID of the store (see list_stores).')
        },
        annotations: { destructiveHint: true }
    }, safeHandler(async ({ store_id }) => {
        await client.deleteStore(store_id);
        return textResult(`Store ${store_id} deleted with all its records.`);
    }));

    server.registerTool('get_store_records', {
        title: 'Get Data Store Records',
        description: 'Read records of a data store: their keys, values and timestamps. Use it to ' +
            'see what a flow has stored, or to check the data a flow is about to read. `search` ' +
            'finds records by text in the key, or in the value when the value is plain text.',
        inputSchema: {
            store_id: z.string().min(1).describe('The ID of the store (see list_stores).'),
            search: z.string().min(1).optional().describe('Plain text to look for. Matches keys ' +
                '(case-sensitive) and text values (case-insensitive); values that are objects are ' +
                'not searched. `total` then counts the matches.'),
            limit: z.number().int().min(1).max(100).default(20),
            offset: z.number().int().min(0).default(0)
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ store_id, search, limit, offset }) => {
        const [records, total] = await Promise.all([
            client.getStoreRecords(store_id, { limit, offset, search }),
            client.getStoreRecordCount(store_id, search).catch(() => ({ count: undefined }))
        ]);
        const rows = records.map(record => ({
            key: record.key,
            value: record.value,
            updatedAt: record.updatedAt
        }));
        return textResult({ total: total.count, returned: rows.length, offset, records: rows });
    }));

    server.registerTool('set_store_record', {
        title: 'Set Data Store Record',
        description: 'Create or overwrite one record of a data store. `value` is stored as it is, ' +
            'so wrap a scalar in an object, e.g. {"value": "text"}. Useful for seeding data a ' +
            'flow will read, or correcting a record a flow wrote.',
        inputSchema: {
            store_id: z.string().min(1).describe('The ID of the store.'),
            key: z.string().min(1).describe('Record key; an existing key is overwritten.'),
            value: z.record(z.string(), z.unknown()).describe('The value object to store.')
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, safeHandler(async ({ store_id, key, value }) => {
        return textResult(await client.setStoreRecord(store_id, key, value));
    }));

    server.registerTool('delete_store_record', {
        title: 'Delete Data Store Record',
        description: 'Delete one record from a data store. This cannot be undone.',
        inputSchema: {
            store_id: z.string().min(1).describe('The ID of the store.'),
            key: z.string().min(1).describe('The key to delete.')
        },
        annotations: { destructiveHint: true }
    }, safeHandler(async ({ store_id, key }) => {
        await client.deleteStoreRecord(store_id, key);
        return textResult(`Record "${key}" deleted from store ${store_id}.`);
    }));

    server.registerTool('export_store', {
        title: 'Export Store',
        description: 'Export all records of a data store as JSON or CSV. Returns the content, or ' +
            'with save_to_files saves it to the user\'s file storage and returns the fileId (for a ' +
            'flow to send or import, or for the user to download in Studio).',
        inputSchema: {
            store_id: z.string().min(1).describe('The ID of the store (see list_stores).'),
            format: z.enum(['json', 'csv']).default('csv'),
            save_to_files: z.boolean().default(false)
        },
        annotations: { destructiveHint: false }
    }, safeHandler(async ({ store_id, format, save_to_files }) => {
        const { data } = await client.exportStore(store_id, format);
        if (save_to_files) {
            const filename = `store-${store_id}-${new Date().toISOString().slice(0, 10)}.${format}`;
            const file = await client.uploadFile(filename, data, format === 'csv' ? 'text/csv' : 'application/json');
            const metadata = (file.metadata ?? {}) as Record<string, unknown>;
            return textResult({ fileId: file.fileId ?? metadata.fileId, filename, bytes: data.length });
        }
        return textResult(truncate(data.toString('utf8'), MAX_RESULT_CHARS - 100));
    }));

    // ---- Flow versions --------------------------------------------------

    server.registerTool('list_flow_versions', {
        title: 'List Flow Versions',
        description: 'List saved versions of a flow, newest first. Versions are snapshots the ' +
            'flow can be rolled back to.',
        inputSchema: {
            id: z.string().min(1).describe('The ID of the flow.'),
            limit: z.number().int().min(1).max(100).default(20),
            offset: z.number().int().min(0).default(0)
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ id, limit, offset }) => {
        const result = await client.listFlowVersions(id, { limit, offset });
        const rows = (result.items || []).map(version => ({
            versionId: version.versionId,
            versionNumber: version.versionNumber,
            type: version.type,
            label: version.label,
            created: version.btime
        }));
        return textResult({ total: result.totalCount, returned: rows.length, versions: rows });
    }));

    server.registerTool('create_flow_version', {
        title: 'Create Flow Version',
        description: 'Snapshot the current state of a flow so it can be restored later. Take one ' +
            'before rewriting a flow you did not build — update_flow replaces the descriptor and ' +
            'there is no undo otherwise.',
        inputSchema: {
            id: z.string().min(1).describe('The ID of the flow.'),
            label: z.string().max(255).optional().describe('Label for the snapshot, e.g. "before adding Slack step".')
        },
        annotations: { destructiveHint: false }
    }, safeHandler(async ({ id, label }) => {
        return textResult(await client.createFlowVersion(id, label));
    }));

    server.registerTool('restore_flow_version', {
        title: 'Restore Flow Version',
        description: 'Roll a flow back to a saved version. The flow\'s current descriptor is ' +
            'replaced by the snapshot, so take a version of the current state first if you may ' +
            'want it back.',
        inputSchema: {
            id: z.string().min(1).describe('The ID of the flow.'),
            version_id: z.string().min(1).describe('The ID of the version (see list_flow_versions).')
        },
        annotations: { destructiveHint: true }
    }, safeHandler(async ({ id, version_id }) => {
        return textResult(await client.restoreFlowVersion(id, version_id));
    }));

    server.registerTool('get_flow_version', {
        title: 'Get Flow Version',
        description: 'Show a saved version of a flow and how it differs from the flow now: ' +
            'components added, removed or changed since. Use it to pick a version before ' +
            'restore_flow_version.',
        inputSchema: {
            id: z.string().min(1).describe('The ID of the flow.'),
            version_id: z.string().min(1).describe('The ID of the version (see list_flow_versions).'),
            include_descriptor: z.boolean().default(false).describe('Also return the version\'s full descriptor.')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ id, version_id, include_descriptor }) => {
        const [version, flow] = await Promise.all([client.getFlowVersion(id, version_id), client.getFlow(id)]);
        const descriptor = (version.flow ?? {}) as Record<string, unknown>;
        return textResult({
            versionId: version.versionId,
            versionNumber: version.versionNumber,
            type: version.type,
            label: version.label,
            created: version.btime,
            changesSinceVersion: diffDescriptors(descriptor, (flow.flow ?? {}) as Record<string, unknown>),
            descriptor: include_descriptor ? descriptor : undefined
        });
    }));

    server.registerTool('label_flow_version', {
        title: 'Label Flow Version',
        description: 'Give a saved version of a flow a label, e.g. "working before the CRM change".',
        inputSchema: {
            id: z.string().min(1).describe('The ID of the flow.'),
            version_id: z.string().min(1),
            label: z.string().min(1).max(255)
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, safeHandler(async ({ id, version_id, label }) =>
        textResult(await client.labelFlowVersion(id, version_id, label))));

    server.registerTool('delete_flow_version', {
        title: 'Delete Flow Version',
        description: 'Delete a saved version of a flow; the flow itself is not changed. It can no ' +
            'longer be restored. Confirm with the user first.',
        inputSchema: {
            id: z.string().min(1).describe('The ID of the flow.'),
            version_id: z.string().min(1)
        },
        annotations: { destructiveHint: true }
    }, safeHandler(async ({ id, version_id }) =>
        textResult(await client.deleteFlowVersion(id, version_id))));

    server.registerTool('clone_flow', {
        title: 'Clone Flow',
        description: 'Copy a flow, including its components and wiring. The copy is created ' +
            'stopped and its components have no accounts assigned unless connect_accounts is set. ' +
            'Cloning then editing the copy is the safe way to change a flow that is in use.',
        inputSchema: {
            id: z.string().min(1).describe('The ID of the flow to copy.'),
            prefix: z.string().optional().describe('Prefix for the copy\'s name, e.g. "Copy of ".'),
            connect_accounts: z.boolean().default(false)
                .describe('Carry the original\'s connected accounts over to the copy.'),
            version_id: z.string().min(1).optional()
                .describe('Copy this saved version of the flow instead of its current state.')
        },
        annotations: { destructiveHint: false }
    }, safeHandler(async ({ id, prefix, connect_accounts, version_id }) => {
        const body: Record<string, unknown> = {};
        if (prefix !== undefined) body.prefix = prefix;
        if (connect_accounts) body.connectAccounts = true;
        // The API answers with { cloneId }; report it as a flow ID so the
        // caller can use it with the flow tools without translating.
        const result = (version_id
            ? await client.cloneFlowVersion(id, version_id, body)
            : await client.cloneFlow(id, body)) as { cloneId?: string; flowId?: string };
        return textResult({
            flowId: result.cloneId ?? result.flowId,
            clonedFrom: id,
            fromVersion: version_id
        });
    }));

    // ---- Modifier catalogue ---------------------------------------------

    server.registerTool('try_modifier', {
        title: 'Try Modifier',
        description: 'Evaluate a field value with its variables and modifier functions against ' +
            'sample data, without running the flow (Studio: "Test" in the modifier editor). Use it ' +
            'to check a g_* chain before update_flow. Pass the field\'s lambda template and its ' +
            'modifiers entry exactly as in the descriptor.',
        inputSchema: {
            flow_id: z.string().min(1).describe('The flow the field belongs to (read for context).'),
            component_id: z.string().min(1).optional().describe('The component the field belongs to.'),
            template: z.string().describe('The field\'s value, e.g. "Hello {{{7f3c…}}}".'),
            modifiers: z.record(z.string(), z.object({
                variable: z.string(),
                functions: z.array(z.unknown()).default([])
            }).passthrough()).default({})
                .describe('The field\'s modifiers: placeholder UUID → { variable, functions }.'),
            sample: z.record(z.string(), z.unknown()).default({})
                .describe('Sample values by variable path, e.g. {"$.<componentId>.out.email": "a@b.test"}.')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ flow_id, component_id, template, modifiers, sample }) => {
        const result = await client.transformModifiers({
            template,
            modifiers,
            data: nestByPath(sample),
            context: { flowId: flow_id, componentId: component_id }
        });
        return textResult(result.errors ? { result: result.result, errors: result.errors } : { result: result.result });
    }));

    server.registerTool('list_modifiers', {
        title: 'List Modifiers',
        description: 'List the modifier functions available on this tenant — the `g_*` functions ' +
            'usable in a transform\'s `functions` array (g_length, g_jsonPath, g_formatDate …). ' +
            'Check here instead of assuming a function exists.',
        inputSchema: {
            category: z.string().optional()
                .describe('Filter by category, e.g. "text", "list", "date", "number", "object".'),
            search: z.string().optional().describe('Filter by name or description substring.')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ category, search }) => {
        const catalogue = await client.getModifiers();
        const needle = search?.toLowerCase();
        const rows = Object.entries(catalogue.modifiers || {})
            .map(([name, entry]) => ({
                name,
                label: entry.label,
                categories: entry.category,
                description: typeof entry.description === 'string'
                    ? truncate(entry.description, 200) : entry.description
            }))
            .filter(row => !category
                || (Array.isArray(row.categories) && row.categories.includes(category)))
            .filter(row => !needle
                || row.name.toLowerCase().includes(needle)
                || String(row.description ?? '').toLowerCase().includes(needle));
        return textResult({
            count: rows.length,
            categories: Object.keys(catalogue.categories || {}),
            modifiers: rows
        });
    }));
}

/** Which components a flow gained, lost or changed going from `before` to `after` (layout ignored). */
export function diffDescriptors(before: Record<string, unknown>, after: Record<string, unknown>) {
    const comparable = (component: unknown) => {
        if (!component || typeof component !== 'object') return JSON.stringify(component);
        const { x: _x, y: _y, ...rest } = component as Record<string, unknown>;
        return JSON.stringify(rest);
    };
    const label = (id: string, component: unknown) => {
        const c = (component ?? {}) as Record<string, unknown>;
        return { componentId: id, type: c.type, label: c.label };
    };
    const added = Object.keys(after).filter(id => !(id in before)).map(id => label(id, after[id]));
    const removed = Object.keys(before).filter(id => !(id in after)).map(id => label(id, before[id]));
    const changed = Object.keys(before)
        .filter(id => id in after && comparable(before[id]) !== comparable(after[id]))
        .map(id => label(id, after[id]));
    return { identical: !added.length && !removed.length && !changed.length, added, removed, changed };
}

/** {"$.a.b": 1} → {"$": {"a": {"b": 1}}}, the sample data shape the modifier test expects. */
export function nestByPath(values: Record<string, unknown>): Record<string, unknown> {
    const root: Record<string, unknown> = {};
    for (const [path, value] of Object.entries(values)) {
        const parts = path.split('.');
        let node = root;
        parts.slice(0, -1).forEach(part => {
            if (!node[part] || typeof node[part] !== 'object') node[part] = {};
            node = node[part] as Record<string, unknown>;
        });
        node[parts[parts.length - 1]] = value;
    }
    return root;
}
