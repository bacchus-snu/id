BEGIN;

LOCK TABLE group_reachable_cache IN ACCESS EXCLUSIVE MODE;
LOCK TABLE groups, group_relations, permission_requirements IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF (SELECT count(*) FROM groups WHERE identifier IN (
        'undergraduate', 'graduate', 'practice-server-users', 'hardware-lab-users',
        'snucse-legacy', 'snucse-web-users'
      )) <> 6 THEN
    RAISE EXCEPTION 'Expected student, lab and SNUCSE groups';
  END IF;
END;
$$;

INSERT INTO group_relations (supergroup_idx, subgroup_idx)
SELECT student.idx, destination.idx
FROM groups student
CROSS JOIN groups destination
WHERE student.identifier IN ('undergraduate', 'graduate')
  AND destination.identifier IN ('practice-server-users', 'hardware-lab-users', 'snucse-web-users')
UNION
SELECT student.idx, inherited.subgroup_idx
FROM groups student
JOIN group_relations current ON current.supergroup_idx = student.idx
JOIN groups legacy ON legacy.idx = current.subgroup_idx
JOIN group_relations inherited ON inherited.supergroup_idx = legacy.idx
WHERE student.identifier IN ('undergraduate', 'graduate')
  AND legacy.identifier = 'snucse-legacy'
ON CONFLICT (supergroup_idx, subgroup_idx) DO NOTHING;

INSERT INTO permission_requirements (group_idx, permission_idx)
SELECT student.idx, requirement.permission_idx
FROM groups student
JOIN group_relations current ON current.supergroup_idx = student.idx
JOIN groups legacy ON legacy.idx = current.subgroup_idx
JOIN permission_requirements requirement ON requirement.group_idx = legacy.idx
WHERE student.identifier IN ('undergraduate', 'graduate')
  AND legacy.identifier = 'snucse-legacy'
ON CONFLICT (group_idx, permission_idx) DO NOTHING;

DELETE FROM group_relations relation
USING groups student, groups legacy
WHERE relation.supergroup_idx = student.idx
  AND relation.subgroup_idx = legacy.idx
  AND student.identifier IN ('undergraduate', 'graduate')
  AND legacy.identifier = 'snucse-legacy';

UPDATE groups
SET description_ko = '서울대학교 컴퓨터공학부 학부 주전공생·복수전공생',
    description_en = 'Seoul National University undergraduates with a primary or double major in Computer Science and Engineering'
WHERE identifier = 'undergraduate';

UPDATE groups
SET description_ko = '서울대학교 컴퓨터공학부 대학원생',
    description_en = 'Seoul National University graduate students in Computer Science and Engineering'
WHERE identifier = 'graduate';

UPDATE groups
SET description_ko = '행정실 직원',
    description_en = 'Administrative office staff'
WHERE identifier = 'staff';

UPDATE groups
SET description_ko = '컴퓨터공학부 교수',
    description_en = 'Computer Science and Engineering faculty'
WHERE identifier = 'professor';

TRUNCATE group_reachable_cache;

WITH RECURSIVE reachable (supergroup_idx, subgroup_idx) AS (
  SELECT idx, idx FROM groups
  UNION
  SELECT reachable.supergroup_idx, relation.subgroup_idx
  FROM reachable
  JOIN group_relations relation ON relation.supergroup_idx = reachable.subgroup_idx
)
INSERT INTO group_reachable_cache (supergroup_idx, subgroup_idx)
SELECT supergroup_idx, subgroup_idx FROM reachable;

COMMIT;
