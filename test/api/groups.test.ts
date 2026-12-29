import test from 'ava';
import * as request from 'supertest';
import { v4 as uuid } from 'uuid';
import type { GroupUserInfo } from '../../src/model/groups.js';
import { app, model } from '../_setup.js';
import {
  addVerifiedEmail,
  createGroup,
  createGroupRelation,
  createLoginUser,
  createUser,
  untilBlocking,
} from '../_test_utils.js';

async function signedInAgent(): Promise<
  { userIdx: number; username: string; agent: ReturnType<typeof request.agent> }
> {
  const { userIdx, username, password } = await createLoginUser(model, { email: true });
  const agent = request.agent(app);
  await agent.post('/api/login').send({ username, password }).expect(200);
  return { userIdx, username, agent };
}

/**
 * A group with one direct member of its owner group signed in, two members and two requesters.
 */
async function createManagedGroup() {
  const owner = await signedInAgent();
  const users = await model.pgDo(async tr => {
    const groupIdx = await createGroup(tr, model);
    const ownerGroupIdx = await createGroup(tr, model);
    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx);
    await model.users.addUserMembership(tr, owner.userIdx, ownerGroupIdx);

    const members = [await createUser(tr, model), await createUser(tr, model)];
    const requesters = [await createUser(tr, model), await createUser(tr, model)];
    for (const idx of members) {
      await model.users.addUserMembership(tr, idx, groupIdx);
    }
    for (const idx of requesters) {
      await model.users.addPendingUserMembership(tr, idx, groupIdx);
    }
    return { groupIdx, ownerGroupIdx, members, requesters };
  }, ['users', 'group_reachable_cache']);
  return { ...users, agent: owner.agent };
}

async function groupState(groupIdx: number) {
  return await model.pgDo(async tr => ({
    members: (await model.users.getAllMembershipUsers(tr, groupIdx)).map(u => u.idx),
    requesters: (await model.users.getAllPendingMembershipUsers(tr, groupIdx)).map(u => u.idx),
  }));
}

test('group listing', async t => {
  const username = uuid();
  const password = uuid();

  let noneGroupIdx: number;
  let memberGroupIdx: number;
  let indirectGroupIdx: number;
  let pendingGroupIdx: number;
  let ownerGroupIdx: number;

  await model.pgDo(async tr => {
    noneGroupIdx = await createGroup(tr, model);
    memberGroupIdx = await createGroup(tr, model);
    indirectGroupIdx = await createGroup(tr, model);
    pendingGroupIdx = await createGroup(tr, model);
    ownerGroupIdx = await createGroup(tr, model);
    await model.groups.addOwnerGroup(tr, noneGroupIdx, noneGroupIdx);
    await model.groups.addOwnerGroup(tr, memberGroupIdx, noneGroupIdx);
    await model.groups.addOwnerGroup(tr, indirectGroupIdx, noneGroupIdx);
    await model.groups.addOwnerGroup(tr, pendingGroupIdx, noneGroupIdx);
    await model.groups.addOwnerGroup(tr, ownerGroupIdx, memberGroupIdx);
    await createGroupRelation(tr, model, memberGroupIdx, indirectGroupIdx);

    const userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    await addVerifiedEmail(tr, model, userIdx);
    await model.users.addUserMembership(tr, userIdx, memberGroupIdx);
    await model.users.addPendingUserMembership(tr, userIdx, pendingGroupIdx);
  }, ['users', 'group_reachable_cache']);

  const agent = request.agent(app);
  let response;

  response = await agent.get('/api/group');
  t.is(response.status, 401);

  response = await agent.post('/api/login').send({
    username,
    password,
  });
  t.is(response.status, 200);

  response = await agent.get('/api/group');
  t.is(response.status, 200);

  const body = response.body as Array<GroupUserInfo>;

  t.true(body.some(g => {
    return g.idx === noneGroupIdx && !g.isMember && !g.isDirectMember && !g.isPending && !g.isOwner;
  }));
  t.true(body.some(g => {
    return g.idx === memberGroupIdx && g.isMember && g.isDirectMember && !g.isPending && !g.isOwner;
  }));
  t.true(body.some(g => {
    return g.idx === indirectGroupIdx && g.isMember && !g.isDirectMember && !g.isPending
      && !g.isOwner;
  }));
  t.true(body.some(g => {
    return g.idx === pendingGroupIdx && !g.isMember && !g.isDirectMember && g.isPending
      && !g.isOwner;
  }));
  t.true(body.some(g => {
    return g.idx === ownerGroupIdx && !g.isMember && !g.isDirectMember && !g.isPending && g.isOwner;
  }));
});

test('group listing carries the services of each group in display order', async t => {
  const username = uuid();
  const password = uuid();
  const firstService = uuid();
  const secondService = uuid();
  const thirdService = uuid();

  let twoServicesGroupIdx = 0;
  let oneServiceGroupIdx = 0;
  let noServiceGroupIdx = 0;

  await model.pgDo(async tr => {
    twoServicesGroupIdx = await createGroup(tr, model);
    oneServiceGroupIdx = await createGroup(tr, model);
    noServiceGroupIdx = await createGroup(tr, model);
    for (const groupIdx of [twoServicesGroupIdx, oneServiceGroupIdx, noServiceGroupIdx]) {
      await model.groups.addOwnerGroup(tr, groupIdx, groupIdx);
    }

    const userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    await addVerifiedEmail(tr, model, userIdx);

    await tr.query(
      `INSERT INTO services
        (identifier, name_ko, name_en, url, color, under_maintenance, display_order)
      VALUES
        ($1, '셋째', 'Third', NULL, 'red', false, 1003),
        ($2, '둘째', 'Second', NULL, 'amber', true, 1002),
        ($3, '첫째', 'First', 'https://first.example.com', 'green', false, 1001)`,
      [thirdService, secondService, firstService],
    );
    await tr.query(
      `INSERT INTO group_services (group_idx, service_idx)
      SELECT link.group_idx, s.idx
      FROM (VALUES ($1::integer, $4), ($1, $3), ($2, $5)) AS link(group_idx, identifier)
      JOIN services s ON s.identifier = link.identifier`,
      [twoServicesGroupIdx, oneServiceGroupIdx, firstService, secondService, thirdService],
    );
  }, ['users', 'group_reachable_cache']);

  const agent = request.agent(app);
  let response;

  response = await agent.post('/api/login').send({ username, password });
  t.is(response.status, 200);

  response = await agent.get('/api/group');
  t.is(response.status, 200);

  const body = response.body as Array<GroupUserInfo>;
  const servicesOf = (groupIdx: number) => body.find(g => g.idx === groupIdx)?.services;

  t.deepEqual(servicesOf(twoServicesGroupIdx), [
    {
      identifier: firstService,
      name: { ko: '첫째', en: 'First' },
      url: 'https://first.example.com',
      color: 'green',
      underMaintenance: false,
    },
    {
      identifier: secondService,
      name: { ko: '둘째', en: 'Second' },
      url: null,
      color: 'amber',
      underMaintenance: true,
    },
  ]);
  t.deepEqual(servicesOf(oneServiceGroupIdx), [
    {
      identifier: thirdService,
      name: { ko: '셋째', en: 'Third' },
      url: null,
      color: 'red',
      underMaintenance: false,
    },
  ]);
  t.deepEqual(servicesOf(noServiceGroupIdx), []);

  await model.pgDo(async tr => {
    await tr.query('DELETE FROM services WHERE identifier = ANY($1)', [
      [firstService, secondService, thirdService],
    ]);
  });
});

test('member listing', async t => {
  const username = uuid();
  const password = uuid();

  let userIdx = 0;
  let ownerGroupIdx = 0;
  let groupIdx = 0;
  await model.pgDo(async tr => {
    ownerGroupIdx = await createGroup(tr, model);
    groupIdx = await createGroup(tr, model);
    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx);
    userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    await addVerifiedEmail(tr, model, userIdx);
  }, ['users', 'group_reachable_cache']);

  const agent = request.agent(app);
  let response;

  response = await agent.get(`/api/group/${groupIdx}/members`);
  t.is(response.status, 401);

  response = await agent.post('/api/login').send({
    username,
    password,
  });
  t.is(response.status, 200);

  response = await agent.get(`/api/group/${groupIdx}/members`);
  t.is(response.status, 403);

  await model.pgDo(async tr => {
    await model.users.addUserMembership(tr, userIdx, ownerGroupIdx);
  });

  response = await agent.get(`/api/group/${groupIdx}/members`);
  t.is(response.status, 200);
  t.deepEqual(response.body, []);

  let memberUserIdx = 0;
  await model.pgDo(async tr => {
    memberUserIdx = await createUser(tr, model);
    await model.users.addUserMembership(tr, memberUserIdx, groupIdx);
  }, ['users']);

  response = await agent.get(`/api/group/${groupIdx}/members`);
  t.is(response.status, 200);
  t.is(response.body.length, 1);
  t.is(response.body[0].uid, memberUserIdx);
  t.deepEqual(response.body[0].studentNumbers, []);

  const studentNumber = uuid();
  await model.pgDo(tr => model.users.addStudentNumber(tr, memberUserIdx, studentNumber));

  response = await agent.get(`/api/group/${groupIdx}/members`);
  t.is(response.status, 200);
  t.is(response.body.length, 1);
  t.is(response.body[0].uid, memberUserIdx);
  t.deepEqual(response.body[0].studentNumbers, [studentNumber]);
});

test('pending listing', async t => {
  const username = uuid();
  const password = uuid();

  let userIdx = 0;
  let groupIdx = 0;
  await model.pgDo(async tr => {
    groupIdx = await createGroup(tr, model);
    await model.groups.addOwnerGroup(tr, groupIdx, groupIdx);
    userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    await addVerifiedEmail(tr, model, userIdx);
  }, ['users', 'group_reachable_cache']);

  const agent = request.agent(app);
  let response;

  response = await agent.get(`/api/group/${groupIdx}/pending`);
  t.is(response.status, 401);

  response = await agent.post('/api/login').send({
    username,
    password,
  });
  t.is(response.status, 200);

  response = await agent.get(`/api/group/${groupIdx}/pending`);
  t.is(response.status, 403);

  await model.pgDo(async tr => {
    await model.users.addUserMembership(tr, userIdx, groupIdx);
  });

  response = await agent.get(`/api/group/${groupIdx}/pending`);
  t.is(response.status, 200);
  t.deepEqual(response.body, []);

  let pendingUserIdx = 0;
  await model.pgDo(async tr => {
    pendingUserIdx = await createUser(tr, model);
    await model.users.addPendingUserMembership(tr, pendingUserIdx, groupIdx);
  }, ['users']);

  response = await agent.get(`/api/group/${groupIdx}/pending`);
  t.is(response.status, 200);
  t.is(response.body.length, 1);
  t.is(response.body[0].uid, pendingUserIdx);
  t.deepEqual(response.body[0].studentNumbers, []);

  const studentNumber = uuid();
  await model.pgDo(tr => model.users.addStudentNumber(tr, pendingUserIdx, studentNumber));

  response = await agent.get(`/api/group/${groupIdx}/pending`);
  t.is(response.status, 200);
  t.is(response.body.length, 1);
  t.is(response.body[0].uid, pendingUserIdx);
  t.deepEqual(response.body[0].studentNumbers, [studentNumber]);
});

test('apply to group', async t => {
  const username = uuid();
  const password = uuid();

  let userIdx = 0;
  let groupIdx = 0;
  await model.pgDo(async tr => {
    groupIdx = await createGroup(tr, model);
    userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    await addVerifiedEmail(tr, model, userIdx);
  }, ['users', 'group_reachable_cache']);

  const agent = request.agent(app);
  let response;

  response = await agent.post(`/api/group/${groupIdx}/apply`);
  t.is(response.status, 401);

  response = await agent.post('/api/login').send({
    username,
    password,
  });
  t.is(response.status, 200);

  response = await agent.post(`/api/group/${groupIdx}/apply`);
  t.is(response.status, 400);

  await model.pgDo(async tr => {
    await model.groups.addOwnerGroup(tr, groupIdx, groupIdx);
  });

  response = await agent.post(`/api/group/${groupIdx}/apply`);
  t.is(response.status, 200);

  response = await agent.post(`/api/group/${groupIdx}/apply`);
  t.is(response.status, 400);

  await model.pgDo(async tr => {
    const pendingIdx = await model.users.getPendingUserMembership(tr, userIdx, groupIdx);
    await model.users.deletePendingUserMembership(tr, pendingIdx);
    await model.users.addUserMembership(tr, userIdx, groupIdx);
  });

  response = await agent.post(`/api/group/${groupIdx}/apply`);
  t.is(response.status, 400);
});

test('accept group requests', async t => {
  const username = uuid();
  const password = uuid();

  let userIdx = 0;
  let memberIdx = 0;
  let groupIdx = 0;
  let ownerGroupIdx = 0;
  await model.pgDo(async tr => {
    groupIdx = await createGroup(tr, model);
    ownerGroupIdx = await createGroup(tr, model);

    userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    await addVerifiedEmail(tr, model, userIdx);
    await model.users.addUserMembership(tr, userIdx, ownerGroupIdx);

    memberIdx = await createUser(tr, model);
    await model.users.addStudentNumber(tr, memberIdx, uuid());
  }, ['users', 'group_reachable_cache']);

  const agent = request.agent(app);
  let response;

  await model.pgDo(async tr => {
    await model.users.addPendingUserMembership(tr, memberIdx, groupIdx);
  });

  response = await agent.post(`/api/group/${groupIdx}/accept`).send([memberIdx]);
  t.is(response.status, 401);

  response = await agent.post('/api/login').send({
    username,
    password,
  });
  t.is(response.status, 200);

  response = await agent.post(`/api/group/${groupIdx}/accept`).send([memberIdx]);
  t.is(response.status, 403);

  response = await agent.post(`/api/group/${groupIdx}/accept`).send([]);
  t.is(response.status, 400);

  await model.pgDo(async tr => {
    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx);
  });

  response = await agent.post(`/api/group/${groupIdx}/accept`).send([memberIdx]);
  t.is(response.status, 200);

  response = await agent.post(`/api/group/${groupIdx}/accept`).send([memberIdx]);
  t.is(response.status, 400);
});

test('reject group requests', async t => {
  const username = uuid();
  const password = uuid();

  let userIdx = 0;
  let memberIdx = 0;
  let groupIdx = 0;
  let ownerGroupIdx = 0;
  await model.pgDo(async tr => {
    groupIdx = await createGroup(tr, model);
    ownerGroupIdx = await createGroup(tr, model);

    userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    await addVerifiedEmail(tr, model, userIdx);
    await model.users.addUserMembership(tr, userIdx, ownerGroupIdx);

    memberIdx = await createUser(tr, model);
    await model.users.addStudentNumber(tr, memberIdx, uuid());
  }, ['users', 'group_reachable_cache']);

  const agent = request.agent(app);
  let response;

  await model.pgDo(async tr => {
    await model.users.addPendingUserMembership(tr, memberIdx, groupIdx);
  });

  response = await agent.post(`/api/group/${groupIdx}/reject`).send([memberIdx]);
  t.is(response.status, 401);

  response = await agent.post('/api/login').send({
    username,
    password,
  });
  t.is(response.status, 200);

  response = await agent.post(`/api/group/${groupIdx}/reject`).send([memberIdx]);
  t.is(response.status, 403);

  response = await agent.post(`/api/group/${groupIdx}/reject`).send([]);
  t.is(response.status, 400);

  await model.pgDo(async tr => {
    await model.groups.addOwnerGroup(tr, groupIdx, ownerGroupIdx);
  });

  response = await agent.post(`/api/group/${groupIdx}/reject`).send([memberIdx]);
  t.is(response.status, 200);

  response = await agent.post(`/api/group/${groupIdx}/reject`).send([memberIdx]);
  t.is(response.status, 400);
});

test('leave group', async t => {
  const username = uuid();
  const password = uuid();

  let userIdx = 0;
  let groupIdx = 0;
  await model.pgDo(async tr => {
    groupIdx = await createGroup(tr, model);

    userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    await addVerifiedEmail(tr, model, userIdx);
    await model.users.addUserMembership(tr, userIdx, groupIdx);
  }, ['users', 'group_reachable_cache']);

  const agent = request.agent(app);
  let response;

  response = await agent.post(`/api/group/${groupIdx}/leave`);
  t.is(response.status, 401);

  response = await agent.post('/api/login').send({
    username,
    password,
  });
  t.is(response.status, 200);

  response = await agent.post(`/api/group/${groupIdx}/leave`);
  t.is(response.status, 200);
  t.false(await model.pgDo(async tr => await model.users.hasUserMembership(tr, userIdx, groupIdx)));

  response = await agent.post(`/api/group/${groupIdx}/leave`);
  t.is(response.status, 400);
});

test('leave group withdraws a request', async t => {
  const { userIdx, agent } = await signedInAgent();
  const groupIdx = await model.pgDo(tr => createGroup(tr, model), ['group_reachable_cache']);
  await model.pgDo(tr => model.users.addPendingUserMembership(tr, userIdx, groupIdx));

  t.is((await agent.post(`/api/group/${groupIdx}/leave`)).status, 200);
  t.deepEqual(await groupState(groupIdx), { members: [], requesters: [] });
  t.is((await agent.post(`/api/group/${groupIdx}/leave`)).status, 400);
});

test.serial('leave group while the request is being accepted', async t => {
  const { userIdx, agent } = await signedInAgent();
  const groupIdx = await model.pgDo(tr => createGroup(tr, model), ['group_reachable_cache']);
  await model.pgDo(tr => model.users.addPendingUserMembership(tr, userIdx, groupIdx));

  let leave: Promise<number> = Promise.resolve(0);
  await model.pgDo(async tr => {
    t.is(await model.users.acceptUserMemberships(tr, groupIdx, [userIdx]), 1);
    leave = agent.post(`/api/group/${groupIdx}/leave`).then(response => response.status);
    await untilBlocking(tr);
  });
  t.is(await leave, 200);
  t.deepEqual(await groupState(groupIdx), { members: [], requesters: [] });
});

test('joining by another way ends a waiting request', async t => {
  const { groupIdx, members, requesters, agent } = await createManagedGroup();
  const applicant = await signedInAgent();

  t.is((await applicant.agent.post(`/api/group/${groupIdx}/apply`)).status, 200);
  await model.pgDo(tr => model.users.addUserMembership(tr, applicant.userIdx, groupIdx));
  t.deepEqual(await groupState(groupIdx), {
    members: [...members, applicant.userIdx],
    requesters,
  });

  t.is((await applicant.agent.post(`/api/group/${groupIdx}/apply`)).status, 400);
  t.is((await agent.post(`/api/group/${groupIdx}/accept`).send([applicant.userIdx])).status, 400);
  t.is((await agent.post(`/api/group/${groupIdx}/reject`).send([applicant.userIdx])).status, 400);
  t.deepEqual(await groupState(groupIdx), {
    members: [...members, applicant.userIdx],
    requesters,
  });
});

test.serial('apply answers 400 while the membership or another request is uncommitted', async t => {
  const { groupIdx, members, requesters } = await createManagedGroup();

  for (const kind of ['membership', 'request'] as const) {
    const applicant = await signedInAgent();
    let apply: Promise<number> = Promise.resolve(0);
    await model.pgDo(async tr => {
      if (kind === 'membership') {
        await model.users.addUserMembership(tr, applicant.userIdx, groupIdx);
        members.push(applicant.userIdx);
      } else {
        await model.users.addPendingUserMembership(tr, applicant.userIdx, groupIdx);
        requesters.push(applicant.userIdx);
      }
      apply = applicant.agent.post(`/api/group/${groupIdx}/apply`).then(({ status }) => status);
      await untilBlocking(tr);
    });
    t.is(await apply, 400, kind);
  }
  t.deepEqual(await groupState(groupIdx), { members, requesters });
});

test('accept takes every listed request or none', async t => {
  const { groupIdx, members, requesters, agent } = await createManagedGroup();

  for (const missing of [members[0], 0]) {
    const response = await agent.post(`/api/group/${groupIdx}/accept`)
      .send([...requesters, missing]);
    t.is(response.status, 400);
    t.deepEqual(await groupState(groupIdx), { members, requesters });
  }

  t.is((await agent.post(`/api/group/${groupIdx}/accept`).send(requesters)).status, 200);
  const state = await groupState(groupIdx);
  t.deepEqual(state.members.sort(), [...members, ...requesters].sort());
  t.deepEqual(state.requesters, []);
});

test('reject deletes every listed request or none, and no membership', async t => {
  const { groupIdx, members, requesters, agent } = await createManagedGroup();

  for (const missing of [members[0], 0]) {
    const response = await agent.post(`/api/group/${groupIdx}/reject`)
      .send([requesters[0], missing]);
    t.is(response.status, 400);
    t.deepEqual(await groupState(groupIdx), { members, requesters });
  }

  t.is((await agent.post(`/api/group/${groupIdx}/reject`).send(requesters)).status, 200);
  t.deepEqual(await groupState(groupIdx), { members, requesters: [] });
});

test('remove deletes every listed membership or none, and no request', async t => {
  const { groupIdx, members, requesters, agent } = await createManagedGroup();

  for (const missing of [requesters[0], 0]) {
    const response = await agent.post(`/api/group/${groupIdx}/remove`).send([members[0], missing]);
    t.is(response.status, 400);
    t.deepEqual(await groupState(groupIdx), { members, requesters });
  }

  t.is((await agent.post(`/api/group/${groupIdx}/remove`).send([])).status, 400);
  t.is((await agent.post(`/api/group/${groupIdx}/remove`).send(members)).status, 200);
  t.deepEqual(await groupState(groupIdx), { members: [], requesters });

  const stranger = await signedInAgent();
  t.is(
    (await stranger.agent.post(`/api/group/${groupIdx}/remove`).send(requesters)).status,
    403,
  );
  t.is((await request.agent(app).post(`/api/group/${groupIdx}/remove`).send(members)).status, 401);
});

test('members of each owner group manage the group', async t => {
  const { groupIdx, members, agent } = await createManagedGroup();
  const second = await signedInAgent();

  t.is((await second.agent.get(`/api/group/${groupIdx}/members`)).status, 403);
  await model.pgDo(async tr => {
    const secondOwnerGroupIdx = await createGroup(tr, model);
    await model.groups.addOwnerGroup(tr, groupIdx, secondOwnerGroupIdx);
    await model.users.addUserMembership(tr, second.userIdx, secondOwnerGroupIdx);
  }, ['group_reachable_cache']);

  for (const owner of [agent, second.agent]) {
    const response = await owner.get(`/api/group/${groupIdx}/members`);
    t.is(response.status, 200);
    t.deepEqual(response.body.map((member: { uid: number }) => member.uid), members);
  }
});

test('add members by username', async t => {
  const { groupIdx, members, requesters, agent } = await createManagedGroup();
  const [first, second, member] = await model.pgDo(async tr => {
    const users = [];
    for (const idx of [await createUser(tr, model), await createUser(tr, model), members[0]]) {
      users.push({ idx, username: (await model.users.getByUserIdx(tr, idx)).username });
    }
    return users;
  }, ['users']);
  const url = `/api/group/${groupIdx}/add`;

  t.is((await request.agent(app).post(url).send([first.username])).status, 401);
  const stranger = await signedInAgent();
  t.is((await stranger.agent.post(url).send([first.username])).status, 403);

  for (
    const body of [[], [first.idx], [first.username, uuid()], [first.username, member.username]]
  ) {
    t.is((await agent.post(url).send(body)).status, 400);
    t.deepEqual(await groupState(groupIdx), { members, requesters });
  }

  t.is((await agent.post(url).send([first.username, second.username])).status, 200);
  const state = await groupState(groupIdx);
  t.deepEqual(state.members.sort(), [...members, first.idx, second.idx].sort());
  t.deepEqual(state.requesters, requesters);
});

test('adding a user who waits to join answers the request', async t => {
  const { groupIdx, members, requesters, agent } = await createManagedGroup();
  const applicant = await signedInAgent();
  t.is((await applicant.agent.post(`/api/group/${groupIdx}/apply`)).status, 200);

  const response = await agent.post(`/api/group/${groupIdx}/add`).send([applicant.username]);
  t.is(response.status, 200);
  t.deepEqual(await groupState(groupIdx), {
    members: [...members, applicant.userIdx],
    requesters,
  });
});
