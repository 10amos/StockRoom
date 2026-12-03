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
- Added root `GET /health`, which checks PostgreSQL without exposing connection details.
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

## Staging blockers and safe deployment checklist

- No Render CLI or Render API credential is available in this environment, so services cannot be provisioned or a deployment/live health check performed.
- Confirm whether to use existing Render staging resources or provision new ones; choose the region and resource tiers before creating billable services.
- Configure backend `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `FRONTEND_URL`, and `NODE_ENV` in Render. Set frontend `VITE_API_URL` to the deployed backend URL ending in `/api/v1`.
- Use a **new staging database**, then apply migrations `001`–`006` in order. Do not run these against production or reset an existing database.
- Run the API web service and the separate `npm run worker:imports` background worker against the same staging PostgreSQL and Redis instances.
- After deployment, verify `/health`, login, authorized site selection, lookup, a receipt, the persisted ledger balance, movement history, and cross-company/site authorization.

The implementation was based on `f159ace` on branch `main` and committed locally as `e53bd7c`. This report does not claim that a staging deployment or live integration test succeeded.
