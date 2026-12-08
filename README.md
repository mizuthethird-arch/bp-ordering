# bp-ordering

Orders of Bar Praza. Serves `GET /api/v1/orders` (staff with `orders.view`) from its own `ordering` database.

- Run: from `bp-platform`, `make up`.
- Test: `sh scripts/docker-test.sh "pnpm coverage"`.
- Contract: `@barpraza/contracts/openapi/ordering.yaml`.
- A business day ends at 02:00 Europe/Madrid.
