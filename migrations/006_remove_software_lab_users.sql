BEGIN;

LOCK TABLE group_reachable_cache IN ACCESS EXCLUSIVE MODE;
LOCK TABLE groups, group_relations, permission_requirements, host_groups, hosts,
  pending_user_memberships, announcements IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  group_id integer;
BEGIN
  SELECT idx INTO group_id FROM groups WHERE identifier = 'software-lab-users';

  IF EXISTS (
    SELECT 1
    FROM permission_requirements requirement
    JOIN host_groups host_group ON host_group.required_permission = requirement.permission_idx
    JOIN hosts host ON host.host_group = host_group.idx
    WHERE requirement.group_idx = group_id
  ) OR EXISTS (SELECT 1 FROM group_relations WHERE supergroup_idx = group_id)
    OR EXISTS (SELECT 1 FROM groups WHERE owner_group_idx = group_id)
    OR EXISTS (SELECT 1 FROM pending_user_memberships WHERE group_idx = group_id)
    OR EXISTS (SELECT 1 FROM announcements WHERE group_idx = group_id) THEN
    RAISE EXCEPTION 'software-lab-users still has active dependencies';
  END IF;

  DELETE FROM groups WHERE idx = group_id;
END;
$$;

COMMIT;
