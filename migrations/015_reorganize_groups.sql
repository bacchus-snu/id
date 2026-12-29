begin;

lock table group_reachable_cache in access exclusive mode;
lock table groups, group_owners, group_relations, permission_requirements,
  user_memberships, pending_user_memberships in share row exclusive mode;

create temporary table retired_groups on commit drop as
select idx, identifier from groups
where identifier in (
  'alumni', 'student-council', 'asc', 'gpu-temp-group', 'gpu-temp-group-admin',
  'ferrari-users', 'bentley-users', 'nobody', 'seminar-mangement-manager'
);

do $$
begin
  if (select count(*) from groups where identifier in (
        'bacchus', 'staff', 'professor', 'labmaster', 'undergraduate', 'graduate', 'guest'
      )) <> 7 then
    raise exception 'Expected bacchus, staff, professor, labmaster, undergraduate, graduate and guest groups';
  end if;

  if not exists (
    select 1 from group_owners owner_link
    join groups owned on owned.idx = owner_link.group_idx
    join groups owner on owner.idx = owner_link.owner_group_idx
    where owned.identifier = 'professor' and owner.identifier = 'staff'
  ) then
    raise exception 'Expected staff as an owner of professor';
  end if;

  if (select count(*) from retired_groups) <> 9 then
    raise exception 'Expected the nine groups to delete';
  end if;
end;
$$;

insert into group_owners (group_idx, owner_group_idx)
select owned.idx, owner.idx
from (values
  ('labmaster', 'staff'), ('labmaster', 'professor'), ('professor', 'professor'),
  ('undergraduate', 'bacchus'), ('graduate', 'bacchus'), ('guest', 'staff')
) as link(owned, owner)
join groups owned on owned.identifier = link.owned
join groups owner on owner.identifier = link.owner
on conflict (group_idx, owner_group_idx) do nothing;

-- A permission whose last required group is deleted admits every account.
do $$
declare
  found text;
begin
  select string_agg(distinct retired.identifier, ', ') into found
  from permission_requirements requirement
  join retired_groups retired on retired.idx = requirement.group_idx;
  if found is not null then
    raise exception 'Groups to delete are still required by a permission: %', found;
  end if;

  select string_agg(kept.identifier, ', ') into found
  from groups kept
  where kept.idx not in (select idx from retired_groups)
    and exists (select 1 from group_owners where group_idx = kept.idx)
    and not exists (
      select 1 from group_owners
      where group_idx = kept.idx and owner_group_idx not in (select idx from retired_groups)
    );
  if found is not null then
    raise exception 'Groups would be left without an owner: %', found;
  end if;

  select string_agg(retired.identifier || ' -> ' || target.identifier, ', ') into found
  from group_relations relation
  join retired_groups retired on retired.idx = relation.supergroup_idx
  join groups target on target.idx = relation.subgroup_idx
  where target.idx not in (select idx from retired_groups)
    and (retired.identifier, target.identifier) <> ('gpu-temp-group', 'undergraduate');
  if found is not null then
    raise exception 'Groups to delete still give membership of other groups: %', found;
  end if;
end;
$$;

delete from groups where idx in (select idx from retired_groups);

delete from pending_user_memberships pending
where not exists (select 1 from group_owners where group_idx = pending.group_idx);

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
