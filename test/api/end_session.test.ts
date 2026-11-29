import test, { type ExecutionContext } from 'ava';
import { Server } from 'node:http';
import * as request from 'supertest';
import { config, log, model } from '../_setup.js';
import {
  createLoginUser,
  createOIDCTestServer,
  oidcTestClient,
  startAuthorization,
} from '../_test_utils.js';

type Agent = ReturnType<typeof request.agent>;

function pathOf(url: string): string {
  const { pathname, search } = new URL(url, 'http://localhost');
  return pathname + search;
}

async function signedInAgent(t: ExecutionContext, server: Server): Promise<Agent> {
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(server);
  const response = await agent.post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);
  return agent;
}

/**
 * Send an end-session request from a signed-in browser, which is sent to the sign-out page, and
 * return the xsrf secret that page reads for its form.
 */
async function requestEndSession(
  t: ExecutionContext,
  agent: Agent,
  query: Record<string, string> = {},
): Promise<string> {
  let response = await agent.get('/o/session/end').query(query);
  t.is(response.status, 303);
  t.is(response.headers.location, '/oauth/signout');

  response = await agent.get('/oauth/end-session');
  t.is(response.status, 200);
  t.regex(response.body.xsrf, /^[0-9a-f]{48}$/);
  return response.body.xsrf;
}

function confirm(agent: Agent, xsrf: string, logout: boolean) {
  return agent.post('/o/session/end/confirm').type('form').send(
    logout ? { xsrf, logout: 'yes' } : { xsrf },
  );
}

async function signedIn(agent: Agent): Promise<boolean> {
  const response = await agent.get('/api/check-login');
  return response.status === 200;
}

/**
 * The value of each cookie a response sets, by name.
 */
function cookiesSet(response: request.Response): Map<string, string> {
  const header = response.headers['set-cookie'] as unknown as string[] | undefined;
  return new Map((header ?? []).map(cookie => {
    const [pair] = cookie.split(';');
    const separator = pair.indexOf('=');
    return [pair.slice(0, separator), pair.slice(separator + 1)];
  }));
}

/**
 * An ID token issued to the test client for the agent's signed-in account.
 */
async function idTokenFor(t: ExecutionContext, agent: Agent): Promise<string> {
  const uid = await startAuthorization(t, agent);
  let response = await agent.post(`/oauth/${uid}/action/confirm`).send({});
  t.is(response.status, 200);
  response = await agent.get(pathOf(response.body.redirectTo));
  t.is(response.status, 303);
  const code = new URL(response.headers.location).searchParams.get('code');
  if (code === null) {
    t.fail(`no authorization code: ${response.headers.location}`);
    throw new Error('no code');
  }

  response = await agent.post('/o/token').type('form').auth(oidcTestClient.clientId, 'secret').send(
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: oidcTestClient.redirectUri,
    },
  );
  t.is(response.status, 200);
  return response.body.id_token;
}

test('end-session request with a session is sent to the sign-out page', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = await signedInAgent(t, server);

  await requestEndSession(t, agent);

  const response = await agent.get('/oauth/end-session');
  t.is(response.status, 200);
  t.is(response.body.client, undefined);
});

test('pending sign-out names the client that asked for it', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = await signedInAgent(t, server);

  await requestEndSession(t, agent, { client_id: oidcTestClient.clientId });

  const response = await agent.get('/oauth/end-session');
  t.is(response.status, 200);
  t.deepEqual(response.body.client, { name: oidcTestClient.name });
});

test('pending sign-out is readable by its own session only', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const owner = await signedInAgent(t, server);
  const other = await signedInAgent(t, server);

  const xsrf = await requestEndSession(t, owner);

  let response = await other.get('/oauth/end-session');
  t.is(response.status, 404);
  t.false(JSON.stringify(response.body).includes(xsrf));
  response = await request.agent(server).get('/oauth/end-session');
  t.is(response.status, 404);
  t.false(JSON.stringify(response.body).includes(xsrf));
});

test('a session cookie without its signature reads no pending sign-out', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const owner = await signedInAgent(t, server);
  let response = await owner.get('/o/session/end');
  t.is(response.status, 303);
  const cookies = cookiesSet(response);
  const sessionId = cookies.get('_session');
  const signature = cookies.get('_session.sig');
  t.truthy(sessionId);
  t.truthy(signature);

  response = await request.agent(server).get('/oauth/end-session').set(
    'Cookie',
    `_session=${sessionId}`,
  );
  t.is(response.status, 404);
  response = await request.agent(server).get('/oauth/end-session').set(
    'Cookie',
    `_session=${sessionId}; _session.sig=${signature?.replace(/^./, c => (c === 'A' ? 'B' : 'A'))}`,
  );
  t.is(response.status, 404);
  response = await request.agent(server).get('/oauth/end-session').set(
    'Cookie',
    `_session=${sessionId}; _session.sig=${signature}`,
  );
  t.is(response.status, 200);
});

test('the owner\'s xsrf posted from another session is refused', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const owner = await signedInAgent(t, server);
  const other = await signedInAgent(t, server);
  const xsrf = await requestEndSession(t, owner);
  await requestEndSession(t, other);

  let response = await confirm(other, xsrf, true);
  t.is(response.status, 400);
  response = await confirm(request.agent(server), xsrf, true);
  t.is(response.status, 400);

  t.true(await signedIn(owner));
  t.true(await signedIn(other));
  response = await owner.get('/oauth/end-session');
  t.is(response.status, 200);
  t.is(response.body.xsrf, xsrf);
});

test('end-session request with an id_token_hint names the token\'s client', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = await signedInAgent(t, server);
  const idToken = await idTokenFor(t, agent);

  const xsrf = await requestEndSession(t, agent, {
    id_token_hint: idToken,
    post_logout_redirect_uri: oidcTestClient.postLogoutRedirectUri,
    state: 'x',
  });
  let response = await agent.get('/oauth/end-session');
  t.deepEqual(response.body.client, { name: oidcTestClient.name });

  response = await confirm(agent, xsrf, true);
  t.is(response.status, 303);
  t.is(response.headers.location, `${oidcTestClient.postLogoutRedirectUri}?state=x`);
  t.false(await signedIn(agent));
});

test('end-session request whose id_token_hint is for another client_id is refused', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = await signedInAgent(t, server);
  const idToken = await idTokenFor(t, agent);

  let response = await agent.get('/o/session/end').query({
    id_token_hint: idToken,
    client_id: 'another-client',
  });
  t.is(response.status, 400);
  t.regex(response.text, /client_id does not match the provided id_token_hint/);
  response = await agent.get('/oauth/end-session');
  t.is(response.status, 404);
  t.true(await signedIn(agent));
});

test('a session without an end-session request has no pending sign-out', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = await signedInAgent(t, server);

  const response = await agent.get('/oauth/end-session');
  t.is(response.status, 404);
});

test('signing out on the sign-out page ends the session', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = await signedInAgent(t, server);
  const xsrf = await requestEndSession(t, agent);

  let response = await confirm(agent, xsrf, true);
  t.is(response.status, 303);
  t.is(pathOf(response.headers.location), '/o/session/end/success');
  response = await agent.get(pathOf(response.headers.location));
  t.is(response.status, 303);
  t.is(response.headers.location, '/oauth/signout/success');

  t.false(await signedIn(agent));
  response = await agent.get('/oauth/end-session');
  t.is(response.status, 404);
  response = await confirm(agent, xsrf, true);
  t.is(response.status, 400);
});

test('staying signed in on the sign-out page keeps the session', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = await signedInAgent(t, server);
  const xsrf = await requestEndSession(t, agent);

  let response = await confirm(agent, xsrf, false);
  t.is(response.status, 303);
  t.is(pathOf(response.headers.location), '/o/session/end/success');
  response = await agent.get(pathOf(response.headers.location));
  t.is(response.status, 303);
  t.is(response.headers.location, '/oauth/signout/success');

  t.true(await signedIn(agent));
});

test('staying signed in on a client\'s sign-out page names that client to the signed-out page', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = await signedInAgent(t, server);
  const xsrf = await requestEndSession(t, agent, { client_id: oidcTestClient.clientId });

  let response = await confirm(agent, xsrf, false);
  t.is(response.status, 303);
  t.is(
    pathOf(response.headers.location),
    `/o/session/end/success?client_id=${oidcTestClient.clientId}`,
  );
  response = await agent.get(pathOf(response.headers.location));
  t.is(response.status, 303);
  t.is(response.headers.location, `/oauth/signout/success?client_id=${oidcTestClient.clientId}`);

  t.true(await signedIn(agent));
  response = await agent.get('/oauth/end-session');
  t.is(response.status, 404);
});

test('signed-out page reads the name of the client the provider names', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = request.agent(server);

  let response = await agent.get('/oauth/end-session/success').query({
    client_id: oidcTestClient.clientId,
  });
  t.is(response.status, 200);
  t.deepEqual(response.body, { client: { name: oidcTestClient.name } });

  response = await agent.get('/oauth/end-session/success').query({ client_id: 'no-such-client' });
  t.is(response.status, 200);
  t.deepEqual(response.body, {});

  response = await agent.get('/oauth/end-session/success');
  t.is(response.status, 200);
  t.deepEqual(response.body, {});
});

test('a registered post-logout redirect URI is followed after the sign-out page', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const query = {
    client_id: oidcTestClient.clientId,
    post_logout_redirect_uri: oidcTestClient.postLogoutRedirectUri,
    state: 'x',
  };

  const staying = await signedInAgent(t, server);
  let response = await confirm(staying, await requestEndSession(t, staying, query), false);
  t.is(response.status, 303);
  t.is(response.headers.location, `${oidcTestClient.postLogoutRedirectUri}?state=x`);
  t.true(await signedIn(staying));

  const leaving = await signedInAgent(t, server);
  response = await confirm(leaving, await requestEndSession(t, leaving, query), true);
  t.is(response.status, 303);
  t.is(response.headers.location, `${oidcTestClient.postLogoutRedirectUri}?state=x`);
  t.false(await signedIn(leaving));
});

test('end-session request with an unregistered post-logout redirect URI is refused', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = await signedInAgent(t, server);

  const response = await agent.get('/o/session/end').query({
    client_id: oidcTestClient.clientId,
    post_logout_redirect_uri: 'http://localhost:9999/elsewhere',
  });
  t.is(response.status, 400);
  t.true(await signedIn(agent));
});
