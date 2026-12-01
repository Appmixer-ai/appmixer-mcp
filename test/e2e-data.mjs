// Live E2E for data stores, files and connected accounts through the MCP
// server: a store's whole life (create -> write -> search -> rename ->
// delete), a file's (upload -> list -> read -> delete), and read-only checks
// of the user's accounts and integrations. Creates nothing that outlives the run: the store
// and the file are deleted in `finally`, and no account is created, changed
// or deleted. Requires APPMIXER_* env vars.
// Usage: node test/e2e-data.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    env: { ...process.env, TOOLS: 'api' },
    stderr: 'inherit'
});
const client = new Client({ name: 'e2e-data', version: '1.0.0' });
await client.connect(transport);

const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content?.[0]?.text ?? '';
    if (result.isError) throw new Error(`${name} failed: ${text}`);
    console.log(`-- ${name}: ${text.slice(0, 160).replace(/\n/g, ' ')}`);
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
};
const assert = (condition, message) => {
    if (!condition) throw new Error(message);
};

const name = `mcp-e2e-${Date.now()}`;
const { storeId } = await call('create_store', { name });
assert(storeId, 'create_store returned no storeId');

try {
    await call('set_store_record', { store_id: storeId, key: 'order-1', value: { customer: 'Acme', total: 5 } });
    await call('set_store_record', { store_id: storeId, key: 'order-2', value: { customer: 'Globex', total: 7 } });
    await call('set_store_record', { store_id: storeId, key: 'a.b', value: { note: 'dot' } });

    const all = await call('get_store_records', { store_id: storeId });
    assert(all.total === 3 && all.returned === 3, `expected 3 records, got ${JSON.stringify(all)}`);

    const byKey = await call('get_store_records', { store_id: storeId, search: 'order-2' });
    assert(byKey.total === 1 && byKey.records[0].key === 'order-2',
        `search by key: ${JSON.stringify(byKey)}`);

    // Core matches the value only when it is plain text; set_store_record
    // always stores an object, so a value search finds nothing here. Pinned
    // so a change in core shows up.
    const byValue = await call('get_store_records', { store_id: storeId, search: 'Acme' });
    assert(byValue.total === 0, `object values are not searched by core: ${JSON.stringify(byValue)}`);

    // As a regex, "order.1" would match "order-1"; the search must be literal.
    const literal = await call('get_store_records', { store_id: storeId, search: 'order.1' });
    assert(literal.total === 0, `search must be literal, got ${JSON.stringify(literal)}`);

    // Export returns the records; saved to files it must be deleted again.
    const exported = await call('export_store', { store_id: storeId, format: 'csv' });
    assert(typeof exported === 'string' && exported.includes('order-1'), `export_store csv: ${exported}`);
    const saved = await call('export_store', { store_id: storeId, format: 'json', save_to_files: true });
    assert(saved.fileId, `export_store save_to_files: ${JSON.stringify(saved)}`);
    await call('delete_file', { file_id: saved.fileId });

    await call('delete_store_record', { store_id: storeId, key: 'a.b' });
    await call('rename_store', { store_id: storeId, name: `${name}-renamed` });
    const { stores } = await call('list_stores');
    const renamed = stores.find(store => store.storeId === storeId);
    assert(renamed?.name === `${name}-renamed`, `rename not visible: ${JSON.stringify(renamed)}`);
} finally {
    await call('delete_store', { store_id: storeId });
}
const { stores: after } = await call('list_stores');
assert(!after.some(store => store.storeId === storeId), 'store still listed after delete_store');

// Files: upload -> list -> read back -> delete. The name is unique per run,
// and the file is deleted in `finally`.
const csv = 'order,total\norder-1,5\norder-2,7\n';
const uploaded = await call('upload_file', { filename: `${name}.csv`, content: csv });
assert(uploaded.fileId, `upload_file: ${JSON.stringify(uploaded)}`);
try {
    const listed = await call('list_files', { limit: 50 });
    const entry = listed.files.find(file => file.fileId === uploaded.fileId);
    assert(entry, 'uploaded file not listed');
    assert(entry.bytes === Buffer.byteLength(csv) && entry.kept === true,
        `listed file: ${JSON.stringify(entry)}`);
    const read = await client.callTool({ name: 'read_file', arguments: { file_id: uploaded.fileId } });
    assert(!read.isError && read.content[0].text.endsWith(csv), `read_file: ${read.content[0].text}`);
} finally {
    await call('delete_file', { file_id: uploaded.fileId });
}
const afterFiles = await call('list_files', { limit: 50 });
assert(!afterFiles.files.some(file => file.fileId === uploaded.fileId), 'file still listed after delete_file');

// Accounts: read-only. The CI user may have none, so these checks run only
// when there is something to check.
const { accounts } = await call('list_accounts');
if (accounts.length) {
    const accountId = accounts[0].accountId;
    const tested = await call('test_account', { account_id: accountId });
    assert(typeof tested.valid === 'boolean', `test_account: ${JSON.stringify(tested)}`);
    const usage = await call('get_account_flows', { account_id: accountId });
    assert(Array.isArray(usage.flows), `get_account_flows: ${JSON.stringify(usage)}`);
} else {
    console.log('-- accounts: the user has none; test_account and get_account_flows skipped');
}

// Context, limits, URL aliases and own OAuth apps: read-only.
const context = await call('get_context');
assert(context.current?.type === 'personal' && Array.isArray(context.groups), `get_context: ${JSON.stringify(context)}`);
const limits = await call('get_limits');
assert(limits.storage && limits.flows, `get_limits: ${JSON.stringify(limits)}`);
const aliases = await call('list_url_aliases');
assert(Array.isArray(aliases.aliases), `list_url_aliases: ${JSON.stringify(aliases)}`);
const oauthApps = await call('list_oauth_apps');
assert(Array.isArray(oauthApps.apps), `list_oauth_apps: ${JSON.stringify(oauthApps)}`);

// Integrations: read-only. Checks the type filters the tool sends are ones
// core accepts; the user may have no integrations at all.
for (const kind of ['templates', 'drafts', 'instances']) {
    const listed = await call('list_integrations', { kind, limit: 5 });
    assert(Array.isArray(listed.integrations), `list_integrations ${kind}: ${JSON.stringify(listed)}`);
    const wrongType = listed.integrations.find(row => row.type !== { templates: 'integration-template',
        drafts: 'integration-draft', instances: 'integration-instance' }[kind]);
    assert(!wrongType, `list_integrations ${kind} returned a ${wrongType?.type}`);
}

await client.close();
console.log('E2E DATA OK');
