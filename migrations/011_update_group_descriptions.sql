BEGIN;

DO $$
BEGIN
  IF (SELECT count(*) FROM groups WHERE identifier IN ('bacchus', 'undergraduate', 'graduate')) <> 3 THEN
    RAISE EXCEPTION 'Expected bacchus, undergraduate and graduate groups';
  END IF;
END;
$$;

UPDATE groups
SET description_ko = '컴퓨터공학부 시스템 관리자 그룹 바쿠스입니다. 바쿠스 회원만 신청해 주세요.',
    description_en = 'Bacchus, the system administrator group of the department. Please apply only if you are a Bacchus member.'
WHERE identifier = 'bacchus';

UPDATE groups
SET description_ko = '서울대학교 컴퓨터공학부 학부 주전공생·복수전공생 그룹입니다. 재학증명서 인증으로 가입합니다. 인증에 문제가 있으면 가입을 신청한 뒤 학부 사무실에 문의해 주세요. 가입 후 2년이 지나면 자동으로 탈퇴됩니다.',
    description_en = 'Seoul National University undergraduates with a primary or double major in Computer Science and Engineering. Join by verifying a certificate of enrollment. If verification does not work, apply to the group and contact the department office. Membership ends automatically two years after joining.'
WHERE identifier = 'undergraduate';

UPDATE groups
SET description_ko = '서울대학교 컴퓨터공학부 대학원생 그룹입니다. 재학증명서 인증으로 가입합니다. 인증에 문제가 있으면 가입을 신청한 뒤 학부 사무실에 문의해 주세요. 가입 후 2년이 지나면 자동으로 탈퇴됩니다.',
    description_en = 'Seoul National University graduate students in Computer Science and Engineering. Join by verifying a certificate of enrollment. If verification does not work, apply to the group and contact the department office. Membership ends automatically two years after joining.'
WHERE identifier = 'graduate';

COMMIT;
