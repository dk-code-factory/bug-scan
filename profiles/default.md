Find concrete defects that crash the program, corrupt/leak data, or can be exploited:
- Memory safety: UAF, double free, OOB read/write, uninitialized reads, dangling refs/iterators, lifetime/ownership bugs (captured refs outliving owner, moved-from use).
- Leaks: unreleased memory, fds, sockets, locks/permits; unjoined/unawaited tasks/goroutines/futures; unbounded caches/queues.
- Crashes/panics: null/nil deref, reachable unwrap/expect/assert/abort, unchecked index, div-by-zero, unhandled fatal exceptions.
- Security: injection (SQL/shell/path/format), missing authn/authz, unsafe deserialization, integer overflow/underflow in sizes/lengths, trusting untrusted lengths.
- Correctness: logic/off-by-one errors, data races/missing sync, swallowed errors losing data, broken invariants, wrong cleanup order.
Skip style, naming, performance nits, missing tests/comments, and speculative issues without a concrete trigger path.
Severity: critical = remote crash/RCE/data loss/corruption; high = realistic crash/leak/wrong result; medium = unusual conditions; low = minor.
