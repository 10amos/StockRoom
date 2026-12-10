BEGIN;

ALTER TABLE products ADD CONSTRAINT products_serialized_device_check
  CHECK (
    UPPER(TRIM(category)) NOT IN ('PHONE', 'PHONES', 'SMARTPHONE', 'SMARTPHONES', 'MOBILE', 'LAPTOP', 'LAPTOPS', 'TV', 'TVS', 'TELEVISION', 'TELEVISIONS')
    OR is_serialized
  );

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM inventory_units u
    CROSS JOIN LATERAL unnest(ARRAY[u.imei_primary, u.imei_secondary, u.serial_number]) AS v(identifier)
    WHERE v.identifier IS NOT NULL AND TRIM(v.identifier) <> ''
    GROUP BY u.company_id, UPPER(TRIM(v.identifier))
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate serial/IMEI values exist; resolve them before applying migration 010';
  END IF;
END $$;

CREATE FUNCTION enforce_unit_identifiers_and_location() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  identifier TEXT;
  identifiers TEXT[];
BEGIN
  identifiers := ARRAY(
    SELECT UPPER(TRIM(value))
    FROM unnest(ARRAY[NEW.imei_primary, NEW.imei_secondary, NEW.serial_number]) AS value
    WHERE value IS NOT NULL AND TRIM(value) <> ''
    ORDER BY 1
  );
  IF cardinality(identifiers) = 0 OR
     cardinality(identifiers) <> (SELECT COUNT(DISTINCT value) FROM unnest(identifiers) AS value) THEN
    RAISE EXCEPTION 'A unit requires distinct non-empty serial/IMEI values' USING ERRCODE = '23514';
  END IF;

  FOREACH identifier IN ARRAY identifiers LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.company_id::text || ':' || identifier, 0));
    IF EXISTS (
      SELECT 1 FROM inventory_units u
      WHERE u.company_id = NEW.company_id AND u.id <> NEW.id
        AND identifier IN (UPPER(TRIM(u.imei_primary)), UPPER(TRIM(u.imei_secondary)), UPPER(TRIM(u.serial_number)))
    ) THEN
      RAISE EXCEPTION 'Serial/IMEI already exists in this company' USING ERRCODE = '23505';
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM products p WHERE p.id = NEW.product_id AND p.company_id = NEW.company_id AND p.is_serialized) THEN
    RAISE EXCEPTION 'Unit product must be serialized and belong to its company' USING ERRCODE = '23514';
  END IF;
  IF NEW.site_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM sites s WHERE s.id = NEW.site_id AND s.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'Unit site must belong to its company' USING ERRCODE = '23514';
  END IF;
  IF NEW.location_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM locations l WHERE l.id = NEW.location_id AND l.site_id = NEW.site_id AND l.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'Unit location must belong to its site and company' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_unit_domain_guards
BEFORE INSERT OR UPDATE OF company_id, product_id, site_id, location_id, imei_primary, imei_secondary, serial_number
ON inventory_units FOR EACH ROW EXECUTE FUNCTION enforce_unit_identifiers_and_location();

CREATE FUNCTION enforce_unit_service_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'FAULTY' AND NEW.status NOT IN ('FAULTY', 'AT_SERVICE_CENTRE', 'MISSING') THEN
    RAISE EXCEPTION 'Faulty units must go through service before returning to stock' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'AT_SERVICE_CENTRE' AND NEW.status NOT IN ('AT_SERVICE_CENTRE', 'AVAILABLE', 'FAULTY', 'RETURNED_TO_BRAND') THEN
    RAISE EXCEPTION 'Invalid service return transition' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'DEMO' AND NEW.status IN ('AVAILABLE', 'SEALED') THEN
    RAISE EXCEPTION 'Demo units cannot become new stock' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'MISSING' AND NEW.status IN ('AVAILABLE', 'SEALED', 'OPEN_BOX', 'DEMO')
     AND EXISTS (
       SELECT 1 FROM unit_history h WHERE h.company_id = OLD.company_id AND h.unit_id = OLD.id
       ORDER BY h.created_at DESC, h.id DESC LIMIT 1
     )
     AND (
       SELECT h.from_status FROM unit_history h
       WHERE h.company_id = OLD.company_id AND h.unit_id = OLD.id AND h.to_status = 'MISSING'
       ORDER BY h.created_at DESC, h.id DESC LIMIT 1
     ) = 'FAULTY' THEN
    RAISE EXCEPTION 'A missing faulty unit must return as faulty' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_unit_service_transition BEFORE UPDATE OF status ON inventory_units
FOR EACH ROW EXECUTE FUNCTION enforce_unit_service_transition();

COMMIT;
