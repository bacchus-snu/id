-- Apply after the practice server decides for itself who may sign in. From then on the server's
-- own rule is asked only when the host does not decide, and it then admits administrators only.
begin;

lock table group_reachable_cache in access exclusive mode;
lock table groups, group_relations, permissions, permission_requirements, host_groups, hosts
  in share row exclusive mode;

do $$
declare
  permission_count integer;
begin
  if (select count(*) from groups where identifier in ('practice-server-users', 'bacchus')) <> 2 then
    raise exception 'Expected practice-server-users and bacchus groups';
  end if;

  select count(distinct requirement.permission_idx) into permission_count
  from permission_requirements requirement
  join groups required on required.idx = requirement.group_idx
  where required.identifier = 'practice-server-users';
  if permission_count <> 1 then
    raise exception 'Expected practice-server-users to be required by one permission, found %',
      permission_count;
  end if;

  if exists (
    select 1 from group_relations relation
    join groups source on source.idx = relation.supergroup_idx
    where source.identifier = 'practice-server-users'
  ) or exists (
    select 1 from group_owners owner_link
    join groups owner on owner.idx = owner_link.owner_group_idx
    where owner.identifier = 'practice-server-users'
  ) then
    raise exception 'practice-server-users still gives membership or owns a group';
  end if;
end;
$$;

-- The replacement goes in first: a permission without a required group admits every account.
insert into permission_requirements (group_idx, permission_idx)
select administrators.idx, requirement.permission_idx
from permission_requirements requirement
join groups required on required.idx = requirement.group_idx
cross join groups administrators
where required.identifier = 'practice-server-users'
  and administrators.identifier = 'bacchus'
on conflict (group_idx, permission_idx) do nothing;

delete from groups where identifier = 'practice-server-users';

truncate group_reachable_cache;

with recursive reachable (supergroup_idx, subgroup_idx) as (
  select idx, idx from groups
  union
  select reachable.supergroup_idx, relation.subgroup_idx
  from reachable
  join group_relations relation on relation.supergroup_idx = reachable.subgroup_idx
)
insert into group_reachable_cache (supergroup_idx, subgroup_idx)
select supergroup_idx, subgroup_idx from reachable;

commit;
