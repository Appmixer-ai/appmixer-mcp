# Flow authoring on Copilot, phase 2: a Copilot toolkit API

> Proposal, 2026-12-01. **To discuss with the core team before any work starts.**
> Direction point 2 in [`status.md`](status.md): build flow authoring on the Appmixer
> Copilot so Studio and MCP author flows the same way, and have appmixer-mcp only consume
> an API. Phase 1 is done; this document is phase 2.

## Where phase 1 leaves us

Since 2.1.0, appmixer-mcp authors flows only through Copilot. `build_flow` sends the
request to `POST /system-plugins/copilot/chat`, reads the turn's Server-Sent Events, and returns
Copilot's reply and its `flow-result`. `get_build` reads a turn that outlived the call
from `GET /system-plugins/copilot/conversations/{threadId}`, and `stop_build` calls
`POST /system-plugins/copilot/chat/{threadId}/stop`. The server's own descriptor authoring is gone:
the guide, `create_flow`, `update_flow`, the component and variable lookups and the
modifier tools.

That gives identical results in Studio and MCP, threads shared with Studio's Copilot
panel, and core's restore point and validation on every change, with no core change.
The costs are structural:

- **Two models per request.** The MCP client's model orchestrates, and Copilot's model
  builds. The tenant pays for Copilot's tokens (its own LLM key or the Appmixer Cloud
  proxy) on top of what the user's client spends.
- **Latency.** A turn takes minutes; MCP calls have to detach and poll.
- **No authoring without Copilot.** A tenant without a Copilot key, or a user outside
  `copilot.enabledScopes`, cannot build flows from MCP at all.
- **Indirection.** The client's model cannot inspect a component or fix one field. It
  can only ask Copilot in words and relay Copilot's questions back.

## The proposal

Most of what makes Copilot good is not the model or the prompt. It is the deterministic
layer in `gridd/plugins/copilot/src`:

- **The flow notation** (`flow-notation.ts`). This is a compact text form of a
  descriptor: one block per component, `${Alias.port.field | g_fn()}` references, and
  aliases instead of UUIDs. It converts both ways (`compileFlowNotation` and
  `renderFlowNotation`) and is far shorter than descriptor JSON.
- **The save pipeline** (`tools/save-flow.ts`, `tools/edit-flow.ts`, `post-process.ts`).
  It runs these steps:
  - seeds inspector defaults;
  - validates option values and drops invalid ones (`validate-option-values.ts`);
  - validates ports and rewires unknown ones;
  - finds orphan components;
  - checks components against the user's ACL and hides what the editor hides
    (`component-access.ts`);
  - creates a restore point before the first write;
  - auto-connects accounts;
  - marks the change for audit;
  - runs engine validation.
- **The catalog lookups** (`tools/get-*.ts`). These are ACL-aware, in a shape made for a
  model: apps, triggers and actions, parameters, ports, output variables and flow
  variables.
- **Modifier testing** (`tools/test-modifiers.ts`).

**Proposal:** expose this layer as REST, without the LLM. The MCP client's model becomes
the authoring model and calls the same building blocks Copilot's model calls. Studio's
Copilot keeps its agent loop on top of the same functions, so both paths share one
notation, one validation and one save.

### Endpoints (draft)

| Endpoint | What it does | Copilot today |
|---|---|---|
| `GET /system-plugins/copilot/toolkit/guide` | The notation and authoring rules for this core version (the relevant part of `system-prompt.md`) | system prompt |
| `GET /system-plugins/copilot/toolkit/catalog/apps` | Apps the user may use | `getApps` |
| `GET /system-plugins/copilot/toolkit/catalog/components?app=&kind=trigger\|action` | An app's components | `getComponentTriggers`, `getComponentActions`, `getUtility*` |
| `POST /system-plugins/copilot/toolkit/catalog/details` `{types[], include: [parameters, ports, outputs]}` | Detail of chosen components | `getParameters`, `getPorts`, `getOutputVariables` |
| `GET /system-plugins/copilot/toolkit/flows/{id}/notation` | An existing flow as notation, with its aliases | `renderFlowNotation` |
| `GET /system-plugins/copilot/toolkit/flows/{id}/variables` | Variables available per component, in notation | `getFlowVariables` |
| `POST /system-plugins/copilot/toolkit/flows` `{name, notation}` | Create a flow through the save pipeline | `saveFlow` |
| `PUT /system-plugins/copilot/toolkit/flows/{id}` `{notation}` | Replace a flow through the save pipeline | `saveFlow` |
| `POST /system-plugins/copilot/toolkit/flows/{id}/edit` `{ops[]}` | Targeted edits: insert, remove, rename, replace | `editFlow` |
| `POST /system-plugins/copilot/toolkit/modifiers/test` | Evaluate a `${…}` expression against sample data | `testModifiers` |

The save routes answer with today's `flow-result` shape:
- `flowId`;
- `followUpQuestions`;
- `snapshotVersionId`;
- `removedOptionValues`;
- `unknownPorts`;
- `orphanComponents`;
- `unavailableComponents`;
- `hiddenComponents`;
- `validationUnavailable`;
- `saveError`.

The client then gets the same warnings Studio renders.

Requests may carry an optional `threadId`, so that changes made through the toolkit
appear in the flow's Copilot history next to Studio turns, with the audit mark
`source: 'mcp'`.

### What it takes in core

The logic exists; it is wrapped as AI SDK `tool()` objects bound to a per-request
`BuildState`. Phase 2 means:

1. **Separate tool bodies from their AI SDK wrappers**, so a route and the agent call
   the same function.
2. **Make the alias state outlive one request.** The notation maps aliases to component
   IDs in `BuildState.aliases`. Across REST calls, aliases have to be derived from the
   stored flow (stable per component) rather than held in memory.
3. **Register the routes** next to the existing `/system-plugins/copilot/*` ones. They are gated by
   `copilot.enabledScopes` but need **no LLM key**, so the toolkit works on tenants that
   never configure a model.
4. **Version the contract.** The guide and the notation grammar must be readable by
   version, so a client can tell what the core understands.

### What changes in appmixer-mcp

- The authoring toolset becomes about six thin tools:
  - `get_authoring_guide`;
  - `find_components`;
  - `get_component_details`;
  - `get_flow` as notation;
  - `write_flow`;
  - `edit_flow`.
  
  `test_flow` and `validate_flow` stay.
- **Capability detection** decides the path per tenant:
  - the toolkit when `GET /system-plugins/copilot/toolkit/guide` answers;
  - otherwise `build_flow` over `/system-plugins/copilot/chat` (phase 1);
  - otherwise no authoring.
  
  This follows the compatibility policy in `status.md`: version and features are
  detected at runtime, with no hand-kept matrix.
- `build_flow` can stay as an option for clients with a weak model, or be retired.

## Questions for the core team

1. Is the save pipeline meant to be a public contract, or is it internal to Copilot and
   free to change between releases?
2. Should notation aliases be stored with the flow (stable IDs for a model), or derived
   on every read?
3. Should toolkit routes need Copilot to be enabled (`enabledScopes`), or only the normal
   `flows:*` ACL?
4. Should toolkit changes be recorded in Copilot conversations, or only audit-marked on
   the flow?
5. Who owns it, and in which core release could it land?
