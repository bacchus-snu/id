BEGIN;

DO $$
BEGIN
  IF (SELECT count(*) FROM groups WHERE identifier IN ('undergraduate', 'graduate')) <> 2 THEN
    RAISE EXCEPTION 'Expected undergraduate and graduate groups';
  END IF;
END;
$$;

CREATE TABLE services (
  idx SERIAL PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE CHECK (identifier <> ''),
  name_ko TEXT NOT NULL CHECK (name_ko <> ''),
  name_en TEXT NOT NULL CHECK (name_en <> ''),
  url TEXT,
  color TEXT NOT NULL CHECK (color IN ('green', 'sky', 'red', 'amber', 'violet')),
  under_maintenance BOOLEAN NOT NULL DEFAULT FALSE,
  display_order INTEGER NOT NULL UNIQUE
);

CREATE TABLE group_services (
  group_idx INTEGER NOT NULL REFERENCES groups(idx) ON DELETE CASCADE,
  service_idx INTEGER NOT NULL REFERENCES services(idx) ON DELETE CASCADE,
  PRIMARY KEY (group_idx, service_idx)
);

INSERT INTO services (identifier, name_ko, name_en, url, color, under_maintenance, display_order)
VALUES
  ('snucse', 'snucse', 'snucse', 'https://www.snucse.org', 'green', false, 1),
  ('cloud', 'cloud', 'cloud', 'https://cloud.snucse.org', 'sky', false, 2),
  ('martini', 'martini', 'martini', NULL, 'red', false, 3),
  ('hwlab', 'hwlab', 'hwlab', NULL, 'amber', true, 4);

INSERT INTO group_services (group_idx, service_idx)
SELECT linked_group.idx, service.idx
FROM groups linked_group
CROSS JOIN services service
WHERE linked_group.identifier IN ('undergraduate', 'graduate');

COMMIT;
