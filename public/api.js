// The page's only way to talk to the server. Login is an HttpOnly cookie, so scripts never see it.
// Every call either returns the answer or throws an Error whose message is fit to show a reader;
// error.status is 0 when the server couldn't be reached.
(() => {
  // Generous: the free server sleeps when idle and can take about a minute to wake up.
  const TIMEOUT = 75000;

  async function call(method, path, body) {
    const isForm = body instanceof FormData;
    const headers = { 'X-Comics': '1' };
    if (body && !isForm) headers['Content-Type'] = 'application/json';
    let res, data;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), isForm ? TIMEOUT * 4 : TIMEOUT);
    try {
      res = await fetch('/api/' + path, { method, headers, body: isForm || !body ? body : JSON.stringify(body), signal: ctl.signal });
      data = await res.json();
    } catch {
      throw Object.assign(new Error('Can\'t reach the server. Check your internet connection and try again.'), { status: 0 });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
    return data;
  }

  window.api = {
    me: () => call('GET', 'me'),                                             // { user, expired }
    login: (email, password) => call('POST', 'login', { email, password }),  // { user }
    accept: (email, token) => call('POST', 'accept', { email, token }),      // { user }
    setPassword: (password) => call('POST', 'password', { password }),       // { user }
    logout: () => call('POST', 'logout'),
    comics: async () => (await call('GET', 'comics')).comics,
    addComic: (form) => call('POST', 'comics', form),
    deleteComic: (id) => call('DELETE', 'comics/' + id),
    imageUrl: (name) => '/api/images/' + encodeURIComponent(name),
  };
})();
