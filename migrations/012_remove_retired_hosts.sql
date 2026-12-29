BEGIN;

LOCK TABLE hosts, host_groups, permissions, permission_requirements IN SHARE ROW EXCLUSIVE MODE;

-- Deleting a permission deletes the host groups that require it, and a host whose group is gone
-- admits every account, so hosts go first and nothing with a remaining host is touched.
DELETE FROM hosts
WHERE name IN ('asahi', 'bernini', 'cojito', 'derby', 'eggnog', 'faust', 'dalmore', 'mimosa');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM hosts host
    JOIN host_groups host_group ON host_group.idx = host.host_group
    WHERE host_group.name IN ('GPU 서버', '바쿠스 서버', '소프트웨어 실습실')
  ) THEN
    RAISE EXCEPTION 'A host group to remove still has hosts';
  END IF;
END;
$$;

DELETE FROM host_groups WHERE name IN ('GPU 서버', '바쿠스 서버', '소프트웨어 실습실');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM host_groups host_group
    JOIN permissions permission ON permission.idx = host_group.required_permission
    WHERE permission.name_en IN (
      'SNUCSE permission', 'Software lab permission', 'GPU server',
      'Reservation system administrator', 'Min-hall permission'
    )
  ) THEN
    RAISE EXCEPTION 'A permission to remove is still required by a host group';
  END IF;
END;
$$;

DELETE FROM permissions
WHERE name_en IN (
  'SNUCSE permission', 'Software lab permission', 'GPU server',
  'Reservation system administrator', 'Min-hall permission'
);

COMMIT;
