import { withTimeout } from './cancellation.js';
import { ApiError } from './errors.js';
import type { Config } from './config.js';
import type { TenantInfo } from './tenant.js';

const TOKEN_EXPIRY_CLEARANCE_SECONDS = 60;
const DEFAULT_TIMEOUT_MS = 30_000;

interface RequestOptions {
    method?: string;
    body?: unknown;
    /** Sent as is instead of JSON (multipart uploads); fetch sets the Content-Type. */
    rawBody?: BodyInit;
    headers?: Record<string, string>;
    query?: Record<string, string | number | undefined>;
    timeoutMs?: number;
}

/** A downloaded file's bytes and the content type the tenant sent with them. */
export type AclType = 'routes' | 'components';

/** One ACL rule; `role` is a user scope (admin, user, tester or a custom one). */
export interface AclRule {
    role: string;
    resource: string;
    action: string[];
    attributes?: string[];
}

export interface UrlAlias {
    aliasId: string;
    alias: string;
    flowId?: string;
    componentId?: string;
    [key: string]: unknown;
}

/** Status of an integration background task (core's BackgroundTask). */
export interface IntegrationTask {
    status?: 'in_progress' | 'completed' | 'failed' | 'cancelled';
    stepsDone?: number;
    stepsTotal?: number;
    err?: string;
    data?: unknown;
}

export interface SwitchedContext {
    token: string;
    user: { id: string; contextType: 'personal' | 'group'; groupId?: string; groupName?: string };
}

export interface Download {
    data: Buffer;
    contentType?: string;
}

export interface GatewayToolFunction {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
}

export interface Gateway {
    flowId: string;
    componentId: string;
    webhook: string;
    tools: { type: string; function: GatewayToolFunction }[];
}

/**
 * What `GET /auth/{authType}/auth-url/{ticket}` returns, by auth type:
 * OAuth gives the provider's `authUrl`; API-key and password services give
 * core's own form page as `authUrl` plus the field definitions in `inputs`;
 * OAuth services that need data first (e.g. a subdomain) give a relative
 * `dataUrl` to core's pre-auth form.
 */
export interface AuthUrlResult {
    authUrl?: string;
    dataUrl?: string;
    inputs?: Record<string, unknown>;
    [key: string]: unknown;
}

/** `GET /auth/status/{ticket}`: the poll status core keeps for a connection in progress. */
export interface AuthStatus {
    finished?: boolean;
    error?: string | null;
    accountId?: string;
    service?: string;
    serviceLabel?: string;
    componentIds?: string[] | string | null;
    flowId?: string | null;
    [key: string]: unknown;
}

export interface FlowTestBody {
    componentId: string;
    inputData?: unknown;
    payload?: unknown;
    options?: Record<string, unknown>;
}

export interface CopilotChatBody {
    message: string;
    threadId?: string;
    flowId?: string;
}

export interface CopilotEvent {
    event: string;
    data: unknown;
}

/** The latest turn of a Copilot thread, as core keeps it (run-state.ts RunView). */
export interface CopilotRun {
    runId: string;
    status: 'running' | 'done' | 'error';
    stopped?: boolean;
    flowId?: string | null;
    flowResult?: Record<string, unknown>;
    error?: string;
    usage?: { inputTokens: number; outputTokens: number };
}

export interface CopilotConversation {
    threadId: string;
    messages: { role: 'user' | 'assistant'; content: string }[];
    run: CopilotRun | null;
}

/** Events after which a Copilot turn sends nothing more. */
const COPILOT_END_EVENTS = new Set(['done', 'stopped', 'error']);

/** SSE events are separated by a blank line; servers may use LF or CRLF. */
const SSE_BLOCK_SEPARATOR = /\r?\n\r?\n/;

function parseSseBlock(block: string): { event: string; data: unknown } | undefined {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length && event === 'message') return undefined; // Comment/heartbeat.
    const raw = dataLines.join('\n');
    try {
        return { event, data: JSON.parse(raw) };
    } catch {
        return { event, data: raw };
    }
}

/** Decode a JWT payload without verifying the signature (client-side expiry check only). */
export function jwtExpiresAt(token: string): number | undefined {
    try {
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        return typeof payload.exp === 'number' ? payload.exp : undefined;
    } catch {
        return undefined;
    }
}

export class AppmixerClient {

    private token?: string;
    private refreshPromise?: Promise<string>;
    private tenantInfo?: Promise<TenantInfo>;
    /** The user group this client acts in (switch_context); undefined is the personal context. */
    private groupId?: string;

    constructor(private readonly config: Pick<Config, 'baseUrl' | 'accessToken' | 'username' | 'password'>) {
        this.token = config.accessToken;
    }

    get baseUrl(): string {
        return this.config.baseUrl;
    }

    private tokenUsable(): boolean {
        if (!this.token) return false;
        const exp = jwtExpiresAt(this.token);
        if (exp === undefined) return false;
        return exp > Date.now() / 1000 + TOKEN_EXPIRY_CLEARANCE_SECONDS;
    }

    private canReauthenticate(): boolean {
        return Boolean(this.config.username && this.config.password);
    }

    /** Returns a valid token, re-authenticating with username/password when possible. */
    async ensureToken(): Promise<string> {
        if (this.tokenUsable()) return this.token as string;
        if (!this.canReauthenticate()) {
            if (this.token) return this.token; // Let the API decide; we cannot renew it anyway.
            throw new ApiError(
                'No usable access token and no credentials to authenticate with.',
                401, 'POST', `${this.config.baseUrl}/user/auth`);
        }
        return this.refreshToken();
    }

    private refreshToken(): Promise<string> {
        // Single-flight: concurrent calls share one login request.
        if (!this.refreshPromise) {
            this.refreshPromise = this.login().finally(() => {
                this.refreshPromise = undefined;
            });
        }
        return this.refreshPromise;
    }

    private async login(): Promise<string> {
        const url = `${this.config.baseUrl}/user/auth`;
        const response = await this.fetchWithTimeout(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                username: this.config.username,
                password: this.config.password
            })
        }, DEFAULT_TIMEOUT_MS);
        if (!response.ok) {
            throw new ApiError(
                `Authentication failed: ${response.status} ${response.statusText}`,
                response.status, 'POST', url, await safeJson(response));
        }
        const data = await response.json() as { token: string };
        this.token = data.token;
        // A login always yields a personal token; go back to the group the session switched to.
        if (this.groupId) {
            this.token = (await this.postSwitchContext(this.token, this.groupId)).token;
        }
        return this.token;
    }

    private async postSwitchContext(token: string, groupId: string | null): Promise<SwitchedContext> {
        const url = `${this.config.baseUrl}/auth/switch-context`;
        const response = await this.fetchWithTimeout(url, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ groupId })
        }, DEFAULT_TIMEOUT_MS);
        if (!response.ok) {
            throw new ApiError(`${response.status} ${response.statusText}`,
                response.status, 'POST', url, await safeJson(response));
        }
        return await response.json() as SwitchedContext;
    }

    /** Identifies whose data the client sees, for caches that depend on the user. */
    get contextKey(): string {
        return this.groupId ?? 'personal';
    }

    /**
     * Act as a user group's shared user (`groupId`) or as oneself again
     * (`null`): later calls see and create that context's flows, accounts and
     * data. The new token replaces the current one for this client only.
     */
    async switchContext(groupId: string | null): Promise<SwitchedContext> {
        const switched = await this.postSwitchContext(await this.ensureToken(), groupId);
        this.token = switched.token;
        this.groupId = groupId ?? undefined;
        return switched;
    }

    /** User groups the authenticated user can switch to. */
    getAvailableContexts() {
        return this.request<{ id: string; name: string; groupUserId: string; isDefault?: boolean }[]>(
            '/auth/available-contexts');
    }

    private async fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
        // Aborts on the request timeout or when the MCP client cancels the call.
        const { signal, done } = withTimeout(timeoutMs);
        try {
            return await fetch(url, { ...init, signal });
        } catch (err) {
            if (signal.aborted) {
                throw new ApiError(`Request aborted (timeout ${timeoutMs} ms or client cancellation)`,
                    undefined, init.method || 'GET', url);
            }
            throw new ApiError(`Network error: ${(err as Error).message}`, undefined,
                init.method || 'GET', url);
        } finally {
            done();
        }
    }

    /**
     * Perform an authenticated request. `path` may be a path relative to the
     * tenant base URL or an absolute URL (gateway webhooks).
     */
    async request<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
        const response = await this.send(path, options, true);
        const text = await response.text();
        try {
            return JSON.parse(text) as T;
        } catch {
            return text as T;
        }
    }

    /** Like `request`, but returns the raw bytes (file downloads). */
    async download(path: string, options: RequestOptions = {}): Promise<Download> {
        const response = await this.send(path, options, true);
        return {
            data: Buffer.from(await response.arrayBuffer()),
            contentType: response.headers.get('content-type') ?? undefined
        };
    }

    private async send(path: string, options: RequestOptions, allowRetry: boolean): Promise<Response> {
        const { method = 'GET', body, rawBody, headers, query, timeoutMs = DEFAULT_TIMEOUT_MS } = options;

        const url = new URL(/^https?:\/\//.test(path) ? path : `${this.config.baseUrl}${path}`);
        for (const [key, value] of Object.entries(query || {})) {
            if (value !== undefined) url.searchParams.set(key, String(value));
        }

        const token = await this.ensureToken();
        const init: RequestInit = {
            method,
            headers: {
                'Authorization': `Bearer ${token}`,
                ...(rawBody === undefined ? { 'Content-Type': 'application/json' } : {}),
                ...headers
            }
        };
        if (rawBody !== undefined) {
            init.body = rawBody;
        } else if (body !== undefined) {
            init.body = JSON.stringify(body);
        }

        const response = await this.fetchWithTimeout(url.toString(), init, timeoutMs);

        if (response.status === 401 && allowRetry && this.canReauthenticate()) {
            this.token = undefined;
            return this.send(path, options, false);
        }
        if (!response.ok) {
            const errorBody = await safeJson(response);
            throw new ApiError(
                `${response.status} ${response.statusText}`,
                response.status, method, url.toString(), errorBody);
        }
        return response;
    }

    /**
     * The tenant's core version and URLs from the unauthenticated root
     * endpoint. Cached for the lifetime of the client; a failed read is not
     * cached, so a later call retries.
     */
    getTenantInfo(): Promise<TenantInfo> {
        if (!this.tenantInfo) {
            const url = `${this.config.baseUrl}/`;
            this.tenantInfo = (async () => {
                const response = await this.fetchWithTimeout(url, { method: 'GET' }, DEFAULT_TIMEOUT_MS);
                if (!response.ok) {
                    throw new ApiError(`${response.status} ${response.statusText}`,
                        response.status, 'GET', url, await safeJson(response));
                }
                const body = await response.json() as Record<string, unknown>;
                const pick = (key: string) => typeof body[key] === 'string' ? body[key] as string : undefined;
                return {
                    name: pick('name'),
                    version: pick('version'),
                    tenantId: pick('tenantId'),
                    studioUrl: pick('studioUrl'),
                    integrationsUrl: pick('integrationsUrl')
                };
            })();
            this.tenantInfo.catch(() => { this.tenantInfo = undefined; });
        }
        return this.tenantInfo;
    }

    // ---- Domain methods -------------------------------------------------

    getFlows(options: { pattern?: string; filter?: string; limit?: number; offset?: number } = {}) {
        return this.request<Record<string, unknown>[]>('/flows', {
            query: {
                pattern: options.pattern,
                filter: options.filter,
                limit: options.limit,
                offset: options.offset,
                sort: 'mtime:-1',
                projection: '-thumbnail'
            }
        });
    }

    getFlow(id: string) {
        return this.request<Record<string, unknown>>(`/flows/${encodeURIComponent(id)}`);
    }

    deleteFlow(id: string) {
        return this.request(`/flows/${encodeURIComponent(id)}`, { method: 'DELETE' });
    }

    commandFlow(id: string, command: 'start' | 'stop') {
        return this.request(`/flows/${encodeURIComponent(id)}/coordinator`, {
            method: 'POST',
            body: { command }
        });
    }

    /** Verify the current credentials against the tenant; throws ApiError 401 when rejected. */
    getCurrentUser() {
        return this.request<Record<string, unknown>>('/user');
    }

    getTriggerUrl(componentId: string) {
        return this.request<unknown>(`/triggers/${encodeURIComponent(componentId)}/url`);
    }

    triggerComponent(
        flowId: string,
        componentId: string,
        options: { method?: string; body?: unknown; query?: Record<string, string> } = {}
    ) {
        const { method = 'POST', body, query } = options;
        return this.request(
            `/flows/${encodeURIComponent(flowId)}/components/${encodeURIComponent(componentId)}`,
            { method, body: method === 'GET' ? undefined : (body ?? {}), query });
    }

    sendAppEvent(event: string, data: unknown) {
        return this.request(
            `/plugins/appmixer/utils/appevents/events/${encodeURIComponent(event)}`,
            { method: 'POST', body: data ?? {} });
    }

    cloneFlow(id: string, body: Record<string, unknown> = {}) {
        return this.request<{ flowId: string }>(`/flows/${encodeURIComponent(id)}/clone`,
            { method: 'POST', body });
    }

    listFlowVersions(flowId: string, options: { limit?: number; offset?: number } = {}) {
        return this.request<{ items?: Record<string, unknown>[]; totalCount?: number }>(
            `/flows/${encodeURIComponent(flowId)}/versions`,
            { query: { limit: options.limit, offset: options.offset } });
    }

    createFlowVersion(flowId: string, label?: string) {
        return this.request<Record<string, unknown>>(
            `/flows/${encodeURIComponent(flowId)}/versions`,
            // 'manual' is the only type a user may create besides autosave.
            { method: 'POST', body: label ? { type: 'manual', label } : { type: 'manual' } });
    }

    restoreFlowVersion(flowId: string, versionId: string) {
        return this.request<Record<string, unknown>>(
            `/flows/${encodeURIComponent(flowId)}/versions/${encodeURIComponent(versionId)}/restore`,
            { method: 'POST' });
    }

    /** One version including its flow descriptor. */
    getFlowVersion(flowId: string, versionId: string) {
        return this.request<Record<string, unknown>>(
            `/flows/${encodeURIComponent(flowId)}/versions/${encodeURIComponent(versionId)}`);
    }

    labelFlowVersion(flowId: string, versionId: string, label: string) {
        return this.request<Record<string, unknown>>(
            `/flows/${encodeURIComponent(flowId)}/versions/${encodeURIComponent(versionId)}`,
            { method: 'PUT', body: { label } });
    }

    deleteFlowVersion(flowId: string, versionId: string) {
        return this.request<Record<string, unknown>>(
            `/flows/${encodeURIComponent(flowId)}/versions/${encodeURIComponent(versionId)}`,
            { method: 'DELETE' });
    }

    /** A new flow made from a version; takes the same options as cloneFlow. */
    cloneFlowVersion(flowId: string, versionId: string, body: Record<string, unknown>) {
        return this.request<{ cloneId?: string }>(
            `/flows/${encodeURIComponent(flowId)}/versions/${encodeURIComponent(versionId)}/clone`,
            { method: 'POST', body });
    }

    // ---- URL aliases: stable public webhook URLs that can be pointed at another trigger ----

    listUrlAliases() {
        return this.request<UrlAlias[]>('/url-aliases');
    }

    createUrlAlias(body: { alias: string; flowId: string; componentId: string }) {
        return this.request<UrlAlias>('/url-aliases', { method: 'POST', body });
    }

    updateUrlAlias(aliasId: string, body: { alias?: string; flowId?: string; componentId?: string }) {
        return this.request<UrlAlias>(`/url-aliases/${encodeURIComponent(aliasId)}`, { method: 'PUT', body });
    }

    deleteUrlAlias(aliasId: string) {
        return this.request(`/url-aliases/${encodeURIComponent(aliasId)}`, { method: 'DELETE' });
    }

    /** The public URL a URL alias answers on; it needs no token. */
    urlAliasUrl(alias: UrlAlias): string {
        return `${this.config.baseUrl}/invoke/webhook/${alias.aliasId}/${alias.alias}`;
    }

    // ---- Limits that apply to the user ----

    getStorageQuota() {
        return this.request<Record<string, unknown>>('/quota/storage');
    }

    getFlowLimits() {
        return this.request<Record<string, unknown>>('/quota/flows');
    }

    // ---- The user's own OAuth apps (custom client ID and secret for a connector) ----

    /** Core leaves the client secret out. */
    listUserServiceConfigs() {
        return this.request<Record<string, unknown>[]>('/user-service-config');
    }

    deleteUserServiceConfig(serviceId: string, configName: string) {
        return this.request(`/user-service-config/${encodeURIComponent(serviceId)}/${encodeURIComponent(configName)}`,
            { method: 'DELETE' });
    }

    listStores() {
        return this.request<{ storeId: string; name: string }[]>('/stores');
    }

    createStore(name: string) {
        return this.request<{ storeId: string }>('/stores', { method: 'POST', body: { name } });
    }

    renameStore(storeId: string, name: string) {
        return this.request(`/stores/${encodeURIComponent(storeId)}`, { method: 'PUT', body: { name } });
    }

    deleteStore(storeId: string) {
        return this.request(`/stores/${encodeURIComponent(storeId)}`, { method: 'DELETE' });
    }

    /**
     * `search` is matched as plain text against the key (case-sensitive) and
     * the value (case-insensitive) — but core runs the regex on the value
     * field as a whole, so object values never match (checked live). Without
     * `escapePattern` core would treat it as a regex.
     */
    getStoreRecords(storeId: string, options: { limit?: number; offset?: number; search?: string } = {}) {
        return this.request<Record<string, unknown>[]>('/store', {
            query: {
                storeId,
                limit: options.limit,
                offset: options.offset,
                ...(options.search ? { pattern: options.search, escapePattern: 'true' } : {})
            }
        });
    }

    getStoreRecordCount(storeId: string, search?: string) {
        return this.request<{ count?: number }>('/store/count', {
            query: { storeId, ...(search ? { pattern: search, escapePattern: 'true' } : {}) }
        });
    }

    /** The request body is stored as the record's value verbatim. */
    setStoreRecord(storeId: string, key: string, value: Record<string, unknown>) {
        return this.request<Record<string, unknown>>(
            `/store/${encodeURIComponent(storeId)}/${encodeURIComponent(key)}`,
            { method: 'POST', body: value });
    }

    deleteStoreRecord(storeId: string, key: string) {
        return this.request(
            `/store/${encodeURIComponent(storeId)}/${encodeURIComponent(key)}`, { method: 'DELETE' });
    }

    /** All records of a store as a JSON or CSV file. */
    exportStore(storeId: string, format: 'json' | 'csv') {
        return this.download(`/store/download/${encodeURIComponent(storeId)}`, { query: { format } });
    }

    getUnprocessedMessages(options: { flowId?: string; correlationId?: string; limit?: number; offset?: number } = {}) {
        return this.request<Record<string, unknown>[]>('/unprocessed-messages', {
            query: {
                flowId: options.flowId,
                correlationId: options.correlationId,
                limit: options.limit,
                offset: options.offset
            }
        });
    }

    getUnprocessedMessage(messageId: string) {
        return this.request<Record<string, unknown>>(
            `/unprocessed-messages/${encodeURIComponent(messageId)}`);
    }

    retryUnprocessedMessage(messageId: string) {
        return this.request(
            `/unprocessed-messages/${encodeURIComponent(messageId)}/retry`, { method: 'POST' });
    }

    deleteUnprocessedMessage(messageId: string) {
        return this.request(
            `/unprocessed-messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' });
    }

    /** Log records of a flow; `sort` defaults to core's oldest-first. */
    getLogs(flowId: string, options: {
        query?: string; size?: number; from?: number; sort?: string; includes?: string[];
    } = {}) {
        return this.request<{ hits?: Record<string, unknown>[]; nextFrom?: number }>('/logs', {
            query: {
                flowId,
                query: options.query,
                size: options.size,
                from: options.from,
                sort: options.sort,
                includes: options.includes?.join(',')
            }
        });
    }

    /** One whole log record; `index` and `id` come from a search hit's `_index` and `_id`. */
    getLog(index: string, id: string) {
        return this.request<{ _source?: Record<string, unknown> }>(
            `/logs/${encodeURIComponent(index)}/${encodeURIComponent(id)}`);
    }

    /** The user's message counts, running flows and used apps; dates are YYYY-MM-DD. */
    getTelemetry(options: { from?: string; to?: string } = {}) {
        return this.request<Record<string, unknown>>('/telemetry', { query: options });
    }

    getFlowTelemetry(flowId: string) {
        return this.request<{ totalCount?: number; totalSize?: number }>(
            `/telemetry/flows/${encodeURIComponent(flowId)}`);
    }

    /**
     * Files of a user. `userId` narrows the listing to that user: for an admin
     * token core otherwise returns every user's files.
     */
    listFiles(options: { userId?: string; limit?: number; offset?: number } = {}) {
        const filter = options.userId ? `userId:${options.userId}` : undefined;
        return Promise.all([
            this.request<Record<string, unknown>[]>('/files', {
                query: { filter, limit: options.limit, offset: options.offset, sort: 'uploadDate:-1' }
            }),
            this.request<{ count?: number }>('/files/count', { query: { filter } })
                .catch(() => ({ count: undefined }))
        ]).then(([files, total]) => ({ files, total: total.count }));
    }

    getFileMetadata(fileId: string) {
        return this.request<Record<string, unknown>>(`/files/metadata/${encodeURIComponent(fileId)}`);
    }

    downloadFile(fileId: string) {
        return this.download(`/files/${encodeURIComponent(fileId)}`, { timeoutMs: 120_000 });
    }

    /** Upload in one chunk, the way core's own tests do. The file is kept (archived) by default. */
    uploadFile(filename: string, data: Buffer, contentType = 'application/octet-stream') {
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(data)], { type: contentType }), filename);
        return this.request<Record<string, unknown>>('/files', {
            method: 'POST',
            rawBody: form,
            headers: {
                'uploader-file-name': filename,
                'uploader-chunk-size': String(data.length),
                'uploader-chunk-number': '0',
                'uploader-chunks-total': '1'
            },
            timeoutMs: 120_000
        });
    }

    deleteFile(fileId: string) {
        return this.request(`/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
    }

    getApps() {
        return this.request<Record<string, { name: string; label?: string; description?: string; category?: string }>>('/apps');
    }

    getComponents(app: string) {
        return this.request<Record<string, unknown>[]>('/apps/components', { query: { app } });
    }

    /** Start connecting an account: a ticket that ties the auth URL to its poll status. */
    createAuthTicket() {
        return this.request<{ ticket: string }>('/auth/ticket', { method: 'POST' });
    }

    /**
     * The URL the user opens to connect an account. `authType` is a component
     * type or a prefix of one; core aggregates the OAuth scopes of the
     * components it matches. `componentId` makes core assign the new account
     * to that component when the connection completes.
     */
    getAuthUrl(authType: string, ticket: string,
        options: { componentId?: string; flowId?: string; configName?: string } = {}) {
        return this.request<AuthUrlResult>(
            `/auth/${encodeURIComponent(authType)}/auth-url/${encodeURIComponent(ticket)}`,
            { query: { componentId: options.componentId, flowId: options.flowId, configName: options.configName } });
    }

    getAuthStatus(ticket: string) {
        return this.request<AuthStatus>(`/auth/status/${encodeURIComponent(ticket)}`);
    }

    renameAccount(accountId: string, displayName: string) {
        return this.request<Record<string, unknown>>(`/accounts/${encodeURIComponent(accountId)}`,
            { method: 'PUT', body: { displayName } });
    }

    /** Whether at least one of the account's tokens is still accepted by the service. */
    testAccount(accountId: string) {
        return this.request<{ ok?: boolean }>(`/accounts/${encodeURIComponent(accountId)}/test`,
            { method: 'POST' });
    }

    /** Revokes the account: its tokens are deleted and its components unassigned. */
    deleteAccount(accountId: string) {
        return this.request(`/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' });
    }

    getAccountFlows(accountId: string) {
        return this.request<{ flowId: string; name?: string }[]>(
            `/accounts/${encodeURIComponent(accountId)}/flows`);
    }

    getAccounts() {
        return this.request<Record<string, unknown>[]>('/accounts');
    }

    validateFlow(id: string) {
        return this.request<{ errors?: unknown[] }>(`/flows/${encodeURIComponent(id)}/validate`);
    }

    getFlowAccounts(flowId: string) {
        return this.request<Record<string, unknown>[]>(`/accounts/flow/${encodeURIComponent(flowId)}`);
    }

    assignAccount(componentId: string, accountId: string) {
        return this.request(
            `/auth/component/${encodeURIComponent(componentId)}/${encodeURIComponent(accountId)}`,
            { method: 'PUT' });
    }

    // ---- Copilot (gridd/plugins/copilot): flows are built by the tenant's Copilot ----

    /** Whether Copilot is configured on the tenant and enabled for this user's scope. */
    async isCopilotEnabled(): Promise<boolean> {
        try {
            const { enabled } = await this.request<{ enabled?: boolean }>('/system-plugins/copilot/enabled');
            return enabled === true;
        } catch (err) {
            // No Copilot plugin on this core.
            if (err instanceof ApiError && err.status === 404) return false;
            throw err;
        }
    }

    /**
     * One Copilot turn (POST /system-plugins/copilot/chat), read as Server-Sent Events until
     * the turn ends or `waitMs` passes. Leaving early is safe: core finishes
     * the turn on its own and keeps the outcome in the conversation
     * (getCopilotConversation). `onEvent` sees each event as it arrives.
     */
    async copilotChat(
        body: CopilotChatBody,
        waitMs: number,
        onEvent: (event: CopilotEvent) => void = () => {}
    ): Promise<{ events: CopilotEvent[]; ended: boolean }> {
        try {
            return await this.streamCopilotChat(body, waitMs, onEvent);
        } catch (err) {
            if (err instanceof ApiError && err.status === 401 && this.canReauthenticate()) {
                this.token = undefined;
                return this.streamCopilotChat(body, waitMs, onEvent);
            }
            throw err;
        }
    }

    private async streamCopilotChat(
        body: CopilotChatBody,
        waitMs: number,
        onEvent: (event: CopilotEvent) => void
    ): Promise<{ events: CopilotEvent[]; ended: boolean }> {
        const token = await this.ensureToken();
        const url = `${this.config.baseUrl}/system-plugins/copilot/chat`;
        const { signal, done: clearTimer } = withTimeout(waitMs);
        const events: CopilotEvent[] = [];
        let ended = false;
        try {
            let response: Response;
            try {
                response = await fetch(url, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Content-Type': 'application/json',
                        'Accept': 'text/event-stream'
                    },
                    body: JSON.stringify(body),
                    signal
                });
            } catch (err) {
                // The request went out, so the turn may well be running: report it as such.
                if (signal.aborted) return { events, ended };
                throw new ApiError(`Network error: ${(err as Error).message}`, undefined, 'POST', url);
            }
            if (!response.ok || !response.body) {
                throw new ApiError(`${response.status} ${response.statusText}`,
                    response.status, 'POST', url, await safeJson(response));
            }
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            try {
                while (!ended) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    let boundary;
                    while (!ended && (boundary = SSE_BLOCK_SEPARATOR.exec(buffer)) !== null) {
                        const block = buffer.slice(0, boundary.index);
                        buffer = buffer.slice(boundary.index + boundary[0].length);
                        const parsed = parseSseBlock(block);
                        if (!parsed) continue;
                        events.push(parsed);
                        onEvent(parsed);
                        ended = COPILOT_END_EVENTS.has(parsed.event);
                    }
                }
            } catch (err) {
                // Out of time or cancelled: the turn goes on in core; anything else is a fault.
                if (!signal.aborted) {
                    throw new ApiError(`Copilot stream failed: ${(err as Error).message}`, undefined, 'POST', url);
                }
            } finally {
                await reader.cancel().catch(() => undefined);
            }
        } finally {
            clearTimer();
        }
        return { events, ended };
    }

    /** A Copilot thread: its messages and the state of its latest turn. */
    getCopilotConversation(threadId: string) {
        return this.request<CopilotConversation>(`/system-plugins/copilot/conversations/${encodeURIComponent(threadId)}`);
    }

    /** Ask the running turn of a thread to stop; it stops at its next checkpoint. */
    stopCopilotRun(threadId: string) {
        return this.request<{ status?: string }>(`/system-plugins/copilot/chat/${encodeURIComponent(threadId)}/stop`,
            { method: 'POST' });
    }

    /**
     * Run a component test (POST /flows/:id/test) and collect the SSE result
     * events until test:done / test:error or the timeout elapses. Shares the
     * token lifecycle and error normalization of the regular request path.
     */
    async runFlowTest(
        flowId: string,
        body: FlowTestBody,
        overallTimeoutMs: number
    ): Promise<{ event: string; data: unknown }[]> {
        try {
            return await this.streamFlowTest(flowId, body, overallTimeoutMs);
        } catch (err) {
            if (err instanceof ApiError && err.status === 401 && this.canReauthenticate()) {
                this.token = undefined;
                return this.streamFlowTest(flowId, body, overallTimeoutMs);
            }
            throw err;
        }
    }

    private async streamFlowTest(
        flowId: string,
        body: FlowTestBody,
        overallTimeoutMs: number
    ): Promise<{ event: string; data: unknown }[]> {

        const token = await this.ensureToken();
        const url = `${this.config.baseUrl}/flows/${encodeURIComponent(flowId)}/test`;
        const { signal: controllerSignal, done: clearTimeoutTimer } = withTimeout(overallTimeoutMs);
        const controller = { signal: controllerSignal };
        const events: { event: string; data: unknown }[] = [];

        try {
            let response: Response;
            try {
                response = await fetch(url, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Content-Type': 'application/json',
                        'Accept': 'text/event-stream'
                    },
                    body: JSON.stringify(body),
                    signal: controller.signal
                });
            } catch (err) {
                throw controller.signal.aborted
                    ? new ApiError(`Request timed out after ${overallTimeoutMs} ms`, undefined, 'POST', url)
                    : new ApiError(`Network error: ${(err as Error).message}`, undefined, 'POST', url);
            }
            if (!response.ok || !response.body) {
                throw new ApiError(`${response.status} ${response.statusText}`,
                    response.status, 'POST', url, await safeJson(response));
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let finished = false;
            try {
                while (!finished) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    let boundary;
                    while (!finished && (boundary = SSE_BLOCK_SEPARATOR.exec(buffer)) !== null) {
                        const block = buffer.slice(0, boundary.index);
                        buffer = buffer.slice(boundary.index + boundary[0].length);
                        const parsed = parseSseBlock(block);
                        if (!parsed) continue;
                        events.push(parsed);
                        finished = parsed.event === 'test:done' || parsed.event === 'test:error';
                    }
                }
            } catch (err) {
                if (!controller.signal.aborted) {
                    throw new ApiError(`Test stream failed: ${(err as Error).message}`,
                        undefined, 'POST', url);
                }
                events.push({
                    event: 'client:timeout',
                    data: `No test result within ${overallTimeoutMs} ms; collected ${events.length} events.`
                });
            } finally {
                // We stop reading as soon as the terminal event arrives.
                await reader.cancel().catch(() => undefined);
            }
        } finally {
            clearTimeoutTimer();
        }
        return events;
    }

    // ---- Admin (Backoffice) — every route below needs the admin scope ----

    /** System-wide connector configurations (no user- or scope-specific ones). */
    listServiceConfigs() {
        return this.request<Record<string, unknown>[]>('/service-config');
    }

    /** A connector's configuration with its schema and validation errors, when the connector declares one. */
    getServiceConfigStatus(serviceId: string) {
        return this.request<{
            errors?: unknown[] | null;
            configurationSchema?: Record<string, unknown>;
            configurationValues?: Record<string, unknown>;
        }>(`/service-config/status/${encodeURIComponent(serviceId)}`);
    }

    /** Merges `values` into the system-wide configuration, creating it if needed. */
    updateServiceConfig(serviceId: string, values: Record<string, unknown>) {
        return this.request<Record<string, unknown>>(`/service-config/${encodeURIComponent(serviceId)}`,
            { method: 'PUT', body: values });
    }

    deleteServiceConfig(serviceId: string) {
        return this.request(`/service-config/${encodeURIComponent(serviceId)}`, { method: 'DELETE' });
    }

    listUsers(options: { pattern?: string; limit?: number; offset?: number } = {}) {
        return Promise.all([
            this.request<Record<string, unknown>[]>('/users', {
                query: { pattern: options.pattern, limit: options.limit, offset: options.offset }
            }),
            this.request<{ count?: number }>('/users/count', { query: { pattern: options.pattern } })
                .catch(() => ({ count: undefined }))
        ]).then(([users, total]) => ({ users, total: total.count }));
    }

    /**
     * Create a user as an admin. Core requires a password; callers pass one
     * nobody sees and send a reset email. The response carries the new user's
     * token, which callers must not pass on.
     */
    createUser(body: { username: string; email: string; password: string }) {
        return this.request<{ user?: Record<string, unknown>; token?: string; [key: string]: unknown }>(
            '/user', { method: 'POST', body });
    }

    /** Ask core to email the user a link to set their password; 503 when the tenant sends no email. */
    requestPasswordReset(email: string) {
        return this.request<{ message?: string }>('/user/forgot-password', { method: 'POST', body: { email } });
    }

    updateUser(userId: string, changes: { email?: string; username?: string; scope?: string[] }) {
        return this.request<Record<string, unknown>>(`/users/${encodeURIComponent(userId)}`,
            { method: 'PUT', body: changes });
    }

    deleteUser(userId: string) {
        return this.request<Record<string, unknown>>(`/users/${encodeURIComponent(userId)}`, { method: 'DELETE' });
    }

    listUserGroups() {
        return this.request<Record<string, unknown>[]>('/user-groups');
    }

    createUserGroup(name: string) {
        return this.request<Record<string, unknown>>('/user-groups', { method: 'POST', body: { name } });
    }

    addUserGroupMembers(groupId: string, userIds: string[]) {
        return this.request<unknown>(`/user-groups/${encodeURIComponent(groupId)}/members`,
            { method: 'POST', body: { userIds } });
    }

    removeUserGroupMember(groupId: string, userId: string) {
        return this.request(`/user-groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}`,
            { method: 'DELETE' });
    }

    /** Never forced: core refuses while the group still owns flows, accounts or data. */
    deleteUserGroup(groupId: string) {
        return this.request<unknown>(`/user-groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
    }

    /** Tenant settings stored in the database, plus defaults of the limit and quota rules. */
    listTenantSettings() {
        return this.request<{ key: string; value: string }[]>('/config', { query: { includeDefaults: 'true' } });
    }

    /** Core validates known keys; an unknown key is stored and has no effect. */
    setTenantSetting(key: string, value: string) {
        return this.request<{ key: string; value: string }>('/config', { method: 'POST', body: { key, value } });
    }

    /** Removes the stored value, so the setting falls back to its default. */
    deleteTenantSetting(key: string) {
        return this.request(`/config/${encodeURIComponent(key)}`, { method: 'DELETE' });
    }

    getAclRules(type: AclType) {
        return this.request<AclRule[]>(`/acl/${type}`);
    }

    /** Replaces the whole rule list of the type. */
    setAclRules(type: AclType, rules: AclRule[]) {
        return this.request<AclRule[]>(`/acl/${type}`, { method: 'POST', body: rules });
    }

    // ---- Integrations (templates published from a draft, instances users activate) ----

    /** Push the template's current version to its instances; a background task. */
    updateIntegrationInstances(flowId: string) {
        return this.request<{ ticket: string }>(
            `/integrations/${encodeURIComponent(flowId)}/update-integration-instances`, { method: 'POST', body: {} });
    }

    /** Delete the draft, the template and every instance; a background task. */
    deleteIntegration(flowId: string) {
        return this.request<{ ticket: string }>(`/integrations/${encodeURIComponent(flowId)}`, { method: 'DELETE' });
    }

    getIntegrationTask(ticket: string) {
        return this.request<IntegrationTask>(`/integrations/status/${encodeURIComponent(ticket)}`);
    }

    getGateways() {
        return this.request<Gateway[]>('/plugins/appmixer/ai/mcptools/gateways');
    }

    callGatewayTool(webhook: string, name: string, args: unknown) {
        return this.request(webhook, {
            method: 'POST',
            body: { function: { name, arguments: args } },
            timeoutMs: 130_000 // Gateway tool polling on the Appmixer side can take up to 120 s.
        });
    }
}

async function safeJson(response: Response): Promise<unknown> {
    try {
        return await response.json();
    } catch {
        return undefined;
    }
}
