import * as Bunyan from 'bunyan';
import * as nodemailer from 'nodemailer';
import type Config from '../config.js';
import { InvalidEmailError, ResendLimitExeededError } from '../model/errors.js';

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
}

/**
 * Hands a message to the mail server; rejects if the server did not accept it.
 */
export type Mailer = (message: MailMessage) => Promise<void>;

export function createSmtpMailer(config: Config, logger: Bunyan): Mailer {
  const transporter = nodemailer.createTransport({
    host: config.email.host,
    port: 465,
    secure: true,
    auth: {
      user: config.email.username,
      pass: config.email.password,
    },
    logger: logger ? logger : false,
    // bounded, since a caller may hold a transaction open while it waits
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });

  return async message => {
    await transporter.sendMail({ from: config.email.username, ...message });
  };
}

export class MailDeliveryError extends Error {
  constructor(cause: unknown) {
    super(`Mail delivery failed: ${String(cause)}`);
  }
}

export interface EmailOption {
  address: string;
  token: string;
  subject: string;
  url: string;
  template: string;
  resendCount: number;
}

export async function sendEmail(opt: EmailOption, mailer: Mailer, config: Config) {
  const { address, token, subject, url, template, resendCount } = opt;

  if (!/^[a-zA-Z0-9-_.]+@[a-zA-Z0-9-.]+$/.test(address)) {
    throw new InvalidEmailError();
  }
  if (resendCount >= config.email.resendLimit) {
    throw new ResendLimitExeededError();
  }

  const tokenAddress = `${url}?token=${token}`;

  await mailer({
    to: address,
    subject,
    html: template.replace('VERIFICATION_LINK', tokenAddress),
  });
}

export interface EmailOptionForUsername {
  username: string;
  address: string;
  subject: string;
  template: string;
  resendCount: number;
}

export async function sendEmailForUsername(
  opt: EmailOptionForUsername,
  mailer: Mailer,
  config: Config,
) {
  const { username, address, subject, template, resendCount } = opt;

  if (!/^[a-zA-Z0-9-_.]+@[a-zA-Z0-9-.]+$/.test(address)) {
    throw new InvalidEmailError();
  }
  if (resendCount >= config.email.resendLimit) {
    throw new ResendLimitExeededError();
  }

  await mailer({
    to: address,
    subject,
    html: template.replace(/USERNAME/g, username),
  });
}

export interface EmailOptionWithCode {
  address: string;
  code: string;
  subject: string;
  template: string;
}

/**
 * @throws MailDeliveryError if the mail server did not accept the message
 */
export async function sendEmailWithCode(opt: EmailOptionWithCode, mailer: Mailer): Promise<void> {
  const { address, code, subject, template } = opt;

  if (!/^[a-zA-Z0-9-_.]+@[a-zA-Z0-9-.]+$/.test(address)) {
    throw new InvalidEmailError();
  }

  try {
    await mailer({ to: address, subject, html: template.replace(/VERIFICATION_CODE/g, code) });
  } catch (e) {
    throw new MailDeliveryError(e);
  }
}
