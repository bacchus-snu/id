import test from 'ava';
import * as crypto from 'crypto';
import * as request from 'supertest';
import createAPIServer from '../../src/api/server.js';
import type Config from '../../src/config.js';
import { config, log, model } from '../_setup.js';

test('authorization request starts an interaction readable by /oauth/:uid/details', async t => {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const redirectUri = 'http://localhost:9999/cb';
  const oidcConfig: Config['oidc'] = {
    ...config.oidc,
    jwks: {
      keys: [{ ...privateKey.export({ format: 'jwk' }), kid: 'test', alg: 'ES256', use: 'sig' }],
    },
    clients: [{
      client_id: 'test',
      client_secret: 'secret',
      redirect_uris: [redirectUri],
      response_types: ['code'],
      grant_types: ['authorization_code'],
      id_token_signed_response_alg: 'ES256',
    }],
  };
  const server = createAPIServer({ ...config, oidc: oidcConfig }, log, model).listen();
  t.teardown(() => server.close());

  const agent = request.agent(server);

  let response = await agent.get('/o/auth').query({
    client_id: 'test',
    response_type: 'code',
    scope: 'openid',
    redirect_uri: redirectUri,
    state: 'x',
  });
  t.is(response.status, 303);
  const uid = response.headers.location.split('/').pop();

  response = await agent.get(`/oauth/${uid}/details`);
  t.is(response.status, 200);
  t.is(response.body.prompt.name, 'login');
});

test('oauth authorize with an unknown client_id answers the OIDC error page, not 500', async t => {
  // redisURL selects the custom adapter; Client lookups never reach Redis, so the client stays lazy.
  const server = createAPIServer(
    { ...config, oidc: { ...config.oidc, redisURL: 'redis://127.0.0.1:1?lazyConnect=true' } },
    log,
    model,
  ).listen();
  t.teardown(() => server.close());

  const response = await request.agent(server).get('/o/auth').query({
    client_id: 'no-such-client',
    response_type: 'code',
    scope: 'openid',
    redirect_uri: 'https://example.invalid/cb',
  });
  t.is(response.status, 400);
  t.regex(response.text, /invalid_client/);
});
