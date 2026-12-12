BEGIN;

ALTER TABLE groups ADD COLUMN IF NOT EXISTS display_order integer;

UPDATE groups AS existing_group
SET display_order = position.display_order
FROM (VALUES ('undergraduate', 1), ('graduate', 2)) AS position(identifier, display_order)
WHERE existing_group.identifier = position.identifier;

COMMIT;
