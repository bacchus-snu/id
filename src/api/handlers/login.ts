import type { RouterMiddleware } from '@koa/router';

import z from 'zod';
import type Config from '../../config.js';
import {
  AuthenticationError,
  AuthorizationError,
  ControllableError,
  NoSuchEntryError,
  NotActivatedError,
} from '../../model/errors.js';
import Model from '../../model/model.js';
import { SignatureError, verifyPubkeyReq } from '../pubkey.js';

const loginBodySchema = z.object({
  username: z.string(),
  password: z.string(),
});

const legacyLoginBodySchema = z.object({
  member_account: z.string(),
  member_password: z.string(),
});

export type PasswordLoginResult =
  | { userIdx: number }
  | { status: number; body?: Record<string, string> };

/**
 * Check a username and password login, without signing anyone in. A login that may not finish
 * yields the response to answer instead: an unknown user or a wrong password, a deactivated
 * account, or an account without email, which gets an attach token for the email step.
 */
export async function checkPasswordLogin(
  model: Model,
  body: unknown,
): Promise<PasswordLoginResult> {
  const bodyResult = loginBodySchema.safeParse(body);
  if (!bodyResult.success) {
    return { status: 400 };
  }

  const { username, password } = bodyResult.data;
  try {
    return await model.pgDo(async (tr): Promise<PasswordLoginResult> => {
      const userIdx = await model.users.authenticate(tr, username, password);
      const emails = await model.emailAddresses.getEmailsByOwnerIdx(tr, userIdx);
      if (emails.length > 0) {
        return { userIdx };
      }
      const attachToken = await model.emailAttachRequests.create(tr, userIdx);
      return { status: 403, body: { error: 'email_required', attachToken } };
    });
  } catch (e) {
    if (e instanceof NotActivatedError) {
      return { status: 403, body: { error: 'account_deactivated' } };
    }
    if (e instanceof NoSuchEntryError || e instanceof AuthenticationError) {
      return { status: 401, body: { error: 'invalid_credentials' } };
    }
    throw e;
  }
}

export function login(model: Model): RouterMiddleware {
  return async ctx => {
    const result = await checkPasswordLogin(model, ctx.request.body);
    if ('status' in result) {
      ctx.status = result.status;
      if (result.body !== undefined) {
        ctx.body = result.body;
      }
      return;
    }

    await ctx.state.setSession(result.userIdx);
    ctx.status = 200;
  };
}

export function loginPAM(model: Model): RouterMiddleware {
  return async ctx => {
    const bodyResult = loginBodySchema.safeParse(ctx.request.body);
    if (!bodyResult.success) {
      ctx.status = 400;
      return;
    }

    const { username, password } = bodyResult.data;
    try {
      await model.pgDo(async tr => {
        try {
          let host;
          if (ctx.headers['x-bacchus-id-pubkey']) {
            const verifyResult = verifyPubkeyReq(ctx);

            // signature verified, find host info
            host = await model.hosts.getHostByPubkey(tr, verifyResult.publicKey);
          } else {
            // Remember to configure app.proxy and X-Forwarded-For when deploying
            host = await model.hosts.getHostByInet(tr, ctx.ip);
          }

          const userIdx = await model.users.authenticate(tr, username, password);
          await model.hosts.authorizeUserByHost(tr, userIdx, host);
        } catch (e) {
          if (e instanceof ControllableError) {
            ctx.status = 401;
          } else if (e instanceof SignatureError) {
            ctx.status = 401;
          } else {
            ctx.status = 500;
          }

          throw e;
        }
      });
    } catch (e) {
      return;
    }

    ctx.status = 200;
    return;
  };
}

export function loginLegacy(model: Model, config: Config): RouterMiddleware {
  return async ctx => {
    const bodyResult = legacyLoginBodySchema.safeParse(ctx.request.body);
    if (!bodyResult.success) {
      ctx.status = 400;
      return;
    }

    const { member_account: username, member_password: password } = bodyResult.data;
    let userIdx: number;
    try {
      await model.pgDo(async tr => {
        try {
          userIdx = await model.users.authenticate(tr, username, password);
          const permittedGroups = config.permissions.snucse;
          const userReachableGroups = await model.users.getUserReachableGroups(tr, userIdx);
          const havePermission = permittedGroups.some(group => userReachableGroups.has(group));
          if (!havePermission) {
            throw new AuthorizationError();
          }
        } catch (e) {
          // 200 means failure
          ctx.status = 200;
          throw e;
        }
      });
    } catch (e) {
      return;
    }

    ctx.status = 302;
    return;
  };
}

export function logout(): RouterMiddleware {
  return async (ctx, next) => {
    await ctx.state.destroySession();
    ctx.status = 204;
    await next();
  };
}

export function checkLogin(model: Model): RouterMiddleware {
  return async (ctx, next) => {
    if (typeof ctx.state.userIdx === 'number') {
      const userIdx = ctx.state.userIdx;
      let user;
      try {
        user = await model.pgDo(async tr => model.users.getByUserIdx(tr, userIdx));
      } catch (e) {
        if (e instanceof NoSuchEntryError) {
          ctx.status = 401;
        } else {
          console.error(e);
          ctx.status = 500;
        }
        return next();
      }

      const data = {
        username: user.username,
        name: user.name,
      };
      ctx.body = data;
      ctx.status = 200;
    } else {
      ctx.status = 401;
    }
    await next();
  };
}
