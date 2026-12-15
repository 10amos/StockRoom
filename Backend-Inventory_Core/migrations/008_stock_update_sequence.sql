-- Assigned while holding the variant lock, so revisions order committed
-- movements for the same variant even when notifications arrive out of order.
CREATE SEQUENCE IF NOT EXISTS stock_update_revision_seq AS bigint;
