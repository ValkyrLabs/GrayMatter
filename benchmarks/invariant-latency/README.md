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
| First read | 421.46 | 368.50 | 431.36 | 379.61 |
| Repeat read | 362.81 | 357.50 | 387.89 | 367.56 |

Both traces used 32 distinct page requests per call and at most four active
reads. In a separate pair of simultaneous calls on one connection, total reads
went from 64 to 32 and peak concurrency from eight to four. Only callers
waiting on the same status check can join. This applies to both a named
profile and a single unnamed account. A later call starts a fresh scan.
The observed repeat-read difference is small enough to be sensitive to noise.

Live list requests can debit credits per page. Run this benchmark offline.
A delayed empty page at a group boundary used to allow the first read of the
next group. The scanner now waits for that boundary, then overlaps the next
group with earlier pages still in flight. It still may issue reads past the
end within the final group. Coverage counts requested and consumed pages
separately. The replay checks the number of reads as well as evidence.

Every run checks identical returned evidence, first rank for a rule on the
last nonempty page, 3,058 scanned rows, zero duplicates, 853 omitted rules
and `readyToProceed=false`. The test rejects unexpected endpoints and methods.
The [scheduler tests](../../mcp-server/test/invariant-pipeline.test.js) cover
late denials, short pages, outages, deleted records, separate authorizations
and independent query ranking. The [recall benchmark](../recall-usefulness/)
checks the existing citation and abstention fixtures separately.
