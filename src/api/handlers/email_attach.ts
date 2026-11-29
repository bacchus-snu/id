import type { RouterMiddleware } from '@koa/router';
import z from 'zod';
import {
  EmailInUseError,
  InvalidAttachRequestError,
  ResendLimitExeededError,
} from '../../model/errors.js';
import type Model from '../../model/model.js';
import { MailDeliveryError, type Mailer, sendEmailWithCode } from '../email.js';
import template, { subject } from '../templates/email_attach_code_template.js';

const ATTACH_DOMAIN = 'snu.ac.kr';

const sendBodySchema = z.object({
  attachToken: z.string().nonempty(),
  emailLocal: z.string().trim().max(64).regex(/^[a-zA-Z0-9._-]+$/),
});

const confirmBodySchema = z.object({
  attachToken: z.string().nonempty(),
  code: z.string(),
});

export function sendAttachCode(model: Model, mailer: Mailer): RouterMiddleware {
  return async ctx => {
    const bodyResult = sendBodySchema.safeParse(ctx.request.body);
    if (!bodyResult.success) {
      ctx.status = 400;
      return;
    }

    const { attachToken, emailLocal } = bodyResult.data;
    const address = `${emailLocal}@${ATTACH_DOMAIN}`;
    // The code is mailed inside its transaction, so a mail the server refuses rolls back the code
    // and the send it would use.
    let mailed = false;
    try {
      await model.pgDo(async tr => {
        if (mailed) {
          // a retried transaction must not mail a second, different code
          throw new Error('attach code transaction retried after its mail was sent');
        }
        const emailIdx = await model.emailAddresses.findOrCreate(tr, emailLocal, ATTACH_DOMAIN);
        const code = await model.emailAttachRequests.setCode(tr, attachToken, emailIdx);
        mailed = true;
        await sendEmailWithCode({ address, code, subject, template }, mailer);
      });
    } catch (e) {
      if (e instanceof InvalidAttachRequestError) {
        ctx.status = 401;
        return;
      }
      if (e instanceof EmailInUseError) {
        ctx.status = 409;
        return;
      }
      if (e instanceof ResendLimitExeededError) {
        ctx.status = 429;
        return;
      }
      if (e instanceof MailDeliveryError) {
        ctx.status = 502;
        ctx.body = { error: 'mail_failed' };
        return;
      }
      throw e;
    }

    ctx.status = 200;
    ctx.body = {};
  };
}

/**
 * Attach the address of an attach request whose code is right.
 *
 * Nothing may throw in the transaction after a refusal, or the attempt it records rolls back.
 * @return the user to sign in, or null if refused
 */
export async function confirmAttachCode(model: Model, body: unknown): Promise<number | null> {
  const bodyResult = confirmBodySchema.safeParse(body);
  if (!bodyResult.success) {
    return null;
  }

  const { attachToken, code } = bodyResult.data;
  return model.pgDo(async tr => {
    const userIdx = await model.emailAttachRequests.confirm(tr, attachToken, code);
    if (userIdx === null || !await model.users.isActivated(tr, userIdx)) {
      return null;
    }
    return userIdx;
  });
}

export function confirmLoginEmail(model: Model): RouterMiddleware {
  return async ctx => {
    const userIdx = await confirmAttachCode(model, ctx.request.body);
    if (userIdx === null) {
      ctx.status = 401;
      return;
    }

    await ctx.state.setSession(userIdx);
    ctx.status = 200;
    ctx.body = {};
  };
}
