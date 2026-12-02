# Optional central usage ledger (preview)

Statistics only: this is not a provider proxy. Model requests continue to use each machine's existing provider. This package does not deploy or enable a service automatically.

Requires Node >=22.19.0. The built-in `node:sqlite` can emit an ExperimentalWarning on Node 22; it is not suppressed by the server. No additional runtime dependencies are required.

## Explicit startup

Choose a persistent database location outside VM disk directories and provide a long random shared-domain key through a protected environment (never a CLI argument):

```sh
export PI_TOKEN_USAGE_SERVER_TOKEN='<long-random-shared-domain-key>'
npm run server -- --host 127.0.0.1 --port 43187 --db /path/to/persistent/usage.db
```

These are placeholders, not an installation instruction. No service, firewall, reverse proxy, or real remote address is configured by this package.

Put an authenticated HTTPS reverse proxy in front of the loopback listener. All endpoints require authentication, including identity. Restrict access to a single trusted domain. Any holder of the shared key can register devices and read global accounting; this is not tenant isolation. Per-device upload credentials are bound to server identity and device UUID.

The server ledger uses SQLite schema 2 (client state remains independently schema 1). Schema 1 was an undeployed development prototype; it is refused without automatic migration, reset or re-registration. Use matching client/server code for this preview protocol.

Parent relationships freeze the first explicitly captured anonymous generation and creation time, not the latest target's age at query time. Delayed parent headers remain unresolved until their identity/time matches; absent, undated or ambiguous evidence is diagnosed rather than guessed. Later symlink retargeting cannot replace a captured parent. Relationships never captured before source loss cannot be reconstructed.

Persist the SQLite database and its normal WAL state; do not replace it while clients retain their identity. Back up with SQLite-aware tools. Unsupported/corrupt databases fail without reset. SIGINT/SIGTERM stop HTTP admission, cancel query workers, and close the database.

Limits: 2 MiB JSON bodies/responses, 1000 observations/2000 sources per batch, 2048 models, 4 active + 16 queued workers, 5-second queries, 100000 observations per connected accounting component. Exceeding a limit returns an error, not partial totals. Requests, SQL, credentials and submitted metadata are not logged.

## Client configuration (not enabled automatically)

`<agentDir>/pi-token-usage.json`:

```json
{"remote":{"url":"https://stats.example.invalid/optional-base","token":"<shared-domain-key>","deviceName":"my-device"}}
```

URLs must not contain credentials, a query, or a fragment. Plain HTTP requires explicit `allowInsecureHttp:true`; use it only for isolated development. Redirects are rejected.

Each machine begins accounting at its first successful registration, not configuration-file creation or extension installation. Reload/restart/retry retain that boundary. Old local records are baseline evidence only; they are not backfilled. Only usage metadata and anonymous event/session/source relationships are uploaded — not conversation text, thinking, tool arguments/results, absolute paths or provider credentials.

The server retains received observations even if local sessions are later deleted. Missing-before-capture usage cannot be recovered. Unprovable mixed-boundary summaries are excluded with diagnostics. Summary data without model attribution never inherits the parent's model.

Global today uses Asia/Shanghai (UTC+8). Cache hit rate is weighted: sum(cacheRead) / sum(input + cacheRead + cacheWrite), with a zero denominator shown as —. A remote failure is unavailable, never an old global report or silent local fallback. Without remote configuration, existing local behavior and local-midnight today remain unchanged.

This service is an opt-in preview. Only explicitly configured machines upload. Package consumers must use a genuine commit-pinned vendor snapshot; development snapshots must not be published.
