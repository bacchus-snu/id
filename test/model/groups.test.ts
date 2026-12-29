import test from 'ava';

import { NoSuchEntryError } from '../../src/model/errors.js';
import type { Translation } from '../../src/model/translation.js';

import { v4 as uuid } from 'uuid';
import { model } from '../_setup.js';
import { createGroup, createGroupRelation, createUser } from '../_test_utils.js';

const name: Translation = {
  ko: '도지',
  en: 'doge',
};

const description: Translation = {
  ko: '강아지',
  en: 'dog',
};

test('create and delete group', async t => {
  await model.pgDo(async tr => {
    const idx = await model.groups.create(tr, name, description, uuid());
    const row = await model.groups.getByIdx(tr, idx);

    t.deepEqual(row.name, name);
    t.deepEqual(row.description, description);

    const deleteIdx = await model.groups.delete(tr, idx);
    t.is(idx, deleteIdx);

    try {
      await model.groups.getByIdx(tr, idx);
    } catch (e) {
      if (e instanceof NoSuchEntryError) {
        return;
      }
    }

    t.fail();
  }, ['group_reachable_cache']);
});

test('add and remove owner groups', async t => {
  await model.pgDo(async tr => {
    const groupIdx = await createGroup(tr, model);
    const ownerGroupIdx1 = await createGroup(tr, model);
    const ownerGroupIdx2 = await createGroup(tr, model);
    const ownersOf = async (idx: number) => (await model.groups.getByIdx(tr, idx)).ownerGroupIdxs;

    t.deepEqual(await ownersOf(groupIdx), []);

    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx1);
    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx2);
    t.deepEqual(await ownersOf(groupIdx), [ownerGroupIdx1, ownerGroupIdx2]);

    await model.groups.removeOwnerGroup(tr, groupIdx, ownerGroupIdx1);
    t.deepEqual(await ownersOf(groupIdx), [ownerGroupIdx2]);
    await t.throwsAsync(
      model.groups.removeOwnerGroup(tr, groupIdx, ownerGroupIdx1),
      { instanceOf: NoSuchEntryError },
    );

    await model.groups.delete(tr, ownerGroupIdx2);
    t.deepEqual(await ownersOf(groupIdx), []);
  }, ['group_reachable_cache']);
});

test('direct members of any owner group own the group', async t => {
  await model.pgDo(async tr => {
    const groupIdx = await createGroup(tr, model);
    const ownerGroupIdx1 = await createGroup(tr, model);
    const ownerGroupIdx2 = await createGroup(tr, model);
    const supergroupIdx = await createGroup(tr, model);
    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx1);
    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx2);
    await createGroupRelation(tr, model, supergroupIdx, ownerGroupIdx1);

    const userWithMembership = async (memberOf: Array<number>) => {
      const userIdx = await createUser(tr, model);
      for (const idx of memberOf) {
        await model.users.addUserMembership(tr, userIdx, idx);
      }
      return userIdx;
    };
    const cases: Array<[number, boolean]> = [
      [await userWithMembership([ownerGroupIdx1]), true],
      [await userWithMembership([ownerGroupIdx2]), true],
      [await userWithMembership([ownerGroupIdx1, ownerGroupIdx2]), true],
      [await userWithMembership([groupIdx]), false],
      [await userWithMembership([supergroupIdx]), false],
      [await userWithMembership([]), false],
    ];
    for (const [userIdx, isOwner] of cases) {
      const listed = (await model.groups.getUserGroupList(tr, userIdx))
        .filter(g => g.idx === groupIdx);
      t.deepEqual(listed.map(g => g.isOwner), [isOwner]);
      t.is(await model.groups.checkOwner(tr, groupIdx, userIdx), isOwner);
    }
  }, ['users', 'group_reachable_cache']);
});

test('a group is listed as long as it has an owner group', async t => {
  await model.pgDo(async tr => {
    const groupIdx = await createGroup(tr, model);
    const ownerGroupIdx1 = await createGroup(tr, model);
    const ownerGroupIdx2 = await createGroup(tr, model);
    const userIdx = await createUser(tr, model);
    const isListed = async () =>
      (await model.groups.getUserGroupList(tr, userIdx)).some(g => g.idx === groupIdx);

    t.false(await isListed());
    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx1);
    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx2);
    t.true(await isListed());
    await model.groups.removeOwnerGroup(tr, groupIdx, ownerGroupIdx1);
    t.true(await isListed());
    await model.groups.removeOwnerGroup(tr, groupIdx, ownerGroupIdx2);
    t.false(await isListed());
  }, ['users', 'group_reachable_cache']);
});

test('get group list about user', async t => {
  await model.pgDo(async tr => {
    const groupIdx = await createGroup(tr, model);
    const ownerGroupIdx = await createGroup(tr, model);
    const noOwnerGroupIdx = await createGroup(tr, model);
    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx);
    await model.groups.addOwnerGroup(tr, ownerGroupIdx, ownerGroupIdx);
    await createGroupRelation(tr, model, ownerGroupIdx, groupIdx);

    const userIdx = await createUser(tr, model);
    const pendingUserIdx = await createUser(tr, model);
    const ownerUserIdx = await createUser(tr, model);
    await model.users.addPendingUserMembership(tr, pendingUserIdx, groupIdx);
    await model.users.addUserMembership(tr, ownerUserIdx, ownerGroupIdx);

    let group;

    group = (await model.groups.getUserGroupList(tr, userIdx)).find(g => g.idx === noOwnerGroupIdx);
    t.is(group, undefined);

    group = (await model.groups.getUserGroupList(tr, userIdx)).find(g => g.idx === groupIdx);
    if (group) {
      t.truthy(group.name.ko);
      t.truthy(group.name.en);
      t.truthy(group.description.ko);
      t.truthy(group.description.en);
      t.false(group.isMember);
      t.false(group.isDirectMember);
      t.false(group.isPending);
      t.false(group.isOwner);
    } else {
      t.fail('group not found');
    }

    group = (await model.groups.getUserGroupList(tr, pendingUserIdx)).find(g => g.idx === groupIdx);
    if (group) {
      t.truthy(group.name.ko);
      t.truthy(group.name.en);
      t.truthy(group.description.ko);
      t.truthy(group.description.en);
      t.false(group.isMember);
      t.false(group.isDirectMember);
      t.true(group.isPending);
      t.false(group.isOwner);
    } else {
      t.fail('group not found');
    }

    group = (await model.groups.getUserGroupList(tr, ownerUserIdx)).find(g => g.idx === groupIdx);
    if (group) {
      t.truthy(group.name.ko);
      t.truthy(group.name.en);
      t.truthy(group.description.ko);
      t.truthy(group.description.en);
      t.true(group.isMember);
      t.false(group.isDirectMember);
      t.false(group.isPending);
      t.true(group.isOwner);
    } else {
      t.fail('group not found');
    }

    group = (await model.groups.getUserGroupList(tr, ownerUserIdx)).find(g =>
      g.idx === ownerGroupIdx
    );
    if (group) {
      t.truthy(group.name.ko);
      t.truthy(group.name.en);
      t.truthy(group.description.ko);
      t.truthy(group.description.en);
      t.true(group.isMember);
      t.true(group.isDirectMember);
      t.false(group.isPending);
      t.true(group.isOwner);
    } else {
      t.fail('group not found');
    }
  }, ['users', 'group_reachable_cache']);
});

test('get reachable group object', async t => {
  await model.pgDo(async tr => {
    const g: Array<number> = [];
    for (let idx = 0; idx < 5; idx++) {
      g.push(await createGroup(tr, model));
    }

    await createGroupRelation(tr, model, g[0], g[1]);
    await createGroupRelation(tr, model, g[0], g[2]);
    await createGroupRelation(tr, model, g[1], g[3]);
    await createGroupRelation(tr, model, g[1], g[4]);

    let result: Array<number> = [];

    result = await model.groups.getGroupReachableArray(tr, g[0]);
    t.deepEqual(result.sort(), [g[0], g[1], g[2], g[3], g[4]].sort());

    result = await model.groups.getGroupReachableArray(tr, g[1]);
    t.deepEqual(result.sort(), [g[1], g[3], g[4]].sort());

    result = await model.groups.getGroupReachableArray(tr, g[2]);
    t.deepEqual(result, [g[2]]);

    result = await model.groups.getGroupReachableArray(tr, g[3]);
    t.deepEqual(result, [g[3]]);

    result = await model.groups.getGroupReachableArray(tr, g[4]);
    t.deepEqual(result, [g[4]]);
  }, ['group_reachable_cache']);
});
