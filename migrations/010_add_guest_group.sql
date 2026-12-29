BEGIN;

LOCK TABLE group_reachable_cache IN ACCESS EXCLUSIVE MODE;
LOCK TABLE groups IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM groups WHERE identifier = 'guest') THEN
    RAISE EXCEPTION 'Group guest already exists';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM groups WHERE identifier = 'bacchus') THEN
    RAISE EXCEPTION 'Expected bacchus group';
  END IF;

  IF (SELECT count(*) FROM services WHERE identifier IN ('cloud', 'martini', 'hwlab')) <> 3 THEN
    RAISE EXCEPTION 'Expected cloud, martini and hwlab services';
  END IF;
END;
$$;

INSERT INTO groups (
  owner_group_idx, name_ko, name_en, description_ko, description_en, identifier, display_order
)
SELECT
  idx,
  '게스트',
  'Guest',
  '컴퓨터공학부 구성원이 아닌 이용자를 위한 임시 계정 그룹입니다. 바쿠스의 승인으로 가입하며 매 학기 초기화됩니다.',
  'Temporary accounts for people outside the department. Bacchus approves each request, and memberships are cleared every semester.',
  'guest',
  3
FROM groups
WHERE identifier = 'bacchus';

INSERT INTO group_reachable_cache (supergroup_idx, subgroup_idx)
SELECT idx, idx FROM groups WHERE identifier = 'guest';

INSERT INTO group_services (group_idx, service_idx)
SELECT guest.idx, service.idx
FROM groups guest
CROSS JOIN services service
WHERE guest.identifier = 'guest'
  AND service.identifier IN ('cloud', 'martini', 'hwlab');

COMMIT;
