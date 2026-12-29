BEGIN;

DO $$
BEGIN
  IF (SELECT count(*) FROM groups WHERE identifier IN ('undergraduate', 'graduate', 'guest')) <> 3 THEN
    RAISE EXCEPTION 'Expected undergraduate, graduate and guest groups';
  END IF;
END;
$$;

UPDATE groups
SET description_ko = '서울대학교 컴퓨터공학부 학부 주전공생·복수전공생 그룹입니다. 재학증명서 인증으로 가입합니다. 가입 후 2년이 지나면 자동으로 탈퇴됩니다.',
    description_en = 'Seoul National University undergraduates with a primary or double major in Computer Science and Engineering. Join by verifying a certificate of enrollment. Membership ends automatically two years after joining.'
WHERE identifier = 'undergraduate';

UPDATE groups
SET description_ko = '서울대학교 컴퓨터공학부 대학원생 그룹입니다. 재학증명서 인증으로 가입합니다. 가입 후 2년이 지나면 자동으로 탈퇴됩니다.',
    description_en = 'Seoul National University graduate students in Computer Science and Engineering. Join by verifying a certificate of enrollment. Membership ends automatically two years after joining.'
WHERE identifier = 'graduate';

UPDATE groups
SET description_ko = '컴퓨터공학부 구성원이 아닌 이용자를 위한 임시 계정 그룹입니다.',
    description_en = 'Temporary accounts for people outside the department.'
WHERE identifier = 'guest';

COMMIT;
