Security review. Report only exploitable or likely-exploitable defects with a concrete path from untrusted input (network, files, CLI, env, IPC, user data):
- Injection (SQL/CQL, shell, path traversal, format string, template, header/log)
- Authn/authz gaps, skipped privilege checks, permission TOCTOU
- Reachable memory corruption: buffer/integer overflows in size math, trusted length fields, UAF
- Unsafe deserialization, input-driven unbounded allocation/recursion (DoS)
- Hardcoded secrets, weak crypto, disabled TLS verification, predictable security RNG
Severity: critical = remote unauthenticated; high = remote authenticated or local privilege gain; medium/low otherwise.
Skip hardening advice without a concrete attack path.
