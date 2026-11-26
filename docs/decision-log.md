## DL-001: Data Ingestion Model — UI Upload vs Direct Filesystem Import

**Decision:** Users upload files through a web UI. Reconciliation results render interactively in the browser. The `export/` directory stays in the repo as a reference only; the app never auto-loads from it.

**Alternatives Considered:**
- *Direct filesystem import at startup*: Zero UI work, simplest code. **Drawback:** data source is baked into the project; reviewer cannot swap datasets without code changes; no live demonstration of idempotent re-import.
- *Pre-seeded database (`npm run seed`)*: Populates DB with synthetic data on command. **Drawback:** implies fake test data, violates traceability requirement that every record must trace to a real uploaded source file.

---

## DL-002: Database — SQLite vs PostgreSQL

**Decision:** SQLite via `better-sqlite3`. Database file created automatically on first run. No external service, no installation, no configuration.

**Alternatives Considered:**
- *PostgreSQL with Homebrew*: Full-featured, production-grade. **Drawback:** requires reviewer to install, configure, and start PG locally; potential path/permission issues on older Intel Macs; extra failure points.
- *PostgreSQL via Postgres.app*: No brew needed, no password. **Drawback:** still an extra download and manual step; not zero-step.
- *Docker Compose*: Hides infrastructure. **Drawback:** reviewer may not have Docker installed; obscures the engineering work of connection handling, schema creation, and error reporting in code.

---

