BEGIN;

ALTER TABLE transfer_items
  ADD COLUMN source_location_id UUID REFERENCES locations(id);

COMMIT;
