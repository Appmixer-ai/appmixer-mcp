// Live E2E: flow authoring through Appmixer Copilot. build_flow creates a flow
// from a plain-language request, a second request in the same thread changes
// it, get_build reads the outcome back, and the flow is deleted.
//
// Requires APPMIXER_* env vars and Copilot enabled for the user; on a tenant
// without Copilot the suite says so and skips. Each run costs two Copilot turns.
// Usage: node test/e2e-copilot.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const BASE = process.env.APPMIXER_BASE_URL;
if (!BASE) throw new Error('APPMIXER_BASE_URL is required.');
const TURN_TIMEOUT_MS = 6 * 60_000;

const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    env: { ...process.env, TOOLS: 'api' },
    stderr: 'inherit'
});
const client = new Client({ name: 'e2e-copilot', version: '1.0.0' });
await client.connect(transport);

const call = async (name, args = {}, { allowError = false } = {}) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: TURN_TIMEOUT_MS });
    const text = result.content?.[0]?.text ?? '';
    if (result.isError && !allowError) throw new Error(`${name} failed: ${text}`);
    console.log(`-- ${name}: ${text.slice(0, 400).replace(/\n/g, ' ')}`);
    return text;
};

/** One build_flow request, followed with get_build until Copilot is done. */
const build = async (args) => {
    let outcome = JSON.parse(await call('build_flow', { ...args, wait_seconds: 120 }));
    const deadline = Date.now() + TURN_TIMEOUT_MS;
    while (outcome.status === 'running' && Date.now() < deadline) {
        outcome = JSON.parse(await call('get_build', { thread_id: outcome.threadId, wait_seconds: 60 }));
    }
    if (outcome.status !== 'done') throw new Error(`Copilot turn ended ${outcome.status}: ${JSON.stringify(outcome)}`);
    return outcome;
};

const token = process.env.APPMIXER_ACCESS_TOKEN || await (async () => {
    const auth = await fetch(`${BASE}/user/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: process.env.APPMIXER_USERNAME, password: process.env.APPMIXER_PASSWORD })
    });
    if (!auth.ok) throw new Error(`Tenant auth failed: ${auth.status}`);
    return (await auth.json()).token;
})();
const enabled = await fetch(`${BASE}/system-plugins/copilot/enabled`, { headers: { Authorization: `Bearer ${token}` } });
if (enabled.status === 404 || !(await enabled.json()).enabled) {
    console.log(`E2E COPILOT SKIPPED: Copilot is not enabled for this user (HTTP ${enabled.status}).`);
    await client.close();
    process.exit(0);
}

const EVENT = `mcp-e2e-copilot-${Date.now()}`;
let flowId;
try {
    const created = await build({
        request: `Create a flow named "${EVENT}". It starts on the app event "${EVENT}" whose data ` +
            'looks like {"msg": "hello"}, and then sets a variable called msg to the msg value of ' +
            'the event data. Use only Appmixer utility components; no third-party apps.'
    });
    flowId = created.flow?.flowId;
    if (!flowId || created.flow.saved !== true) throw new Error(`No flow saved: ${JSON.stringify(created)}`);

    const validation = JSON.parse(await call('validate_flow', { id: flowId }));
    if (validation.valid !== true) console.warn(`!! Copilot's flow does not validate: ${JSON.stringify(validation)}`);

    // A follow-up in the same thread changes the same flow and leaves a restore point.
    const changed = await build({
        request: 'Rename the step that sets the variable to "E2E step".',
        flow_id: flowId,
        thread_id: created.threadId
    });
    if (changed.flow?.flowId !== flowId) throw new Error(`The change went elsewhere: ${JSON.stringify(changed)}`);
    if (!changed.flow.snapshotVersionId) console.warn('!! No restore point reported for the change.');
    const { components } = JSON.parse(await call('get_flow', { id: flowId }));
    if (!JSON.stringify(components).includes('E2E step')) console.warn('!! The rename did not land.');

    const again = JSON.parse(await call('get_build', { thread_id: created.threadId, wait_seconds: 0 }));
    if (again.status !== 'done' || !again.reply) throw new Error(`get_build: ${JSON.stringify(again)}`);

    console.log('E2E COPILOT OK');
} finally {
    if (flowId) await call('delete_flow', { id: flowId }, { allowError: true });
    await client.close();
}
