begin;

lock table user_memberships, pending_user_memberships in share row exclusive mode;

delete from pending_user_memberships pending
using user_memberships membership
where pending.user_idx = membership.user_idx
  and pending.group_idx = membership.group_idx;

-- A user is a member of a group or waiting to join it, never both. Both writes take the same
-- lock, so neither can miss the other's uncommitted row.
create function membership_supersedes_pending() returns trigger language plpgsql as $$
begin
  perform pg_advisory_xact_lock(new.user_idx, new.group_idx);
  delete from pending_user_memberships
  where user_idx = new.user_idx and group_idx = new.group_idx;
  return new;
end;
$$;

create trigger membership_supersedes_pending
before insert or update of user_idx, group_idx on user_memberships
for each row execute function membership_supersedes_pending();

create function pending_requires_no_membership() returns trigger language plpgsql as $$
begin
  perform pg_advisory_xact_lock(new.user_idx, new.group_idx);
  if exists (
    select 1 from user_memberships
    where user_idx = new.user_idx and group_idx = new.group_idx
  ) then
    raise exception 'user % is already a member of group %', new.user_idx, new.group_idx
      using errcode = 'unique_violation';
  end if;
  return new;
end;
$$;

create trigger pending_requires_no_membership
before insert or update of user_idx, group_idx on pending_user_memberships
for each row execute function pending_requires_no_membership();

commit;
