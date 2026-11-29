import Router from '@koa/router';
import type { RouterContext } from '@koa/router';
import type OIDCProvider from 'oidc-provider';
import { errors as oidcErrors } from 'oidc-provider';
import * as z from 'zod';

import { confirmAttachCode } from '../api/handlers/email_attach.js';
import { checkPasswordLogin } from '../api/handlers/login.js';
import Model from '../model/model.js';

const paramsSchema = z.object({
  client_id: z.string(),
});
const detailsSchema = z.object({
  missingOIDCScope: z.optional(z.array(z.string())),
  missingOIDCClaims: z.optional(z.array(z.string())),
  missingResourceScopes: z.optional(z.record(z.string(), z.array(z.string()))),
});
// the provider's record, on the session, of an end-session request awaiting confirmation
const endSessionStateSchema = z.object({
  secret: z.string(),
  clientId: z.optional(z.string()),
});
const endSessionSuccessParamsSchema = z.object({
  client_id: z.optional(z.string()),
});

export default (model: Model, provider: OIDCProvider) => {
  const router = new Router();

  // An action answers 400 unless its interaction waits for the prompt the action resolves.
  async function interactionAt(ctx: RouterContext, prompt: string) {
    const interaction = await provider.interactionDetails(ctx.req, ctx.res);
    if (interaction.prompt.name !== prompt) {
      ctx.status = 400;
      return undefined;
    }
    return interaction;
  }

  async function finishLogin(ctx: RouterContext, userIdx: number) {
    const result = {
      login: { accountId: String(userIdx) },
    };

    const redirectTo = await provider.interactionResult(ctx.req, ctx.res, result, {
      mergeWithLastSubmission: false,
    });

    ctx.status = 200;
    ctx.body = { redirectTo };
  }

  router.use(async (ctx, next) => {
    ctx.set('cache-control', 'no-store');
    try {
      await next();
    } catch (err) {
      if (err instanceof oidcErrors.SessionNotFound) {
        ctx.status = err.status;
        const { message: error, error_description: desc } = err;
        ctx.body = { error, desc };
      } else {
        throw err;
      }
    }
  });

  router.get('/oauth/:uid/details', async ctx => {
    const {
      prompt,
      params: paramsRaw,
    } = await provider.interactionDetails(ctx.req, ctx.res);
    const params = paramsSchema.parse(paramsRaw);
    const client = await provider.Client.find(params.client_id);
    ctx.status = 200;
    ctx.body = {
      prompt,
      params: paramsRaw,
      client: client && {
        name: client.clientName,
        uri: client.clientUri,
        policyUri: client.policyUri,
        tosUri: client.tosUri,
        logoUri: client.logoUri,
        contacts: client.contacts,
      },
    };
  });

  router.get('/oauth/end-session', async ctx => {
    const session = await provider.Session.get(provider.createContext(ctx.req, ctx.res));
    const state = endSessionStateSchema.safeParse(session.state);
    if (!state.success) {
      ctx.status = 404;
      return;
    }
    const { secret, clientId } = state.data;
    const client = clientId === undefined ? undefined : await provider.Client.find(clientId);
    ctx.status = 200;
    ctx.body = {
      xsrf: secret,
      client: client && { name: client.clientName },
    };
  });

  router.get('/oauth/end-session/success', async ctx => {
    const { client_id: clientId } = endSessionSuccessParamsSchema.parse(ctx.query);
    const client = clientId === undefined ? undefined : await provider.Client.find(clientId);
    ctx.status = 200;
    ctx.body = {
      client: client && { name: client.clientName },
    };
  });

  router.post('/oauth/:uid/action/login', async ctx => {
    if (await interactionAt(ctx, 'login') === undefined) {
      return;
    }

    const login = await checkPasswordLogin(model, ctx.request.body);
    if ('status' in login) {
      ctx.status = login.status;
      if (login.body !== undefined) {
        ctx.body = login.body;
      }
      return;
    }

    await finishLogin(ctx, login.userIdx);
  });

  // An attach token is issued only after the password check, so a confirmed code completes the
  // login of the account that passed it.
  router.post('/oauth/:uid/action/email-confirm', async ctx => {
    if (await interactionAt(ctx, 'login') === undefined) {
      return;
    }

    const userIdx = await confirmAttachCode(model, ctx.request.body);
    if (userIdx === null) {
      ctx.status = 401;
      return;
    }

    await finishLogin(ctx, userIdx);
  });

  router.post('/oauth/:uid/action/confirm', async ctx => {
    const interactionDetails = await interactionAt(ctx, 'consent');
    if (interactionDetails === undefined) {
      return;
    }
    const {
      prompt: {
        details: detailsRaw,
      },
      params: paramsRaw,
      session: { accountId } = { accountId: '' },
    } = interactionDetails;
    let { grantId } = interactionDetails;

    const params = paramsSchema.parse(paramsRaw);
    const details = detailsSchema.parse(detailsRaw);

    let grant: InstanceType<typeof provider.Grant>;

    if (grantId) {
      // we'll be modifying existing grant in existing session
      const tempGrant = await provider.Grant.find(grantId);
      if (tempGrant == null) {
        throw new TypeError('');
      }
      grant = tempGrant;
    } else {
      // we're establishing a new grant
      grant = new provider.Grant({
        accountId,
        clientId: params.client_id,
      });
    }

    if (details.missingOIDCScope) {
      grant.addOIDCScope(details.missingOIDCScope.join(' '));
    }
    if (details.missingOIDCClaims) {
      grant.addOIDCClaims(details.missingOIDCClaims);
    }
    if (details.missingResourceScopes) {
      for (const [indicator, scope] of Object.entries(details.missingResourceScopes)) {
        grant.addResourceScope(indicator, scope.join(' '));
      }
    }

    grantId = await grant.save();

    const consent = { grantId: '' };
    if (!interactionDetails.grantId) {
      // we don't have to pass grantId to consent, we're just modifying existing one
      consent.grantId = grantId;
    }

    const result = { consent };
    const redirectTo = await provider.interactionResult(ctx.req, ctx.res, result, {
      mergeWithLastSubmission: true,
    });

    ctx.status = 200;
    ctx.body = { redirectTo };
  });

  router.get('/oauth/:uid/action/abort', async ctx => {
    const result = {
      error: 'access_denied',
      error_description: 'End-User aborted interaction',
    };

    const redirectTo = await provider.interactionResult(ctx.req, ctx.res, result, {
      mergeWithLastSubmission: false,
    });

    ctx.status = 200;
    ctx.body = { redirectTo };
  });

  return router;
};
