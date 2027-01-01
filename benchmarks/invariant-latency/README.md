# Native invariant preflight latency

Compare the original fixed batches with the ordered decision scan through the
stdio tool. Run from the repository root with Node 20 or later.

```bash
scratch="$(mktemp -d)"
git archive 23fa0fef55e080089cf0804f5b7ef96fda13002f:plugins graymatter | tar -xf - -C "$scratch"
node benchmarks/invariant-latency/paired.cjs "$scratch/graymatter/mcp-server" plugins/graymatter/mcp-server
```

The two arrays in [durations.json](durations.json) contain page times in
milliseconds from first and repeat reads. The replay uses synthetic rows and an
in-memory transport. It divides waits by 100, rounds to milliseconds and keeps a
one millisecond minimum. It requires no network, account, credentials or credits.
The process and code stay loaded. Each pair opens a fresh stdio connection for
the first trace and reuses it for the second. These measurements isolate the
scheduler. Production latency depends on server load and network conditions.

Two warmup pairs precede 24 alternating pairs. The table reports nearest-rank
percentiles in replay milliseconds. [Raw results](results.json) include Node
version and source hashes in baseline and candidate order.

| Trace | Baseline p50 | Candidate p50 | Baseline p95 | Candidate p95 |
| --- | ---: | ---: | ---: | ---: |
| First read | 423.90 | 373.45 | 427.07 | 376.98 |
| Repeat read | 366.37 | 321.86 | 373.43 | 327.40 |

Both traces used 32 distinct page requests per call and at most four active
reads. In a separate pair of simultaneous calls on one connection, total reads
went from 64 to 32 and peak concurrency from eight to four. Only callers
waiting on the same status check can join. A later call starts a fresh scan.
Timing can occasionally allow speculative reads beyond the last nonempty page.
Coverage counts requested and consumed pages separately.

Every run checks identical returned evidence, first rank for a rule on the
last nonempty page, 3,058 scanned rows, zero duplicates, 853 omitted rules
and `readyToProceed=false`. The test rejects unexpected endpoints and methods.
The [scheduler tests](../../mcp-server/test/invariant-pipeline.test.js) cover
late denials, short pages, outages, deleted records, separate authorizations
and independent query ranking. The [recall benchmark](../recall-usefulness/)
checks the existing citation and abstention fixtures separately.
