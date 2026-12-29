import type { ExecutionContext } from 'ava';
import type Logger from 'bunyan';
import * as crypto from 'crypto';
import { Server } from 'node:http';
import * as request from 'supertest';
import { v4 as uuid } from 'uuid';
import type { Mailer, MailMessage } from '../src/api/email.js';
import createAPIServer from '../src/api/server.js';
import type Config from '../src/config.js';
import Model from '../src/model/model.js';
import Transaction from '../src/model/transaction.js';

export async function createEmailAddress(tr: Transaction, model: Model): Promise<number> {
  return await model.emailAddresses.create(tr, uuid(), uuid());
}

export async function createUser(tr: Transaction, model: Model): Promise<number> {
  const userIdx = await model.users.create(tr, uuid(), uuid(), uuid(), '/bin/bash', 'en');
  return userIdx;
}

export async function addVerifiedEmail(
  tr: Transaction,
  model: Model,
  userIdx: number,
): Promise<void> {
  await model.emailAddresses.validate(tr, userIdx, await createEmailAddress(tr, model));
}

export interface LoginUser {
  userIdx: number;
  username: string;
  password: string;
}

export async function createLoginUser(
  model: Model,
  opt: { email: boolean; activated?: boolean },
): Promise<LoginUser> {
  const username = uuid();
  const password = uuid();
  const userIdx = await model.pgDo(async tr => {
    const idx = await model.users.create(tr, username, password, uuid(), '/bin/bash', 'en');
    if (opt.email) {
      await addVerifiedEmail(tr, model, idx);
    }
    if (opt.activated === false) {
      await model.users.deactivate(tr, idx);
    }
    return idx;
  }, ['users']);
  return { userIdx, username, password };
}

export const sentMails: Array<MailMessage> = [];

/**
 * Keeps every message instead of sending it.
 */
export const recordingMailer: Mailer = async message => {
  sentMails.push(message);
};

export function lastMailTo(address: string): MailMessage | undefined {
  return sentMails.filter(({ to }) => to === address).pop();
}

export const oidcTestClient = {
  clientId: 'test',
  name: 'Test client',
  redirectUri: 'http://localhost:9999/cb',
  postLogoutRedirectUri: 'http://localhost:9999/signed-out',
};

/**
 * An API server whose OIDC provider keeps its state in memory and knows one static client.
 */
export function createOIDCTestServer(
  config: Config,
  log: Logger,
  model: Model,
  mailer: Mailer = recordingMailer,
): Server {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const oidc: Config['oidc'] = {
    ...config.oidc,
    jwks: {
      keys: [{ ...privateKey.export({ format: 'jwk' }), kid: 'test', alg: 'ES256', use: 'sig' }],
    },
    clients: [{
      client_id: oidcTestClient.clientId,
      client_secret: 'secret',
      client_name: oidcTestClient.name,
      redirect_uris: [oidcTestClient.redirectUri],
      post_logout_redirect_uris: [oidcTestClient.postLogoutRedirectUri],
      response_types: ['code'],
      grant_types: ['authorization_code'],
      id_token_signed_response_alg: 'ES256',
    }],
  };
  return createAPIServer({ ...config, oidc }, log, model, mailer).listen();
}

/**
 * Send an authorization request for the test client and return the uid of the interaction it
 * starts.
 */
export async function startAuthorization(
  t: ExecutionContext,
  agent: ReturnType<typeof request.agent>,
): Promise<string> {
  const response = await agent.get('/o/auth').query({
    client_id: oidcTestClient.clientId,
    response_type: 'code',
    scope: 'openid email',
    redirect_uri: oidcTestClient.redirectUri,
    state: 'x',
  });
  t.is(response.status, 303);
  const match = /^\/oauth\/([^/]+)$/.exec(response.headers.location ?? '');
  if (match === null) {
    t.fail(`authorization did not start an interaction: ${response.headers.location}`);
    throw new Error('no interaction');
  }
  return match[1];
}

export async function createGroup(tr: Transaction, model: Model): Promise<number> {
  const name = {
    ko: uuid(),
    en: uuid(),
  };

  const description = {
    ko: uuid(),
    en: uuid(),
  };

  const identifier = uuid();

  return await model.groups.create(tr, name, description, identifier);
}

export async function createGroupRelation(
  tr: Transaction,
  model: Model,
  supergroupIdx: number,
  subgroupIdx: number,
) {
  return await model.groups.addGroupRelation(tr, supergroupIdx, subgroupIdx);
}

export async function createPermission(tr: Transaction, model: Model): Promise<number> {
  const name = {
    ko: uuid(),
    en: uuid(),
  };

  const description = {
    ko: uuid(),
    en: uuid(),
  };
  return await model.permissions.create(tr, name, description);
}

export function delay(timeInMilliseconds: number) {
  return new Promise(resolve => {
    setTimeout(resolve, timeInMilliseconds);
  });
}

/**
 * Wait until another transaction waits for a row or an advisory lock that the given one holds.
 * The other one needs a pool connection of its own while this one is held: call it from a serial
 * test only, as concurrent tests may have taken the rest of the pool.
 */
export async function untilBlocking(tr: Transaction): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const { rows } = await tr.query<{ blocking: boolean }>(
      `SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE NOT granted AND locktype <> 'relation' AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
      ) AS blocking`,
    );
    if (rows[0].blocking) {
      return;
    }
    await delay(50);
  }
  throw new Error('no transaction waits for this one');
}

export function createAgentForwardedFor(
  app: Server,
  forwardedFor: string,
): ReturnType<typeof request.agent> {
  return request.agent(app)
    .set('x-forwarded-for', forwardedFor)
    .set('forwarded', `for=${forwardedFor}`);
}
