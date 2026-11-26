# Commerce hardening, 2026-11-26

Reviewed baseline `31636a0` across the browser and catalog, hosted checkout,
optional payments and merchant connections, webhook and egress boundaries,
memory and PostgreSQL stores, packaging, and release workflows.

- Request bodies now stop at their byte ceiling as chunks arrive. Verified
  webhooks share one bounded read with optional raw archiving. Node rejects
  incomplete streams, and the Vercel bridge bounds input before adapting it.
- Provider deadlines include the response body. Credentialed requests and
  event deliveries reject redirects, and unused delivery response streams
  are cancelled. The hosted link verifier retains its explicit manual HEAD
  behavior.
- Durable receipts remain processed when an enqueue acknowledgement arrives
  after the worker completes. Separate ingress returns a retryable response
  while an enqueue is pending and releases known failures with a safe receipt.
  PostgreSQL transactional ingress remains available.
- Multi-item carts find trusted SKUs in one catalog pass. On Node 22.23.4,
  seven paired 50-item requests against 120,000 products produced identical
  responses, reduced SKU reads from 5,998,825 to 120,100, and reduced median
  wall time from 1,108.285 to 31.789 ms. The memory rate limiter now bounds
  active keys and reclaims expired windows.
- The schema validation lockfile uses `fast-uri` 3.1.9. The registry audit
  moved from one moderate advisory-bearing dependency to zero affected
  dependencies. Workflow actions and the secret-scan image use immutable
  references. The release workflow serializes by tag and verifies npm
  SHA-512 integrity before attaching the package and SBOM to GitHub.

`npm run validate` passed on Node 22.23.4, 24.22.1, and 26.12.1 with 160
passing tests and five PostgreSQL tests run separately. All five passed on
a fresh local PostgreSQL 14.20 instance. The 12 browser fixtures passed on
local Chrome. The clean package command and both root and runtime imports
resolved from an isolated npm installation. The actual pack workflow produced
the expected integrity. A fixture registry verified same-package replay,
mismatch rejection, release propagation, and failure handling. The payment
and publication checks used fixture transports.
