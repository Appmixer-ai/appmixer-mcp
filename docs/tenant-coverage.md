# Running the whole tenant from MCP: coverage and gaps

> Written 2026-11-03, updated 2026-12-01 for appmixer-mcp 2.1.0 (release/2.1.0). Goal agreed
> that day (point 3 in `status.md`, "Direction"): a user can run their whole Appmixer tenant
> from an MCP client without opening Studio or the Backoffice. This maps the core REST API
> (235 routes in `appmixer-core/gridd/routes` and the system plugins, extracted on
> `593addb9`) against the tools of appmixer-mcp. Uploading connectors (point 4) is left out.
>
> **State on 2026-12-01:** point 3 is done except for what needs core first (publishing an
> integration, connector secrets, adding a user OAuth app) and two areas outside the goal's
> core (knowledge bases, Automation Hub). Flows are built through Copilot (point 2, phase 1).

Target: appmixer-core 6.5 and newer (the minimum supported version, decided
2026-11-04). Every route listed below as a gap already exists in 6.5.0, except
knowledge bases: that plugin landed on core `dev` on 2026-10-19 and is in no
release yet, so its tools will carry a minimum core version.

## Two audiences, two toolsets

The API splits cleanly by the `admin` scope: 70 routes require it, and they are what the
Backoffice does. Everything else is Studio. That suggests two toolsets rather than one:

- **`TOOLS=api`**: what a tenant user does in Studio, acting as that user. An alias for the
  toolsets `flows`, `authoring`, `accounts`, `data`, `insights` and `integrations`, which can
  also be enabled one by one.
- **`TOOLS=admin`**: what an administrator does in the Backoffice. Off by default,
  because every tool there can affect all users, and because loading it costs tokens that a
  regular user should not pay (see the Cyclr token study in the research doc: tool
  definitions dominate the context).

## Studio (user scope)

Legend: ✅ covered · 🟡 partly · ❌ missing.

| Area | Routes | Today | Gap |
|---|---|---|---|
| Flows: CRUD, start/stop, clone, validate, test | `/flows…` | ✅ read, start/stop, clone, delete, validate, test; creating and changing goes through Copilot (next row) | — |
| Flow authoring (Copilot) | `/system-plugins/copilot/chat`, `…/conversations/{threadId}`, `…/chat/{threadId}/stop`, `…/enabled` | ✅ `build_flow`, `get_build`, `stop_build`; `get_tenant_info` reports `copilotEnabled` | needs Copilot configured and enabled for the user; listing a flow's earlier threads (`…/conversations?flowId=`) not exposed. Phase 2 (a toolkit API without the LLM) is proposed in `copilot-toolkit-api.md` |
| Flow versions | `/flows/{id}/versions…` | ✅ list, create, restore, get (with the changes since), label, delete, clone (`clone_flow` with `version_id`) | — |
| Flow runs and status | `/logs` grouped by `correlationId`, `/coordinator/status` | ✅ `list_flow_runs`, `get_flow_status` | core has no runs endpoint; `list_flow_runs` groups the latest log records by `correlationId`, so older runs can be missing |
| Logs | `/logs`, `/logs/{index}/{id}` | ✅ `get_flow_logs` (newest first, per run, errors only, paging), `get_log` | logs across flows, not only per flow |
| Unprocessed messages | `/unprocessed-messages…` | ✅ | — |
| Components and apps catalogue | `/apps`, `/components`, `/categories` | ✅ `list_apps` (search, paging); component detail is Copilot's job | — |
| Accounts (connections) | `/accounts…`, `/auth…` | ✅ list, connect (`connect_account`), test, rename, delete, flows using an account, assign | share/unshare belongs to Integrations; injecting credentials through the API is left out on purpose (secrets would pass through the chat) |
| Data stores | `/stores`, `/store…` | ✅ list, create, rename, delete; records get/search/set/delete; export (`export_store`, optionally into the file storage) | bulk record delete |
| Files | `/files…` | ✅ list, read, upload, delete | upload is one chunk up to 5 MB; bulk delete |
| Webhook URLs, URL aliases | `/triggers/{id}/url`, `/url-aliases…` | ✅ trigger URL; `list_url_aliases`, `set_url_alias` (create or repoint), `delete_url_alias` | — |
| Integrations (templates and instances) | `/integrations…`, `/flows` filtered by type | 🟡 `list_integrations` (drafts, templates, instances of a template), `update_integration_instances`, `delete_integration`, `get_integration_task` | publishing a draft (draft → template with wizard and shared accounts) is Studio client code with no API of its own; core endpoint needed. `update-integration-instances` reads its options from `req.pre.query`, which is never set, so `inProgressData`/`validate` sent by Studio are ignored |
| Insights charts and telemetry | `/charts…`, `/telemetry…` | 🟡 `get_usage` | charts are UI-only and can wait |
| Modifiers | `/modifiers`, `/modifiers/transform` | ➖ Copilot writes modifiers (`build_flow`) | — |
| Custom OAuth app per user | `/user-service-config…` | 🟡 `list_oauth_apps`, `delete_oauth_app`, `connect_account` with `oauth_app` | adding one needs the client secret, so it stays in Studio (secrets never go through the chat) |
| Knowledge bases | `/knowledgebases…` | ❌ | CRUD, ingest, retrieve |
| Automation Hub | `/automation-hub…` | ❌ | settings and analytics |
| Group context | `/auth/available-contexts`, `/auth/switch-context` | ✅ `get_context`, `switch_context` (always registered; the session keeps the group across re-logins) | — |
| Quotas seen by the user | `/quota/storage`, `/quota/flows` | ✅ `get_limits` | — |

### Connecting an account (done)

`connect_account` covers all three kinds (OAuth, a form, a form then OAuth) with the
flow below; a form's secrets are filled in by the user on the tenant's own page, never in the
chat. The design notes stay for reference.


Every flow that touches a connected service needs an account. The API supports making one
without Studio:

1. `POST /auth/ticket` → ticket.
2. `GET /auth/{service}/auth-url/{ticket}` → the provider's authorization URL. The MCP tool
   returns it and the user opens it in a browser. That is the third-party provider's page, not
   Studio, so it meets the goal.
3. The provider redirects to `/auth/{service}/callback`; the tool polls `GET /auth/status/{ticket}`
   until the account exists.

API-key and other non-OAuth services go through `/auth-pre`, `/auth/save-pre-data` and
`/auth/process-auth-data` instead. The MCP elicitation feature fits here: the server can ask
the client for the key in a form instead of the model passing it in a tool argument. To verify
before building: which clients support URL elicitation for step 2, and how the callback page
looks when it is not opened from Studio.

## Backoffice (admin scope)

| Area | Routes | What it enables |
|---|---|---|
| Users | `/users…`, `/user/reset-password` | ✅ list, create (password set by the user via email), edit, delete |
| User groups | `/user-groups…` | ✅ list, create, add/remove members, delete (refused while the group owns data) |
| ACL | `/acl…` | ✅ `get_acl`, `update_acl` (read-modify-write by role and resource; refuses to leave the admin role without a rule) |
| **Connector configuration** | `/service-config…` | 🟡 list, read (secrets hidden), set non-secret settings, delete. Secrets cannot be set through MCP on purpose; until core offers a ticketed form like the one for accounts, they are set in the Backoffice |
| Tenant configuration | `/config` | 🟡 `list_tenant_settings`, `set_tenant_setting`, `delete_tenant_setting`. Secret-looking settings (API keys, tokens, SSO certificates) are hidden and refused, set in the Backoffice. Core has no endpoint listing the known keys, and an unknown key is stored without effect |
| Connectors installed | `/components` (POST, DELETE) | ❌ upload and remove modules — point 4 |
| Categories, public files | `/categories`, `/public-files` | ❌ catalogue appearance |
| Quotas | `/quota…` | 🟡 limit rules shown by `list_tenant_settings`; per-user limits not editable |
| Operations | `/system…`, `/stats…`, `/listeners` | ❌ health, stop flows of a module, audits, usage reports |
| Ownership transfer | `/resources/transfer` | ❌ move flows and accounts between users |
| Modifiers | `PUT/DELETE /modifiers` | ❌ custom modifier functions |
| Automation Hub settings | `/automation-hub/settings` | ❌ |
| Copilot administration | `/system-plugins/copilot/usage…`, `/system-plugins/copilot/prompt` | ❌ token usage per user, group or scope; the system prompt override |

Admin tools need a stricter design than user tools: every write marked `destructiveHint`,
confirmation through elicitation for deletes and for anything touching other users, and an
audit trail. Core already audit-logs these routes; the tools should not need more.

## Order of work

Done in 2.1.0, in the order proposed on 2026-11-03:

1. ✅ Account connection (OAuth, form, form then OAuth).
2. ✅ Accounts and stores: rename, test, delete; store rename, delete, search, export.
3. ✅ Runs, log detail, files.
4. ✅ `TOOLS=admin`, first slice: connector configuration, users and groups.
5. ✅ Integrations, URL aliases, group context, user OAuth apps, limits.
6. 🟡 The rest: ACL and tenant settings are done. Still open, as demand shows:
   - operations;
   - ownership transfer;
   - quota editing;
   - Copilot administration;
   - knowledge bases;
   - Automation Hub;
   - telemetry charts.

Waiting on core (drafts parked 2026-11-30):
- an API to publish an integration;
- the ignored `update-integration-instances` options;
- a ticketed form for connector secrets.

Charts and thumbnails stay UI-only.

## Open questions

- **Size.** The default (`api,mcpgateway`) is now 65 tools, about 11k tokens; `admin` adds 18
  (about 3.1k). Per-toolset sizes are in the README. If it grows further, consider grouping
  CRUD into fewer tools with an `action` argument.
- **Overlap with point 2.** Authoring moved onto Copilot (2026-12-01): the authoring tools
  changed, none of the gaps above did, since they are plain resource management.
- **Admin over OAuth.** A token issued through appmixer-core#4911 carries the user's scopes,
  admin included. Whether an admin should be able to grant a connector admin rights, or the
  connector should be user-scope only unless explicitly allowed, belongs in that issue's design.
