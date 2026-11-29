import * as crypto from 'crypto';
import type EmailAddresses from './email_addresses.js';
import {
  EmailInUseError,
  InvalidAttachRequestError,
  NoSuchEntryError,
  ResendLimitExeededError,
} from './errors.js';
import Transaction from './transaction.js';

const REQUEST_LIFETIME_MINUTES = 30;
const CODE_LIFETIME_MINUTES = 10;
const MAX_SENDS = 5;
const MAX_ATTEMPTS = 5;
const SEND_WINDOW_HOURS = 24;

interface AttachRequestRow {
  idx: number;
  user_idx: number;
  email_idx: number | null;
  code_digest: string | null;
  attempts: number;
  send_count: number;
  request_expired: boolean;
  code_expired: boolean;
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export default class EmailAttachRequests {
  constructor(private readonly emailAddresses: EmailAddresses) {
  }

  /**
   * Start an attach request for a user, replacing the user's earlier one. The send count and the
   * start of the send window carry over from an earlier request created within the window, so the
   * send limit holds per user.
   * @return the attach token; only its digest is stored
   */
  public async create(tr: Transaction, userIdx: number): Promise<string> {
    await tr.query('SELECT idx FROM users WHERE idx = $1 FOR NO KEY UPDATE', [userIdx]);
    const carried = await tr.query<{ send_count: number; created_at: Date | null }>(
      'WITH removed AS (DELETE FROM email_attach_requests WHERE user_idx = $1'
        + ' RETURNING send_count, created_at)'
        + ' SELECT COALESCE(MAX(send_count), 0) AS send_count, MIN(created_at) AS created_at'
        + ' FROM removed WHERE created_at > now() - make_interval(hours => $2)',
      [userIdx, SEND_WINDOW_HOURS],
    );
    const token = crypto.randomBytes(32).toString('hex');
    await tr.query(
      'INSERT INTO email_attach_requests(token_digest, user_idx, send_count, expires, created_at)'
        + ' VALUES ($1, $2, $3, now() + make_interval(mins => $4), COALESCE($5::timestamptz, now()))',
      [
        sha256(token),
        userIdx,
        carried.rows[0].send_count,
        REQUEST_LIFETIME_MINUTES,
        carried.rows[0].created_at,
      ],
    );
    return token;
  }

  /**
   * Issue a confirmation code for an address, replacing any earlier code of the request.
   * Refusals throw before anything is written.
   *
   * Locks the request row, then the address row, the order confirm takes them in; the caller must
   * not already hold a lock on the address row.
   * @return the plaintext code; only its digest is stored
   */
  public async setCode(tr: Transaction, attachToken: string, emailIdx: number): Promise<string> {
    const request = await this.lockRequest(tr, attachToken);
    if (request === undefined || request.request_expired) {
      throw new InvalidAttachRequestError();
    }
    if (request.send_count >= MAX_SENDS) {
      throw new ResendLimitExeededError();
    }
    if (await this.lockOwner(tr, emailIdx) !== null) {
      throw new EmailInUseError();
    }

    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
    await tr.query(
      'UPDATE email_attach_requests SET email_idx = $1, code_digest = $2,'
        + ' code_expires = now() + make_interval(mins => $3), attempts = 0, send_count = send_count + 1'
        + ' WHERE idx = $4',
      [emailIdx, sha256(code), CODE_LIFETIME_MINUTES, request.idx],
    );
    return code;
  }

  /**
   * Attach the requested address to the user if the code is right, and end the request.
   *
   * A refusal returns null instead of throwing, so the recorded attempt commits with it, and
   * retires the request instead of deleting it, so its send count survives; only success deletes.
   * @return the index of the user the address was attached to, or null if refused
   */
  public async confirm(tr: Transaction, attachToken: string, code: string): Promise<number | null> {
    const request = await this.lockRequest(tr, attachToken);
    if (request === undefined) {
      return null;
    }
    if (
      request.request_expired || request.code_expired || request.email_idx === null
      || request.code_digest === null
    ) {
      await this.retire(tr, request.idx);
      return null;
    }

    if (!sameDigest(sha256(code), request.code_digest)) {
      const attempts = request.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        await this.retire(tr, request.idx);
      } else {
        await tr.query('UPDATE email_attach_requests SET attempts = $1 WHERE idx = $2', [
          attempts,
          request.idx,
        ]);
      }
      return null;
    }

    if (await this.lockOwner(tr, request.email_idx) !== null) {
      await this.retire(tr, request.idx);
      return null;
    }
    await this.emailAddresses.validate(tr, request.user_idx, request.email_idx);
    await this.remove(tr, request.idx);
    return request.user_idx;
  }

  private async lockRequest(
    tr: Transaction,
    attachToken: string,
  ): Promise<AttachRequestRow | undefined> {
    const result = await tr.query<AttachRequestRow>(
      'SELECT idx, user_idx, email_idx, code_digest, attempts, send_count,'
        + ' expires <= now() AS request_expired,'
        + ' COALESCE(code_expires <= now(), false) AS code_expired'
        + ' FROM email_attach_requests WHERE token_digest = $1 FOR UPDATE',
      [sha256(attachToken)],
    );
    return result.rows[0];
  }

  private async lockOwner(tr: Transaction, emailIdx: number): Promise<number | null> {
    const result = await tr.query<{ owner_idx: number | null }>(
      'SELECT owner_idx FROM email_addresses WHERE idx = $1 FOR UPDATE',
      [emailIdx],
    );
    if (result.rows.length === 0) {
      throw new NoSuchEntryError();
    }
    return result.rows[0].owner_idx;
  }

  private async retire(tr: Transaction, idx: number): Promise<void> {
    await tr.query(
      'UPDATE email_attach_requests SET email_idx = NULL, code_digest = NULL, code_expires = NULL,'
        + ' expires = LEAST(expires, now()) WHERE idx = $1',
      [idx],
    );
  }

  private async remove(tr: Transaction, idx: number): Promise<void> {
    await tr.query('DELETE FROM email_attach_requests WHERE idx = $1', [idx]);
  }
}
