// Live E2E: drives the full flow-authoring cycle through the MCP server
// against a real tenant: create -> validate -> start -> app event -> logs ->
// stop -> delete. Requires APPMIXER_* env vars.
// Usage: node test/e2e-authoring.mjs
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    env: { ...process.env, TOOLS: 'api' },
    stderr: 'inherit'
});
const client = new Client({ name: 'e2e-authoring', version: '1.0.0' });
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

// Discovery must work before authoring.
await call('list_apps', { category: 'utilities' });
await call('get_components', { app: 'appmixer.utils', component: 'appmixer.utils.controls.SetVariable' });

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
    const created = await call('create_flow', { name: `mcp-e2e-authoring-${Date.now()}`, flow });
    flowId = JSON.parse(created).flowId;

    const validation = JSON.parse(await call('validate_flow', { id: flowId }));
    if (validation.valid !== true) throw new Error(`Flow expected valid, got: ${JSON.stringify(validation)}`);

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

    // try_modifier: the field's own template and modifiers against a sample.
    const tried = JSON.parse(await call('try_modifier', {
        flow_id: flowId,
        component_id: action,
        template: `{{{${modifier}}}}`,
        modifiers: { [modifier]: { variable: `$.${trigger}.out.data.msg`, functions: [] } },
        sample: { [`$.${trigger}.out.data.msg`]: 'sampled' }
    }));
    if (tried.result !== 'sampled' || tried.errors) throw new Error(`try_modifier: ${JSON.stringify(tried)}`);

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

    console.log('E2E AUTHORING OK');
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
