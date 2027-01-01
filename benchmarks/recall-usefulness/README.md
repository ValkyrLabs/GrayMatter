# GrayMatter recovery and recall qualification

December 31, 2026, Pacific time. The comparison starts at `306ef66ce58586b2f5cba09d31c132804bc96473`. [Measured results](results.json) identify both runtimes by SHA-256. [First-pass results](first-pass.json) preserve the errors seen during development.

## What changed

Native preflight retrieves five decisions by default and reports any omissions. An explicit invariant tag survives both saves and searches. The fallback ranker favors distinctive whole terms, then newer evidence. For questions with at least four distinct nontrivial terms, fallback requires two distinct matches. That can miss a paraphrase with one shared identifier. Preflight still counts every applicable decision, including repeated text under distinct IDs. It cannot report readiness when relevant records are omitted. Semantic search keeps the server’s ordering and pagination positions while filtering retired records and duplicate IDs.

The MCP adapter distinguishes an expired caller credential, a denied operation and an unavailable signing-key service. It coalesces key refreshes during rotation. The hosted client owns OAuth renewal. A native process can accept a replacement from the selected store after a same-account reconnect. It checks the API binding and identity, including the native UUID and grant fields issued by the Java login path. The API still authenticates every request. Uncertain memory writes require reconciliation before replay. This follows the [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization) and the [OAuth bearer error definitions](https://www.rfc-editor.org/rfc/rfc6750#section-3.1).

## Retrieval results

A positive case succeeds only if the **first** result has the expected citation ID, the intact source passage and the required fact. An unsupported question succeeds only with no results. Recall at three checks for that same evidence anywhere in the first three results. The no-evidence control always abstains. These are retrieval decisions, with no generated answer or inference charge.

| Workload | No evidence | Baseline | First candidate run | Retest | Positive recall at three, before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| Workspace preflight | 0/18 | 14/18 | 16/18 | 18/18 | 17 → 18 of 18 |
| Lexical fallback | 3/21 | 16/21 | 18/21 | 21/21 | 18 → 18 of 18 |
| Follow-up questions | 1/8 | 5/8 | 6/8 | 8/8 | 6 → 7 of 7 |
| Last ten questions | 2/10 | 6/10 | 9/10 | 10/10 | 8 → 8 of 8 |
| Previous authorized excerpts | 0/5 | 5/5 | 5/5 | 5/5 | 5 → 5 of 5 |

The first two workloads share 18 questions. Avoid adding them together. The first candidate missed patch guidance, a token limit and the unsupported codec question. The follow-up exposed a diagnostic-routing tie and an OpenGL/OpenAPI collision. The last ten were written after that tuning. A database-upgrade passage matched a backup-retention question on one shared word. The minimum-match rule fixed that failure. **All three sets informed tuning.** The retest measures regression coverage. Independent generalization and real answer quality remain open.

The lexical workload improved first-place support from 16/18 to 18/18 and correct abstentions from 0/3 to 3/3. Stale and repeated passages in returned windows fell from 6 and 8 to zero. Preflight fell from 6 and 7 to zero. The five historical examples use excerpts from an earlier authorized retrieval with original IDs and manually chosen queries. They show no improvement in citation success. The excerpt file is private and excluded from this repository.

| Workload | Median UTF-8 bytes | Median tokens | Local p50 ms | Local p95 ms |
| --- | ---: | ---: | ---: | ---: |
| Workspace preflight | 3,331 → 3,014 | 741 → 655 | 0.403 → 0.398 | 0.578 → 0.617 |
| Lexical fallback | 1,908 → 1,310 | 447 → 306 | 0.219 → 0.359 | 0.314 → 0.526 |
| Follow-up questions | 1,880 → 1,101 | 425 → 246 | 0.240 → 0.419 | 0.353 → 0.553 |
| Last ten questions | 2,190 → 1,613 | 479 → 363 | 0.283 → 0.495 | 0.426 → 0.633 |
| Previous authorized excerpts | 1,219 → 825 | 308 → 205 | 0.063 → 0.079 | 0.121 → 0.123 |

The lexical median payload shrank 31.5% in tokens. Its local p95 increased by 0.212 ms. All five p95 values increased. The earlier compact ContextPage comparison of 8,334 to 1,562 tokens used a different workload.

## Method and replay

[The harness](paired.cjs) takes passages directly from versioned project documents. Fixture-only IDs encode paths and line ranges. The corpus adds distractors, three duplicate copies and four retired copies. The scorer rejects a wrong ID, a truncated passage and an expired record. No fixtures are saved in GrayMatter.

Both arms invoke the real native MCP HTTP handler using in-process streams. The upstream supplies identical authorized rows and an empty semantic result to isolate fallback. There are three warmups and 24 timed repetitions per question, alternating arm order, with 1,488 measured calls per arm including the optional private lane. The harness checks that the returned records stay identical across repetitions. Latency covers handler execution through serialization. It excludes network, actual embedding retrieval, tokenization and response grading. Payload size covers the model-facing `result.content[0].text` from the first measured call per question, using `js-tiktoken` 1.0.21 and `o200k_base`. Node v26.5.0 was used. Percentiles use nearest rank.

Run at the revision containing this report with the locked tokenizer in `benchmarks/store-context-probe` installed. These commands extract disposable source archives. They leave the shared checkout and Git history in place.

```bash
set -eu
scratch="$(mktemp -d)"
mkdir "$scratch/before" "$scratch/after" "$scratch/home"
git archive 306ef66ce58586b2f5cba09d31c132804bc96473 mcp-server scripts references .codex-plugin | tar -xf - -C "$scratch/before"
git archive HEAD mcp-server scripts references .codex-plugin | tar -xf - -C "$scratch/after"
env -i PATH="$PATH" HOME="$scratch/home" node benchmarks/recall-usefulness/paired.cjs \
  "$scratch/before/mcp-server" "$scratch/after/mcp-server" > "$scratch/measurements.json"
```

To replay separately authorized evidence, pass a private JSON array file as the optional third argument. Each entry requires `id`, `text` and `query`. Keep that file outside version control. Without it the public run omits the historical lane. Timing and duration fields can vary.

## Release evidence and limits

- The scoped source archive passed 398 of 402 checks with four Windows-only dialog cases skipped on macOS. This includes all 359 MCP tests, both download paths, the packaged session test and 29 VS Code checks. Extension bundling, TypeScript and ten shell suites passed.
- The packaged launcher used a fake credential store and a loopback API. The first request was denied. A replacement from a different principal caused no upstream call. A replacement for the original principal worked immediately and after process restart. No hosted session was used in this test.
- The installed Codex package labeled `0.3.7+codex.20261208` identified its native server as `0.1.0`. The baseline and candidate identified as `0.3.7`. All advertised the same 55 native tool names over protocol `2024-11-05`. The installed runtime hash starts with `3e90f70d`, the candidate with `a93e13c2`.
- Anonymous API-0 discovery reported version `0.3.7`, protocol `2025-06-18`, ten tools, matching issuer metadata and refresh support. The RC7 OAuth repair at `33bdc1816`, merged in `9b9cbb10d`, was reported separately. Discovery cannot prove the current ChatGPT grant works. A supported reconnect and authenticated same-account read remain outstanding.
- The shared checkout including unrelated edits yielded 367 passes, four Windows skips and one failure at `tests/documented_memory_controls.test.cjs:120`. The same failure reproduced with the original draft adapter. It exposes 13 public tools while the documentation and hosted service specify ten. The candidate excludes that draft and preserves its edits in the checkout.
- This qualification made no deployment, publication, account changes, provider calls or Java builds. It does not establish production latency, hosted semantic recall, paid usage, or long-term grant survival.
