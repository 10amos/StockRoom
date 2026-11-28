# Phase 1 Database Architecture

## Core tables

`companies` define tenants; `sites` are company-owned facilities; `locations` are storage areas within sites; `staff` are company users; `items` define serialized or bulk stock; and `movements` record every immutable inventory event.

## Tenancy and integrity rules

- `companies` is the tenant root. It has no `company_id`; every other domain table has a non-nullable `company_id` referencing `companies(id)`.
- Derive the tenant from the authenticated identity, never from an untrusted request field. Apply company scope to every read and write; PostgreSQL row-level security may be added as defense in depth.
- Tenant-owned identifiers are unique only within their company, such as `UNIQUE (company_id, code)` or `UNIQUE (company_id, sku)`. Every tenant-owned table also exposes `UNIQUE (company_id, id)` so composite references can enforce scope.
- Foreign keys include `company_id`: for example, `(company_id, site_id)` references `sites(company_id, id)` and `(company_id, location_id)` references `locations(company_id, id)`. Location references also include the parent site, preventing a valid location from being paired with a different site in the same company.
- Use `ON DELETE RESTRICT` for tenant and ledger references. Deactivation is preferred to deleting records that have inventory history.

## PostgreSQL DDL

This is a clean-install baseline for PostgreSQL 13 or later. It creates the six Phase 1 tables, supporting indexes, serialized-item validation, and ledger mutation guards.

```sql
BEGIN;

CREATE TYPE movement_type AS ENUM (
  'RECEIPT',
  'TRANSFER',
  'DISPATCH',
  'ADJUSTMENT',
  'RETURN'
);

CREATE TABLE companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (length(btrim(code)) > 0),
  CHECK (length(btrim(name)) > 0)
);

CREATE TABLE sites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_sites_company_id UNIQUE (company_id, id),
  CONSTRAINT uq_sites_company_code UNIQUE (company_id, code),
  CHECK (length(btrim(code)) > 0),
  CHECK (length(btrim(name)) > 0)
);

CREATE TABLE locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  site_id UUID NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_locations_company_id UNIQUE (company_id, id),
  CONSTRAINT uq_locations_company_site_id UNIQUE (company_id, site_id, id),
  CONSTRAINT uq_locations_company_site_code UNIQUE (company_id, site_id, code),
  CONSTRAINT fk_locations_company_site
    FOREIGN KEY (company_id, site_id)
    REFERENCES sites (company_id, id) ON DELETE RESTRICT,
  CHECK (length(btrim(code)) > 0),
  CHECK (length(btrim(name)) > 0)
);

CREATE TABLE staff (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  staff_number TEXT NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  site_id UUID,
  location_id UUID,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_staff_company_id UNIQUE (company_id, id),
  CONSTRAINT uq_staff_company_number UNIQUE (company_id, staff_number),
  CONSTRAINT uq_staff_company_email UNIQUE (company_id, email),
  CONSTRAINT fk_staff_company_site
    FOREIGN KEY (company_id, site_id)
    REFERENCES sites (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_staff_company_location
    FOREIGN KEY (company_id, location_id)
    REFERENCES locations (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_staff_location_site
    FOREIGN KEY (company_id, site_id, location_id)
    REFERENCES locations (company_id, site_id, id) ON DELETE RESTRICT,
  CHECK (location_id IS NULL OR site_id IS NOT NULL),
  CHECK (length(btrim(staff_number)) > 0),
  CHECK (length(btrim(full_name)) > 0),
  CHECK (length(btrim(email)) > 0)
);

CREATE TABLE items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  tracking_mode TEXT NOT NULL
    CHECK (tracking_mode IN ('SERIALIZED', 'BULK')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_items_company_id UNIQUE (company_id, id),
  CONSTRAINT uq_items_company_sku UNIQUE (company_id, sku),
  CHECK (length(btrim(sku)) > 0),
  CHECK (length(btrim(name)) > 0)
);

CREATE TABLE movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ledger_sequence BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  item_id UUID NOT NULL,
  movement_type movement_type NOT NULL,
  quantity BIGINT NOT NULL CHECK (quantity > 0),
  unit_identifier TEXT,
  from_site_id UUID,
  from_location_id UUID,
  to_site_id UUID,
  to_location_id UUID,
  actor_staff_id UUID,
  idempotency_key TEXT NOT NULL,
  request_hash BYTEA NOT NULL CHECK (octet_length(request_hash) = 32),
  reverses_movement_id UUID,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_movements_company_id UNIQUE (company_id, id),
  CONSTRAINT uq_movements_company_idempotency UNIQUE (company_id, idempotency_key),
  CONSTRAINT fk_movements_company_item
    FOREIGN KEY (company_id, item_id)
    REFERENCES items (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_movements_company_actor
    FOREIGN KEY (company_id, actor_staff_id)
    REFERENCES staff (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_movements_from_site
    FOREIGN KEY (company_id, from_site_id)
    REFERENCES sites (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_movements_to_site
    FOREIGN KEY (company_id, to_site_id)
    REFERENCES sites (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_movements_from_location
    FOREIGN KEY (company_id, from_location_id)
    REFERENCES locations (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_movements_to_location
    FOREIGN KEY (company_id, to_location_id)
    REFERENCES locations (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_movements_from_site_location
    FOREIGN KEY (company_id, from_site_id, from_location_id)
    REFERENCES locations (company_id, site_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_movements_to_site_location
    FOREIGN KEY (company_id, to_site_id, to_location_id)
    REFERENCES locations (company_id, site_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_movements_reversal
    FOREIGN KEY (company_id, reverses_movement_id)
    REFERENCES movements (company_id, id) ON DELETE RESTRICT,
  CHECK (length(btrim(idempotency_key)) > 0),
  CHECK (reverses_movement_id IS NULL OR reverses_movement_id <> id),
  CHECK (
    (movement_type = 'RECEIPT'
      AND from_site_id IS NULL AND from_location_id IS NULL
      AND to_site_id IS NOT NULL AND to_location_id IS NOT NULL)
    OR
    (movement_type = 'TRANSFER'
      AND from_site_id IS NOT NULL AND from_location_id IS NOT NULL
      AND to_site_id IS NOT NULL AND to_location_id IS NOT NULL
      AND (from_site_id, from_location_id)
          IS DISTINCT FROM (to_site_id, to_location_id))
    OR
    (movement_type = 'DISPATCH'
      AND from_site_id IS NOT NULL AND from_location_id IS NOT NULL
      AND to_site_id IS NULL AND to_location_id IS NULL)
    OR
    (movement_type = 'ADJUSTMENT'
      AND (
        (from_site_id IS NOT NULL AND from_location_id IS NOT NULL
          AND to_site_id IS NULL AND to_location_id IS NULL)
        OR
        (from_site_id IS NULL AND from_location_id IS NULL
          AND to_site_id IS NOT NULL AND to_location_id IS NOT NULL)
      ))
    OR
    (movement_type = 'RETURN'
      AND from_site_id IS NULL AND from_location_id IS NULL
      AND to_site_id IS NOT NULL AND to_location_id IS NOT NULL)
  )
);

CREATE INDEX ix_locations_company_site
  ON locations (company_id, site_id);
CREATE INDEX ix_staff_company_site_location
  ON staff (company_id, site_id, location_id);
CREATE INDEX ix_movements_item_sequence
  ON movements (company_id, item_id, ledger_sequence DESC);
CREATE INDEX ix_movements_source_balance
  ON movements (company_id, item_id, from_location_id, ledger_sequence DESC)
  WHERE from_location_id IS NOT NULL;
CREATE INDEX ix_movements_destination_balance
  ON movements (company_id, item_id, to_location_id, ledger_sequence DESC)
  WHERE to_location_id IS NOT NULL;
CREATE INDEX ix_movements_serial_history
  ON movements (company_id, item_id, unit_identifier, ledger_sequence DESC)
  WHERE unit_identifier IS NOT NULL;
CREATE INDEX ix_movements_reversal
  ON movements (company_id, reverses_movement_id)
  WHERE reverses_movement_id IS NOT NULL;

CREATE FUNCTION validate_movement_tracking_mode()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  item_tracking_mode TEXT;
BEGIN
  SELECT tracking_mode
    INTO item_tracking_mode
    FROM items
   WHERE company_id = NEW.company_id
     AND id = NEW.item_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Item % does not belong to company %', NEW.item_id, NEW.company_id
      USING ERRCODE = '23503';
  END IF;

  IF item_tracking_mode = 'SERIALIZED' THEN
    IF NEW.quantity <> 1 OR NEW.unit_identifier IS NULL
       OR length(btrim(NEW.unit_identifier)) = 0 THEN
      RAISE EXCEPTION 'Serialized movements require quantity 1 and a unit identifier'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.unit_identifier IS NOT NULL THEN
    RAISE EXCEPTION 'Bulk movements must not include a unit identifier'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER movements_validate_tracking_mode
  BEFORE INSERT ON movements
  FOR EACH ROW
  EXECUTE FUNCTION validate_movement_tracking_mode();

CREATE FUNCTION reject_movement_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'movements is append-only; record a compensating movement instead'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER movements_no_update_or_delete
  BEFORE UPDATE OR DELETE ON movements
  FOR EACH ROW
  EXECUTE FUNCTION reject_movement_mutation();

CREATE TRIGGER movements_no_truncate
  BEFORE TRUNCATE ON movements
  FOR EACH STATEMENT
  EXECUTE FUNCTION reject_movement_mutation();

COMMIT;
```

## Derived inventory queries

The ledger is the source of truth. These queries are company-scoped; `$1` is the company UUID from the authenticated identity.

Bulk and serialized quantity by item and location:

```sql
WITH signed_movements AS (
  SELECT company_id, item_id, from_location_id AS location_id, -quantity AS quantity_delta
    FROM movements
   WHERE company_id = $1
     AND from_location_id IS NOT NULL
  UNION ALL
  SELECT company_id, item_id, to_location_id AS location_id, quantity AS quantity_delta
    FROM movements
   WHERE company_id = $1
     AND to_location_id IS NOT NULL
)
SELECT company_id, item_id, location_id, sum(quantity_delta) AS quantity_on_hand
  FROM signed_movements
 GROUP BY company_id, item_id, location_id
HAVING sum(quantity_delta) <> 0;
```

Current location of each serialized unit in a company:

```sql
WITH latest_unit_movement AS (
  SELECT DISTINCT ON (company_id, item_id, unit_identifier)
         company_id, item_id, unit_identifier,
         to_site_id, to_location_id, ledger_sequence
    FROM movements
   WHERE company_id = $1
     AND unit_identifier IS NOT NULL
   ORDER BY company_id, item_id, unit_identifier, ledger_sequence DESC
)
SELECT company_id, item_id, unit_identifier, to_site_id, to_location_id
  FROM latest_unit_movement
 WHERE to_location_id IS NOT NULL;
```

## Immutable movement ledger

- Treat each `movements` row as an immutable fact. The `BEFORE UPDATE OR DELETE` trigger rejects row mutations; the additional `BEFORE TRUNCATE` trigger blocks bulk removal. The runtime application role should also have no `UPDATE`, `DELETE`, or `TRUNCATE` privileges on this table.
- Correct mistakes with new compensating entries linked through `reverses_movement_id`; never edit or remove the original. Reverse a transfer with a new transfer in the opposite direction. Reverse receipts, dispatches, returns, and adjustments with the appropriate compensating inbound or outbound movement. A reversal itself is still subject to the same tenant, quantity, stock, and idempotency rules.
- `RECEIPT` and inbound `RETURN` add quantity at the destination; `DISPATCH` subtracts from the source; `TRANSFER` subtracts at the source and adds at the destination. An `ADJUSTMENT` uses exactly one side: destination for an increase or source for a decrease.
- Derive bulk balances by summing destination quantities positively and source quantities negatively, grouped by `(company_id, item_id, location_id)`. Do not treat a cached balance as the authoritative ledger.
- Derive a serialized unit's current location from its latest movement for `(company_id, item_id, unit_identifier)`, ordered by `ledger_sequence DESC`. A latest movement with no destination means it is outside inventory. The write path must verify the unit's current location before accepting a move.
- For each write transaction, first acquire the idempotency-key transaction lock and check for an existing `(company_id, idempotency_key)`. Return the existing movement if its `request_hash` matches; reject reuse of the key with a different request. Then lock the item row with `SELECT ... FOR UPDATE` before reading balances or unit location, validate available stock/current location, insert the movement, and commit. The item lock serializes competing writes for that item so they cannot both consume the same stock. Keep the unique idempotency constraint as the final race-safe deduplication guard.
- Example idempotency lock: `SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2, 0));` where `$1` is the authenticated company UUID and `$2` is the idempotency key. Lock any additional item rows in a consistent order when an operation spans multiple items.
- Example item lock: `SELECT id FROM items WHERE company_id = $1 AND id = $2 FOR UPDATE;`. The movement insert trigger also locks the referenced item and enforces serialized-versus-bulk row shape. All ledger writes must still follow the transaction protocol above.
- Use `request_hash` as a SHA-256 hash of the canonicalized request payload. A retry with the same key and same hash is a no-op returning the original result; a retry with a different hash is a conflict, not a second movement.

## Sign-Off & Approval

Day 7 mentor/client approval is required before Phase 1 schema implementation is considered approved.

| Approver | Name | Decision (Approve / Changes requested) | Date | Signature / Notes |
|---|---|---|---|---|
| Mentor |  |  |  |  |
| Client |  |  |  |  |
