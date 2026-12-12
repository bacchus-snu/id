import type { RouterMiddleware } from '@koa/router';
import type { IncomingMessage } from 'node:http';
import type Config from '../../config.js';
import type Model from '../../model/model.js';
import type {
  EnrollmentCertificate,
  EnrollmentCertificateFailure,
} from '../enrollmentCertificate.js';
import {
  certificateGroupIdentifiers,
  EnrollmentCertificateError,
  verifyEnrollmentCertificate as verifyCertificate,
} from '../enrollmentCertificate.js';

const MAX_PDF_BYTES = 5 * 1024 * 1024;
const PDF_MAGIC = Buffer.from('%PDF-');

class UploadTooLargeError extends Error {}
class GroupNotFoundError extends Error {
  public constructor(public readonly identifier: string) {
    super(identifier);
  }
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Array<Buffer> = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_PDF_BYTES) {
      throw new UploadTooLargeError();
    }
    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
}

function normalizeName(name: string): string {
  return name.replace(/\s+/g, '').toLowerCase();
}

const FAILURE_STATUS: Record<EnrollmentCertificateFailure, number> = {
  pdf_unreadable: 400,
  electronic_certificate_required: 422,
  not_enrollment_certificate: 422,
  issue_number_not_found: 422,
  not_found: 404,
  expired: 400,
  upstream_failure: 502,
  original_unavailable: 502,
  original_unreadable: 502,
  unsupported_program: 422,
};

export function verifyEnrollmentCertificate(
  model: Model,
  config: Config,
): RouterMiddleware {
  return async (ctx, next) => {
    const userIdx = ctx.state.userIdx;
    if (typeof userIdx !== 'number') {
      ctx.status = 401;
      return;
    }

    let pdf: Buffer;
    try {
      pdf = await readRequestBody(ctx.req);
    } catch (e) {
      if (e instanceof UploadTooLargeError) {
        ctx.status = 413;
        ctx.body = { reason: 'pdf_too_large' };
        return;
      }
      throw e;
    }

    if (pdf.length === 0 || !pdf.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
      ctx.status = 400;
      ctx.body = { reason: 'pdf_unreadable' };
      return;
    }

    let issuedDate: string;
    let certificate: EnrollmentCertificate;
    try {
      ({ issuedDate, certificate } = await verifyCertificate(pdf, {
        maxAgeDays: config.enrollmentCertificate.maxAgeDays,
      }));
    } catch (e) {
      if (e instanceof EnrollmentCertificateError) {
        ctx.status = FAILURE_STATUS[e.failure];
        ctx.body = { reason: e.failure };
        return;
      }
      throw e;
    }

    let studentNumbers: Array<string> = [];
    let accountName: string = '';
    try {
      await model.pgDo(async tr => {
        studentNumbers = await model.users.getStudentNumbersByUserIdx(tr, userIdx);
        accountName = (await model.users.getByUserIdx(tr, userIdx)).name;
      });
    } catch (e) {
      ctx.status = 500;
      throw e;
    }

    if (!studentNumbers.includes(certificate.studentNumber)) {
      ctx.status = 403;
      ctx.body = { reason: 'student_number_mismatch' };
      return;
    }

    const certificateNames = [certificate.name, certificate.nameEn]
      .filter((name): name is string => typeof name === 'string' && name !== '')
      .map(normalizeName);
    if (!certificateNames.includes(normalizeName(accountName))) {
      ctx.status = 403;
      ctx.body = { reason: 'name_mismatch' };
      return;
    }

    let identifiers: Array<string>;
    try {
      identifiers = certificateGroupIdentifiers(certificate, config.enrollmentCertificate);
    } catch (e) {
      if (e instanceof EnrollmentCertificateError) {
        ctx.status = FAILURE_STATUS[e.failure];
        ctx.body = { reason: e.failure };
        return;
      }
      throw e;
    }
    if (identifiers.length === 0) {
      ctx.status = 422;
      ctx.body = { reason: 'no_cse_major' };
      return;
    }

    const joined: Array<string> = [];
    const alreadyMember: Array<string> = [];
    try {
      await model.pgDo(async tr => {
        for (const identifier of identifiers) {
          const group = await model.groups.getByIdentifier(tr, identifier);
          if (!group) {
            throw new GroupNotFoundError(identifier);
          }
          if (await model.users.hasUserMembership(tr, userIdx, group.idx)) {
            alreadyMember.push(identifier);
            continue;
          }
          await model.users.addUserMembership(tr, userIdx, group.idx);
          joined.push(identifier);
        }
      });
    } catch (e) {
      if (e instanceof GroupNotFoundError) {
        ctx.status = 500;
        ctx.body = { reason: 'group_not_found', identifier: e.identifier };
        return;
      }
      ctx.status = 500;
      throw e;
    }

    ctx.status = 200;
    ctx.body = {
      studentNumber: certificate.studentNumber,
      issuedDate,
      majors: certificate.majors,
      joinedGroups: joined,
      alreadyMemberGroups: alreadyMember,
    };
    await next();
  };
}
