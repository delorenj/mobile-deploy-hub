# MOBI-119 bounded recovery continuation

Candybar is the only clock. These rows are an operational continuation, not authorization for a new deploy, release, version, install, billing or permissions change. Independent configuration review accepted the candidate; the manifests' `enabled = false` is creation metadata, while live state must be read from the Candybar API. The first scheduled effect remains pending. No live test fire is authorized.

| Window | Manifest | Schedule UTC | Correlation ID | Command ID |
|---|---|---|---|---|
| First | `first/candybar.toml` | `0 7 21 12 *` | `8faa2c9d-a9c8-4ce4-8795-4913e57a6d66` | `ce656df7-5325-4711-bd86-1bd774bad613` |
| Final | `final/candybar.toml` | `0 13 21 12 *` | `649ee1da-812e-49f9-a286-c2a8bde503e7` | `ee186194-d754-4f1f-9205-c1dd673a214b` |

These are plain directory manifests for a temporary bounded operational continuation, not installed Node hub services. Candybar supports `candybar register <directory>` for this form; that operation is create-only, so do not re-register these already existing rows. Their project tags and registered runners remain unchanged. Read the live rows by name with `candybar show`, and reconcile any future definition change deliberately rather than attempting a duplicate creation.

The per-row persisted IDs are distinct; replaying a row uses the same command identity and idempotency key, not a fresh send. Each runner checks the real UTC calendar hour using `/usr/bin/date` before `exec bb emit`: outside its exact 2026-12-21 hour it exits without emitting. Cron has no year, so annual future ticks are possible if a row is not archived, but its shell guard will not issue a command then. The prompt `PROMPT.md` applies additional workflow, attempt, ownership and deadline restrictions, which remain agent-level instructions rather than mechanical fences.

The canonical source is `hermes://agent/mobile-deploy-hub-pm`, producer `hermes-agent:mobile-deploy-hub-pm`, actor `mobile-deploy-hub-pm`; each command targets that PM. A PubAck proves transport, not completion. Uncertain command or handback outcomes require reconciliation, never blind resend. The original combined row was archived and must not be resumed. Registry IDs and verification live in `runtime/handbacks/mobi-119-20261221/continuation-setup.md` (ignored local runtime, not a public artifact).
