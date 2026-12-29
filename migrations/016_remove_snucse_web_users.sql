-- Apply after every service that read the group signs people up by the student groups instead.
begin;

lock table group_reachable_cache in access exclusive mode;
lock table groups, group_relations, permission_requirements in share row exclusive mode;

do $$
begin
  if not exists (select 1 from groups where identifier = 'snucse-web-users') then
    raise exception 'Expected snucse-web-users group';
  end if;

  if exists (
    select 1 from permission_requirements requirement
    join groups required on required.idx = requirement.group_idx
    where required.identifier = 'snucse-web-users'
  ) then
    raise exception 'snucse-web-users is still required by a permission';
  end if;

  if exists (
    select 1 from group_relations relation
    join groups source on source.idx = relation.supergroup_idx
    where source.identifier = 'snucse-web-users'
  ) or exists (
    select 1 from group_owners owner_link
    join groups owner on owner.idx = owner_link.owner_group_idx
    where owner.identifier = 'snucse-web-users'
  ) then
    raise exception 'snucse-web-users still gives membership or owns a group';
  end if;
end;
$$;

delete from groups where identifier = 'snucse-web-users';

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
