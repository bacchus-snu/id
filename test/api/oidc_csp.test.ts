import test, { type ExecutionContext } from 'ava';
import * as crypto from 'crypto';
import * as request from 'supertest';
import { app, config, log, model } from '../_setup.js';
import { createLoginUser, createOIDCTestServer, oidcTestClient } from '../_test_utils.js';

type Agent = ReturnType<typeof request.agent>;

const strictDirectives = new Map([
  ['default-src', [`'none'`]],
  ['object-src', [`'none'`]],
  ['base-uri', [`'none'`]],
  ['frame-ancestors', [`'none'`]],
]);

function directivesOf(t: ExecutionContext, response: request.Response): Map<string, string[]> {
  const header = response.headers['content-security-policy'];
  t.is(typeof header, 'string', 'no Content-Security-Policy');
  const directives = new Map<string, string[]>();
  for (const directive of String(header).split(';')) {
    const [name, ...values] = directive.trim().split(/\s+/);
    if (name === '') {
      continue;
    }
    // a browser enforces only the first of repeated directives
    t.false(directives.has(name.toLowerCase()), `repeated ${name}`);
    directives.set(name.toLowerCase(), values);
  }
  return directives;
}

/**
 * The policy holds every strict directive, no other directive, and a script-src that admits
 * exactly the inline scripts of the given hashes.
 */
function assertPolicy(t: ExecutionContext, response: request.Response, scriptHashes: string[]) {
  const directives = directivesOf(t, response);
  const scriptSrc = directives.get('script-src');
  directives.delete('script-src');
  t.deepEqual(directives, strictDirectives);
  t.deepEqual(scriptSrc?.sort(), scriptHashes.map(hash => `'sha256-${hash}'`).sort());
}

/**
 * Hashes of the inline scripts of a page. Script outside an inline script element (a loaded
 * script, an event handler attribute, a javascript: URL) is never admitted by the policy, so a
 * page that holds any fails here.
 */
function inlineScriptHashes(t: ExecutionContext, html: string): string[] {
  const scriptElement = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  const hashes: string[] = [];
  for (const [, attributes, text] of html.matchAll(scriptElement)) {
    t.notRegex(attributes, /\ssrc\s*=/i, 'loaded script');
    // the HTML parser turns CR LF and CR into LF before a browser hashes the script text
    hashes.push(crypto.createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('base64'));
  }
  const markup = html.replace(scriptElement, '');
  t.notRegex(markup, /<[^>]*\son[a-z]+\s*=/i, 'event handler attribute');
  t.notRegex(
    markup,
    /\s(?:href|src|action|formaction)\s*=\s*["']?\s*javascript:/i,
    'javascript: URL',
  );
  return hashes;
}

/**
 * The page is HTML whose policy admits exactly its inline scripts, of which it holds the given
 * number.
 */
function assertPageScriptsAdmitted(
  t: ExecutionContext,
  response: request.Response,
  scripts: number,
) {
  t.regex(response.headers['content-type'] ?? '', /^text\/html/);
  const hashes = inlineScriptHashes(t, response.text);
  assertPolicy(t, response, hashes);
  t.is(hashes.length, scripts);
}

function formOf(t: ExecutionContext, html: string) {
  const form = /<form\b[^>]*\saction="([^"]*)"[^>]*>([\s\S]*?)<\/form>/i.exec(html);
  if (form === null) {
    t.fail('no form');
    throw new Error('no form');
  }
  const inputs = form[2].matchAll(/<input\b[^>]*\sname="([^"]*)"[^>]*\svalue="([^"]*)"/gi);
  const fields: Record<string, string> = {};
  for (const [, name, value] of inputs) {
    fields[name] = value;
  }
  return { action: form[1], fields };
}

function pathOf(url: string): string {
  const { pathname, search } = new URL(url, 'http://localhost');
  return pathname + search;
}

function interactionUid(t: ExecutionContext, response: request.Response): string {
  t.is(response.status, 303);
  const match = /^\/oauth\/([^/]+)$/.exec(response.headers.location ?? '');
  if (match === null) {
    t.fail(`no interaction: ${response.headers.location}`);
    throw new Error('no interaction');
  }
  return match[1];
}

function authorize(agent: Agent, params: Record<string, string>) {
  return agent.get('/o/auth').query({
    client_id: oidcTestClient.clientId,
    response_type: 'code',
    scope: 'openid',
    redirect_uri: oidcTestClient.redirectUri,
    state: 'x',
    ...params,
  });
}

test('form_post authorization response admits its submitting script', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(server);

  let response = await authorize(agent, { response_mode: 'form_post' });
  assertPolicy(t, response, []);
  let uid = interactionUid(t, response);
  response = await agent.post(`/oauth/${uid}/action/login`).send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);
  response = await agent.get(pathOf(response.body.redirectTo));
  uid = interactionUid(t, response);
  response = await agent.post(`/oauth/${uid}/action/confirm`).send({});
  t.is(response.status, 200);
  response = await agent.get(pathOf(response.body.redirectTo));

  t.is(response.status, 200);
  assertPageScriptsAdmitted(t, response, 1);
  const form = formOf(t, response.text);
  t.is(form.action, oidcTestClient.redirectUri);
  t.is(form.fields.state, 'x');
  t.truthy(form.fields.code);
});

test('form_post authorization error response admits its submitting script', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());

  const response = await authorize(request.agent(server), {
    response_mode: 'form_post',
    prompt: 'none',
  });

  t.is(response.status, 400);
  assertPageScriptsAdmitted(t, response, 1);
  const form = formOf(t, response.text);
  t.is(form.action, oidcTestClient.redirectUri);
  t.is(form.fields.error, 'login_required');
  t.is(form.fields.state, 'x');
});

test('end-session request without a session admits its submitting script', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = request.agent(server);

  let response = await agent.get('/o/session/end');
  t.is(response.status, 200);
  assertPageScriptsAdmitted(t, response, 1);
  const form = formOf(t, response.text);
  t.is(form.fields.logout, 'yes');

  response = await agent.post(pathOf(form.action)).type('form').send(form.fields);
  t.is(response.status, 303);
  assertPolicy(t, response, []);
  response = await agent.get(pathOf(response.headers.location));
  t.is(response.status, 303);
  t.is(response.headers.location, '/oauth/signout/success');
  assertPolicy(t, response, []);
});

test('end-session request with a session redirects to the sign-out page and back', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const user = await createLoginUser(model, { email: true });
  const agent = request.agent(server);
  let response = await agent.post('/api/login').send({
    username: user.username,
    password: user.password,
  });
  t.is(response.status, 200);

  response = await agent.get('/o/session/end');
  t.is(response.status, 303);
  t.is(response.headers.location, '/oauth/signout');
  assertPolicy(t, response, []);

  response = await agent.get('/oauth/end-session');
  t.is(response.status, 200);
  response = await agent.post('/o/session/end/confirm').type('form').send({
    xsrf: response.body.xsrf,
    logout: 'yes',
  });
  t.is(response.status, 303);
  assertPolicy(t, response, []);
  response = await agent.get(pathOf(response.headers.location));
  t.is(response.status, 303);
  t.is(response.headers.location, '/oauth/signout/success');
  assertPolicy(t, response, []);
  response = await agent.get('/api/check-login');
  t.is(response.status, 401);
});

test('login as another account admits the submitting end-session script', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const sessionUser = await createLoginUser(model, { email: true });
  const otherUser = await createLoginUser(model, { email: true });
  const agent = request.agent(server);
  let response = await agent.post('/api/login').send({
    username: sessionUser.username,
    password: sessionUser.password,
  });
  t.is(response.status, 200);

  response = await authorize(agent, { prompt: 'login' });
  const uid = interactionUid(t, response);
  response = await agent.post(`/oauth/${uid}/action/login`).send({
    username: otherUser.username,
    password: otherUser.password,
  });
  t.is(response.status, 200);
  response = await agent.get(pathOf(response.body.redirectTo));

  t.is(response.status, 200);
  assertPageScriptsAdmitted(t, response, 1);
  const form = formOf(t, response.text);
  t.is(pathOf(form.action), '/o/session/end/confirm');
  t.is(form.fields.logout, 'yes');
});

test('device code verification with a user code admits its submitting script', async t => {
  const server = createOIDCTestServer(
    { ...config, oidc: { ...config.oidc, deviceFlow: true } },
    log,
    model,
  );
  t.teardown(() => server.close());

  const response = await request.agent(server).get('/o/device').query({ user_code: 'BCDF-GHJK' });

  t.is(response.status, 200);
  assertPageScriptsAdmitted(t, response, 1);
  t.is(formOf(t, response.text).fields.user_code, 'BCDF-GHJK');
});

test('error page of the provider carries the strict policy and no script', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());

  const response = await request.agent(server).get('/o/auth').set('accept', 'text/html').query({
    client_id: 'no-such-client',
    response_type: 'code',
    scope: 'openid',
    redirect_uri: oidcTestClient.redirectUri,
  });

  t.is(response.status, 400);
  assertPageScriptsAdmitted(t, response, 0);
});

test('JSON, redirect and not-found responses under /o carry the strict policy', async t => {
  const server = createOIDCTestServer(config, log, model);
  t.teardown(() => server.close());
  const agent = request.agent(server);

  const jsonResponses = [
    await agent.get('/o/.well-known/openid-configuration'),
    await agent.get('/o/jwks'),
    await agent.post('/o/token').type('form').send({ grant_type: 'authorization_code' }),
    await agent.get('/o/me'),
  ];
  for (const response of jsonResponses) {
    t.regex(response.headers['content-type'] ?? '', /^application\/([\w.-]+\+)?json/);
    assertPolicy(t, response, []);
  }

  let response = await authorize(agent, {});
  t.is(response.status, 303);
  assertPolicy(t, response, []);

  response = await agent.get('/o/no-such-route');
  t.is(response.status, 404);
  assertPolicy(t, response, []);
});

test('responses outside /o carry no policy of the provider', async t => {
  const agent = request.agent(app);
  const paths = [
    '/api/check-login',
    '/api/shells',
    '/oauth/no-such-uid/details',
    '/oauth/end-session',
    '/oauth/end-session/success',
    '/no-such-route',
  ];

  for (const path of paths) {
    const response = await agent.get(path);
    t.false('content-security-policy' in response.headers, path);
  }
});
