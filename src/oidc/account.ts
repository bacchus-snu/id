import type { Account } from 'oidc-provider';

export interface OIDCAccountFields {
  username: string;
  groups: Array<string>;
  name: string;
  student_id: string;
  email: string;
}

class OIDCAccount implements Account {
  [key: string]: unknown;

  constructor(public accountId: string, private readonly fields: OIDCAccountFields) {}

  /**
   * @param use - can either be "id_token" or "userinfo", depending on
   *   where the specific claims are intended to be put in.
   * @param scope - the intended scope, while oidc-provider will mask
   *   claims depending on the scope automatically you might want to skip
   *   loading some claims from external resources etc. based on this detail
   *   or not return them in id tokens but only userinfo and so on.
   */
  async claims() {
    const { username, groups, name, student_id, email } = this.fields;
    return {
      sub: this.accountId,
      username,
      groups,
      name,
      student_id,
      email,
    };
  }
}

export default OIDCAccount;
