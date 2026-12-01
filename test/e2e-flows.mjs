// Live E2E: the life of a flow through the MCP server against a real tenant:
// validate -> dry-run -> start -> app event -> runs and logs -> versions ->
// URL alias -> stop -> delete. The fixture flow is created through the REST API:
// building flows is Copilot's job (build_flow, see e2e-copilot.mjs).
// Requires APPMIXER_* env vars.
// Usage: node test/e2e-flows.mjs
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    env: { ...process.env, TOOLS: 'api' },
    stderr: 'inherit'
});
const client = new Client({ name: 'e2e-flows', version: '1.0.0' });
await client.connect(transport);

const call = async (name, args = {}, { allowError = false } = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content?.[0]?.text ?? '';
    if (result.isError && !allowError) throw new Error(`${name} failed: ${text}`);
    console.log(`-- ${name}: ${text.slice(0, 200).replace(/\n/g, ' ')}`);
    return text;
};

const EVENT = `mcp-e2e-${Date.now()}`;
const trigger = randomUUID();
const action = randomUUID();
const modifier = randomUUID();

const BASE = process.env.APPMIXER_BASE_URL;
const token = process.env.APPMIXER_ACCESS_TOKEN || await (async () => {
    const auth = await fetch(`${BASE}/user/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: process.env.APPMIXER_USERNAME, password: process.env.APPMIXER_PASSWORD })
    });
    if (!auth.ok) throw new Error(`Tenant auth failed: ${auth.status}`);
    return (await auth.json()).token;
})();

await call('list_apps', { category: 'utilities' });

const flow = {
    [trigger]: {
        type: 'appmixer.utils.appevents.OnAppEvent',
        label: 'On E2E event',
        source: {},
        config: { properties: { event: EVENT, eventDataExample: '{"msg": "hello"}' } },
        x: 100, y: 200
    },
    [action]: {
        type: 'appmixer.utils.controls.SetVariable',
        label: 'Set message',
        source: { in: { [trigger]: ['out'] } },
        config: {
            transform: {
                in: {
                    [trigger]: {
                        out: {
                            type: 'json2new',
                            modifiers: {
                                variables: {
                                    [modifier]: { variable: `$.${trigger}.out.data.msg`, functions: [] }
                                }
                            },
                            lambda: {
                                variables: { ADD: [{ name: 'msg', type: 'text', text: `{{{${modifier}}}}` }] }
                            }
                        }
                    }
                }
            }
        },
        x: 300, y: 200
    }
};

let flowId;
let versionId;
let cloneId;
let aliasId;
try {
    const res = await fetch(`${BASE}/flows`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `mcp-e2e-flows-${Date.now()}`, flow })
    });
    if (!res.ok) throw new Error(`Creating the fixture flow failed: HTTP ${res.status} ${await res.text()}`);
    flowId = (await res.json()).flowId;

    const validation = JSON.parse(await call('validate_flow', { id: flowId }));
    if (validation.valid !== true) throw new Error(`Flow expected valid, got: ${JSON.stringify(validation)}`);

    // Dry-run the action with sample input before starting.
    const test = JSON.parse(await call('test_flow', {
        id: flowId,
        component_id: action,
        input_data: { in: { variables: { ADD: [{ name: 'msg', type: 'text', text: 'direct' }] } } },
        timeout_seconds: 30
    }));
    if (test.status !== 'completed') throw new Error(`test_flow status: ${test.status}`);

    await call('start_flow', { id: flowId });
    const status = JSON.parse(await call('get_flow_status', { id: flowId }));
    if (status.stage !== 'running') throw new Error(`Expected running, got ${status.stage}`);

    await call('send_app_event', { event: EVENT, data: { msg: 'hello from e2e' } });

    // Logs are indexed asynchronously; poll for the trigger's output message.
    let sawMessage = false;
    for (let i = 0; i < 15 && !sawMessage; i++) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        const logs = await call('get_flow_logs', { id: flowId });
        sawMessage = logs.includes('hello from e2e');
    }
    if (!sawMessage) throw new Error('Trigger output not found in flow logs.');

    // The event made one run; it must show up as such, and drilling into it
    // must reach the same message.
    const { runs } = JSON.parse(await call('list_flow_runs', { id: flowId }));
    if (!runs.length || !runs[0].correlationId) throw new Error(`No run listed: ${JSON.stringify(runs)}`);
    const run = JSON.parse(await call('get_flow_logs', {
        id: flowId, correlation_id: runs[0].correlationId, oldest_first: true
    }));
    if (!run.logs.length || run.logs.some(entry => entry.correlationId !== runs[0].correlationId)) {
        throw new Error(`correlation_id filter did not narrow to the run: ${JSON.stringify(run.logs)}`);
    }
    const withMessage = run.logs.find(entry => JSON.stringify(entry.message ?? '').includes('hello from e2e'));
    if (!withMessage?.logId) throw new Error('No logId on the record carrying the event.');
    const record = await call('get_log', { log_id: withMessage.logId });
    if (!record.includes('hello from e2e')) throw new Error('get_log did not return the whole record.');
    const errors = JSON.parse(await call('get_flow_logs', { id: flowId, errors_only: true }));
    if (errors.count !== 0) throw new Error(`Unexpected errors in a clean run: ${JSON.stringify(errors.logs)}`);

    const usage = JSON.parse(await call('get_usage', { flow_id: flowId }));
    if (typeof usage.messages !== 'number') throw new Error(`get_usage for a flow: ${JSON.stringify(usage)}`);
    const tenantUsage = JSON.parse(await call('get_usage'));
    if (!tenantUsage.runningFlows) throw new Error(`get_usage: ${JSON.stringify(tenantUsage)}`);

    // Versions: snapshot -> compare -> label -> clone from it -> delete.
    const snapshot = JSON.parse(await call('create_flow_version', { id: flowId, label: 'e2e' }));
    versionId = snapshot.versionId;
    const version = JSON.parse(await call('get_flow_version', { id: flowId, version_id: versionId }));
    if (!version.changesSinceVersion?.identical) throw new Error(`get_flow_version: ${JSON.stringify(version)}`);
    await call('label_flow_version', { id: flowId, version_id: versionId, label: 'e2e relabelled' });
    const clone = JSON.parse(await call('clone_flow', { id: flowId, version_id: versionId, prefix: 'e2e ' }));
    cloneId = clone.flowId;
    if (!cloneId) throw new Error(`clone_flow from a version: ${JSON.stringify(clone)}`);
    await call('delete_flow', { id: cloneId });
    cloneId = undefined;
    await call('delete_flow_version', { id: flowId, version_id: versionId });
    versionId = undefined;

    // URL alias: create -> listed -> delete.
    const alias = JSON.parse(await call('set_url_alias', {
        flow_id: flowId, component_id: trigger, alias: `mcp-e2e-${Date.now()}`
    }));
    aliasId = alias.aliasId;
    if (!alias.url?.includes('/invoke/webhook/')) throw new Error(`set_url_alias: ${JSON.stringify(alias)}`);
    const { aliases } = JSON.parse(await call('list_url_aliases'));
    if (!aliases.some(row => row.aliasId === aliasId)) throw new Error('set_url_alias: alias not listed');
    await call('delete_url_alias', { alias_id: aliasId });
    aliasId = undefined;

    console.log('E2E FLOWS OK');
} finally {
    if (aliasId) await call('delete_url_alias', { alias_id: aliasId }, { allowError: true });
    if (cloneId) await call('delete_flow', { id: cloneId }, { allowError: true });
    if (flowId && versionId) await call('delete_flow_version', { id: flowId, version_id: versionId }, { allowError: true });
    if (flowId) {
        await call('stop_flow', { id: flowId }, { allowError: true });
        await call('delete_flow', { id: flowId }, { allowError: true });
    }
    await client.close();
}
