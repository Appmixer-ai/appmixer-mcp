# Appmixer MCP

A [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server for the
[Appmixer](https://www.appmixer.com) workflow-automation platform. It lets LLM
clients (Claude, Cursor, VS Code, Windsurf, …) control and observe the flows of
an Appmixer tenant user, and dynamically exposes tools published by
"MCP Gateway" components running inside Appmixer flows.

## Requirements

- Node.js 20 or newer
- An Appmixer tenant and user account

## Getting started

Add the server to your MCP client. A typical configuration:

```json
{
  "mcpServers": {
    "appmixer": {
      "command": "npx",
      "args": ["appmixer-mcp"],
      "env": {
        "APPMIXER_BASE_URL": "https://api.YOUR_TENANT.appmixer.cloud",
        "APPMIXER_ACCESS_TOKEN": "<your-appmixer-access-token>"
      }
    }
  }
}
```

With Claude Code:

```bash
claude mcp add appmixer \
  -e APPMIXER_BASE_URL="https://api.YOUR_TENANT.appmixer.cloud" \
  -e APPMIXER_ACCESS_TOKEN="..." \
  -- npx appmixer-mcp
```

## Desktop bundle (MCPB)

For Claude Desktop users without Node.js, the server also ships as an `.mcpb`
bundle: download it, double-click, and fill in the tenant URL and token in the
install dialog (the token is stored in the OS keychain).

```bash
npm run build:mcpb     # -> dist/appmixer-mcp-<version>.mcpb
```

The bundle is the recommended install for Claude Desktop today, because
Desktop's remote-connector flow requires OAuth, which the server does not
implement yet (see [`docs/phase-3b-platform.md`](docs/phase-3b-platform.md)).
For every other client, prefer `npx appmixer-mcp` or the remote server below.

## Remote server (streamable HTTP)

Besides stdio, the same server runs as a remote MCP endpoint:

```bash
npx appmixer-mcp-http     # or: docker compose -f docker-compose.example.yml up -d
```

Two auth modes (`MCP_AUTH_MODE`, auto-detected by default):

- **`env`** — the server uses `APPMIXER_*` credentials from its environment and
  serves that single user to every caller. For personal/team self-hosting only;
  never expose publicly.
- **`bearer`** — every MCP client sends its own Appmixer access token:
  `Authorization: Bearer <token>`. Multi-user; sessions are bound to the token.
  Example: `claude mcp add --transport http appmixer https://your-host/mcp --header "Authorization: Bearer <token>"`.

HTTP-specific environment: `MCP_HTTP_PORT` (default 3000; falls back to
`PORT` when unset, for platforms that inject it), `MCP_HTTP_HOST`
(default 127.0.0.1; the Docker image listens on 0.0.0.0 — terminate TLS in a
reverse proxy in front), `MCP_ALLOWED_ORIGINS` (comma-separated Origin
allowlist for browser clients; empty = reject all browser origins),
`MCP_SESSION_IDLE_TIMEOUT` (seconds, default 14400), `MCP_MAX_SESSIONS`
(default 200; further sessions get 429) and `MCP_RATE_LIMIT_PER_MINUTE`
(session attempts per client address, default 30, 0 disables).
Health check: `GET /healthz`.

Note: claude.ai custom connectors require OAuth and cannot send bearer headers —
that flow is tracked in [`docs/phase-3b-platform.md`](docs/phase-3b-platform.md).

## Configuration

| Variable | Description |
|---|---|
| `APPMIXER_BASE_URL` | **Required.** Your Appmixer tenant API URL, e.g. `https://api.YOUR_TENANT.appmixer.cloud`. |
| `APPMIXER_ACCESS_TOKEN` | Appmixer access token (JWT). Recommended over username/password. |
| `APPMIXER_USERNAME` | Appmixer username — only needed when no token is provided, or to let the server renew expired tokens automatically. |
| `APPMIXER_PASSWORD` | Appmixer password (see above). |
| `TOOLS` | Enabled toolsets, comma-separated: `flows`, `authoring`, `accounts`, `data`, `insights`, `integrations`, `mcpgateway`, `admin`; `api` is the first six, `all` everything. Default `api,mcpgateway`. See [Tools](#tools). |

### Authentication notes

- Prefer `APPMIXER_ACCESS_TOKEN`. Tokens expire (`GRIDD_JWT_TOKEN_EXP` system
  setting, `30d` by default) — when username/password are also provided, the
  server re-authenticates automatically on expiry.
- Consider a dedicated non-admin Appmixer user for MCP access so the token's
  capabilities are limited by ACL.

## Tools
Tools come in toolsets, chosen with `TOOLS` (comma-separated). The default,
`api,mcpgateway`, enables everything but `admin`; `api` stands for the six toolsets below.
Every tool schema costs context in each conversation, so a client that only
watches flows can run with `TOOLS=flows,insights`. Sizes as measured from
`tools/list` (tokens estimated as characters / 4):

| Toolset | Tools | ≈ Tokens |
|---|---|---|
| `flows` | 20 | 3,200 |
| `authoring` | 6 | 1,200 |
| `accounts` | 11 | 2,000 |
| `data` | 12 | 1,800 |
| `insights` | 9 | 1,700 |
| `integrations` | 4 | 900 |
| `mcpgateway` | dynamic | — |
| `admin` | 18 | 3,100 |

`admin` is never part of the default or of `api`: it needs a token with the
admin scope and acts on the whole tenant, so enable it explicitly
(`TOOLS=api,admin`; `all` includes it).

Three tools are always registered (≈ 400 tokens): `get_tenant_info` (the
tenant's appmixer-core version, tenant ID and Studio URL, and whether that core
is supported, 6.5 and newer), and `get_context` / `switch_context`, which move
the session between the user's personal space and a user group's shared space
(every later call then sees that space's flows, accounts and data).
An unknown name in `TOOLS` stops the server with an error instead of quietly
registering nothing.

### Flows (`TOOLS=flows`)

Run and watch existing automations.

| Tool | Kind | Description |
|---|---|---|
| `list_flows` | read | List flows (pattern filter, pagination). |
| `get_flow` | read | Flow metadata + component list; optionally the full descriptor. |
| `get_flow_status` | read | Runtime status of a flow. |
| `start_flow` | write | Start a flow. |
| `stop_flow` | write | Stop a flow. |
| `delete_flow` | destructive | Permanently delete a flow. |
| `clone_flow` | write | Copy a flow (or one of its snapshots), optionally carrying its accounts over. |
| `trigger_component` | write | Send a POST/PUT/PATCH/DELETE webhook request to a trigger component of a running flow. |
| `read_component_trigger` | read | Send a GET request to a trigger component that listens on GET. |
| `send_app_event` | write | Send a named App Event to the user's flows. |
| `get_trigger_url` | read | Public webhook URL of a trigger component — the building block for chaining flows. |
| `list_flow_versions` | read | Saved snapshots of a flow. |
| `create_flow_version` | write | Snapshot the current state before a risky edit. |
| `restore_flow_version` | destructive | Roll the flow back to a snapshot. |
| `get_flow_version` | read | A snapshot and the components added, removed or changed since. |
| `label_flow_version` / `delete_flow_version` | write / destructive | Label or delete a snapshot. |
| `list_url_aliases` | read | Stable public webhook URLs and the triggers they forward to. |
| `set_url_alias` | write | Create a stable webhook URL for a trigger, or point an existing one at another trigger. |
| `delete_url_alias` | destructive | Delete a URL alias. |

### Authoring (`TOOLS=authoring`)

Build and change flows through **Appmixer Copilot**, the assistant in Studio.
The model describes the flow in plain language; Copilot picks the components,
wires and configures them and saves the flow, with the same validation as in
Studio. Changing an existing flow first saves a version to return to. Copilot
must be configured on the tenant and enabled for the user (Backoffice, Copilot
settings); without it, flows cannot be built through this server.

| Tool | Kind | Description |
|---|---|---|
| `build_flow` | write | Create a flow, or change one (`flow_id`), from a plain-language request. Returns Copilot's reply, what it still needs from the user, warnings and the restore point. |
| `get_build` | read | The outcome of a request that was still running when `build_flow` returned. |
| `stop_build` | write | Stop a running request. |
| `list_apps` | read | Apps/connectors available on the tenant, searchable and paged. |
| `validate_flow` | read | Server-side validation with per-component errors. |
| `test_flow` | write | Dry-run one component + its downstream graph with sample input, without starting the flow. |

Copilot keeps the conversation as a thread: answers to its questions and
further changes go to `build_flow` with the same `thread_id`, and the thread
shows up in the flow's Copilot panel in Studio. A request can take minutes;
`build_flow` waits up to `wait_seconds` (sending progress notifications) and
otherwise returns `status: "running"` for `get_build` to pick up.

### Accounts (`TOOLS=accounts`)

Connect and manage the third-party accounts flows use.

| Tool | Kind | Description |
|---|---|---|
| `list_accounts` | read | Third-party accounts connected by the user. |
| `get_flow_accounts` | read | Which components need a connected account and what is assigned. |
| `assign_account` | write | Bind a connected account to a component. |
| `connect_account` | write | Connect a third-party account. The user finishes on the service's sign-in page or a short form for API keys, so keys and passwords never go through the chat. Clients with MCP URL elicitation (Claude Code) show the link themselves and the tool returns the finished connection; elsewhere it returns the link and a ticket. |
| `get_account_connection` | read | Wait for a connection started by `connect_account`; returns the new account and the component it was assigned to. |
| `test_account` | read | Whether the service still accepts a connected account's credentials. |
| `get_account_flows` | read | Flows that use an account. |
| `rename_account` | write | Change an account's display name in Appmixer. |
| `delete_account` | destructive | Disconnect an account; it is unassigned from every component. Returns the flows that used it. |
| `list_oauth_apps` / `delete_oauth_app` | read / destructive | The user's own OAuth apps (client ID and secret for a connector), usable with `connect_account`'s `oauth_app`; secrets never shown, adding one is done in Studio. |

### Data (`TOOLS=data`)

Data stores and files that flows read and write.

| Tool | Kind | Description |
|---|---|---|
| `list_stores` / `create_store` | read / write | Data stores the flows read and write. |
| `rename_store` / `delete_store` | write / destructive | Rename a store, or delete it with all its records. |
| `get_store_records` | read | Records of a store, with the total count; `search` finds text in keys (and in values that are plain text). |
| `set_store_record` | write | Create or overwrite one record (the value is stored verbatim). |
| `delete_store_record` | destructive | Delete one record. |
| `export_store` | write | All records as CSV or JSON, returned or saved to the file storage. |
| `list_files` / `read_file` | read | Files in the user's file storage; text and images come back as content. |
| `upload_file` | write | Upload a file (text or base64, up to 5 MB) for flows to read. |
| `delete_file` | destructive | Delete a file. |

### Insights (`TOOLS=insights`)

Find out what a flow did and why it failed.

| Tool | Kind | Description |
|---|---|---|
| `get_flow_logs` | read | Execution logs, newest first; filter one run (`correlation_id`) or errors only; each record has a `logId`. |
| `list_flow_runs` | read | Recent runs of a flow with start and end time, record and error counts, components passed. |
| `get_log` | read | One log record in full. |
| `get_usage` | read | Messages processed, running flows, active connectors, apps used; or one flow's message totals. |
| `get_limits` | read | Storage quota and flow limits that apply to the user, with current use. |
| `list_unprocessed_messages` | read | Messages parked by the default error handling (dead-letter queue). |
| `get_unprocessed_message` | read | One parked message in full: the error and the input that failed. |
| `retry_unprocessed_message` | write | Replay a parked message once the flow is fixed. |
| `delete_unprocessed_message` | destructive | Discard a parked message. |

### Integrations (`TOOLS=integrations`)

Integrations the tenant offers its users: a draft (changed with `build_flow`
and the flow tools like any flow), the published template, and the instances users
activate. Publishing a draft is still done in Studio.

| Tool | Kind | Description |
|---|---|---|
| `list_integrations` | read | Templates, drafts or instances; the instances of one template. |
| `update_integration_instances` | destructive | Roll the template's current version out to its instances (other users' flows; needs an admin token). |
| `delete_integration` | destructive | Delete the draft, the template and every instance. |
| `get_integration_task` | read | Progress of a running update or delete. |

The intended authoring loop: `build_flow` → relay Copilot's questions and pass
the answers back in the same thread → connect accounts it asks for
(`connect_account`) → dry-run with `test_flow` → `start_flow`.

All tools ship proper MCP annotations (`readOnlyHint`, `destructiveHint`), so
well-behaved clients auto-allow reads and always confirm destructive calls.
Errors are returned as actionable `isError` results with the API status and a
hint on how to fix the problem.

### Admin (`TOOLS=admin`)

Backoffice tasks, for a user with the admin scope. Secrets (connector secrets,
API keys in system settings, passwords) never go through the chat:
secret-looking values are hidden when read and refused when written (set them
in the Backoffice), and a new user
gets a password nobody sees plus an email to set their own.

| Tool | Kind | Description |
|---|---|---|
| `list_connector_configs` / `get_connector_config` | read | Tenant-wide connector configuration (OAuth client IDs and other settings), what is missing or invalid; secrets shown only as "set". |
| `set_connector_config` | destructive | Set non-secret settings of a connector's configuration; secrets are refused. |
| `delete_connector_config` | destructive | Remove a connector's configuration. |
| `list_users` | read | Users with their scopes. |
| `create_user` | write | Create a user; Appmixer emails them a link to set their password. |
| `update_user` | destructive | Change email, username or scopes (granting admin included). |
| `delete_user` | destructive | Delete a user with all their flows, accounts, stores and files. |
| `list_user_groups` / `create_user_group` | read / write | User groups and their members. |
| `add_group_members` / `remove_group_member` | write / destructive | Group membership. |
| `delete_user_group` | destructive | Delete a group; refused while it still owns data. |
| `list_tenant_settings` | read | System settings changed from their defaults, and the limit rules; secret values hidden. |
| `set_tenant_setting` / `delete_tenant_setting` | destructive | Set a system setting (secrets refused) or reset it to its default. |
| `get_acl` | read | Access rules per role: what each role may do with flows, which components it may use. |
| `update_acl` | destructive | Add, replace or remove rules; never leaves the admin role without a rule. |

### MCP Gateway tools (`TOOLS=mcpgateway`)

Every running flow that contains an "MCP Gateway" component (from the
"MCP Tools" category) contributes its connected tools to this server. The tool
list updates live — starting or stopping such flows adds or removes tools
(standard `tools/list_changed` notifications).

Requires the `appmixer.ai.mcptools` module installed on the tenant. When the
module is missing, gateway tools are disabled gracefully and API tools keep
working. See [`docs/mcptools-endpoints.md`](docs/mcptools-endpoints.md) for the
module's endpoint documentation.

## Development

```bash
npm install
npm run build       # compile TypeScript to dist/
npm test            # unit tests (vitest)
npm run dev         # run from sources (tsx)

# Live tests against a real tenant:
APPMIXER_BASE_URL=... APPMIXER_USERNAME=... APPMIXER_PASSWORD=... node test/smoke.mjs
APPMIXER_BASE_URL=... APPMIXER_USERNAME=... APPMIXER_PASSWORD=... node test/e2e-flows.mjs
# Building through Copilot — skips when Copilot is not enabled; costs two Copilot turns:
APPMIXER_BASE_URL=... APPMIXER_USERNAME=... APPMIXER_PASSWORD=... node test/e2e-copilot.mjs
# Gateway lifecycle — needs the appmixer.ai.mcptools module; skips without it:
APPMIXER_BASE_URL=... APPMIXER_USERNAME=... APPMIXER_PASSWORD=... node test/e2e-gateway.mjs

```

### LLM evals

`evals/` contains an agent-level benchmark: each task in `evals/tasks.json` asks
an LLM (via the `claude` CLI with this server mounted over `--mcp-config`) to
build a flow from a natural-language brief. The runner scores the result
objectively through the Appmixer API — flow created, passes validation,
expected components present, valid on the first try, tool-call count and cost —
and writes a JSON report to `evals/results/`.

```bash
node evals/run.mjs                 # all tasks (costs real LLM tokens!)
node evals/run.mjs --model haiku   # different model
node evals/run.mjs --only condition-branching --keep
```

Run it before releases or after changing the authoring tools' descriptions
or output formats — it is the regression test for the parts of this server that
unit tests cannot cover.

### Releasing

Releases are cut locally with `npm run release`
([commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version))
and published by GitHub Actions:

```bash
git checkout main && git pull && npm install
npm run release                    # bump, CHANGELOG, release commit + tag
git push --follow-tags origin main # the v* tag runs .github/workflows/release.yml
```

- The bump comes from the [conventional commits](https://www.conventionalcommits.org/)
  since the last tag (`fix:` → patch, `feat:` → minor, `!` → major). Force one
  with `npm run release -- --release-as minor` (or an exact version).
- `.versionrc.json` keeps `package.json`, `package-lock.json`,
  `mcpb/manifest.json` and `src/version.ts` on the same version.
- The workflow builds, tests, publishes to npm through trusted publishing
  (OIDC, no npm token) and attaches the `.mcpb` bundle to a GitHub release.
  Never run `npm publish` locally.

## Project documentation

Customer-facing documentation: <https://docs.appmixer.com/getting-started/appmixer-mcp-server>.

- [`docs/status.md`](docs/status.md) — where the work stands and what it is waiting on
- [`docs/copilot-toolkit-api.md`](docs/copilot-toolkit-api.md) — proposal for phase 2: a Copilot toolkit API in core (to discuss with the core team)
- [`docs/mcptools-endpoints.md`](docs/mcptools-endpoints.md) — the MCP Gateway module's endpoints and known issues
- [`docs/phase-3b-platform.md`](docs/phase-3b-platform.md) — work that depends on the Appmixer platform team
- [`docs/tenant-coverage.md`](docs/tenant-coverage.md) — what it takes to run a whole tenant from MCP
- [`docs/gaps-and-roadmap.md`](docs/gaps-and-roadmap.md) — honest self-assessment against MCP standards and the roadmap
- [`CHANGELOG.md`](CHANGELOG.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`SECURITY.md`](SECURITY.md)

## License

[MIT](LICENSE)
