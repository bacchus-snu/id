begin;

lock table groups in access exclusive mode;

create table group_owners (
  group_idx integer not null references groups(idx) on delete cascade,
  owner_group_idx integer not null references groups(idx) on delete cascade,
  primary key (group_idx, owner_group_idx)
);

insert into group_owners (group_idx, owner_group_idx)
select idx, owner_group_idx from groups where owner_group_idx is not null;

alter table groups drop column owner_group_idx;

commit;
