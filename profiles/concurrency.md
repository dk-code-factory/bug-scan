Concurrency review. Report only defects with two concrete interleaving paths:
- Data races: shared mutable state accessed without the lock/atomic used elsewhere
- Deadlocks: inconsistent lock order, waiting while holding a lock the waker needs, blocking on reactor/event-loop threads
- Atomicity violations: check-then-act or iterator invalidation across awaits/yields/unlocks
- Lost wakeups, missing cancellation/abort cleanup causing hangs, unawaited futures dropping errors
Skip generic advice.
