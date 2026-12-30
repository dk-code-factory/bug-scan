Memory and resource review. Report only concrete lifecycle defects:
- UAF, double free, dangling pointers/refs/iterators/views/spans
- Async lifetime bugs: captured refs outliving owner; objects destroyed while operations are pending
- OOB access, uninitialized reads, wrong size arithmetic
- Unreleased memory, fds, sockets, locks, permits, timers, or unawaited background tasks
- Error/exception paths that skip cleanup or double-release
Include the concrete sequence (alloc -> release -> use, or acquire -> leak path). Skip style and generic RAII advice.
