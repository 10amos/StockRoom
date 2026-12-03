# StockRoom Day 9 Staging Audit

## Status

The existing inventory schema, movement ledger, and ledger-derived stock service were preserved. The frontend integration is implemented and builds locally. Render staging deployment and live workflow verification are **not complete**.

## Existing implementation confirmed

- React 18, TypeScript, Vite, and React Router frontend.
- Express and TypeScript API, started from `Backend-Inventory_Core/Src/index.ts`.
- PostgreSQL connection through `DATABASE_URL`; Redis is configured for BullMQ.
- SQL migrations `001`–`006` include the company/site/product schema, append-only stock movement protections, and importer tables.
- JWT authentication and company-scoped APIs are present.
- `stock_movements` is append-only, and the existing movement-ledger service derives on-hand quantities from that ledger.
- Existing purchase-order receipt flow supports serialized units and appends ledger movements.

## Day 9 integration completed locally

- Added authorized company/site-scoped site and location retrieval.
- Added root `GET /health`, which checks PostgreSQL and Redis without exposing connection details.
- Added an opt-in staging mode to run the existing BullMQ import worker inside the API service (`RUN_IMPORT_WORKER_IN_API=true`), avoiding a separate paid worker resource.
- Restricted HTTP and Socket.IO CORS to configured `FRONTEND_URL` origins.
- Connected lookup balances and movement history to the existing ledger APIs and the selected authorized site.
- Added manual ledger receipts for quantity-tracked products; serialized receipts remain on the existing identifier-aware PO workflow.
- Added movement history with reference, item/SKU, movement, quantity, site/location, actor, and timestamp.
- Restricted matched-unit searches and the legacy stock endpoint to authorized site scopes.
- Production frontend builds no longer fall back to localhost API/socket URLs; set `VITE_API_URL` to the staging API `/api/v1` URL.

## Validation

- Backend: `npx tsc --noEmit` and `npm run build` passed.
- Frontend: `npm run build` passed.
- ESLint passed on the files changed for this task.
- Full frontend lint still reports pre-existing violations in `SocketProvider.tsx`.
- Database-backed import/ledger verification and live workflow tests were not run: no local Compose services are running, and the available backend `.env` was intentionally not inspected or used to avoid accidentally writing to an unknown database.

## Free-only staging plan and limitations

The requested branch `staging/day9-integration` was created from `94f34ec` and pushed to `10amos/StockRoom`; it currently includes staging setup commit `b9e56d4`. No Render resources have been provisioned. The only approved architecture to prepare is:

| Resource | Render plan | Purpose |
| --- | --- | --- |
| Static Site | Free | Existing Vite frontend |
| Web Service | Free | Existing Express API and, in Staging only, the embedded import worker |
| PostgreSQL | Free | New staging database, isolated from production |
| Key Value | Free | Redis for BullMQ and existing transfer locks |

No separate worker, paid disk, paid service, or workspace upgrade is part of this plan. The embedded worker starts only when `RUN_IMPORT_WORKER_IN_API=true`; its concurrency should be set to `1` on the Free web service.

Free-tier limitations are material: the API can sleep after inactivity, delaying requests and background jobs until it wakes; the embedded worker is unavailable while that service sleeps or restarts; Free Key Value is volatile, so pending jobs/locks may be lost on restart; and Free PostgreSQL has a limited lifetime and no backups. Do not claim imports are durable or continuously processed. Avoid relying on queued imports or Redis locks for a production workflow.

For the new staging database only, apply schema migrations `001`, `002`, `003`, `005`, and `006`, then run `004_seed_zenmark_digital.sql` last as the requested seed. Never run these against production or reset an existing database. Keep `DATABASE_URL`, Redis credentials, and `JWT_SECRET` in Render's secret environment-variable fields; set `FRONTEND_URL`, `NODE_ENV=production`, `RUN_IMPORT_WORKER_IN_API=true`, and `IMPORT_WORKER_CONCURRENCY=1` on the API. Set frontend `VITE_API_URL` to the staging API URL ending in `/api/v1`.

The Render workspace is accessible and shows the Hobby plan. The billing screen did not establish a universal hard $0 spend cap, so provisioning remains blocked under the user's zero-cost requirement. Provisioning, migrations, seed execution, and live workflow tests remain outstanding. After a hard $0 spend limit is verified, create only the four listed Free resources; then verify `/health`, login, authorized site selection, lookup, a receipt, its persisted ledger balance, movement history, and cross-company/site authorization.

The frontend integration is based on `f159ace` on `main` and committed locally as `e53bd7c`; `staging/day9-integration` is published through `b9e56d4`. This report does not claim that a staging deployment or live integration test succeeded.
