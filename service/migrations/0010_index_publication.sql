-- The generator prunes together with the D1 publication commit. Also bound
-- the number of retained serials if a caller forgets the prune.
CREATE TRIGGER index_pieces_retained_serials BEFORE INSERT ON index_pieces
WHEN NOT EXISTS (SELECT 1 FROM index_pieces WHERE serial = NEW.serial)
  AND (SELECT COUNT(DISTINCT serial) FROM index_pieces) >= COALESCE(
    (SELECT CAST(value AS INTEGER) FROM settings
     WHERE key = 'index_keep_serials' AND json_type(value) = 'integer'
       AND CAST(value AS INTEGER) BETWEEN 2 AND 100000),
    200
  )
BEGIN SELECT RAISE(ABORT, 'limit:index_pieces'); END;
