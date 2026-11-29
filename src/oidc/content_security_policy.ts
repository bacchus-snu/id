import type { Middleware } from 'koa';

// The provider appends the hash of each inline script it renders to the script-src directive of
// the policy already set on the response, so the directive must be present before it renders. An
// empty source list admits nothing, as 'none' does, and unlike 'none' stays well-formed once a
// hash is appended. form-action stays unset: a form_post response submits to the redirect URI.
const policy = [
  `default-src 'none'`,
  `script-src`,
  `object-src 'none'`,
  `base-uri 'none'`,
  `frame-ancestors 'none'`,
].join('; ');

const contentSecurityPolicy: Middleware = async (ctx, next) => {
  ctx.set('Content-Security-Policy', policy);
  await next();
};

export default contentSecurityPolicy;
