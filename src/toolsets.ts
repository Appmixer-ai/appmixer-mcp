import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/**
 * Toolsets a server can be configured with (`TOOLS`), so a client registers
 * only what it needs: every tool schema lands in the model's context. Groups
 * follow what people do, not where the code lives:
 *
 * - flows: run and watch existing automations, versions, webhooks
 * - authoring: build and change flows
 * - accounts: connect and manage third-party accounts
 * - data: data stores and files
 * - insights: runs, logs, failed messages, usage
 * - integrations: templates offered to users, their instances, rolling out updates
 * - mcpgateway: tools published by MCP Gateway components (dynamic)
 * - admin: Backoffice tasks (connector configuration, users, groups, tenant
 *   settings, access rules); never
 *   in the default, because every tool there acts on the whole tenant
 */
export const TOOLSETS = ['flows', 'authoring', 'accounts', 'data', 'insights', 'integrations', 'mcpgateway', 'admin'] as const;
export type Toolset = typeof TOOLSETS[number];

/** Names that stand for several toolsets. `api` keeps its meaning from before the split. */
export const TOOLSET_ALIASES: Record<string, Toolset[]> = {
    api: ['flows', 'authoring', 'accounts', 'data', 'insights', 'integrations'],
    all: [...TOOLSETS]
};

export const DEFAULT_TOOLS = 'api,mcpgateway';

/**
 * The toolset of every static tool. `core` tools are always registered. A
 * tool missing here is a programming error, caught when the server starts
 * (and by the tests), so no tool silently escapes the configuration.
 */
export const TOOL_TOOLSET: Record<string, Toolset | 'core'> = {
    get_tenant_info: 'core',
    get_context: 'core',
    switch_context: 'core',

    list_flows: 'flows',
    get_flow: 'flows',
    get_flow_status: 'flows',
    start_flow: 'flows',
    stop_flow: 'flows',
    delete_flow: 'flows',
    clone_flow: 'flows',
    trigger_component: 'flows',
    read_component_trigger: 'flows',
    send_app_event: 'flows',
    get_trigger_url: 'flows',
    list_flow_versions: 'flows',
    create_flow_version: 'flows',
    restore_flow_version: 'flows',
    get_flow_version: 'flows',
    label_flow_version: 'flows',
    delete_flow_version: 'flows',
    list_url_aliases: 'flows',
    set_url_alias: 'flows',
    delete_url_alias: 'flows',

    get_flow_authoring_guide: 'authoring',
    list_apps: 'authoring',
    get_components: 'authoring',
    create_flow: 'authoring',
    update_flow: 'authoring',
    validate_flow: 'authoring',
    get_flow_variables: 'authoring',
    test_flow: 'authoring',
    get_component_options: 'authoring',
    list_modifiers: 'authoring',
    try_modifier: 'authoring',

    list_accounts: 'accounts',
    get_flow_accounts: 'accounts',
    assign_account: 'accounts',
    connect_account: 'accounts',
    get_account_connection: 'accounts',
    test_account: 'accounts',
    get_account_flows: 'accounts',
    rename_account: 'accounts',
    delete_account: 'accounts',
    list_oauth_apps: 'accounts',
    delete_oauth_app: 'accounts',

    list_stores: 'data',
    create_store: 'data',
    rename_store: 'data',
    delete_store: 'data',
    get_store_records: 'data',
    set_store_record: 'data',
    delete_store_record: 'data',
    export_store: 'data',
    list_files: 'data',
    read_file: 'data',
    upload_file: 'data',
    delete_file: 'data',

    get_flow_logs: 'insights',
    list_flow_runs: 'insights',
    get_log: 'insights',
    get_usage: 'insights',
    get_limits: 'insights',
    list_unprocessed_messages: 'insights',
    get_unprocessed_message: 'insights',
    retry_unprocessed_message: 'insights',
    delete_unprocessed_message: 'insights',

    list_integrations: 'integrations',
    update_integration_instances: 'integrations',
    delete_integration: 'integrations',
    get_integration_task: 'integrations',

    list_connector_configs: 'admin',
    get_connector_config: 'admin',
    set_connector_config: 'admin',
    delete_connector_config: 'admin',
    list_users: 'admin',
    create_user: 'admin',
    update_user: 'admin',
    delete_user: 'admin',
    list_user_groups: 'admin',
    create_user_group: 'admin',
    add_group_members: 'admin',
    remove_group_member: 'admin',
    delete_user_group: 'admin',
    list_tenant_settings: 'admin',
    set_tenant_setting: 'admin',
    delete_tenant_setting: 'admin',
    get_acl: 'admin',
    update_acl: 'admin'
};

/** Expand `TOOLS` names and aliases into toolsets; unknown names are an error, not a silent no-op. */
export function parseToolsets(value: string): Set<Toolset> {
    const result = new Set<Toolset>();
    const unknown: string[] = [];
    for (const raw of value.split(',')) {
        const name = raw.trim().toLowerCase();
        if (!name) continue;
        if (TOOLSET_ALIASES[name]) {
            TOOLSET_ALIASES[name].forEach(set => result.add(set));
        } else if ((TOOLSETS as readonly string[]).includes(name)) {
            result.add(name as Toolset);
        } else {
            unknown.push(name);
        }
    }
    if (unknown.length) {
        const known = [...TOOLSETS, ...Object.keys(TOOLSET_ALIASES)].join(', ');
        throw new Error(`Unknown TOOLS value(s): ${unknown.join(', ')}. Known: ${known}.`);
    }
    return result;
}

/**
 * A view of the server whose registerTool skips tools of disabled toolsets.
 * Everything else passes through, so the tool modules stay unaware of
 * toolsets (and keep access to `server.server` for elicitation).
 */
export function scopedServer(server: McpServer, enabled: ReadonlySet<Toolset>): McpServer {
    return new Proxy(server, {
        get(target, property, receiver) {
            if (property !== 'registerTool') return Reflect.get(target, property, receiver);
            return (name: string, ...rest: unknown[]) => {
                const toolset = TOOL_TOOLSET[name];
                if (!toolset) {
                    throw new Error(`Tool "${name}" has no toolset in TOOL_TOOLSET (src/toolsets.ts).`);
                }
                if (toolset !== 'core' && !enabled.has(toolset)) return undefined;
                return (target.registerTool as (...args: unknown[]) => unknown).call(target, name, ...rest);
            };
        }
    });
}
