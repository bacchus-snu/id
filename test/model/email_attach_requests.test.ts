import test from 'ava';
import type { ExecutionContext } from 'ava';

import * as crypto from 'crypto';

import {
  EmailInUseError,
  InvalidAttachRequestError,
  ResendLimitExeededError,
} from '../../src/model/errors.js';
import { model } from '../_setup.js';
import { createEmailAddress, createUser } from '../_test_utils.js';

async function newRequest(): Promise<{ userIdx: number; token: string }> {
  return await model.pgDo(async tr => {
    const userIdx = await createUser(tr, model);
    const token = await model.emailAttachRequests.create(tr, userIdx);
    return { userIdx, token };
  }, ['users']);
}

async function newRequestWithCode(): Promise<
  { userIdx: number; token: string; emailIdx: number; code: string }
> {
  const { userIdx, token } = await newRequest();
  return await model.pgDo(async tr => {
    const emailIdx = await createEmailAddress(tr, model);
    const code = await model.emailAttachRequests.setCode(tr, token, emailIdx);
    return { userIdx, token, emailIdx, code };
  });
}

// Each call is its own committed transaction, as one request is.
async function confirm(token: string, code: string): Promise<number | null> {
  return await model.pgDo(tr => model.emailAttachRequests.confirm(tr, token, code));
}

function wrongCodeFor(code: string): string {
  return code === '000000' ? '000001' : '000000';
}

async function requestRows(userIdx: number) {
  return await model.pgDo(async tr => {
    const result = await tr.query<
      { attempts: number; send_count: number; token_digest: string; created_at: Date }
    >(
      'SELECT attempts, send_count, token_digest, created_at FROM email_attach_requests'
        + ' WHERE user_idx = $1',
      [userIdx],
    );
    return result.rows;
  });
}

async function sendFiveCodes(token: string): Promise<string> {
  return await model.pgDo(async tr => {
    const emailIdx = await createEmailAddress(tr, model);
    let code = '';
    for (let i = 0; i < 5; i++) {
      code = await model.emailAttachRequests.setCode(tr, token, emailIdx);
    }
    return code;
  });
}

async function assertSendLimitReached(t: ExecutionContext, token: string) {
  await model.pgDo(async tr => {
    const emailIdx = await createEmailAddress(tr, model);
    await t.throwsAsync(model.emailAttachRequests.setCode(tr, token, emailIdx), {
      instanceOf: ResendLimitExeededError,
    });
  });
}

// A retired request keeps its send count and no longer works.
async function assertRetired(
  t: ExecutionContext,
  userIdx: number,
  token: string,
  sendCount: number,
) {
  const rows = await requestRows(userIdx);
  t.is(rows.length, 1);
  t.is(rows[0].send_count, sendCount);
  t.is(await confirm(token, '000000'), null);
  await model.pgDo(async tr => {
    const emailIdx = await createEmailAddress(tr, model);
    await t.throwsAsync(model.emailAttachRequests.setCode(tr, token, emailIdx), {
      instanceOf: InvalidAttachRequestError,
    });
  });
}

test('create returns a token that setCode accepts', async t => {
  const { userIdx, token } = await newRequest();
  t.regex(token, /^[0-9a-f]{64}$/);

  const rows = await requestRows(userIdx);
  t.is(rows.length, 1);
  t.is(rows[0].token_digest, crypto.createHash('sha256').update(token).digest('hex'));

  await model.pgDo(async tr => {
    const emailIdx = await createEmailAddress(tr, model);
    const code = await model.emailAttachRequests.setCode(tr, token, emailIdx);
    t.regex(code, /^\d{6}$/);
  });
});

test('create replaces the earlier request of the same user', async t => {
  const { userIdx, token } = await newRequest();
  const newToken = await model.pgDo(tr => model.emailAttachRequests.create(tr, userIdx));

  t.not(newToken, token);
  t.is((await requestRows(userIdx)).length, 1);
  await model.pgDo(async tr => {
    const emailIdx = await createEmailAddress(tr, model);
    await t.throwsAsync(model.emailAttachRequests.setCode(tr, token, emailIdx), {
      instanceOf: InvalidAttachRequestError,
    });
    await t.notThrowsAsync(model.emailAttachRequests.setCode(tr, newToken, emailIdx));
  });
});

test('a new request within a day keeps the send count', async t => {
  const { userIdx, token } = await newRequestWithCode();
  const [first] = await requestRows(userIdx);
  t.is(first.send_count, 1);

  const newToken = await model.pgDo(tr => model.emailAttachRequests.create(tr, userIdx));
  const rows = await requestRows(userIdx);
  t.is(rows.length, 1);
  t.is(rows[0].send_count, 1);
  t.is(rows[0].attempts, 0);
  t.is(rows[0].created_at.getTime(), first.created_at.getTime());

  await model.pgDo(async tr => {
    const emailIdx = await createEmailAddress(tr, model);
    await t.throwsAsync(model.emailAttachRequests.setCode(tr, token, emailIdx), {
      instanceOf: InvalidAttachRequestError,
    });
    for (let i = 0; i < 4; i++) {
      await model.emailAttachRequests.setCode(tr, newToken, emailIdx);
    }
    await t.throwsAsync(model.emailAttachRequests.setCode(tr, newToken, emailIdx), {
      instanceOf: ResendLimitExeededError,
    });
  });
});

test('a new request after a day starts the send count over', async t => {
  const { userIdx } = await newRequestWithCode();
  const [first] = await requestRows(userIdx);
  await model.pgDo(async tr => {
    await tr.query(
      `UPDATE email_attach_requests SET created_at = now() - interval '25 hours' WHERE user_idx = $1`,
      [userIdx],
    );
  });

  await model.pgDo(tr => model.emailAttachRequests.create(tr, userIdx));
  const rows = await requestRows(userIdx);
  t.is(rows.length, 1);
  t.is(rows[0].send_count, 0);
  t.true(rows[0].created_at.getTime() >= first.created_at.getTime());
});

test('setCode refuses an unknown token', async t => {
  await model.pgDo(async tr => {
    const emailIdx = await createEmailAddress(tr, model);
    await t.throwsAsync(
      model.emailAttachRequests.setCode(tr, crypto.randomBytes(32).toString('hex'), emailIdx),
      { instanceOf: InvalidAttachRequestError },
    );
  });
});

test('setCode refuses an expired request', async t => {
  const { userIdx, token } = await newRequest();
  await model.pgDo(async tr => {
    await tr.query(
      `UPDATE email_attach_requests SET expires = now() - interval '1 second' WHERE user_idx = $1`,
      [userIdx],
    );
    const emailIdx = await createEmailAddress(tr, model);
    await t.throwsAsync(model.emailAttachRequests.setCode(tr, token, emailIdx), {
      instanceOf: InvalidAttachRequestError,
    });
  });
});

test('setCode refuses after five sends', async t => {
  const { token } = await newRequest();
  await model.pgDo(async tr => {
    const emailIdx = await createEmailAddress(tr, model);
    for (let i = 0; i < 5; i++) {
      await model.emailAttachRequests.setCode(tr, token, emailIdx);
    }
    await t.throwsAsync(model.emailAttachRequests.setCode(tr, token, emailIdx), {
      instanceOf: ResendLimitExeededError,
    });
  });
});

test('setCode replaces the code and restarts the attempt count', async t => {
  const { userIdx, token, emailIdx, code } = await newRequestWithCode();
  t.is(await confirm(token, wrongCodeFor(code)), null);
  t.is((await requestRows(userIdx))[0].attempts, 1);

  const newCode = await model.pgDo(tr => model.emailAttachRequests.setCode(tr, token, emailIdx));
  const rows = await requestRows(userIdx);
  t.is(rows[0].attempts, 0);
  t.is(rows[0].send_count, 2);

  if (newCode !== code) {
    t.is(await confirm(token, code), null);
  }
  t.is(await confirm(token, newCode), userIdx);
});

test('confirm with the right code attaches the email and returns the user', async t => {
  const { userIdx, token, emailIdx, code } = await newRequestWithCode();

  t.is(await confirm(token, code), userIdx);

  await model.pgDo(async tr => {
    t.true(await model.emailAddresses.isValidatedEmail(tr, emailIdx));
    t.is((await model.emailAddresses.getEmailsByOwnerIdx(tr, userIdx)).length, 1);
    t.is(await model.emailAttachRequests.confirm(tr, token, code), null);
    await t.throwsAsync(model.emailAttachRequests.setCode(tr, token, emailIdx), {
      instanceOf: InvalidAttachRequestError,
    });
  });
  t.is((await requestRows(userIdx)).length, 0);
});

test('confirm with an unknown token is refused', async t => {
  t.is(await confirm(crypto.randomBytes(32).toString('hex'), '123456'), null);
});

test('confirm with a wrong code five times invalidates the request', async t => {
  const { userIdx, token, code } = await newRequestWithCode();
  const wrong = wrongCodeFor(code);

  for (let i = 1; i <= 4; i++) {
    t.is(await confirm(token, wrong), null);
    t.is((await requestRows(userIdx))[0].attempts, i);
  }
  t.is(await confirm(token, wrong), null);
  await assertRetired(t, userIdx, token, 1);

  t.is(await confirm(token, code), null);
  await model.pgDo(async tr => {
    t.deepEqual(await model.emailAddresses.getEmailsByOwnerIdx(tr, userIdx), []);
  });
});

test('five wrong codes in separate transactions, then the right code is refused', async t => {
  const { userIdx, token, code } = await newRequestWithCode();
  for (let i = 0; i < 5; i++) {
    t.is(
      await model.pgDo(tr => model.emailAttachRequests.confirm(tr, token, wrongCodeFor(code))),
      null,
    );
  }

  t.is(await model.pgDo(tr => model.emailAttachRequests.confirm(tr, token, code)), null);
  await model.pgDo(async tr => {
    t.deepEqual(await model.emailAddresses.getEmailsByOwnerIdx(tr, userIdx), []);
  });
});

test('confirm still accepts the right code after four wrong ones', async t => {
  const { userIdx, token, code } = await newRequestWithCode();
  for (let i = 0; i < 4; i++) {
    t.is(await confirm(token, wrongCodeFor(code)), null);
  }
  t.is(await confirm(token, code), userIdx);
});

test('confirm refuses a malformed code and counts it as an attempt', async t => {
  const { userIdx, token } = await newRequestWithCode();
  t.is(await confirm(token, ''), null);
  t.is(await confirm(token, 'x'.repeat(10000)), null);
  t.is((await requestRows(userIdx))[0].attempts, 2);
});

test('confirm after code expiry fails', async t => {
  const { userIdx, token, code } = await newRequestWithCode();
  await model.pgDo(async tr => {
    await tr.query(
      `UPDATE email_attach_requests SET code_expires = now() - interval '1 second' WHERE user_idx = $1`,
      [userIdx],
    );
  });

  t.is(await confirm(token, code), null);
  await assertRetired(t, userIdx, token, 1);
  await model.pgDo(async tr => {
    t.deepEqual(await model.emailAddresses.getEmailsByOwnerIdx(tr, userIdx), []);
  });
});

test('confirm after request expiry fails', async t => {
  const { userIdx, token, code } = await newRequestWithCode();
  await model.pgDo(async tr => {
    await tr.query(
      `UPDATE email_attach_requests SET expires = now() - interval '1 second' WHERE user_idx = $1`,
      [userIdx],
    );
  });

  t.is(await confirm(token, code), null);
  await assertRetired(t, userIdx, token, 1);
});

test('confirm before any code was sent fails', async t => {
  const { userIdx, token } = await newRequest();
  t.is(await confirm(token, '123456'), null);
  await assertRetired(t, userIdx, token, 0);
});

test('an email already owned by another user cannot be attached', async t => {
  const { token } = await newRequest();
  await model.pgDo(async tr => {
    const owner = await createUser(tr, model);
    const emailIdx = await createEmailAddress(tr, model);
    await model.emailAddresses.validate(tr, owner, emailIdx);

    await t.throwsAsync(model.emailAttachRequests.setCode(tr, token, emailIdx), {
      instanceOf: EmailInUseError,
    });
  }, ['users']);
});

test('confirm does not take over an email that was attached to another user meanwhile', async t => {
  const first = await newRequest();
  const second = await newRequest();
  const emailIdx = await model.pgDo(tr => createEmailAddress(tr, model));
  const [firstCode, secondCode] = await model.pgDo(async tr => [
    await model.emailAttachRequests.setCode(tr, first.token, emailIdx),
    await model.emailAttachRequests.setCode(tr, second.token, emailIdx),
  ]);

  t.is(await confirm(first.token, firstCode), first.userIdx);
  t.is(await confirm(second.token, secondCode), null);

  await model.pgDo(async tr => {
    t.is((await model.emailAddresses.getEmailsByOwnerIdx(tr, first.userIdx)).length, 1);
    t.deepEqual(await model.emailAddresses.getEmailsByOwnerIdx(tr, second.userIdx), []);
  });
  await assertRetired(t, second.userIdx, second.token, 1);
});

test('a refused confirm does not reset the send limit', async t => {
  const { userIdx, token } = await newRequest();
  const code = await sendFiveCodes(token);
  t.is(await confirm(token, wrongCodeFor(code)), null);

  const newToken = await model.pgDo(tr => model.emailAttachRequests.create(tr, userIdx));
  await assertSendLimitReached(t, newToken);
});

test('a request refused for having no code keeps the send limit', async t => {
  const { userIdx, token } = await newRequest();
  await sendFiveCodes(token);
  const newToken = await model.pgDo(tr => model.emailAttachRequests.create(tr, userIdx));
  t.is(await confirm(newToken, '000000'), null);

  const lastToken = await model.pgDo(tr => model.emailAttachRequests.create(tr, userIdx));
  await assertSendLimitReached(t, lastToken);
  t.is((await requestRows(userIdx)).length, 1);
});

test('a request retired by five wrong attempts keeps the send limit', async t => {
  const { userIdx, token } = await newRequest();
  const code = await sendFiveCodes(token);
  for (let i = 0; i < 5; i++) {
    t.is(await confirm(token, wrongCodeFor(code)), null);
  }

  const newToken = await model.pgDo(tr => model.emailAttachRequests.create(tr, userIdx));
  await assertSendLimitReached(t, newToken);
});

test('a request retired by an expired code keeps the send limit', async t => {
  const { userIdx, token } = await newRequest();
  const code = await sendFiveCodes(token);
  await model.pgDo(async tr => {
    await tr.query(
      `UPDATE email_attach_requests SET code_expires = now() - interval '1 second' WHERE user_idx = $1`,
      [userIdx],
    );
  });
  t.is(await confirm(token, code), null);

  const newToken = await model.pgDo(tr => model.emailAttachRequests.create(tr, userIdx));
  await assertSendLimitReached(t, newToken);
});

test('deleting the address of a request keeps the request and its send count', async t => {
  const { userIdx, token } = await newRequest();
  const code = await sendFiveCodes(token);

  await model.pgDo(async tr => {
    await tr.query(
      'DELETE FROM email_addresses WHERE idx = (SELECT email_idx FROM email_attach_requests WHERE user_idx = $1)',
      [userIdx],
    );
    const rows = await tr.query<{ email_idx: number | null; send_count: number }>(
      'SELECT email_idx, send_count FROM email_attach_requests WHERE user_idx = $1',
      [userIdx],
    );
    t.is(rows.rows.length, 1);
    t.is(rows.rows[0].email_idx, null);
    t.is(rows.rows[0].send_count, 5);
  });

  t.is(await confirm(token, code), null);
  const newToken = await model.pgDo(tr => model.emailAttachRequests.create(tr, userIdx));
  await assertSendLimitReached(t, newToken);
});

test('a user has at most one attach request', async t => {
  const { userIdx } = await newRequest();
  await t.throwsAsync(
    model.pgDo(tr =>
      tr.query(
        `INSERT INTO email_attach_requests(token_digest, user_idx, expires)
         VALUES ($1, $2, now() + interval '30 minutes')`,
        [crypto.randomBytes(32).toString('hex'), userIdx],
      )
    ),
    { code: '23505' },
  );
});
