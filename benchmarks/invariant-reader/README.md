# Native invariant reader qualification

The stock GrayMatter launcher at `d74e82aa85d204885759e1a60f280ee31d06adbc` and build `0.3.8+codex.202701010716` returned the same 858 synthetic decisions in the same order. Full text, IDs, scores and provenance matched field for field. At a limit of five, both reported 853 omissions and blocked clearance. The last long record ranked first.

## Measurements

[Loopback results](results.json) cover two warm-up pairs and 24 measured pairs in alternating order on Node 26.5.0. Each process ran one initialization and two preflights. Percentiles use nearest rank. Times include fixture service, local HTTP, ranking and stdio serialization. No production requests, inference or ledger calls were made.

| Per preflight | Previous launcher | Scoped launcher |
| --- | ---: | ---: |
| Status GETs | 1 | 1 |
| Page GETs | 32 | 9 |
| HTTP response body bytes including status | 2,001,660 | 247,670 |
| Cold start and first call p50 / p95, ms | 118.78 / 124.03 | 115.57 / 117.98 |
| First call after initialization p50 / p95, ms | 49.02 / 50.89 | 46.49 / 48.38 |
| Repeat call p50 / p95, ms | 22.67 / 24.33 | 21.98 / 22.54 |

Page requests fell 71.88% and response body bytes fell 87.63%. The old launcher read 31 nonempty pages and one empty terminal page. The scoped reader issued one request at a time until the last explicit continuation. Real network and database latency and account charges remain unmeasured. Each page remains subject to server admission. Each read can observe a different database state.

## Controls

Both processes use their own shipping `.mcp.json` command, a temporary home and a synthetic credential. The fixture models a stable decision list with 3,058 authorized rows and a separately labeled scoped result. It simulates filtering and normalization. Actual database filtering and ACL enforcement require separate server qualification. Cases cover mixed case, comma-separated and padded tags, inactive and trashed records, other owners, case-sensitive channels and denied rows. The scoped mode is explicit for loopback. A separate auto-mode trial on the same unrecognized host kept the old route.

A fully redacted first window still led to all 858 matches in ten page reads. Two simultaneous same-scope callers shared one status and nine pages. A second-page 403 exposed no prior rows. A missing endpoint returned incomplete coverage after one page request with no schema refresh or second scan. The reader tests also cover malformed envelopes, duplicate IDs, page-size drift, non-advancing continuations, budgets and scope isolation.

[Retrieval regression results](accuracy.json) use the [fixed source fixtures](../recall-usefulness/README.md). The revision in that file pins the corpus. The runtime hashes identify the two readers. Both passed 18/18 preflights, 21/21 lexical tasks including three abstentions, 8/8 validation cases and 10/10 additional cases with zero stale or duplicate citations. Cases overlap and informed earlier tuning. No model answers were generated.

## Reproduce from the candidate source

The second check needs the existing tokenizer dependency documented in the recall benchmark. Both checks can run offline with a loopback listener.

```bash
set -euo pipefail
fixture="$(mktemp -d)"
git archive d74e82aa85d204885759e1a60f280ee31d06adbc:plugins graymatter | tar -xf - -C "$fixture"
node benchmarks/invariant-reader/paired.cjs "$fixture/graymatter" plugins/graymatter
GRAYMATTER_INVARIANT_READER=scoped node benchmarks/recall-usefulness/paired.cjs \
  "$fixture/graymatter/mcp-server" plugins/graymatter/mcp-server
```

For rollback, set `GRAYMATTER_INVARIANT_READER=legacy` before launching a fresh client. Avoid retrying a failed or partially billed scan automatically.
