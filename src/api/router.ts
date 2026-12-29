import Router from '@koa/router';
import bodyParser from 'koa-bodyparser';
import type OIDCProvider from 'oidc-provider';
import type { Configuration as OIDCConfiguration } from 'oidc-provider';

import type Config from '../config.js';
import Model from '../model/model.js';
import createOIDCRouter from '../oidc/routes.js';
import type { Mailer } from './email.js';
import { listAnnouncements } from './handlers/announcements.js';
import { confirmLoginEmail, sendAttachCode } from './handlers/email_attach.js';
import { checkVerificationEmailToken, sendVerificationEmail } from './handlers/emails.js';
import { verifyEnrollmentCertificate } from './handlers/enrollmentCertificate.js';
import {
  acceptGroup,
  addToGroup,
  applyGroup,
  leaveGroup,
  listGroups,
  listMembers,
  listPending,
  rejectGroup,
  removeFromGroup,
} from './handlers/groups.js';
import { checkLogin, login, loginPAM, logout } from './handlers/login.js';
import { getGroup, getPasswd } from './handlers/nss.js';
import { getShells } from './handlers/shells.js';
import {
  addStudentNumber,
  changePassword,
  checkChangePasswordEmailToken,
  createUser,
  deleteStudentNumber,
  deleteUserEmail,
  getUserEmails,
  getUserInfo,
  sendChangePasswordEmail,
  sendUsernameEmail,
} from './handlers/users.js';
import { changeUserShell, getUserShell } from './handlers/users.js';

export function createRouter(
  model: Model,
  oidcProvider: OIDCProvider,
  oidcConfiguration: OIDCConfiguration,
  config: Config,
  mailer: Mailer,
): Router {
  const router = new Router();
  router.use(bodyParser());
  router.use(async (ctx, next) => {
    const oidcCtx = oidcProvider.createContext(ctx.req, ctx.res);
    const session = await oidcProvider.Session.get(oidcCtx);
    ctx.state.setSession = async (userIdx: number) => {
      session.loginAccount({
        accountId: String(userIdx),
      });
      await session.save(14 * 24 * 60 * 60);
      oidcCtx.cookies.set('_session', session.jti, oidcConfiguration.cookies?.long);
    };
    ctx.state.destroySession = async () => {
      await session.destroy();
      oidcCtx.cookies.set('_session');
    };
    ctx.state.userIdx = session.accountId ? Number(session.accountId) : undefined;
    return next();
  });

  /**
   * Login API route.
   * @param username username.
   * @param password password.
   * 200 if success, 401 if the username or password is wrong,
   * 403 with error account_deactivated, or with error email_required and an attachToken.
   */
  router.post('/api/login', login(model));
  /**
   * Email step of a login: attach a confirmed address and sign in.
   * @param attachToken token from the login answered email_required.
   * @param code code sent to the address.
   * 200 if success, 401 if not.
   */
  router.post('/api/login/email-confirm', confirmLoginEmail(model));
  /**
   * Send a code for the email step to an snu.ac.kr address.
   * @param attachToken token from the login answered email_required.
   * @param emailLocal local part of the address.
   * 200 if sent, 400 if invalid, 401 if the token is unknown or expired,
   * 409 if the address has an owner, 429 if the send limit is reached,
   * 502 with error mail_failed if the mail server did not take the message (no send is used).
   */
  router.post('/api/email/attach/send', sendAttachCode(model, mailer));
  /**
   * PAM Login API route.
   * @param username username.
   * @param password password.
   * @param authorization optional; 'host' when the host itself decides who may sign in on it.
   *   The permission of its host group is then not applied and the account's groups are answered.
   * 200 if success, with { groups } for authorization 'host'; 401 if not.
   */
  router.post('/api/login/pam', loginPAM(model));
  /**
   * Logout API route.
   * Always set status code to 200, and clear session store.
   */
  router.post('/api/logout', logout());
  /**
   * Check login.
   * 200 if already logged in, 401 if not.
   * @returns username username.
   */
  router.get('/api/check-login', checkLogin(model));

  /**
   * Get shell list.
   * 200 if success.
   * @returns shells: Array of string.
   */
  router.get('/api/shells', getShells(model));

  router.post('/api/email/verify', sendVerificationEmail(model, config, mailer));
  router.post('/api/email/check-token', checkVerificationEmailToken(model));
  router.post('/api/user', createUser(model, config));

  router.post('/api/enrollment-certificate', verifyEnrollmentCertificate(model, config));

  // Delete student number / email
  router.delete('/api/user/student-numbers', deleteStudentNumber(model));
  router.delete('/api/user/email', deleteUserEmail(model));

  /**
   * Change password for user.
   * @param newPassword new password.
   * @param token change password token.
   */
  router.post('/api/user/change-password', changePassword(model));

  /**
   * Send password change email.
   * @param emailLocal email local.
   * @param emailDomain email domain.
   */
  router.post('/api/user/send-password-token', sendChangePasswordEmail(model, config, mailer));

  /**
   * Send username email.
   * @param emailLocal email local.
   * @param emailDomain email domain.
   */
  router.post('/api/user/send-username', sendUsernameEmail(model, config, mailer));

  /**
   * Check password change email token.
   * @param token verification token.
   */
  router.post('/api/user/check-password-token', checkChangePasswordEmailToken(model));

  /**
   * Get user's emails.
   * 200 if success.
   * @param username username.
   * @returns emails: Array of EmailAddress.
   */
  router.get('/api/user/emails', getUserEmails(model));

  /**
   * Add a student number to the user.
   * 201 if success.
   * 400 if invalid format.
   * 401 if not logged in.
   * 409 if student number already exists.
   * @param studentNumber student number.
   */
  router.post('/api/user/student-numbers', addStudentNumber(model));

  /**
   * Get user info.
   * 200 if success.
   * @param Authorization header with JWT.
   * @returns username
   * @returns name
   * @returns studentNumber
   */
  router.get('/api/user/info', getUserInfo(model, config));

  /**
   * Get user current shell.
   * 200 if success.
   */
  router.get('/api/user/shell', getUserShell(model));

  /**
   * Change user shell.
   * 200 if success.
   * @param shell shell.
   */
  router.post('/api/user/shell', changeUserShell(model));

  /**
   * Get the passwd map
   * 200 on success
   * 304 if not modified since
   * 401 if not a valid host
   */
  router.get('/api/nss/passwd', getPasswd(model));

  /**
   * Get the group map
   * 200 on success
   * 304 if not modified since
   * 401 if not a valid host
   */
  router.get('/api/nss/group', getGroup(model));

  /**
   * Get the announcements that are currently active
   * 200 on success
   */
  router.get('/api/announcements', listAnnouncements(model));

  /**
   * Get get the group list, along with is_member, is_pending, is_owner
   * and the services each group opens, in display order
   * 200 on success
   * 401 if not logged in
   */
  router.get('/api/group', listGroups(model));

  /**
   * Get get the group's member list, if requested by an owner.
   * 200 on success
   * 401 if not logged in, 403 if not owner
   */
  router.get('/api/group/:gid/members', listMembers(model));

  /**
   * Get get the group's pending member list, if requested by an owner.
   * 200 on success
   * 401 if not logged in, 403 if not owner
   */
  router.get('/api/group/:gid/pending', listPending(model));

  /**
   * Apply to join the group.
   * 200 on success
   * 400 if already applied or already a member, or invalid group
   * 401 if not logged in
   */
  router.post('/api/group/:gid/apply', applyGroup(model));

  /**
   * Accept join requests.
   * @param body array of user idx.
   * 200 on success
   * 400 if any of the users has no request; nothing is accepted then
   * 401 if not logged in, 403 if not owner
   */
  router.post('/api/group/:gid/accept', acceptGroup(model));

  /**
   * Reject join requests.
   * @param body array of user idx.
   * 200 on success
   * 400 if any of the users has no request; nothing is rejected then
   * 401 if not logged in, 403 if not owner
   */
  router.post('/api/group/:gid/reject', rejectGroup(model));

  /**
   * Remove members.
   * @param body array of user idx.
   * 200 on success
   * 400 if any of the users is not a member; nobody is removed then
   * 401 if not logged in, 403 if not owner
   */
  router.post('/api/group/:gid/remove', removeFromGroup(model));

  /**
   * Add members without a join request; a waiting request of theirs ends.
   * @param body array of usernames.
   * 200 on success
   * 400 if any username is unknown or belongs to a member; nobody is added then
   * 401 if not logged in, 403 if not owner
   */
  router.post('/api/group/:gid/add', addToGroup(model));

  /**
   * Leave a group, or withdraw a join request.
   * 200 on success
   * 400 if neither a member nor waiting to join
   * 401 if not logged in
   */
  router.post('/api/group/:gid/leave', leaveGroup(model));

  /** */
  const oidcRouter = createOIDCRouter(model, oidcProvider);
  router.use(oidcRouter.routes());

  return router;
}
