# GrayMatter model context benchmark

December 24, 2026 · local MCP comparison · [Machine-readable measurements](results.json)

The default hosted replay fell from **8,334 to 1,562 structured tokens** (81.26%). The complete serialized MCP tool result fell from **30,544 to 10,280 bytes** (66.34%). A client that consumes only the text block now receives **1,575 tokens**, up from 1,475. That extra 100 tokens restores the complete warning block and three complete summaries. The old preview contained the IDs but zero complete summaries.

Both hosted inputs produced the same three source IDs, the same summaries, the same 779-token server estimate and the same 0.7234 retrieval score. The evaluator was disabled. The receipt allowed use and still had a missing retrieval term. Both the structured and text outputs preserve that gap and the exact authorized evidence. Reducing the retrieval ceiling alone did not alter selection on this workload.

## Measurements

Each cell shows baseline → candidate. Structured and result sizes are UTF-8 bytes. The result includes both response channels and JSON escaping. The text count includes its introductory message. These are alternative views of the same response. Do not sum them. Latencies are local p50 / p95 in milliseconds.

| Workload | Structured bytes | Structured tokens | Text tokens | Result bytes | Local p50 / p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Hosted 4,000 | 25,534 → 4,896 | 8,334 → 1,562 | 1,475 → 1,575 | 30,544 → 10,280 | 2.761 / 3.611 → 2.043 / 2.731 |
| Hosted 2,000 | 25,539 → 4,896 | 8,288 → 1,550 | 1,454 → 1,563 | 30,549 → 10,280 | 2.493 / 3.437 → 1.847 / 2.599 |
| Two rules and one fact | 7,619 → 2,524 | 2,278 → 803 | 2,285 → 816 | 16,017 → 5,384 | 1.882 / 2.526 → 1.828 / 2.364 |
| Caveat required | 8,100 → 2,749 | 2,398 → 858 | 2,419 → 879 | 17,070 → 5,866 | 1.783 / 2.307 → 1.764 / 2.283 |
| Multibyte pressure | 52,089 → 7,262 | 17,004 → 2,236 | 1,237 → 2,257 | 57,007 → 14,925 | 2.377 / 2.943 → 2.120 / 2.701 |
| Low confidence | 1,076 → 1,354 | 270 → 349 | 287 → 366 | 2,420 → 3,012 | 1.622 / 2.025 → 1.673 / 2.204 |
| Explicit ACL denial with a contradictory allow flag | 7,617 → 986 | 2,280 → 247 | 2,287 → 264 | 16,013 → 2,232 | 1.876 / 2.190 → 1.723 / 1.994 |
| Native get_context | — | — | 2,554 → 1,121 | 9,073 → 3,781 | 1.705 / 2.086 → 1.760 / 2.156 |

## Evidence, policy and compatibility

- The two hosted cases used the tagged app to replay existing authorized receipts with their original task. The original live call reported 25,584 and 25,588 structured characters. Separate replays measured 25,534 and 25,539 characters. Each local baseline reproduced its captured structured JSON and text byte for byte. The earlier 4,513-character offline estimate used a different set of fields. These measurements include the candidate projection's policy, coverage and source locators.
- Both rule fixtures retained 2/2 designated rules and 3/3 whole evidence records on both channels. The native fixture retained the same records in the bound prompt. The hosted captures have no hand-labeled rules, so their rule counts are zero and the check compares the entire compiler summary. The multilingual fixture retained the invariant and newest relevant record, enumerated the other three references as omitted, preserved all five source locators and required a caveat. A whole constraint that cannot fit causes withholding. No fixture uses candidate previews to fill gaps.
- The authorized receipt GET results were byte-identical between versions for all five positive hosted and synthetic compilation cases. The two negative GET results intentionally differ. Low confidence keeps the retry gate and now includes permitted coverage diagnostics. A synthetic RBAC denial combined with a positive answer flag previously exposed all three fixture records. The candidate withheld all three, including their IDs, on both compilation and receipt lookup. This is a simulated upstream inconsistency.
- The adapter preserves the server's original task and retrieval controls. The ordinary hosted page carries one complete evidence block. When every source has a matching locator, the item references in the block and the pointer targets supply the identity mapping. Otherwise the page includes a compact item table. The authoritative receipt remains available via `retrieval_receipt_get` subject to current access. The dedicated hosted typed endpoint pair still requires owning hydration of both endpoints.
- Native `get_context` selects whole conversation turns, preserves explicit constraints and the latest turn, and reports omissions. Native controller hydration returns only sources verified in the current event. The adapter exposes the supported optional `maxTokens` control. It performs no automatic hydration.
- The server's `tokenEstimate` covers the original compiled page. The adapter combines a 16 KiB text limit, a multibyte sizing heuristic and whole-record selection. Provider tokenization can differ. A smaller presentation never expands the source authorization or fills a missing term.

## Protocol and limits

Compared Git archives of `aaedc0e05c1dc1888409ff7ff937f94f0e684525` and `7228f3d4e5f90bf2ee875e2508a4a5592877bf79`. The harness ran on macOS arm64 with Node v26.5.0 and js-tiktoken 1.0.21 using `o200k_base`. It sent JSON-RPC calls to two local HTTP MCP servers, alternating the order of each pair sequentially. Each workload had six warmup pairs and 40 measured pairs. Timings cover request construction through full response read, with tokenization outside the timed call. Percentiles use nearest rank. The harness checks deterministic output across repeats.

The hosted inputs are already sanitized app responses. The fixture supplies the identical authorized data to both handlers. The other six cases are synthetic. Authentication verification and the upstream API are simulated on loopback. The measurements isolate adapter behavior. The earlier hosted calls took 14.962 and 10.889 seconds under different conditions and cannot establish a speedup. Production latency, retrieval ranking changes, model answer accuracy, provider usage and cost remain unmeasured. No paid inference ran. The historical low-confidence and production-health cases were represented by gate tests. Live resolution of those gaps requires current evidence from the owning service.

## Reproduction

Run from the repository root with the dependencies in `benchmarks/store-context-probe/package-lock.json` installed. The harness uses that lockfile's existing tokenizer. The following commands export sources without changing the working branch. They run five synthetic hosted fixtures, one synthetic native fixture and the native launcher check.

The commands use the published main history after reconciliation. The original measured commits above were local. The preflight patch was already upstream as `003c403a`. Replaying only the context changes onto `c7c18a05` produced `a4820cff`. All six synthetic cases reproduced every non-timing metric against this pair. The hosted measurements above remain those of the original comparison.

```bash
scratch=$(mktemp -d)
mkdir "$scratch/before" "$scratch/after"
git archive c7c18a05120f146db684cf70aa8cc225cae0e254 | tar -xf - -C "$scratch/before"
git archive a4820cffc8fb6fb7cf725401bc5f9c18f5cee30b | tar -xf - -C "$scratch/after"
node benchmarks/model-context/paired.cjs "$scratch/before/mcp-server" "$scratch/after/mcp-server"
GM_REPLAY_ROOT="$scratch/after" node --test benchmarks/model-context/stdio.test.cjs
```

For an authorized private replay, append paths to the 4,000 and 2,000 app result JSON files in that order. Each file needs `structuredContent` and `content`. Use the same task, the same three retained sources and still-valid pages. The harness compares each capture with its baseline and verifies receipt and source parity. Raw captures stay outside the repository. [The committed results](results.json) contain counts and timing only.

## Qualification

| Check | Result |
| --- | --- |
| Full MCP suite on the two Git archives | 307/307 before, 316/316 after |
| Shared checkout with existing integration edits | 329/329 before, 338/338 after |
| Cached remote tip `c7c18a05120f146db684cf70aa8cc225cae0e254` plus implementation in a temporary export | 339/339 |
| MCP contract and portable contract | Both passed |
| Packaged root and plugin runtime | 2/2 passed |
| Codex launcher over stdio | Passed on working checkout, candidate archive and packaged mirror |
| Isolated Lite lifecycle and association recall | Passed with temporary H2 and JAR SHA-256 `a059d353daa3f1c37af22241ae56d67ef1be603b04af0d7a0292f9cd5c8b815f` |

The local code awaits the coordinated API-0 release. No deployment, live policy change or remote branch update was performed.
