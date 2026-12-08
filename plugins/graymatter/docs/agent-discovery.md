# GrayMatter agent and API reference

Use this reference to choose a tool, supply its actual arguments, and report
what its result proves. Start with the [README](../README.md) for installation.
[MCP server configuration](../mcp-server/README.md) covers transports and the
larger native catalog. Exact JSON schemas are returned by `tools/list`; this
checkout defines them in `mcp-server/index.js`.

## Choose the tool surface

| Connection | Find / read / save | Revise / forget | Authentication |
| --- | --- | --- | --- |
| Hosted ChatGPT / public HTTP MCP | `memory_search` / `memory_get` / `memory_save` | `memory_update` / `memory_forget` | Per-request OAuth and tool scopes |
| Native/private stdio or private HTTP | `memory_query` / `memory_get` or `memory_read` / `memory_put` or `memory_write`; high-level `graymatter_recall` / `graymatter_remember` where advertised | `graymatter_forget`, or the advertised `omega_forget` alias, on a compatible Omega backend | Selected named profile / native credential vault |
| Local Lite REST API | `MemoryEntry` compatibility routes plus revision snapshots | Hash-guarded `/graymatter/memory/{id}/revise` and `/forget` | Existing local profile / local account authentication |

Tool presence does not prove backend support. Hosted and native names are not
interchangeable, and Lite is a local memory subset rather than the entire Cloud
business graph. No universal `forget` or `scripts/gm-forget` command is implemented.

## Hosted scopes and exact inputs

All ten public tools reject extra argument properties. Scope comes from the
signed-in connection; never send owner, user, tenant, organization, ACL, role or
permission overrides. `source` and `scope` on a saved memory are classification
labels, not a way to change authorization.

| Tool | OAuth scopes | Required arguments | Optional arguments and bounds |
| --- | --- | --- | --- |
| `memory_search` | `memory:read` | `query`: 1–2,000 chars | `limit` 1–25 (10); `offset` 0–10,000 (0); `type`; `tags`; `source` |
| `memory_get` | `memory:read` | `id`: UUID | None |
| `memory_save` | `memory:write` | `content`: 1–12,000 chars | `title` ≤255; `type` (context); `tags`; `source`; `importance` (normal); `scope` |
| `memory_update` | `memory:read` and `memory:write` | `id`: UUID, plus at least one replacement field | `title`, `content`, `type`, `tags`, `source`, `importance`, `scope`; same bounds as save |
| `memory_forget` | `memory:write` | `id`: UUID; `confirm: true`; `confirmationText`: 1–500 chars | None |
| `procedure_search` | `context:read` | `query`: 1–2,000 chars | `limit` 1–20 (10); `offset` 0–10,000 (0); `enabledOnly` (true); `minimumConfidence` 0–1 (0) |
| `retrieval_receipt_get` | `context:read` | `receiptId`: 1–128 chars | None |
| `context_compile` | `context:read` and `memory:read` | `task`: 1–12,000 chars | `tokenBudget` 256–16,000 (4,000); `includeProcedures` / `includeRatings` (true); `retrievalReceiptRef` 1–128; `includeTypedPathEndpoints` (false) |
| `context_discover_typed_path` | `context:read` and `memory:read` | `query`: 1–255 chars | `seedSource`: media_filename (default) or content_body; `maxLatencyMs` 1,000–30,000 (10,000); `maxCredits` 0–100 (5) |
| `context_hydrate` | `context:read` and `memory:read` | `contextPageRef`: 1–128 chars | `maxTokens` 256–16,000 (4,000) |

Parentheses are defaults. Public memory `type` is one of `configuration`,
`preference`, `decision`, `todo`, `context` or `artifact`. Use a `decision` with an
`invariant` tag for a standing rule; public `type: "invariant"` is not accepted.
Tags have at most 20 entries of 1–64 chars; `source` and `scope` are at most 128
chars. Importance is `low`, `normal`, `high` or `critical`. Update omits unchanged
fields; supplying tags replaces that classification, so preserve intended tags.

Public discovery supports `initialize`, `tools/list` and
`notifications/initialized` without credentials in this source version. Actual
tool calls require OAuth. Presented invalid credentials still fail discovery.
Use the host's Connect action for the intended account. A hosted scope error and
a backend permission denial can both become `FORBIDDEN`; that code alone does
not identify the cause. Do not switch accounts or probe another workspace.

## Read a response correctly

HTTP success is distinct from tool success. Public `tools/call` can return HTTP
200 with `result.isError: true` and `result.structuredContent.ok: false`. On
success, inspect `result.structuredContent.data`. TextContent mirrors sanitized
data for clients that do not expose structured content; long text can be a
preview, so do not assume it is a full record.

`AUTH_REQUIRED` can include an OAuth challenge. `FORBIDDEN` is an authorization
outcome. `NOT_FOUND` on an exact record means it is unavailable in the current
authorized view; it does not reveal whether it exists elsewhere. A successful
search with `data: []` means no matches in that bounded query.

Search results can include `nextOffset`. Continue from the returned offset with
the same query and filters, deduplicate returned IDs, and respect the host's
bounded page budget. Disclose remaining continuation or incomplete coverage;
neither a partial scan nor an empty bounded page establishes absence of all
memories. Procedure searches have their own collection and continuation.

A timeout, queued response, incomplete mutation result, or failed verification
does not establish that a save/update/forget completed. Inspect existing effects
before retrying. Never turn a second not-found response into proof that the first
failed deletion succeeded.

## Find, read, save and revise

The following messages use **synthetic fixture data only**. In real work, replace
the UUID with the actual returned ID and verify the intended record. These are
MCP `tools/call` bodies, not direct REST payloads. The host supplies authorization.

Find narrowly:

<!-- example:find -->
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "memory_search",
    "arguments": {
      "query": "documentation demo",
      "limit": 5
    }
  }
}
```

Read one known record:

<!-- example:read -->
```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "memory_get",
    "arguments": {
      "id": "00000000-0000-4000-8000-000000000001"
    }
  }
}
```

Save only an authorized lasting fact, after checking for a duplicate:

<!-- example:save -->
```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "memory_save",
    "arguments": {
      "content": "Documentation demo: prefer concise project summaries.",
      "type": "preference",
      "tags": [
        "docs-demo"
      ],
      "source": "docs:synthetic"
    }
  }
}
```

Read back the ID returned by that save. The fixture assigns
`00000000-0000-4000-8000-000000000001`; production assigns its own ID. A save
acknowledgment is not a substitute for checking its stored content.

To correct that exact record, first inspect its current metadata and then send
only the intended replacement:

<!-- example:revise -->
```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "tools/call",
  "params": {
    "name": "memory_update",
    "arguments": {
      "id": "00000000-0000-4000-8000-000000000001",
      "content": "Documentation demo: prefer concise weekly summaries."
    }
  }
}
```

Read the same ID again and check the replacement. Do not replace an unrelated
historical decision or discard source/tags unintentionally. Hosted update is a
PATCH contract; the Lite API below has a distinct expected-revision contract.

## Forget

1. Find and read the exact authorized memory. Preserve title/source/tags and
   other identifying qualifiers; never choose an unspecified deletion target.
2. Ask for explicit confirmation to forget **that ID**. Confirmation cannot be
   inferred from discovering a record or from the tool's name.
3. Invoke the tool only after confirmation and inspect its own result.
4. After success, read the same ID to check current availability. Report any
   uncertainty; do not retry a non-idempotent hosted Forget blindly.

Fixture request:

<!-- example:forget -->
```json
{
  "jsonrpc": "2.0",
  "id": 5,
  "method": "tools/call",
  "params": {
    "name": "memory_forget",
    "arguments": {
      "id": "00000000-0000-4000-8000-000000000001",
      "confirm": true,
      "confirmationText": "I confirm forgetting only the synthetic documentation demo memory 00000000-0000-4000-8000-000000000001."
    }
  }
}
```

Expected successful `result.structuredContent` after the backend completes the
deletion (the fixture backend returns HTTP 204):

<!-- example:forgotten -->
```json
{
  "ok": true,
  "data": {
    "id": "00000000-0000-4000-8000-000000000001",
    "forgotten": true
  }
}
```

Then use the earlier `memory_get` request for the same ID. Expected readback is
`isError: true` with this `result.structuredContent`:

<!-- example:notFound -->
```json
{
  "ok": false,
  "error": {
    "code": "NOT_FOUND",
    "message": "The requested authorized record was not found.",
    "retryable": false
  }
}
```

This is “Forget succeeded, and the record is no longer readable in this view.”
It is not proof of erasure from all backups or derived systems.

If **the Forget call itself** instead returns that `NOT_FOUND` error, say
“Deletion was not confirmed; no authorized record was found.” If it returns
`FORBIDDEN`, say it was blocked. If it is uncertain, say it is unverified.
A successful empty search is none of these mutation outcomes.

The repository's runnable, production-free example validates these exact
messages against the adapter's schemas and exercises the HTTP surface:

```bash
node --test tests/documented_memory_controls.test.cjs
```

Run it from a source checkout, not from an installed account or a customer
connection. It needs Node 20+ and permission to bind loopback, no credentials.

## Native/private clients and CLI

Discover `tools/list` from the selected connection before choosing an operation.
The public OAuth tool family is not renamed into the private tool family.
Portable native examples use `memory_query` with `limit` (not `maxResults`),
`memory_put` with `type` and `content`, and `memory_read` with `id`.
`memory_read.purpose` may be `inspection`, `write_verification` or `reuse`;
choose reuse only when actually applying the memory, not for a verification read.

On a compatible Omega backend, use `graymatter_forget` with these arguments
after exact-record confirmation; `omega_forget` is a compatible advertised alias:

<!-- example:nativeForget -->
```json
{
  "memoryRef": "00000000-0000-4000-8000-000000000001",
  "idempotencyKey": "docs-forget-demo-01",
  "reason": "User confirmed forgetting this exact synthetic documentation memory."
}
```

The schema requires `memoryRef` and `idempotencyKey`, not the public
`id/confirm/confirmationText` fields. Keep the same operation key when reconciling
an uncertain request. The server owns authorization, retention policy and its
receipt; inspect that response rather than assuming the hosted
`{id, forgotten:true}` projection. An adapter advertising the tool is not evidence
that Lite or an older server implements Omega retention.

Normal native commands:

```bash
scripts/gm-query "documentation demo" --limit 5 --type preference
scripts/gm-read 00000000-0000-4000-8000-000000000001 --purpose inspection --brief
scripts/gm-write preference "Documentation demo: prefer concise summaries." --tags docs-demo
scripts/gm-profile current --json
```

Read actual returned IDs. Native sign-in is `scripts/gm-login`; keep secrets in
the native sign-in/vault flow. The generic `scripts/gm-client` supports
`get|post|put|patch|delete <path> [json-body]`. Raw REST deletion has no MCP
confirmation text: prefer the appropriate confirmed memory operation.
`scripts/gm-record` is a business-record helper, not a memory-forget command.

CLI scripts can recover sessions, check signed updates and replay deferred
writes. They are not an inspection-only guarantee. Do not invoke those effects
when the current user instruction forbids login, replay or writes.

## Lite API: exact revision controls

These paths are relative to the selected Lite API base (normally
`http://localhost:8787/v1` for `./vaix setup`). Legacy GrayMatter Light may use
`http://localhost:8080/v1`; follow its configured base. Local profile
authentication is different from public ChatGPT OAuth.

| Method and path | Body / result |
| --- | --- |
| `GET /graymatter/memory/{id}` | Snapshot with `memoryId`, `text`, `type`, `sourceChannel`, `tags` and `sourceHash` |
| `POST /graymatter/memory/{id}/revise` | `expectedSourceHash` and replacement `text` and/or `tags`; returns the new snapshot |
| `POST /graymatter/memory/{id}/forget` | `expectedSourceHash` and `confirmed: true`; success is HTTP 204 with no JSON body |

Use the `sourceHash` from the exact freshly reviewed snapshot; do not invent it.
The expected revision prevents acting on a record changed after review.
`412` means the reviewed revision changed. `409` can reject an individual edit
to signed KnowledgePack contents. `404` is an unavailable record, and `400` is
invalid arguments/revision proof. A failed Forget response is not a deletion.

These inputs come from `openapi/bundles/00-graymatter-core.yaml`
(`LiteMemoryRevisionRequest` and `LiteMemoryForgetRequest`). They are not
interchangeable with hosted MCP arguments. Lite runtime behavior was not
retested by the documentation fixture.

## Procedures, explicit context and retrieval receipts

Use `procedure_search` to discover reusable methods. A returned procedure can
carry confidence, evidence and workflow-binding information; discovery is not
proof that it ran. Memory search does not establish procedure absence.

Use `context_compile` only for requested, authorized compilation. Pass the
original permitted task unchanged, using `tokenBudget` and include flags for
separate controls. It writes a ContextPage and retrieval receipt. Typed discovery
can also write a plan/receipt, and hydration updates page state; their
`context:read` OAuth scope does not mean these operations are side-effect free.
Follow returned policy, current source proof and any withholding before using
their content.

Use `retrieval_receipt_get` for an existing receipt ID. Inspect confidence,
freshness, coverage and `graymatterPolicy`; a receipt is evidence about a
retrieval, not approval for an action. Native receipt-backed recall tools are
listed in the [MCP reference](../mcp-server/README.md#retrieval-receipts).

With authorized primary retrieval in active hosted ChatGPT, automatic task
recall instead makes two bounded `memory_search` calls (limit at most 5 each):
task invariants, then relevant project context. Deduplicate actual returned IDs
in the short status. Policy lookup alone does not count as task recall.
Respect no-retrieval/session-only content; skip acknowledgments and mechanical
edits. Native hosts follow their active context/preflight instructions.

## Troubleshooting and verification boundaries

| Observed result | Response |
| --- | --- |
| App/tool missing | Check the current host and install/Connect surface; do not invent publication or installation success. |
| Explicit expired sign-in | Offer the intended account's normal reconnect flow once, within the user's authorization. |
| `FORBIDDEN` while signed in | Verify the intended workspace without probing another account, changing grants or loosening scope. |
| Successful empty search | Say “No matches” for that query, not “No memories exist.” |
| Failed search or no eligible read | Say “Unavailable” or “Not searched”; do not report a retrieved count of zero as a search result. |
| Uncertain write/delete | Inspect an existing result or exact record, keep it unverified, and avoid duplicate retries. |
| Reported usage/capacity limit | State that limit without guessing plan allocation, entitlement or purchase advice. |

Use the [draft-only private handoff](../skills/graymatter-onboarding/SKILL.md#troubleshoot-hosted-graymatter)
when recovery cannot be completed. The intended route is the hosted manifest's
`https://valkyrlabs.com/support`; availability and delivery are separate checks.
Do not include memories, prompts, raw logs/errors, auth material or account and
workspace identifiers.

This reference describes the current source, JSON schemas and isolated fixture
results. It does not attest to production support for every route, installed-host
activation, successful OAuth, credit allocations, real deletion, or support
delivery. Source catalogs and historical route maps are not live availability
checks.
