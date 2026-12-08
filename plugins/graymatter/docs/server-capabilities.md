# GrayMatter Server Capabilities

This is a backend route map, not a live availability assertion or the public MCP tool catalog. Start with the [agent/API reference](agent-discovery.md) and the selected connection's `tools/list`. A route in this document is not automatically available to ChatGPT, native clients, Lite, or the current signed-in principal.

Historical snapshot from `https://api-0.valkyrlabs.com/v1/api-docs` on 2026-06-02 (counts below are not a current deployment check):

- OpenAPI version: `3.1.0`
- API title/version: `ValkyrAI CORE API v0.9.25`
- Tags: `155`
- Paths: `844`
- Schemas: `454`

## Primary memory and authorization

Use GrayMatter as primary memory when the user has chosen that policy and the
host makes it active. Installation alone is not consent to automatic saving.
Hosted task/follow-up recall uses bounded read-only searches; native hosts follow
their active preflight instructions. Compile context only when applicable and
authorized; compilation has durable effects.

Honor explicit-save-only, pause and no-retrieval choices. Distinguish no matches,
failed retrieval and a skipped search. Read and confirm the exact memory before
forgetting it, inspect the deletion result itself, and verify its current
availability afterward. A not-found deletion is not a successful deletion.
See the [worked Forget example](agent-discovery.md#forget).

The following compatibility/legacy routes are capability-dependent API paths,
not a list of tools to call or a reason to bypass the user's selected account:

- `/MemoryEntry`
- `/MemoryEntry/write`
- `/MemoryEntry/query`
- `/MemoryEntry/read`
- `/MemoryEntry/export`
- `/MemoryEntry/bootstrap`
- `/MemoryEntry/bootstrap/digest`
- `/MemoryEntry/usage`
- `/memory`
- `/memory/write`
- `/memory/query`
- `/memory/read`
- `/memory/search`
- `/memory/compact`
- `/memory/expand`
- `/memory/prune`
- `/memory/reindex`
- `/memory/status`
- `/memory/capabilities`
- `/memory/usage`

Memory entry types used by the skill and MCP tools:

- `decision`
- `todo`
- `context`
- `artifact`
- `preference`

## Retrieval, Receipts, And Answer Policy

Receipt-backed retrieval should be used when an agent intends to answer from memory:

- `/graymatter-retrieval-receipts`
- `/graymatter-retrieval-receipts/{receiptId}`
- `/graymatter/retrieval-context`
- `/graymatter/retrieval-context/{receiptId}`
- `/graymatter/retrieval-tools`
- `/graymatter/retrieval-benchmark`

The returned receipt/policy signals are operational, not decorative. Agents must inspect `answerPolicy`, `retrievalStatus`, `recommendedAction`, provenance, freshness, and coverage before answering confidently.

## Semantic And Indexed Memory

GrayMatter exposes semantic/vector/index operations:

- `/memory/semantic-health`
- `/memory/semantic-index`
- `/memory/semantic-index/search`
- `/memory/semantic-index/reindex`
- `/memory/semantic-search`
- `/memory/semantic-search/capability`
- `/MemoryEntry/semantic`
- `/MemoryEntry/semantic-search`
- `/MemoryEntry/semantic/capability`
- `/MemoryEntry/semantic-search/capability`
- `/graymatter/semantic-index/manifest`

Agents should use semantic search or receipt-backed retrieval for fuzzy recall, and direct entity reads for known object IDs.

## Object Graph And Business Schema

GrayMatter is not only note storage. It exposes the RBAC-visible ValkyrAI object graph:

- `/graymatter/object-graph/shape`
- `/swarm-ops/graph`
- `/SwarmOps/graph`
- `/lookup/entity/{entity}`
- `/lookup/{uuid}`
- `/api-docs`
- `/docs/fragments/minimal`
- `/docs/fragments/schemas/{schemaName}`
- `/docs/fragments/schema-partials/{objectType}`
- `/docs/fragments/workflow`
- `/docs/fragments/execmodules`

Important live domains include:

- `Organization`, `Customer`, `Opportunity`, `Invoice`, `SalesOrder`, `LineItem`
- `Product`, `ProductFeature`, `SubscriptionPlan`, `AccountBalance`, `UsageTransaction`
- `Application`, `Project`, `Build`, `HostInstance`, `Deployment`
- `Workbook`, `Sheet`, `Cell`, `Workflow`, `Task`, `Run`, `WorkflowExecution`
- `Note`, `ContentData`, `FileRecord`, `MediaObject`, `Space`, `SpaceMember`
- `Goal`, `StrategicPriority`, `KeyMetric`, `SalesActivity`, `SalesPipeline`
- `Agent`, `Swarm`, `SwarmOps`, `AgentEventTrigger`
- `McpServer`, `McpTool`, `McpResource`, `McpMarketplaceItem`

## Activation, Auth, Credits, And Recovery

Agents should treat auth and credit recovery as first-class flows:

- `/auth/login`
- `/auth/me`
- `/auth/signup`
- `/auth/account-plan`
- `/credits/me/balance/summary`
- `/graymatter/activation/bridge`
- `/graymatter/activation/bridge/event`
- `/graymatter/activation/bridge/retry`
- `/graymatter/control`
- `/graymatter/admin/control`

Operational boundaries:

- Native installation can use the platform vault for hosted sessions and a private local profile for Lite authentication. Never put credentials in memory or support drafts.
- `scripts/gm-activate` is an explicit bootstrap path. The normal native stdio fast path starts discovery before sign-in and does not run legacy release/schema warmups.
- Legacy API/activation helpers can renew sessions, check signed updates, and replay deferred writes. Do not invoke those effects when the current task forbids them; a diagnostic command is not automatically read-only.
- Protected local replay is host-specific. An uncertain write must be reconciled before retry/replay; hosted ChatGPT does not promise a filesystem queue or background replay.
- Receipt policy, ACL checks and current server capability govern each operation. Sign-in, health, a tool annotation, or a credit balance does not establish access or successful completion.

## MCP And Agent Tooling

GrayMatter MCP exposes direct tools for:

- Memory write/read/query plus plan-bound tenant-local `omega_resolve_domains`, receipt-backed `omega_recall`, and idempotent `omega_forget`
- Retrieval receipts
- GrayMatter status and capabilities
- Semantic search and reindex
- Object graph shape
- Retrieval tool catalog and retrieval context
- Activation bridge and MCP bundles
- Swarm graph
- Generic RBAC-scoped entity list/get/create
- Live OpenAPI schema summary

The high-level OmegaRAG tools are additive: use `omega_remember` for durable
formation, `omega_plan` for a content-free deterministic plan, `omega_resolve_domains`
for an ACL-filtered local-first route, `omega_recall`
for the governed ContextPage/receipt/trajectory envelope, `omega_forget` for
scoped deletion proof, `omega_trajectory_get` for redacted trajectory
inspection, `omega_evaluate` for durable deterministic evaluation,
`omega_outcome` for content-free workflow/action/test outcome linkage, and
`omega_index_job` for estimate/start/inspect/cancel of durable tenant-scoped
semantic-index jobs plus profile-hash-verified dimension-migration activation
and rollback. Activation and rollback are destructive operator effects and
require explicit human approval. `omega_retrieval_run` starts, inspects, safely cancels,
or hash-verifiably resumes a tenant-scoped deep retrieval run; raw query text
is forwarded only for active execution and is never retained in durable run
state. All
forward operation inputs only; api-0 derives tenant, principal, owner, ACL,
and provider scope.

The generic entity tools are intentional: api-0 exposes a large business schema and the agent should operate against the current live schema rather than a stale hard-coded list.

## OmegaRAG Signature Canary

`scripts/graymatter-prod-acceptance.sh` is the release acceptance harness for
the receipt, context, RBAC-visible graph-shape, and semantic-manifest
signatures. It uses normal GrayMatter authentication, bounds the synthetic
context request, and emits a content-free JSON report: it never writes the
query, response bodies, tenant identifiers, or credentials to that report.
Every run requires `--environment staging|production`; the environment is
included in the evidence reference so reports cannot be relabeled later.

Use `--publish-capability-evidence` only with the administrator authority
needed to update the exact authentication scope. The harness publishes both
passes and failures and then verifies that the live capability manifest reports
`LIVE_VERIFIED` for passed signatures and `DEGRADED` for failed ones. This
prevents stale success evidence from surviving a failed release probe.
After publication, the harness also binds the report to the returned
capability manifest's environment, scope hash, and authority hash. Only these
manifest-verified reports are accepted by `scripts/gm-signature-history` for
the seven-day Phase 0 release window.
