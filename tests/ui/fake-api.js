// Fake public/api.js driven by window.parent.__scenario, for UI flow tests (tests/ui/run.js).
(() => {
  const S = window.parent.__scenario;
  window.addEventListener('error', (e) => S.errors.push(e.message));
  window.addEventListener('unhandledrejection', (e) => S.errors.push(String((e.reason && e.reason.message) || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => S.csp.push(e.violatedDirective + ' ' + e.blockedURI));
  if (S.noLib) return;
  const IMG = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  const answer = async (name) => {
    S.calls.push(name);
    await new Promise((r) => setTimeout(r, (S.delay || {})[name] || 10));
    if ((S.fail || {})[name]) fail(...S.fail[name]);
  };
  // S.login is the email this browser is logged in as; S.users[email] = { password, admin, needsPassword }.
  const user = () => S.users[S.login] && { email: S.login, admin: !!S.users[S.login].admin, needsPassword: !!S.users[S.login].needsPassword };
  window.api = {
    async me() { await answer('me'); return { user: user() || null, expired: !!S.expired }; },
    async login(email, password) {
      await answer('login');
      S.loginEmail = email;
      if (!S.users[email] || S.users[email].password !== password) fail(401, 'Wrong email or password.');
      S.login = email;
      return { user: user() };
    },
    async accept(email, token) {
      await answer('accept');
      const i = S.codes.findIndex((c) => c.email === email && c.token === token);
      if (i < 0) fail(403, 'That email doesn\'t match this link, or the link has expired or was already used.');
      S.codes.splice(i, 1);
      S.login = email;
      S.users[email].needsPassword = true;
      return { user: user() };
    },
    async setPassword(password) {
      await answer('setPassword');
      Object.assign(S.users[S.login], { password, needsPassword: false });
      return { user: user() };
    },
    async logout() { await answer('logout'); S.login = null; },
    async comics() { await answer('comics'); return S.comics.slice().sort((a, b) => b.published_on.localeCompare(a.published_on)); },
    async addComic(form) {
      await answer('addComic');
      S.uploaded = Object.fromEntries(form);
      S.comics.push({ id: 'new', title: form.get('title'), description: form.get('description') || null, published_on: form.get('published_on'), image: 'new.png' });
    },
    async deleteComic(id) { await answer('deleteComic'); S.comics = S.comics.filter((c) => c.id !== id); },
    imageUrl: () => IMG,
  };
})();
