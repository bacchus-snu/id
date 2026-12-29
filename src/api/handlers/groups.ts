import type { RouterMiddleware } from '@koa/router';
import z from 'zod';
import { BadParameterError, ControllableError } from '../../model/errors.js';
import Model from '../../model/model.js';
import type Transaction from '../../model/transaction.js';
import type { User } from '../../model/users.js';

export function listGroups(model: Model): RouterMiddleware {
  return async (ctx, next) => {
    if (typeof ctx.state.userIdx === 'number') {
      let groups = null;

      try {
        await model.pgDo(async tr => {
          groups = await model.groups.getUserGroupList(tr, ctx.state.userIdx);
        });
      } catch (e) {
        ctx.status = 500;
        throw e;
      }

      ctx.body = groups;
      ctx.status = 200;
    } else {
      ctx.status = 401;
      return;
    }
    await next();
  };
}

export function listMembers(model: Model): RouterMiddleware {
  return async (ctx, next) => {
    if (typeof ctx.state.userIdx === 'number') {
      const gid = Number(ctx.params.gid);
      const start = Number(ctx.params.start);
      const count = Number(ctx.params.count);
      let pagination: { start: number; count: number } | undefined = undefined;
      if (!Number.isNaN(start) || !Number.isNaN(count)) {
        pagination = {
          start: Number.isNaN(start) ? 0 : start,
          count: Number.isNaN(count) ? 10 : count,
        };
      }

      let owner = false;
      let users: Array<User> = [];
      let studentNumberMap: Map<number, Array<string>>;
      try {
        await model.pgDo(async tr => {
          owner = await model.groups.checkOwner(tr, gid, ctx.state.userIdx);

          if (owner) {
            users = await model.users.getAllMembershipUsers(tr, gid, pagination);
            const indices = users.map(u => u.idx);
            studentNumberMap = await model.users.getStudentNumbersByUserIdxBulk(tr, indices);
          }
        });
      } catch (e) {
        if (e instanceof BadParameterError) {
          ctx.status = 400;
        } else {
          ctx.status = 500;
        }
        return;
      }

      if (!owner) {
        ctx.status = 403;
        return;
      }

      ctx.status = 200;
      ctx.body = users.map(u => ({
        uid: u.idx,
        username: u.username,
        name: u.name,
        studentNumbers: studentNumberMap?.get(u.idx) ?? [],
      }));
    } else {
      ctx.status = 401;
      return;
    }
    await next();
  };
}

export function listPending(model: Model): RouterMiddleware {
  return async (ctx, next) => {
    if (typeof ctx.state.userIdx === 'number') {
      const gid = Number(ctx.params.gid);

      let owner = false;
      let users: Array<User> = [];
      let studentNumberMap: Map<number, Array<string>>;
      try {
        await model.pgDo(async tr => {
          owner = await model.groups.checkOwner(tr, gid, ctx.state.userIdx);

          if (owner) {
            users = await model.users.getAllPendingMembershipUsers(tr, gid);
            const indices = users.map(u => u.idx);
            studentNumberMap = await model.users.getStudentNumbersByUserIdxBulk(tr, indices);
          }
        });
      } catch (e) {
        ctx.status = 500;
        return;
      }

      if (!owner) {
        ctx.status = 403;
        return;
      }

      ctx.status = 200;
      ctx.body = users.map(u => ({
        uid: u.idx,
        username: u.username,
        name: u.name,
        studentNumbers: studentNumberMap?.get(u.idx) ?? [],
      }));
    } else {
      ctx.status = 401;
      return;
    }
    await next();
  };
}

export function applyGroup(model: Model): RouterMiddleware {
  return async (ctx, next) => {
    if (typeof ctx.state.userIdx === 'number') {
      const userIdx = ctx.state.userIdx;
      const gid = Number(ctx.params.gid);

      try {
        await model.pgDo(async tr => {
          const group = await model.groups.getByIdx(tr, gid);

          if (group.ownerGroupIdxs.length === 0) {
            throw new BadParameterError();
          }

          await model.users.addPendingUserMembership(tr, userIdx, group.idx);
          ctx.status = 200;
        });
      } catch (e) {
        if (e instanceof ControllableError) {
          ctx.status = 400;
          return;
        }
        ctx.status = 500;
        throw e;
      }
    } else {
      ctx.status = 401;
      return;
    }
    await next();
  };
}

/**
 * An owner's action on every listed entry of a group, or on none of them.
 * @param act returns the number of entries it changed.
 */
function ownerAction<T>(
  model: Model,
  entrySchema: z.ZodType<T>,
  act: (tr: Transaction, groupIdx: number, entries: Array<T>) => Promise<number>,
): RouterMiddleware {
  const bodySchema = entrySchema.array().nonempty();

  return async (ctx, next) => {
    if (typeof ctx.state.userIdx === 'number') {
      const gid = Number(ctx.params.gid);

      const bodyResult = bodySchema.safeParse(ctx.request.body);
      if (!bodyResult.success) {
        ctx.status = 400;
        return;
      }
      const entries = [...new Set(bodyResult.data)];

      try {
        await model.pgDo(async tr => {
          const group = await model.groups.getByIdx(tr, gid);

          const owner = await model.groups.checkOwner(tr, group.idx, ctx.state.userIdx);
          if (!owner) {
            ctx.status = 403;
            return;
          }

          if (await act(tr, group.idx, entries) !== entries.length) {
            throw new BadParameterError();
          }

          ctx.status = 200;
        });
      } catch (e) {
        if (e instanceof ControllableError) {
          ctx.status = 400;
          return;
        }
        ctx.status = 500;
        throw e;
      }
    } else {
      ctx.status = 401;
      return;
    }
    await next();
  };
}

export function acceptGroup(model: Model): RouterMiddleware {
  return ownerAction(
    model,
    z.number(),
    (tr, groupIdx, users) => model.users.acceptUserMemberships(tr, groupIdx, users),
  );
}

export function rejectGroup(model: Model): RouterMiddleware {
  return ownerAction(
    model,
    z.number(),
    (tr, groupIdx, users) => model.users.rejectUserMemberships(tr, groupIdx, users),
  );
}

export function removeFromGroup(model: Model): RouterMiddleware {
  return ownerAction(
    model,
    z.number(),
    (tr, groupIdx, users) => model.users.removeUserMemberships(tr, groupIdx, users),
  );
}

export function addToGroup(model: Model): RouterMiddleware {
  return ownerAction(
    model,
    z.string(),
    (tr, groupIdx, usernames) => model.users.joinGroupByUsernames(tr, groupIdx, usernames),
  );
}

export function leaveGroup(model: Model): RouterMiddleware {
  return async (ctx, next) => {
    if (typeof ctx.state.userIdx === 'number') {
      const users = [ctx.state.userIdx];
      const gid = Number(ctx.params.gid);

      try {
        await model.pgDo(async tr => {
          const group = await model.groups.getByIdx(tr, gid);

          // An accepted request becomes a membership: requests first, so that neither is missed.
          const rejected = await model.users.rejectUserMemberships(tr, group.idx, users);
          const removed = await model.users.removeUserMemberships(tr, group.idx, users);
          if (rejected + removed === 0) {
            throw new BadParameterError();
          }

          ctx.status = 200;
        });
      } catch (e) {
        if (e instanceof ControllableError) {
          ctx.status = 400;
          return;
        }
        ctx.status = 500;
        throw e;
      }
    } else {
      ctx.status = 401;
      return;
    }
    await next();
  };
}
