// Serves the site and its API. The browser never talks to MongoDB; every rule is enforced here.
const http = require('http'), fs = require('fs'), path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { connect, cleanEmail } = require('./db');

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_JSON = 10 * 1024;
const COOKIE_DAYS = 90;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------- Guess limiting: per email, in memory (there is one server process) ----------
const WINDOW = 15 * 60 * 1000, MAX_TRIES = 10;
const tries = new Map();
function countTry(key) {
  const now = Date.now();
  if (tries.size > 5000) for (const [k, t] of tries) if (t.until < now) tries.delete(k);
  let t = tries.get(key);
  if (!t || t.until < now) tries.set(key, t = { n: 0, until: now + WINDOW });
  if (++t.n > MAX_TRIES) throw new HttpError(429, 'Too many attempts. Please wait a few minutes and try again.');
}

// ---------- Helpers ----------
async function readBody(req, limit) {
  const tooBig = () => new HttpError(413, 'That file is too big (the limit is 25 MB).');
  if (Number(req.headers['content-length']) > limit) throw tooBig();
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > limit) throw tooBig();
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
async function readJson(req) {
  const body = await readBody(req, MAX_JSON);
  try {
    const v = JSON.parse(body);
    if (v && typeof v === 'object') return v;
  } catch { /* fall through */ }
  throw new HttpError(400, 'Bad request.');
}
const str = (v) => (typeof v === 'string' ? v : '');

function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function getSid(req) { return /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1]; }
function setSid(req, res, token) {
  const secure = req.headers['x-forwarded-proto']?.startsWith('https') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? COOKIE_DAYS * 86400 : 0}${secure}`);
}
const publicUser = ({ user, session }) => ({
  email: user.email, admin: !!user.admin, needsPassword: !user.passwordHash || !!session.mustSetPassword,
});

// ---------- API ----------
async function api(store, req, res, route) {
  // Other sites can't add this header to a request, so they can't act as a logged-in reader.
  if (req.method !== 'GET' && req.headers['x-comics'] !== '1') throw new HttpError(403, 'Bad request.');
  const sid = getSid(req);

  if (route === 'POST /api/login') {
    const { email, password } = await readJson(req);
    countTry('login ' + cleanEmail(str(email)));
    const user = await store.checkPassword(str(email), str(password));
    if (!user) throw new HttpError(401, 'Wrong email or password. If you haven\'t set a password yet, use your invitation link.');
    tries.delete('login ' + user.email);
    setSid(req, res, await store.createSession(user._id));
    return send(res, 200, { user: publicUser({ user, session: {} }) });
  }

  if (route === 'POST /api/accept') {
    const { email, token } = await readJson(req);
    countTry('accept ' + cleanEmail(str(email)));
    const newSid = await store.acceptLink(str(email), str(token));
    if (!newSid) throw new HttpError(403, 'That email doesn\'t match this link, or the link has expired or was already used. Check the email and try again, or ask us for a new link.');
    if (sid) await store.endSession(sid);
    setSid(req, res, newSid);
    return send(res, 200, { user: publicUser(await store.login(newSid)) });
  }

  if (route === 'POST /api/logout') {
    if (sid) await store.endSession(sid);
    setSid(req, res, '');
    return send(res, 200, {});
  }

  const login = await store.login(sid);
  if (login?.renewed) setSid(req, res, sid);

  if (route === 'GET /api/me') {
    if (!login && sid) setSid(req, res, '');
    // "expired": this browser had a login that no longer works (account removed, or too old).
    return send(res, 200, login ? { user: publicUser(login) } : { user: null, expired: !!sid });
  }

  if (!login) throw new HttpError(401, 'Please log in.');

  if (route === 'POST /api/password') {
    if (!publicUser(login).needsPassword) throw new HttpError(403, 'Ask us for a link to change your password.');
    const { password } = await readJson(req);
    if (str(password).length < 8) throw new HttpError(400, 'That password is too weak. Use at least 8 characters.');
    // bcrypt only looks at the first 72 bytes; refuse rather than silently ignore the rest.
    if (Buffer.byteLength(password) > 72) throw new HttpError(400, 'That password is too long. Use at most 72 characters.');
    await store.setPassword(login, password);
    return send(res, 200, { user: publicUser(await store.login(sid)) });
  }

  if (route === 'GET /api/comics') return send(res, 200, { comics: await store.listComics() });

  if (route.startsWith('GET /api/images/')) {
    const file = await store.findImage(decodeURIComponent(route.slice('GET /api/images/'.length)));
    if (!file) throw new HttpError(404, 'Not found.');
    // Files never change, but browsers must check back each time ("no-cache"), so a logged-out or
    // removed reader can't keep viewing them. The answer is a tiny 304 when they already have it.
    const headers = { ETag: `"${file._id}"`, 'Cache-Control': 'private, no-cache' };
    if (req.headers['if-none-match'] === headers.ETag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, { ...headers, 'Content-Type': file.metadata.type, 'Content-Length': file.length });
    return pipeline(store.images.openDownloadStream(file._id), res);
  }

  if (!login.user.admin) throw new HttpError(403, 'Only admins can do that.');

  if (route === 'POST /api/comics') {
    const body = await readBody(req, MAX_UPLOAD);
    let form;
    try { form = await new Response(body, { headers: { 'Content-Type': req.headers['content-type'] || '' } }).formData(); }
    catch { throw new HttpError(400, 'Bad request.'); }
    const text = (k, max) => str(form.get(k)).trim().slice(0, max);
    const file = form.get('file');
    const title = text('title', 200), published_on = text('published_on', 10);
    if (!title || !/^\d{4}-\d\d-\d\d$/.test(published_on) || Number.isNaN(Date.parse(published_on))) throw new HttpError(400, 'Please fill in a title and date.');
    const ext = file && typeof file === 'object' && IMAGE_TYPES[file.type];
    if (!ext || !file.size) throw new HttpError(400, 'Please choose a JPG, PNG, WebP or GIF image.');
    await store.addComic({ title, published_on, description: text('description', 1000) || null, type: file.type, ext, buffer: Buffer.from(await file.arrayBuffer()) });
    return send(res, 201, {});
  }

  if (route.startsWith('DELETE /api/comics/')) {
    await store.deleteComic(route.slice('DELETE /api/comics/'.length)); // already gone is fine
    return send(res, 200, {});
  }

  throw new HttpError(404, 'Not found.');
}

// ---------- Site files ----------
const files = new Map(fs.readdirSync(PUBLIC).map((f) => ['/' + f, { type: TYPES[path.extname(f)], body: fs.readFileSync(path.join(PUBLIC, f)) }]));
files.set('/', files.get('/index.html'));

function createServer(getStore) {
  return http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    const pathname = req.url.split('?')[0];
    try {
      if (pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
      if (pathname.startsWith('/api/')) return await api(await getStore(), req, res, `${req.method} ${pathname}`);
      const f = (req.method === 'GET' || req.method === 'HEAD') && files.get(pathname);
      if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : f.body);
    } catch (e) {
      if (!e.status) console.error(req.method, pathname, e);
      if (res.headersSent) return res.destroy();
      if (!req.complete) res.setHeader('Connection', 'close'); // refused an upload part-way
      send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong on our side. Please try again in a minute.' });
    }
  });
}

module.exports = { createServer };

if (require.main === module) {
  if (!process.env.MONGODB_URI) { console.error('MONGODB_URI is not set (see .env.example).'); process.exit(1); }
  // Connect on start, and try again on the next request if Atlas was unreachable.
  let store = null;
  const getStore = () => (store ??= connect(process.env.MONGODB_URI).catch((e) => { store = null; throw e; }));
  getStore().then(() => console.log('Connected to MongoDB'), (e) => console.error('MongoDB connection failed:', e.message));
  const port = process.env.PORT || 3000;
  createServer(getStore).listen(port, () => console.log(`Listening on port ${port}`));
}
