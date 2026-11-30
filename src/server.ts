import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Config } from './config.js';
import { AppmixerClient } from './client.js';
import { registerApiTools } from './tools/api.js';
import { registerAuthoringTools } from './tools/authoring.js';
import { registerDataTools } from './tools/data.js';
import { registerAccountTools } from './tools/accounts.js';
import { registerRunTools } from './tools/runs.js';
import { registerFileTools } from './tools/files.js';
import { registerAdminTools } from './tools/admin.js';
import { registerIntegrationTools } from './tools/integrations.js';
import { registerContextTools } from './tools/context.js';
import { registerWebhookTools } from './tools/webhooks.js';
import { compatibilityWarning } from './tenant.js';
import { GatewayManager, type Logger } from './tools/gateway.js';
import { FLOW_AUTHORING_GUIDE } from './guide.js';
import { VERSION } from './version.js';
import { scopedServer, type Toolset } from './toolsets.js';

export { VERSION } from './version.js';

/** Instruction paragraphs per toolset; only enabled ones reach the client. */
const INSTRUCTION_PARTS: [Toolset | 'always', string][] = [
    ['always', `Tools for the Appmixer workflow-automation platform, operating on the
authenticated user's tenant. Calls act in the user's personal space unless
switch_context moved the session into a user group's shared space.`],
    ['flows', `- Flow IDs are not guessable: call list_flows first.
- get_flow without include_descriptor lists the flow's components and their IDs
  (needed by trigger_component); request the full descriptor only when you need
  the wiring details.`],
    ['authoring', `- To BUILD or MODIFY a flow: read get_flow_authoring_guide first, discover exact
  component types/ports/fields with list_apps + get_components, then create_flow,
  fix errors reported by validate_flow via update_flow, and finally start_flow.
  Never guess component types, port names or output variable paths — after
  creating the flow, get_flow_variables returns the exact variable paths and
  test_flow lets you dry-run a component with sample input before starting.`],
    ['accounts', `- Components of third-party apps need a connected account: check with
  get_flow_accounts; if none fits, call connect_account (never ask for keys or
  passwords in chat). If it returns a url, the user has not seen it: show it,
  end your turn, and call get_account_connection only after they say they are
  done. Bind other components with assign_account.`],
    ['insights', `- To find out why a flow misbehaves: list_flow_runs, then get_flow_logs with the
  run's correlation_id (errors_only for failures), get_log for a whole message,
  and list_unprocessed_messages for messages parked after an error.`],
    ['integrations', `- Integrations are flows offered to the tenant's users: a draft (edited like any
  flow), a published template, and the instances users activate. After changing
  a published integration, update_integration_instances rolls it out.`],
    ['admin', `- Admin tools act on the whole tenant (connector configuration, users, groups,
  tenant settings, access rules). Confirm with the user before any change.
  Secrets (connector secrets, API keys, passwords) never go through the chat:
  they are hidden when read and refused when written.`],
    ['mcpgateway', `- Additional tools may appear or disappear at runtime: any flow that contains a
  running "MCP Gateway" component contributes its connected tools to this server.`]
];

export function instructionsFor(tools: ReadonlySet<Toolset>): string {
    return INSTRUCTION_PARTS
        .filter(([set]) => set === 'always' || tools.has(set))
        .map(([, text]) => text)
        .join('\n\n');
}

export interface AppmixerMcpServer {
    server: McpServer;
    client: AppmixerClient;
    gatewayManager?: GatewayManager;
    start(): Promise<void>;
    stop(): void;
}

export function createAppmixerServer(config: Config, log: Logger): AppmixerMcpServer {

    const client = new AppmixerClient(config);
    const server = new McpServer(
        { name: 'appmixer', version: VERSION },
        { instructions: instructionsFor(config.tools) }
    );

    // Every module registers through a view that drops tools of disabled toolsets.
    const tools = scopedServer(server, config.tools);
    registerApiTools(tools, client);
    registerAuthoringTools(tools, client);
    registerDataTools(tools, client);
    registerAccountTools(tools, client);
    registerRunTools(tools, client);
    registerFileTools(tools, client);
    registerIntegrationTools(tools, client);
    registerWebhookTools(tools, client);
    registerContextTools(tools, client);
    registerAdminTools(tools, client);
    if (config.tools.has('authoring')) {
        server.registerResource(
            'flow-authoring-guide',
            'appmixer://guides/flow-authoring',
            {
                title: 'Appmixer Flow Authoring Guide',
                description: 'How to write a valid Appmixer flow descriptor JSON.',
                mimeType: 'text/markdown'
            },
            async (uri) => ({
                contents: [{ uri: uri.href, mimeType: 'text/markdown', text: FLOW_AUTHORING_GUIDE }]
            })
        );
    }

    let gatewayManager: GatewayManager | undefined;
    if (config.tools.has('mcpgateway')) {
        gatewayManager = new GatewayManager(server, client, log);
    }

    return {
        server,
        client,
        gatewayManager,
        async start() {
            // Warn early about a core older than supported; never block startup on it.
            client.getTenantInfo().then(info => {
                const warning = compatibilityWarning(info);
                if (warning) log(warning);
            }).catch(err => log('Could not read the tenant version from GET /.', err));
            // Load gateway tools before the client's first tools/list if possible,
            // but never fail server startup because of the gateway plugin.
            if (gatewayManager) {
                try {
                    await gatewayManager.start();
                } catch (err) {
                    log('Gateway manager failed to start; continuing with API tools only.', err);
                }
            }
        },
        stop() {
            gatewayManager?.stop();
        }
    };
}
