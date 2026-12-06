import moment from 'moment';
import { getDocument } from 'unpdf/pdfjs';
import type { EnrollmentCertificateConfig } from '../config.js';

import { readOriginal } from './ozd.js';

const VERIFY_URL =
  'https://shine.snu.ac.kr/cer/icis/cdpr/findCertDispPrn.action?cscLocale=ko_KR&strPgmCd=';
const ORIGINAL_BASE_URL = 'https://report.snu.ac.kr/ozReport/ozd_shine/';
const REQUEST_TIMEOUT_MS = 15_000;

const ISSUE_NUMBER_PATTERN =
  /(?:원본\s*대조\s*번호|AUTHENTICATION\s+NO)\s*:?\s*([0-9A-F]{4})\s*-\s*([0-9A-F]{4})\s*-\s*([0-9A-F]{4})\s*-\s*([0-9A-F]{4})/i;
const BARE_ISSUE_NUMBER_PATTERN = /\b([0-9A-F]{4})-([0-9A-F]{4})-([0-9A-F]{4})-([0-9A-F]{4})\b/;
const ISSUE_NUMBER_SHAPE = /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/;

export type EnrollmentCertificateFailure =
  | 'pdf_unreadable'
  | 'issue_number_not_found'
  | 'not_found'
  | 'expired'
  | 'upstream_failure'
  | 'original_unavailable'
  | 'original_unreadable'
  | 'unsupported_program';

export class EnrollmentCertificateError extends Error {
  public constructor(public readonly failure: EnrollmentCertificateFailure) {
    super(failure);
    this.name = 'EnrollmentCertificateError';
  }
}

export type AcademicLevel = 'undergraduate' | 'graduate';

// https://shine.snu.ac.kr/com/noflt/findWebNofltComMultiCd.action?grpCdList=C0133
function academicLevel(programCode: string | null): AcademicLevel | null {
  switch (programCode) {
    case 'C013300001':
      return 'undergraduate';
    case 'C013300002':
    case 'C013300003':
    case 'C013300004':
      return 'graduate';
    default:
      return null;
  }
}

export interface CertificateMajor {
  programCode: string | null;
  academicLevel: AcademicLevel | null;
  type: string | null;
  college: string | null;
  department: string | null;
  major: string | null;
}

export interface EnrollmentCertificate {
  studentNumber: string;
  name: string | null;
  nameEn: string | null;
  registrationStatus: string | null;
  issuedOn: string | null;
  majors: Array<CertificateMajor>;
}

export interface VerifiedEnrollmentCertificate {
  issuedDate: string;
  certificate: EnrollmentCertificate;
}

interface VerificationRow {
  certCd: string;
  orginlCmprsnNo: string;
  issuLangFg: string;
  certIssuSeq: number;
  aplyShts: number;
  issuDt: string;
  issuShts: number;
}

async function readPdfText(pdf: Buffer): Promise<string> {
  const loadingTask = getDocument({
    data: new Uint8Array(pdf),
    verbosity: 0,
  });

  try {
    const document = await loadingTask.promise;
    let text = '';
    for (let page = 1; page <= document.numPages; page++) {
      const content = await (await document.getPage(page)).getTextContent();
      for (const item of content.items) {
        if ('str' in item) {
          text += item.str;
        }
      }
      text += '\n';
    }
    return text;
  } catch {
    throw new EnrollmentCertificateError('pdf_unreadable');
  } finally {
    await loadingTask.destroy();
  }
}

export async function readIssueNumber(pdf: Buffer): Promise<string> {
  const text = await readPdfText(pdf);
  const match = ISSUE_NUMBER_PATTERN.exec(text) ?? BARE_ISSUE_NUMBER_PATTERN.exec(text);
  if (!match) {
    throw new EnrollmentCertificateError('issue_number_not_found');
  }
  return match.slice(1, 5).map(group => group!.toUpperCase()).join('-');
}

async function verifyIssueNumber(issueNo: string): Promise<VerificationRow | null> {
  const [ocy1, ocy2, ocy3, ocy4] = issueNo.split('-');

  let response: Response;
  try {
    response = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/extJs+sua; charset=utf-8',
        'Accept': 'application/json, text/javascript, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ SNU: { ocy1, ocy2, ocy3, ocy4, rowStatus: 'insert' } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new EnrollmentCertificateError('upstream_failure');
  }

  if (!response.ok) {
    throw new EnrollmentCertificateError('upstream_failure');
  }

  let data: { GRD_CERT004?: Array<VerificationRow> | null };
  try {
    data = await response.json() as { GRD_CERT004?: Array<VerificationRow> | null };
  } catch {
    throw new EnrollmentCertificateError('upstream_failure');
  }

  return data.GRD_CERT004?.[0] ?? null;
}

async function fetchOriginal(issueNo: string): Promise<Buffer> {
  try {
    const response = await fetch(`${ORIGINAL_BASE_URL}${issueNo}.ozd`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 404) {
      throw new EnrollmentCertificateError('original_unavailable');
    }
    if (!response.ok) {
      throw new EnrollmentCertificateError('upstream_failure');
    }
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof EnrollmentCertificateError) {
      throw error;
    }
    throw new EnrollmentCertificateError('upstream_failure');
  }
}

function sameMajor(left: CertificateMajor, right: CertificateMajor): boolean {
  return left.programCode === right.programCode
    && left.type === right.type
    && left.college === right.college
    && left.department === right.department
    && left.major === right.major;
}

export function readEnrollmentCertificate(original: Buffer): EnrollmentCertificate {
  let tables;
  try {
    tables = readOriginal(original);
  } catch {
    throw new EnrollmentCertificateError('original_unreadable');
  }

  const student = tables.get('SQL_91')?.[0];
  const studentNumber = student?.STUNO;
  if (!student || !studentNumber) {
    throw new EnrollmentCertificateError('original_unreadable');
  }

  const majors: Array<CertificateMajor> = [];
  for (const row of tables.get('SQL_92') ?? []) {
    const programCode = row.PROG_CORS_FG ?? null;
    const major: CertificateMajor = {
      programCode,
      academicLevel: academicLevel(programCode),
      type: row.TITLE_KOR_NM ?? null,
      college: row.UNIVS_DEPT_KOR_NM ?? null,
      department: row.UNIVS_DEPT_KOR_NM2 ?? null,
      major: row.DEPT_KOR_NM ?? null,
    };
    if (!majors.some(existing => sameMajor(existing, major))) {
      majors.push(major);
    }
  }

  return {
    studentNumber,
    name: student.KOR_NM ?? null,
    nameEn: student.ENG_NM ?? null,
    registrationStatus: student.SCHREG_FG_NM ?? null,
    issuedOn: student.SYS_DATE_KOR ?? null,
    majors,
  };
}

export function certificateGroupIdentifiers(
  certificate: EnrollmentCertificate,
  config: EnrollmentCertificateConfig,
): Array<string> {
  const identifiers = new Set<string>();
  for (const major of certificate.majors) {
    if (major.department !== config.department) {
      continue;
    }
    let kind: 'major' | 'doubleMajor' | 'minor';
    switch (major.type) {
      case '주전공':
        kind = 'major';
        break;
      case '복수전공':
        kind = 'doubleMajor';
        break;
      case '부전공':
        kind = 'minor';
        break;
      default:
        continue;
    }
    if (major.academicLevel === null) {
      throw new EnrollmentCertificateError('unsupported_program');
    }
    identifiers.add(config.groupIdentifiers[major.academicLevel][kind]);
  }
  return [...identifiers];
}

export async function verifyEnrollmentCertificate(
  pdf: Buffer,
  options: { maxAgeDays: number },
): Promise<VerifiedEnrollmentCertificate> {
  const issueNo = await readIssueNumber(pdf);
  if (!ISSUE_NUMBER_SHAPE.test(issueNo)) {
    throw new EnrollmentCertificateError('issue_number_not_found');
  }

  const verification = await verifyIssueNumber(issueNo);
  if (!verification) {
    throw new EnrollmentCertificateError('not_found');
  }

  const issuedAt = moment.utc(verification.issuDt, 'YYYYMMDD', true);
  if (!issuedAt.isValid()) {
    throw new EnrollmentCertificateError('upstream_failure');
  }
  const ageDays = moment.utc().startOf('day').diff(issuedAt.startOf('day'), 'days');
  if (ageDays > options.maxAgeDays) {
    throw new EnrollmentCertificateError('expired');
  }

  if (!ISSUE_NUMBER_SHAPE.test(verification.orginlCmprsnNo)) {
    throw new EnrollmentCertificateError('upstream_failure');
  }

  const original = await fetchOriginal(verification.orginlCmprsnNo);
  return {
    issuedDate: verification.issuDt,
    certificate: readEnrollmentCertificate(original),
  };
}
