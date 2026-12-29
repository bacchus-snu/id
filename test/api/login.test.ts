import test from 'ava';
import moment from 'moment';
import * as request from 'supertest';
import tweetnacl from 'tweetnacl';
import { v4 as uuid } from 'uuid';
import { app, config, log, model } from '../_setup.js';
import {
  addVerifiedEmail,
  createAgentForwardedFor,
  createLoginUser,
  createOIDCTestServer,
  startAuthorization,
} from '../_test_utils.js';

test('test login with credential', async t => {
  let username = '';
  let password = '';
  let userIdx = -1;

  await model.pgDo(async tr => {
    username = uuid();
    password = uuid();
    userIdx = await model.users.create(
      tr,
      username,
      password,
      uuid(),
      '/bin/bash',
      'en',
    );
    await addVerifiedEmail(tr, model, userIdx);
  }, ['users']);

  const agent = request.agent(app);

  let response;

  response = await agent.post('/api/login').send({
    username,
    password: 'doge!',
  });
  t.is(response.status, 401);

  response = await agent.post('/api/login').send({
    username,
    password,
  });
  t.is(response.status, 200);

  await model.pgDo(async tr => {
    const query = 'SELECT last_login_at FROM users WHERE idx = $1';
    const result = await tr.query<{ last_login_at: string }>(query, [userIdx]);
    const lastLogin = moment(result.rows[0].last_login_at);
    t.true(lastLogin.isBetween(moment().subtract(10, 'seconds'), moment().add(10, 'seconds')));
  });
});

test('test PAM login with credential and host', async t => {
  let username = '';
  let password = '';
  let userIdx = -1;
  let hostIdx = -1;
  let groupIdx = -1;
  let hostGroupIdx = -1;
  let permissionIdx = -1;

  const trans = {
    ko: uuid(),
    en: uuid(),
  };

  await model.pgDo(async tr => {
    username = uuid();
    password = uuid();

    userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    groupIdx = await model.groups.create(tr, trans, trans, uuid());
    await model.users.addUserMembership(tr, userIdx, groupIdx);

    hostIdx = await model.hosts.addHost(tr, 'login-test-0', '10.0.1.0');
    hostGroupIdx = await model.hosts.addHostGroup(tr, 'test group 0');
    await model.hosts.addHostToGroup(tr, hostIdx, hostGroupIdx);

    permissionIdx = await model.permissions.create(tr, trans, trans);
    await model.permissions.addPermissionRequirement(tr, groupIdx, permissionIdx);
    await model.hosts.setHostGroupPermission(tr, hostGroupIdx, permissionIdx);
    tr.ensureHasAccessExclusiveLock('hosts');
  }, ['users', 'group_reachable_cache', 'hosts']);

  const agent = createAgentForwardedFor(app, '10.0.1.0');

  let response;

  response = await agent.post('/api/login/pam').send({
    username,
    password: 'doge!',
  });
  t.is(response.status, 401);

  response = await agent.post('/api/login/pam').send({
    username,
    password,
  });
  t.is(response.status, 200);

  await model.pgDo(async tr => {
    const newGroupIdx = await model.groups.create(tr, trans, trans, uuid());
    const newPermissionIdx = await model.permissions.create(tr, trans, trans);
    await model.permissions.addPermissionRequirement(tr, newGroupIdx, newPermissionIdx);
    await model.hosts.setHostGroupPermission(tr, hostGroupIdx, newPermissionIdx);
  }, ['group_reachable_cache']);

  response = await agent.post('/api/login/pam').send({
    username,
    password,
  });
  t.is(response.status, 401);

  // Cleanup
  await model.pgDo(async tr => {
    await tr.query('DELETE FROM hosts WHERE name = $1', ['login-test-0']);
    await tr.query('DELETE FROM host_groups WHERE name = $1', ['test group 0']);
  });
});

test('test PAM login with credential and pubkey', async t => {
  let username = '';
  let password = '';
  let userIdx = -1;
  let hostIdx = -1;
  let groupIdx = -1;
  let hostGroupIdx = -1;
  let permissionIdx = -1;

  const trans = {
    ko: uuid(),
    en: uuid(),
  };

  const keypair = tweetnacl.sign.keyPair();
  const publicKey = Buffer.from(keypair.publicKey);
  const secretKey = Buffer.from(keypair.secretKey);
  await model.pgDo(async tr => {
    username = uuid();
    password = uuid();

    userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    groupIdx = await model.groups.create(tr, trans, trans, uuid());
    await model.users.addUserMembership(tr, userIdx, groupIdx);

    hostIdx = await model.hosts.addHost(tr, 'login-test-1', '10.0.1.1', publicKey);
    hostGroupIdx = await model.hosts.addHostGroup(tr, 'test group 1');
    await model.hosts.addHostToGroup(tr, hostIdx, hostGroupIdx);

    permissionIdx = await model.permissions.create(tr, trans, trans);
    await model.permissions.addPermissionRequirement(tr, groupIdx, permissionIdx);
    await model.hosts.setHostGroupPermission(tr, hostGroupIdx, permissionIdx);
    tr.ensureHasAccessExclusiveLock('hosts');
  }, ['users', 'group_reachable_cache', 'hosts']);

  const agent = createAgentForwardedFor(app, '10.0.1.1');

  let response;

  // cannot authorize without signature
  {
    const body = JSON.stringify({ username, password });
    response = await agent.post('/api/login/pam')
      .set('Content-Type', 'application/json')
      .send(body);
    t.is(response.status, 401);
  }

  // bad signature
  {
    const body = JSON.stringify({ username, password });
    let timestamp = Date.now().toString();
    timestamp = timestamp.substring(0, timestamp.length - 3);
    response = await agent.post('/api/login/pam')
      .set('Content-Type', 'application/json')
      .set('X-Bacchus-Id-Pubkey', publicKey.toString('base64'))
      .set('X-Bacchus-Id-Timestamp', timestamp)
      .set('X-Bacchus-Id-Signature', Buffer.alloc(64, 0).toString('base64'))
      .send(body);
    t.is(response.status, 401);
  }

  // wrong password
  {
    const body = JSON.stringify({ username, password: 'doge!' });
    let timestamp = Date.now().toString();
    timestamp = timestamp.substring(0, timestamp.length - 3);
    const signature = tweetnacl.sign.detached(Buffer.from(timestamp + body), secretKey);
    response = await agent.post('/api/login/pam')
      .set('Content-Type', 'application/json')
      .set('X-Bacchus-Id-Pubkey', publicKey.toString('base64'))
      .set('X-Bacchus-Id-Timestamp', timestamp)
      .set('X-Bacchus-Id-Signature', Buffer.from(signature).toString('base64'))
      .send(body);
    t.is(response.status, 401);
  }

  // success case
  {
    const body = JSON.stringify({ username, password });
    let timestamp = Date.now().toString();
    timestamp = timestamp.substring(0, timestamp.length - 3);
    const signature = tweetnacl.sign.detached(Buffer.from(timestamp + body), secretKey);
    response = await agent.post('/api/login/pam')
      .set('Content-Type', 'application/json')
      .set('X-Bacchus-Id-Pubkey', publicKey.toString('base64'))
      .set('X-Bacchus-Id-Timestamp', timestamp)
      .set('X-Bacchus-Id-Signature', Buffer.from(signature).toString('base64'))
      .send(body);
    t.is(response.status, 200);
  }

  await model.pgDo(async tr => {
    const newGroupIdx = await model.groups.create(tr, trans, trans, uuid());
    const newPermissionIdx = await model.permissions.create(tr, trans, trans);
    await model.permissions.addPermissionRequirement(tr, newGroupIdx, newPermissionIdx);
    await model.hosts.setHostGroupPermission(tr, hostGroupIdx, newPermissionIdx);
  }, ['group_reachable_cache']);

  {
    const body = JSON.stringify({ username, password });
    let timestamp = Date.now().toString();
    timestamp = timestamp.substring(0, timestamp.length - 3);
    const signature = tweetnacl.sign.detached(Buffer.from(timestamp + body), secretKey);
    response = await agent.post('/api/login/pam')
      .set('Content-Type', 'application/json')
      .set('X-Bacchus-Id-Pubkey', publicKey.toString('base64'))
      .set('X-Bacchus-Id-Timestamp', timestamp)
      .set('X-Bacchus-Id-Signature', Buffer.from(signature).toString('base64'))
      .send(body);
    t.is(response.status, 401);
  }

  // Cleanup
  await model.pgDo(async tr => {
    await tr.query('DELETE FROM hosts WHERE name = $1', ['login-test-1']);
    await tr.query('DELETE FROM host_groups WHERE name = $1', ['test group 1']);
  });
});

test('PAM login where the host decides: the groups come back and no permission is applied', async t => {
  const trans = { ko: uuid(), en: uuid() };
  const username = uuid();
  const password = uuid();
  const deactivatedUsername = uuid();
  const directIdentifier = uuid();
  const inheritedIdentifier = uuid();
  const otherIdentifier = uuid();

  await model.pgDo(async tr => {
    const userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    const deactivatedIdx = await model.users.create(
      tr,
      deactivatedUsername,
      password,
      uuid(),
      '/bin/bash',
      'en',
    );
    await model.users.deactivate(tr, deactivatedIdx);

    const directIdx = await model.groups.create(tr, trans, trans, directIdentifier);
    const inheritedIdx = await model.groups.create(tr, trans, trans, inheritedIdentifier);
    const otherIdx = await model.groups.create(tr, trans, trans, otherIdentifier);
    await model.groups.addGroupRelation(tr, directIdx, inheritedIdx);
    await model.users.addUserMembership(tr, userIdx, directIdx);

    const hostIdx = await model.hosts.addHost(tr, 'login-test-2', '10.0.1.2');
    const hostGroupIdx = await model.hosts.addHostGroup(tr, 'test group 2');
    await model.hosts.addHostToGroup(tr, hostIdx, hostGroupIdx);
    const permissionIdx = await model.permissions.create(tr, trans, trans);
    await model.permissions.addPermissionRequirement(tr, otherIdx, permissionIdx);
    await model.hosts.setHostGroupPermission(tr, hostGroupIdx, permissionIdx);
    tr.ensureHasAccessExclusiveLock('hosts');
  }, ['users', 'group_reachable_cache', 'hosts']);

  const agent = createAgentForwardedFor(app, '10.0.1.2');
  let response;

  response = await agent.post('/api/login/pam').send({ username, password });
  t.is(response.status, 401);

  response = await agent.post('/api/login/pam').send({ username, password, authorization: 'host' });
  t.is(response.status, 200);
  t.deepEqual(
    [...response.body.groups as Array<string>].sort(),
    [directIdentifier, inheritedIdentifier].sort(),
  );

  response = await agent.post('/api/login/pam')
    .send({ username, password: 'doge!', authorization: 'host' });
  t.is(response.status, 401);
  t.is(response.body.groups, undefined);

  response = await agent.post('/api/login/pam')
    .send({ username: deactivatedUsername, password, authorization: 'host' });
  t.is(response.status, 401);
  t.is(response.body.groups, undefined);

  response = await createAgentForwardedFor(app, '10.0.1.250').post('/api/login/pam')
    .send({ username, password, authorization: 'host' });
  t.is(response.status, 401);
  t.is(response.body.groups, undefined);

  response = await agent.post('/api/login/pam')
    .send({ username, password, authorization: 'anyone' });
  t.is(response.status, 400);

  await model.pgDo(async tr => {
    await tr.query('DELETE FROM hosts WHERE name = $1', ['login-test-2']);
    await tr.query('DELETE FROM host_groups WHERE name = $1', ['test group 2']);
  });
});

test('PAM login where the host decides: the request is part of what the host signs', async t => {
  const trans = { ko: uuid(), en: uuid() };
  const username = uuid();
  const password = uuid();
  const identifier = uuid();
  const keypair = tweetnacl.sign.keyPair();
  const publicKey = Buffer.from(keypair.publicKey);
  const secretKey = Buffer.from(keypair.secretKey);

  await model.pgDo(async tr => {
    const userIdx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    const groupIdx = await model.groups.create(tr, trans, trans, identifier);
    const otherIdx = await model.groups.create(tr, trans, trans, uuid());
    await model.users.addUserMembership(tr, userIdx, groupIdx);

    const hostIdx = await model.hosts.addHost(tr, 'login-test-3', '10.0.1.3', publicKey);
    const hostGroupIdx = await model.hosts.addHostGroup(tr, 'test group 3');
    await model.hosts.addHostToGroup(tr, hostIdx, hostGroupIdx);
    const permissionIdx = await model.permissions.create(tr, trans, trans);
    await model.permissions.addPermissionRequirement(tr, otherIdx, permissionIdx);
    await model.hosts.setHostGroupPermission(tr, hostGroupIdx, permissionIdx);
    tr.ensureHasAccessExclusiveLock('hosts');
  }, ['users', 'group_reachable_cache', 'hosts']);

  const agent = createAgentForwardedFor(app, '10.0.1.3');
  const post = (signed: string, sent: string) => {
    let timestamp = Date.now().toString();
    timestamp = timestamp.substring(0, timestamp.length - 3);
    const signature = tweetnacl.sign.detached(Buffer.from(timestamp + signed), secretKey);
    return agent.post('/api/login/pam')
      .set('Content-Type', 'application/json')
      .set('X-Bacchus-Id-Pubkey', publicKey.toString('base64'))
      .set('X-Bacchus-Id-Timestamp', timestamp)
      .set('X-Bacchus-Id-Signature', Buffer.from(signature).toString('base64'))
      .send(sent);
  };
  const plain = JSON.stringify({ username, password });
  const hostDecides = JSON.stringify({ username, password, authorization: 'host' });
  let response;

  response = await post(plain, plain);
  t.is(response.status, 401);

  response = await post(hostDecides, hostDecides);
  t.is(response.status, 200);
  t.deepEqual(response.body.groups, [identifier]);

  response = await post(plain, hostDecides);
  t.is(response.status, 401);
  t.is(response.body.groups, undefined);

  await model.pgDo(async tr => {
    await tr.query('DELETE FROM hosts WHERE name = $1', ['login-test-3']);
    await tr.query('DELETE FROM host_groups WHERE name = $1', ['test group 3']);
  });
});

test('test checkLogin', async t => {
  let username = '';
  let password = '';

  await model.pgDo(async tr => {
    username = uuid();
    password = uuid();
    const userIdx = await model.users.create(
      tr,
      username,
      password,
      uuid(),
      '/bin/bash',
      'en',
    );
    await addVerifiedEmail(tr, model, userIdx);
  }, ['users']);

  const agent = request.agent(app);

  let response;

  response = await agent.get('/api/check-login').send();
  t.is(response.status, 401);

  response = await agent.post('/api/login').send({
    username,
    password,
  });
  t.is(response.status, 200);

  response = await agent.get('/api/check-login').send();
  t.is(response.status, 200);
  t.is(response.body.username, username);

  response = await agent.post('/api/logout').send();
  t.is(response.status, 204);

  response = await agent.get('/api/check-login').send();
  t.is(response.status, 401);
});

test('legacy login route is gone', async t => {
  const user = await createLoginUser(model, { email: true });
  const response = await request.agent(app).post('/Authentication/Login.aspx').send({
    member_account: user.username,
    member_password: user.password,
  });
  t.is(response.status, 404);
});

test('login with a wrong password answers invalid_credentials', async t => {
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(app);

  let response = await agent.post('/api/login').send({
    username: user.username,
    password: 'doge!',
  });
  t.is(response.status, 401);
  t.deepEqual(response.body, { error: 'invalid_credentials' });

  response = await agent.post('/api/login').send({ username: uuid(), password: user.password });
  t.is(response.status, 401);
  t.deepEqual(response.body, { error: 'invalid_credentials' });

  response = await agent.get('/api/check-login');
  t.is(response.status, 401);
});

test('login of a deactivated account with the right password answers account_deactivated', async t => {
  const user = await createLoginUser(model, { email: true, activated: false });
  const agent = request.agent(app);

  let response = await agent.post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 403);
  t.deepEqual(response.body, { error: 'account_deactivated' });

  response = await agent.get('/api/check-login');
  t.is(response.status, 401);
});

test('login of a deactivated account with a wrong password answers invalid_credentials', async t => {
  const user = await createLoginUser(model, { email: true, activated: false });
  const agent = request.agent(app);

  const response = await agent.post('/api/login').send({
    username: user.username,
    password: 'doge!',
  });
  t.is(response.status, 401);
  t.deepEqual(response.body, { error: 'invalid_credentials' });
});

test('login of an account without email answers email_required and sets no session', async t => {
  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(app);

  let response = await agent.post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 403);
  t.deepEqual(Object.keys(response.body).sort(), ['attachToken', 'error']);
  t.is(response.body.error, 'email_required');
  t.regex(response.body.attachToken, /^[0-9a-f]{64}$/);

  response = await agent.get('/api/check-login');
  t.is(response.status, 401);
});

test('login of a deactivated account without email answers account_deactivated', async t => {
  const user = await createLoginUser(model, { email: false, activated: false });
  const agent = request.agent(app);

  const response = await agent.post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 403);
  t.deepEqual(response.body, { error: 'account_deactivated' });
});

test('oauth login with a wrong password answers 401, not 500', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(server);
  const uid = await startAuthorization(t, agent);

  let response = await agent.post(`/oauth/${uid}/action/login`).send({
    username: user.username,
    password: 'doge!',
  });
  t.is(response.status, 401);
  t.deepEqual(response.body, { error: 'invalid_credentials' });

  response = await agent.post(`/oauth/${uid}/action/login`).send({
    username: uuid(),
    password: user.password,
  });
  t.is(response.status, 401);
  t.deepEqual(response.body, { error: 'invalid_credentials' });

  // the refusals left the interaction open
  response = await agent.post(`/oauth/${uid}/action/login`).send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);
  t.regex(response.body.redirectTo, new RegExp(`/o/auth/${uid}$`));
});

test('oauth login of a deactivated account answers account_deactivated', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const user = await createLoginUser(model, { email: true, activated: false });
  const agent = request.agent(server);
  const uid = await startAuthorization(t, agent);

  let response = await agent.post(`/oauth/${uid}/action/login`).send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 403);
  t.deepEqual(response.body, { error: 'account_deactivated' });

  response = await agent.get(`/oauth/${uid}/details`);
  t.is(response.status, 200);
  t.is(response.body.prompt.name, 'login');
});

test('oauth login of an account without email answers email_required', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(server);
  const uid = await startAuthorization(t, agent);

  let response = await agent.post(`/oauth/${uid}/action/login`).send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 403);
  t.deepEqual(Object.keys(response.body).sort(), ['attachToken', 'error']);
  t.is(response.body.error, 'email_required');
  t.regex(response.body.attachToken, /^[0-9a-f]{64}$/);

  // no interaction finished and no session was set
  response = await agent.get(`/oauth/${uid}/details`);
  t.is(response.status, 200);
  t.is(response.body.prompt.name, 'login');
  response = await agent.get('/api/check-login');
  t.is(response.status, 401);
});

test('login of an account without a usable password digest answers invalid_credentials', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());

  for (const activated of [false, true]) {
    for (
      const digest of [
        null,
        'not-a-phc-string',
        '$unknown$c2FsdA$aGFzaA',
        '$argon2id$c2FsdA$aGFzaA',
        '$argon2id$v=19$m=1,t=1,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo',
      ]
    ) {
      const user = await createLoginUser(model, { email: true, activated });
      await model.pgDo(tr =>
        tr.query('UPDATE users SET password_digest = $1 WHERE idx = $2', [digest, user.userIdx])
      );
      const credentials = { username: user.username, password: user.password };
      const label = `activated=${activated} digest=${digest}`;

      let response = await request.agent(app).post('/api/login').send(credentials);
      t.is(response.status, 401, label);
      t.deepEqual(response.body, { error: 'invalid_credentials' }, label);

      const agent = request.agent(server);
      const uid = await startAuthorization(t, agent);
      response = await agent.post(`/oauth/${uid}/action/login`).send(credentials);
      t.is(response.status, 401, label);
      t.deepEqual(response.body, { error: 'invalid_credentials' }, label);
    }
  }
});
