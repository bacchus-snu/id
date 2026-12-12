BEGIN;

LOCK TABLE group_reachable_cache IN ACCESS EXCLUSIVE MODE;
LOCK TABLE groups, group_relations, permission_requirements, announcements IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  undergraduate_group integer;
  major_group integer;
  course_group integer;
  course_admin_group integer;
BEGIN
  SELECT idx INTO STRICT undergraduate_group FROM groups WHERE identifier = 'undergraduate';
  SELECT idx INTO major_group FROM groups WHERE identifier = 'major';
  SELECT idx INTO course_group FROM groups WHERE identifier = 'ld2026s';
  SELECT idx INTO course_admin_group FROM groups WHERE identifier = 'ld2026s_admin';

  IF NOT EXISTS (
    SELECT 1 FROM group_relations relation
    JOIN groups target ON target.idx = relation.subgroup_idx
    WHERE relation.supergroup_idx = undergraduate_group
      AND target.identifier = 'practice-server-users'
  ) THEN
    RAISE EXCEPTION 'Apply 005_preserve_student_server_access.sql before retiring major';
  END IF;

  IF EXISTS (
    SELECT 1 FROM group_relations
    WHERE subgroup_idx IN (major_group, course_group, course_admin_group)
  ) OR EXISTS (
    SELECT 1 FROM groups
    WHERE owner_group_idx IN (major_group, course_group, course_admin_group)
      AND idx IS DISTINCT FROM course_group
  ) OR EXISTS (
    SELECT 1 FROM permission_requirements WHERE group_idx IN (major_group, course_group, course_admin_group)
  ) THEN
    RAISE EXCEPTION 'Groups to retire are dependencies of other groups or grant permissions directly';
  END IF;

  UPDATE announcements SET group_idx = undergraduate_group WHERE group_idx = major_group;
  DELETE FROM groups WHERE idx IN (major_group, course_group, course_admin_group);
END;
$$;

COMMIT;
