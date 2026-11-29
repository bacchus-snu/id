import test from 'ava';
import type { ExecutionContext } from 'ava';
import { Server } from 'node:http';
import * as request from 'supertest';
import { v4 as uuid } from 'uuid';
import createAPIServer from '../../src/api/server.js';
import { app, config, log, model } from '../_setup.js';
import {
  createLoginUser,
  createOIDCTestServer,
  lastMailTo,
  oidcTestClient,
  startAuthorization,
} from '../_test_utils.js';
import type { LoginUser } from '../_test_utils.js';

const SNU = 'snu.ac.kr';

function newEmailLocal(): string {
  return `a${uuid().replace(/-/g, '')}`;
}

async function emailRequired(
  t: ExecutionContext,
  agent: ReturnType<typeof request.agent>,
  user: LoginUser,
  loginPath = '/api/login',
): Promise<string> {
  const response = await agent.post(loginPath).send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 403);
  t.is(response.body.error, 'email_required');
  return response.body.attachToken;
}

/**
 * Send a code over HTTP and read it from the mail: the code reaches only the mailbox, never an
 * HTTP response.
 */
async function sendAndGetCode(
  t: ExecutionContext,
  agent: ReturnType<typeof request.agent>,
  attachToken: string,
  emailLocal: string,
): Promise<string> {
  const response = await agent.post('/api/email/attach/send').send({ attachToken, emailLocal });
  t.is(response.status, 200);
  t.deepEqual(response.body, {});
  const mail = lastMailTo(`${emailLocal}@${SNU}`);
  if (mail === undefined) {
    t.fail('no code was mailed');
    throw new Error('no mail');
  }
  t.is(mail.subject, '[SNUCSE ID] 이메일 인증 코드');
  t.false(mail.html.includes('VERIFICATION_CODE'));
  t.true(mail.html.includes('10분'));
  const codes = mail.html.match(/\b\d{6}\b/g) ?? [];
  t.is(codes.length, 1);
  return codes[0] ?? '';
}

function wrongCode(code: string): string {
  return ((Number(code) + 1) % 1_000_000).toString().padStart(6, '0');
}

async function ownedEmails(userIdx: number): Promise<Array<string>> {
  const emails = await model.pgDo(tr => model.emailAddresses.getEmailsByOwnerIdx(tr, userIdx));
  return emails.map(({ local, domain }) => `${local}@${domain}`);
}

function oidcServer(t: ExecutionContext): Server {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  return server;
}

test('send rejects an unknown token', async t => {
  const response = await request.agent(app).post('/api/email/attach/send').send({
    attachToken: 'ab'.repeat(32),
    emailLocal: newEmailLocal(),
  });
  t.is(response.status, 401);
});

test('send with a non-snu address is impossible', async t => {
  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(app);
  const attachToken = await emailRequired(t, agent, user);

  for (const emailLocal of ['a@gmail.com', 'a@snu.ac.kr', '', ' ', 'a b', 'a,b']) {
    const response = await agent.post('/api/email/attach/send').send({ attachToken, emailLocal });
    t.is(response.status, 400, emailLocal);
  }

  const rows = await model.pgDo(tr =>
    tr.query('SELECT idx FROM email_addresses WHERE address_local = $1', ['a@gmail.com'])
  );
  t.is(rows.rows.length, 0);
});

test('send answers 409 for an address another account owns', async t => {
  const owner = await createLoginUser(model, { email: false });
  const emailLocal = newEmailLocal();
  await model.pgDo(async tr => {
    const emailIdx = await model.emailAddresses.create(tr, emailLocal, SNU);
    await model.emailAddresses.validate(tr, owner.userIdx, emailIdx);
  });

  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(app);
  const attachToken = await emailRequired(t, agent, user);
  const response = await agent.post('/api/email/attach/send').send({
    attachToken,
    emailLocal: emailLocal.toUpperCase(),
  });
  t.is(response.status, 409);
});

test('send answers 429 once the send limit is used up', async t => {
  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(app);
  const attachToken = await emailRequired(t, agent, user);
  const emailLocal = newEmailLocal();

  await model.pgDo(async tr => {
    const emailIdx = await model.emailAddresses.create(tr, emailLocal, SNU);
    for (let i = 0; i < 5; i++) {
      await model.emailAttachRequests.setCode(tr, attachToken, emailIdx);
    }
  });

  const response = await agent.post('/api/email/attach/send').send({ attachToken, emailLocal });
  t.is(response.status, 429);
});

test('confirm with the mailed code signs in', async t => {
  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(app);
  const attachToken = await emailRequired(t, agent, user);
  const emailLocal = newEmailLocal();
  const code = await sendAndGetCode(t, agent, attachToken, emailLocal);

  let response = await agent.post('/api/login/email-confirm').send({ attachToken, code });
  t.is(response.status, 200);
  t.deepEqual(response.body, {});

  response = await agent.get('/api/check-login');
  t.is(response.status, 200);
  t.is(response.body.username, user.username);
  t.deepEqual(await ownedEmails(user.userIdx), [`${emailLocal}@${SNU}`]);

  // the token is spent
  response = await request.agent(app).post('/api/login/email-confirm').send({ attachToken, code });
  t.is(response.status, 401);

  // the next login needs no email step
  response = await request.agent(app).post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);
});

test('confirm with a wrong code answers 401 and sets no session', async t => {
  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(app);
  const attachToken = await emailRequired(t, agent, user);
  const code = await sendAndGetCode(t, agent, attachToken, newEmailLocal());

  let response = await agent.post('/api/login/email-confirm').send({
    attachToken,
    code: wrongCode(code),
  });
  t.is(response.status, 401);
  response = await agent.post('/api/login/email-confirm').send({
    attachToken: 'ab'.repeat(32),
    code,
  });
  t.is(response.status, 401);

  response = await agent.get('/api/check-login');
  t.is(response.status, 401);
  t.deepEqual(await ownedEmails(user.userIdx), []);
});

test('five wrong codes over HTTP, then the right code is refused', async t => {
  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(app);
  const attachToken = await emailRequired(t, agent, user);
  const code = await sendAndGetCode(t, agent, attachToken, newEmailLocal());

  for (let i = 0; i < 5; i++) {
    const response = await agent.post('/api/login/email-confirm').send({
      attachToken,
      code: wrongCode(code),
    });
    t.is(response.status, 401);
  }

  let response = await agent.post('/api/login/email-confirm').send({ attachToken, code });
  t.is(response.status, 401);
  response = await agent.get('/api/check-login');
  t.is(response.status, 401);
  t.deepEqual(await ownedEmails(user.userIdx), []);
});

test('confirm refuses an account deactivated after the password step', async t => {
  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(app);
  const attachToken = await emailRequired(t, agent, user);
  const code = await sendAndGetCode(t, agent, attachToken, newEmailLocal());
  await model.pgDo(tr => model.users.deactivate(tr, user.userIdx));

  let response = await agent.post('/api/login/email-confirm').send({ attachToken, code });
  t.is(response.status, 401);
  response = await agent.get('/api/check-login');
  t.is(response.status, 401);
});

test('oauth email-confirm returns redirectTo', async t => {
  const server = oidcServer(t);
  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(server);
  const uid = await startAuthorization(t, agent);
  const attachToken = await emailRequired(t, agent, user, `/oauth/${uid}/action/login`);
  const emailLocal = newEmailLocal();
  const code = await sendAndGetCode(t, agent, attachToken, emailLocal);

  let response = await agent.post(`/oauth/${uid}/action/email-confirm`).send({
    attachToken,
    code: wrongCode(code),
  });
  t.is(response.status, 401);

  response = await agent.post(`/oauth/${uid}/action/email-confirm`).send({ attachToken, code });
  t.is(response.status, 200);
  t.deepEqual(Object.keys(response.body), ['redirectTo']);
  t.deepEqual(await ownedEmails(user.userIdx), [`${emailLocal}@${SNU}`]);

  // resuming the authorization finds the account signed in and moves on to consent
  response = await agent.get(new URL(response.body.redirectTo).pathname);
  t.is(response.status, 303);
  const next = /^\/oauth\/([^/]+)$/.exec(response.headers.location ?? '');
  t.not(next, null);
  response = await agent.get(`/oauth/${next?.[1]}/details`);
  t.is(response.status, 200);
  t.is(response.body.prompt.name, 'consent');
});

test('oauth email-confirm refuses an account deactivated after the password step', async t => {
  const server = oidcServer(t);
  const user = await createLoginUser(model, { email: false });
  const agent = request.agent(server);
  const uid = await startAuthorization(t, agent);
  const attachToken = await emailRequired(t, agent, user, `/oauth/${uid}/action/login`);
  const code = await sendAndGetCode(t, agent, attachToken, newEmailLocal());
  await model.pgDo(tr => model.users.deactivate(tr, user.userIdx));

  let response = await agent.post(`/oauth/${uid}/action/email-confirm`).send({ attachToken, code });
  t.is(response.status, 401);
  response = await agent.get(`/oauth/${uid}/details`);
  t.is(response.status, 200);
  t.is(response.body.prompt.name, 'login');
});

test('oauth authorize with an emailless session asks for login', async t => {
  const server = oidcServer(t);
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(server);

  // a session from before the email step: signed in, then the account has no email
  let response = await agent.post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);
  await model.pgDo(tr =>
    tr.query('UPDATE email_addresses SET owner_idx = NULL WHERE owner_idx = $1', [user.userIdx])
  );

  const uid = await startAuthorization(t, agent);
  response = await agent.get(`/oauth/${uid}/details`);
  t.is(response.status, 200);
  t.is(response.body.prompt.name, 'login');
});

test('oauth authorize with the session of a deactivated account asks for login', async t => {
  const server = oidcServer(t);
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(server);

  let response = await agent.post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);
  await model.pgDo(tr => model.users.deactivate(tr, user.userIdx));

  const uid = await startAuthorization(t, agent);
  response = await agent.get(`/oauth/${uid}/details`);
  t.is(response.status, 200);
  t.is(response.body.prompt.name, 'login');
});

test('oauth authorize with the session of a deleted account asks for login', async t => {
  const server = oidcServer(t);
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(server);

  let response = await agent.post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);
  await model.pgDo(tr => model.users.delete(tr, user.userIdx));

  const uid = await startAuthorization(t, agent);
  response = await agent.get(`/oauth/${uid}/details`);
  t.is(response.status, 200);
  t.is(response.body.prompt.name, 'login');
});

test('oauth authorize with prompt=none and an emailless session answers login_required', async t => {
  const server = oidcServer(t);
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(server);

  let response = await agent.post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);
  await model.pgDo(tr =>
    tr.query('UPDATE email_addresses SET owner_idx = NULL WHERE owner_idx = $1', [user.userIdx])
  );

  response = await agent.get('/o/auth').query({
    client_id: oidcTestClient.clientId,
    response_type: 'code',
    scope: 'openid email',
    redirect_uri: oidcTestClient.redirectUri,
    state: 'x',
    prompt: 'none',
  });
  t.is(response.status, 303);
  const location = new URL(response.headers.location);
  t.is(`${location.origin}${location.pathname}`, oidcTestClient.redirectUri);
  t.is(location.searchParams.get('error'), 'login_required');
  t.is(location.searchParams.get('code'), null);
});

test('send answers 502 and uses no send when the mail server refuses the message', async t => {
  const failing = createAPIServer(config, log, model, async () => {
    throw new Error('mail server unavailable');
  }).listen();
  t.teardown(() => failing.close());
  const user = await createLoginUser(model, { email: false });
  const attachToken = await emailRequired(t, request.agent(app), user);
  const emailLocal = newEmailLocal();

  let response = await request.agent(failing).post('/api/email/attach/send').send({
    attachToken,
    emailLocal,
  });
  t.is(response.status, 502);
  t.deepEqual(response.body, { error: 'mail_failed' });

  const state = await model.pgDo(async tr => {
    const requests = await tr.query<{ send_count: number; code_digest: string | null }>(
      'SELECT send_count, code_digest FROM email_attach_requests WHERE user_idx = $1',
      [user.userIdx],
    );
    const addresses = await tr.query(
      'SELECT idx FROM email_addresses WHERE address_local = $1',
      [emailLocal],
    );
    return { request: requests.rows, addresses: addresses.rows.length };
  });
  t.deepEqual(state, { request: [{ send_count: 0, code_digest: null }], addresses: 0 });
  t.is(lastMailTo(`${emailLocal}@${SNU}`), undefined);

  // the same token still sends once the mail server takes the message
  const code = await sendAndGetCode(t, request.agent(app), attachToken, emailLocal);
  response = await request.agent(app).post('/api/login/email-confirm').send({ attachToken, code });
  t.is(response.status, 200);
});

test('a stale emailless session goes through the email step to an authorization code', async t => {
  const server = oidcServer(t);
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(server);

  let response = await agent.post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);
  await model.pgDo(tr =>
    tr.query('UPDATE email_addresses SET owner_idx = NULL WHERE owner_idx = $1', [user.userIdx])
  );

  const uid = await startAuthorization(t, agent);
  response = await agent.get(`/oauth/${uid}/details`);
  t.is(response.body.prompt.name, 'login');
  const attachToken = await emailRequired(t, agent, user, `/oauth/${uid}/action/login`);
  const code = await sendAndGetCode(t, agent, attachToken, newEmailLocal());
  response = await agent.post(`/oauth/${uid}/action/email-confirm`).send({ attachToken, code });
  t.is(response.status, 200);

  response = await agent.get(new URL(response.body.redirectTo).pathname);
  t.is(response.status, 303);
  const consentUid = /^\/oauth\/([^/]+)$/.exec(response.headers.location ?? '')?.[1];
  response = await agent.get(`/oauth/${consentUid}/details`);
  t.is(response.body.prompt.name, 'consent');
  response = await agent.post(`/oauth/${consentUid}/action/confirm`).send({});
  t.is(response.status, 200);

  response = await agent.get(new URL(response.body.redirectTo).pathname);
  t.is(response.status, 303);
  const callback = new URL(response.headers.location);
  t.is(`${callback.origin}${callback.pathname}`, oidcTestClient.redirectUri);
  t.is(callback.searchParams.get('state'), 'x');
  t.is(callback.searchParams.get('error'), null);
  t.truthy(callback.searchParams.get('code'));
});

test('an interaction action for another prompt answers 400', async t => {
  const server = oidcServer(t);
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(server);

  const loginUid = await startAuthorization(t, agent);
  let response = await agent.post(`/oauth/${loginUid}/action/confirm`).send({});
  t.is(response.status, 400);

  response = await agent.post(`/oauth/${loginUid}/action/login`).send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);
  response = await agent.get(new URL(response.body.redirectTo).pathname);
  t.is(response.status, 303);
  const consentUid = /^\/oauth\/([^/]+)$/.exec(response.headers.location ?? '')?.[1];

  response = await agent.post(`/oauth/${consentUid}/action/login`).send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 400);
  response = await agent.post(`/oauth/${consentUid}/action/email-confirm`).send({
    attachToken: 'ab'.repeat(32),
    code: '000000',
  });
  t.is(response.status, 400);
  response = await agent.get(`/oauth/${consentUid}/details`);
  t.is(response.body.prompt.name, 'consent');
});
