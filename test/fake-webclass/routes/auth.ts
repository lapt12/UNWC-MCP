import { randomBytes } from 'node:crypto';

import { acs, field, html, jsRedirect, pageJump, redirect } from '../http.ts';
import type { FakeRoute } from '../http.ts';

/** ログインとセッション。ログインしていなければ、どの URL でも PageJump を返す。 */
export const authRoute: FakeRoute = (request, state) => {
  const { method, path, session } = request;
  if (path === '/webclass/login.php') {
    if (method === 'GET') return loginPage(state.loginTokens);
    const token = field(request, 'token') ?? '';
    const accepted =
      state.loginTokens.delete(token) &&
      field(request, 'username') === state.username &&
      field(request, 'val') === state.password &&
      field(request, 'language') === 'JAPANESE' &&
      field(request, 'login') === 'ログイン' &&
      (field(request, 'useragent') ?? '') !== '';
    // 失敗したときの画面は未確認。ログイン画面がもう一度出るものとする。
    if (!accepted) return loginPage(state.loginTokens);
    session.loggedIn = true;
    return jsRedirect(`/webclass/?acs_=${acs()}`);
  }
  if (!session.loggedIn) return pageJump();
  if (path === '/webclass/') return redirect(`/webclass/index.php?acs_=${acs()}`);
  if (path === '/webclass/logout.php') {
    session.loggedIn = false;
    return pageJump();
  }
  return undefined;
};

function loginPage(tokens: Set<string>) {
  const token = randomBytes(16).toString('hex');
  tokens.add(token);
  return html(`<!DOCTYPE html>
<html lang="ja"><head><title>ログイン - WebClass</title></head><body>
<form name="login" method="post" action="/webclass/login.php" autocomplete="off">
<input type="hidden" name="useragent" value="">
<input type="hidden" name="language" value="JAPANESE">
<input type="hidden" name="token" value="${token}">
<input type="text" name="username" maxlength="60" value="">
<input type="password" name="val" maxlength="64" value="">
<input type="submit" name="login" value="ログイン">
</form></body></html>`);
}
