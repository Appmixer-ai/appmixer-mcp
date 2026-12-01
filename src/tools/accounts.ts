import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AppmixerClient, AuthStatus, AuthUrlResult } from '../client.js';
import { currentCallSignal, pause } from '../cancellation.js';
import { ApiError } from '../errors.js';
import { safeHandler, textResult, type HandlerExtra } from '../format.js';
import { MIN_CORE_VERSION, compatibilityWarning, supportsCore } from '../tenant.js';
import { VERSION } from '../version.js';
import { maskConfig, serviceId } from './admin.js';

const POLL_INTERVAL_MS = 2_000;
const MAX_WAIT_SECONDS = 60;
/** Core keeps a ticket's status for about 10 minutes; nothing is worth waiting for after that. */
const TICKET_TTL_MS = 10 * 60_000;
/** After the user accepts the link, how long connect_account itself waits for the result. */
const ELICITED_WAIT_MS = 5 * 60_000;

type ConnectionKind = 'oauth' | 'form' | 'form-then-oauth';

/**
 * Where the user goes to finish the connection. Every one of these pages is
 * either the provider's or core's own minimal form: the user never needs
 * Studio, and credentials typed into a form never pass through the model.
 */
export function connectionTarget(baseUrl: string, result: AuthUrlResult): { kind: ConnectionKind; url: string } {
    if (typeof result.dataUrl === 'string') {
        // Relative to the API base URL, e.g. "auth-pre?ticket=…".
        const url = /^https?:\/\//.test(result.dataUrl)
            ? result.dataUrl
            : `${baseUrl}/${result.dataUrl.replace(/^\//, '')}`;
        return { kind: 'form-then-oauth', url };
    }
    if (typeof result.authUrl === 'string') {
        return { kind: result.inputs ? 'form' : 'oauth', url: result.authUrl };
    }
    throw new ApiError('The tenant returned no URL to connect the account with.', undefined, 'GET', baseUrl, result);
}

/** Field names and labels of a key-based form, without any values. */
function describeFields(inputs: Record<string, unknown> | undefined) {
    if (!inputs) return undefined;
    return Object.entries(inputs).map(([name, field]) => {
        const label = field && typeof field === 'object' ? (field as { name?: unknown }).name : undefined;
        return typeof label === 'string' && label !== name ? { name, label } : { name };
    });
}

function asList(value: AuthStatus['componentIds']): string[] {
    if (!value) return [];
    return Array.isArray(value) ? value : [value];
}

/** Read a ticket's status, turning core's 404 into an actionable message. */
async function readStatus(client: AppmixerClient, ticket: string): Promise<AuthStatus> {
    try {
        return await client.getAuthStatus(ticket);
    } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
            throw new Error('Unknown or expired ticket. Tickets expire about 10 minutes after ' +
                'connect_account; start again with connect_account.');
        }
        throw err;
    }
}

/** Poll until the connection finishes, the wait runs out or the call is cancelled. */
async function waitForStatus(client: AppmixerClient, ticket: string, waitMs: number): Promise<AuthStatus> {
    const deadline = Date.now() + waitMs;
    const signal = currentCallSignal();
    for (;;) {
        const status = await readStatus(client, ticket);
        if (status.finished || Date.now() + POLL_INTERVAL_MS > deadline || signal?.aborted) return status;
        await pause(POLL_INTERVAL_MS);
    }
}

/** The tool result for a status: pending, failed, or connected with the account. */
async function describeStatus(client: AppmixerClient, status: AuthStatus): Promise<Record<string, unknown>> {
    const service = status.serviceLabel ?? status.service;
    if (!status.finished) {
        return { status: 'pending', service };
    }
    if (status.error) {
        return {
            status: 'failed',
            service,
            error: status.error,
            next: 'Tell the user why it failed; start again with connect_account to retry.'
        };
    }
    const accountId = status.accountId === undefined ? undefined : String(status.accountId);
    let account: Record<string, unknown> | undefined;
    if (accountId) {
        // Best effort: the account's display name helps the user recognise it.
        const accounts = await client.getAccounts().catch(() => []);
        account = accounts.find(row => String(row.accountId ?? row.id) === accountId);
    }
    const assignedTo = asList(status.componentIds);
    return {
        status: 'connected',
        accountId,
        service: account?.service ?? status.service,
        name: account?.displayName ?? account?.name,
        assignedToComponents: assignedTo,
        next: assignedTo.length
            ? undefined
            : 'Assign the account to the components that need it with assign_account.'
    };
}

/**
 * The instruction that goes with a link the model has to relay. Tool results
 * are not shown to the user, and in testing models chained straight into
 * get_account_connection, so the user waited a minute for a link they never
 * saw. Hence the blunt wording.
 */
function relayInstruction(where: string): string {
    return `The user cannot see this tool result. In your reply, show the user the url above ` +
        `(${where}) and ask them to finish there, then END YOUR TURN. Do not call ` +
        'get_account_connection until the user says they are done.';
}

/**
 * Tools about the tenant itself and the third-party accounts its flows use.
 * Connecting an account is what kept "build a flow end to end without the
 * UI" out of reach: core supports it through tickets, and these tools drive
 * that flow, handing the user only the provider's (or core's) sign-in page.
 */
export function registerAccountTools(server: McpServer, client: AppmixerClient): void {

    server.registerTool('get_tenant_info', {
        title: 'Get Tenant Info',
        description: 'Describe the Appmixer tenant this server talks to: its appmixer-core version, ' +
            'tenant ID and Studio URL, the version of this MCP server, whether the core version ' +
            'is supported and whether Appmixer Copilot (needed by build_flow) is available. Use it when a tool fails in a way that suggests a missing endpoint, or ' +
            'when the user asks which tenant they are connected to.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
    }, safeHandler(async () => {
        const [info, copilot] = await Promise.all([
            client.getTenantInfo(),
            client.isCopilotEnabled().catch(() => 'unknown (the check failed)')
        ]);
        return textResult({
            apiUrl: client.baseUrl,
            ...info,
            copilotEnabled: copilot,
            mcpServerVersion: VERSION,
            minSupportedCoreVersion: MIN_CORE_VERSION,
            coreSupported: supportsCore(info.version) ?? 'unknown (the tenant did not report a version)',
            warning: compatibilityWarning(info)
        });
    }));

    server.registerTool('rename_account', {
        title: 'Rename Account',
        description: 'Change the display name of a connected account, e.g. to tell two Slack ' +
            'workspaces apart. Only the name in Appmixer changes, not the account at the service.',
        inputSchema: {
            account_id: z.string().min(1).describe('The ID of the account (see list_accounts).'),
            name: z.string().min(3).max(40).describe('The new display name, 3 to 40 characters.')
        },
        annotations: { destructiveHint: false, idempotentHint: true }
    }, safeHandler(async ({ account_id, name }) => {
        await client.renameAccount(account_id, name);
        return textResult(`Account ${account_id} renamed to "${name}".`);
    }));

    server.registerTool('test_account', {
        title: 'Test Account',
        description: 'Check whether a connected account still works, i.e. whether the service still ' +
            'accepts its credentials. Use it when a component fails with an authentication error. ' +
            'If it does not work, the user has to connect it again with connect_account.',
        inputSchema: {
            account_id: z.string().min(1).describe('The ID of the account (see list_accounts).')
        },
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, safeHandler(async ({ account_id }) => {
        const { ok } = await client.testAccount(account_id);
        return textResult(ok
            ? { accountId: account_id, valid: true }
            : {
                accountId: account_id,
                valid: false,
                next: 'The service no longer accepts this account. Connect it again with ' +
                    'connect_account, then assign the new account where the old one was used ' +
                    '(get_account_flows lists those flows).'
            });
    }));

    server.registerTool('get_account_flows', {
        title: 'Get Account Flows',
        description: 'List the flows that use a connected account. Check this before deleting or ' +
            'replacing an account.',
        inputSchema: {
            account_id: z.string().min(1).describe('The ID of the account (see list_accounts).')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ account_id }) => {
        const flows = await client.getAccountFlows(account_id);
        return textResult({ accountId: account_id, count: flows.length, flows });
    }));

    server.registerTool('delete_account', {
        title: 'Delete Account',
        description: 'Disconnect a third-party account: Appmixer deletes its stored credentials and ' +
            'unassigns it from every component, so flows that use it stop working. This cannot be ' +
            'undone. Check get_account_flows and confirm with the user first. The account at the ' +
            'service itself is not affected.',
        inputSchema: {
            account_id: z.string().min(1).describe('The ID of the account (see list_accounts).')
        },
        annotations: { destructiveHint: true }
    }, safeHandler(async ({ account_id }) => {
        // Name the flows that just lost the account, so the user knows what to fix.
        const flows = await client.getAccountFlows(account_id).catch(() => undefined);
        await client.deleteAccount(account_id);
        return textResult({
            accountId: account_id,
            deleted: true,
            affectedFlows: flows
        });
    }));

    server.registerTool('connect_account', {
        title: 'Connect Account',
        description: 'Connect a third-party account (Slack, Google, an API key, …) that flow ' +
            'components need. The user finishes in their browser — on the service\'s own sign-in ' +
            'page, or a short Appmixer form for API keys and passwords — so never ask them to paste ' +
            'keys or passwords into the chat. Where the MCP client can show a link to the user ' +
            'itself, this tool does so and waits for the result; otherwise it returns a `url` you ' +
            'must show the user, and a `ticket` for get_account_connection. Pass the component\'s ' +
            'full type so the account gets exactly the permissions that component needs, and its ' +
            'component_id to have the new account assigned to it automatically.',
        inputSchema: {
            type: z.string().min(1).describe('Component type the account is for, e.g. ' +
                '"appmixer.slack.list.SendChannelMessage" (see get_flow). A prefix ' +
                'such as "appmixer.slack" also works but requests the permissions of every component ' +
                'of that app.'),
            component_id: z.string().min(1).optional().describe('ID of a component in a flow; the ' +
                'new account is assigned to it when the connection completes.'),
            flow_id: z.string().min(1).optional().describe('ID of the flow the component is in.'),
            oauth_app: z.string().min(1).optional().describe('Name of the user\'s own OAuth app to ' +
                'sign in with instead of the tenant\'s (see list_oauth_apps).')
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    }, safeHandler(async ({ type, component_id, flow_id, oauth_app }, extra) => {
        const { ticket } = await client.createAuthTicket();
        const result = await client.getAuthUrl(type, ticket,
            { componentId: component_id, flowId: flow_id, configName: oauth_app });
        const target = connectionTarget(client.baseUrl, result);
        const where = target.kind === 'oauth'
            ? 'the service\'s sign-in page'
            : 'a short Appmixer form where they enter the credentials';
        const linkResult = (extraFields: Record<string, unknown> = {}): CallToolResult => textResult({
            ticket,
            url: target.url,
            kind: target.kind,
            fields: target.kind === 'form' ? describeFields(result.inputs) : undefined,
            ...extraFields,
            next: relayInstruction(where)
        });

        if (!server.server.getClientCapabilities()?.elicitation?.url) {
            return linkResult();
        }
        return elicitConnection(server, client, ticket, target.url, where, extra, linkResult);
    }));

    server.registerTool('get_account_connection', {
        title: 'Get Account Connection Result',
        description: 'Check, and optionally wait for, an account connection started by ' +
            'connect_account that returned a ticket. Call it after the user says they finished in ' +
            'the browser, not right after connect_account. Returns status "pending" (not finished ' +
            'yet), "failed" with the reason, or "connected" with the new accountId and the components ' +
            'it was assigned to. If no component was assigned, bind the account with assign_account.',
        inputSchema: {
            ticket: z.string().min(1).describe('The ticket returned by connect_account.'),
            wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(10).describe(
                'How long to wait for the user to finish before returning "pending". 0 checks once.')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ ticket, wait_seconds }) => {
        const status = await waitForStatus(client, ticket, wait_seconds * 1000);
        const described = await describeStatus(client, status);
        if (described.status === 'pending') {
            described.next = 'The user has not finished yet. Tell them, show the url from ' +
                'connect_account again, and end your turn; call this tool again when they say they are done.';
        }
        return textResult(described);
    }));

    server.registerTool('list_oauth_apps', {
        title: 'List Own OAuth Apps',
        description: 'List the user\'s own OAuth apps: a client ID and secret of their own for a ' +
            'connector, used instead of the tenant\'s when connect_account gets oauth_app. Secrets ' +
            'are never shown. Adding one needs the secret, so it is done in Studio.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
    }, safeHandler(async () => {
        const apps = await client.listUserServiceConfigs();
        return textResult({
            count: apps.length,
            apps: apps.map(app => ({
                service: app.serviceId,
                oauthApp: app.configName,
                settings: maskConfig(Object.fromEntries(Object.entries(app)
                    .filter(([key]) => !['serviceId', 'configName', 'userId'].includes(key))))
            }))
        });
    }));

    server.registerTool('delete_oauth_app', {
        title: 'Delete Own OAuth App',
        description: 'Delete one of the user\'s own OAuth apps. Accounts connected through it may ' +
            'stop refreshing their tokens. Confirm with the user first.',
        inputSchema: {
            service: z.string().min(1).describe('Connector ID, e.g. "appmixer:slack" (see list_oauth_apps).'),
            oauth_app: z.string().min(1).describe('The app\'s name (see list_oauth_apps).')
        },
        annotations: { destructiveHint: true }
    }, safeHandler(async ({ service, oauth_app }) => {
        await client.deleteUserServiceConfig(serviceId(service), oauth_app);
        return textResult(`OAuth app ${oauth_app} of ${serviceId(service)} deleted.`);
    }));
}

/**
 * Show the link through the client (MCP URL elicitation), then wait for the
 * connection here, so one tool call covers the whole exchange. The link is
 * the provider's or core's page, never a form inside the client, which is
 * what URL mode is for: credentials stay out of the client and the model.
 */
async function elicitConnection(
    server: McpServer,
    client: AppmixerClient,
    ticket: string,
    url: string,
    where: string,
    extra: HandlerExtra,
    linkResult: (extraFields?: Record<string, unknown>) => CallToolResult
): Promise<CallToolResult> {
    const elicitationId = randomUUID();
    let action: string;
    try {
        const answer = await server.server.elicitInput({
            mode: 'url',
            elicitationId,
            url,
            message: `Open this link to connect your account (${where}). Come back here when you are done.`
        }, { relatedRequestId: extra.requestId, signal: extra.signal, timeout: TICKET_TTL_MS });
        action = answer.action;
    } catch (err) {
        if (extra.signal?.aborted) throw err;
        // The client advertised URL elicitation but the request failed: fall back to the model.
        return linkResult({ elicitation: `failed: ${(err as Error).message}` });
    }
    if (action !== 'accept') {
        return textResult({
            status: action === 'decline' ? 'declined' : 'cancelled',
            next: 'The user did not open the link. Ask whether they want to connect the account; ' +
                'if so, call connect_account again.'
        });
    }

    const status = await waitForStatus(client, ticket, ELICITED_WAIT_MS);
    const described = await describeStatus(client, status);
    if (described.status === 'pending') {
        return linkResult({ status: 'pending' });
    }
    // Lets the client close or update its prompt; harmless if it ignores it.
    await server.server.createElicitationCompletionNotifier(elicitationId)().catch(() => undefined);
    return textResult(described);
}
