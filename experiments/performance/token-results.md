# Token-reduction research: closed

No token-saving optimization was proven to preserve finding/alternative quality and reduce
end-to-end scanner usage. **No experimental optimization was integrated or committed.**
Performance scanning retains its tested execution behavior.

Known recorded research-worker cost is **$201.74** at fixed study rates. This excludes supervising
chat/manual analysis, provider work without emitted usage and the separate scanning benchmarks.
It is an API-equivalent estimate, not an invoice. All failures and incomplete attempts remain
included; no further experiment is scheduled.

Representative results:

| Candidate / stage | Recorded result | Decision |
| --- | --- | --- |
| Shared source-provenance delivery, paired first round | Tokens +38.86%; estimated cost +23.04% | Rejected |
| Native-command source delivery, three-call feasibility | 2 quality passes; 1 correctness failure; $1.62 | Rejected |
| Optional skill catalog, four-call fixed-response probe | Input 22,395 → 14,997 tokens per call (-33.03%); identical replies, no tools; $0.125 total | Startup overhead reduction only |
| Optional skill catalog, assessment feasibility | 9/14 started; 8 quality passes, 1 failure; $3.86; 17.6 minutes including a review/resume gap | Quality preservation unproven; stopped |

The catalog assessment failure concerned a preferred producer-pruning alternative that did not
resolve shared client-health/recovery behavior. This is not evidence that removing the catalog
caused the error. All nine original calls completed and were reviewed; all 271 completed commands
were source-only. Five unstarted cases remained unstarted. CLI-warning classification corrections
retained the original reports and calls without paid retries.

The fixed-response result is not a 33% saving for real scans. It covers startup input only, while
source inspection, reasoning, output and repeated history dominate full assessment usage. Cache
warmth also differed, preventing a general dollar-saving claim.

Other interrupted and rejected experiments, prototypes, preparation files and detailed research
notes were preserved in a hash-verified local archive during finalization. Existing stores and
runtime transcripts remain at their original locations. The feature PR includes the completed
scanner, benchmark evidence and these conclusions, without the experimental runtimes.

The candidate-payload identity fix and preservation of unknown usage are correctness fixes already
covered by scanner regression tests; they are not evidence of token savings.
