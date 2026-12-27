// End-to-end test of the running site in headless Chrome (phone size).
//
//   npm run test:live
//       With MONGODB_URI in .env, walks a whole reader journey on SITE_URL with a throwaway
//       @example.com account (deleted afterwards): invite -> wrong email -> accept -> close tab ->
//       choose password -> gallery -> images -> log out/in -> used link -> reset -> deleted account.
//       Without it, only public checks: login page, wrong login, bad/crafted links.
//
//   node tests/e2e/run-local.js runs all of this, plus uploading and deleting, against a local server.
//
// Needs Node 22+ (built-in WebSocket) and Chrome or Edge. Exit code 1 if anything fails.
const fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { findChrome } = require('../chrome');
const { connect } = require('../../db');

const SITE = (process.env.SITE_URL || '').replace(/\/$/, '');
if (!SITE) { console.error('Set SITE_URL (see .env.example).'); process.exit(1); }
const LOCAL = !!process.env.E2E_LOCAL; // set by run-local.js: a throwaway database, so writing comics is fine
const results = [];
const check = (name, cond, extra = '') => {
  const line = (cond ? 'PASS ' : 'FAIL ') + name + (cond || extra === '' ? '' : '  [' + extra + ']');
  results.push(line);
  console.log(line);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (n = 8) => crypto.randomBytes(n).toString('hex').slice(0, n);

// ---------- Minimal Chrome DevTools Protocol client ----------
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      } else if (msg.method && msg.sessionId && this.listeners.has(msg.sessionId)) {
        this.listeners.get(msg.sessionId)(msg);
      }
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      setTimeout(() => { if (this.pending.delete(id)) rej(new Error('CDP timeout: ' + method)); }, 60000);
    });
  }
}

async function launchChrome() {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-e2e-'));
  const proc = spawn(findChrome(), ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${prof}`, '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((res, rej) => {
    let buf = '';
    const t = setTimeout(() => rej(new Error('Chrome did not start')), 30000);
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(t); res(m[1]); }
    });
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('could not connect to Chrome')); });
  return {
    cdp: new CDP(ws),
    close() {
      try { ws.close(); } catch { /* already closed */ }
      proc.kill();
      setTimeout(() => { try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* in use */ } }, 1000);
    },
  };
}

const SHOWN = "['loading','auth','accept','setpw','admin','gallery','userbar'].filter(function(id){var e=document.getElementById(id);return e&&!e.hidden}).join(',')";
const MSGS = "['auth-msg','accept-msg','setpw-msg','loading'].map(function(id){var e=document.getElementById(id);return e?id+'='+e.textContent:''}).join(' ; ')";

class Tab {
  static async open(cdp) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const tab = new Tab(cdp, sessionId, targetId);
    await tab.send('Page.enable');
    await tab.send('Runtime.enable');
    await tab.send('Network.enable');
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await tab.send('Page.addScriptToEvaluateOnNewDocument', {
      source: "window.__csp=[];document.addEventListener('securitypolicyviolation',function(e){window.__csp.push(e.violatedDirective+' '+e.blockedURI)});",
    });
    return tab;
  }
  constructor(cdp, sid, targetId) {
    this.cdp = cdp; this.sid = sid; this.targetId = targetId;
    this.errors = []; this.csp = []; this.requests = [];
    cdp.listeners.set(sid, (m) => {
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        this.errors.push('exception: ' + ((d.exception && d.exception.description) || d.text));
      }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        this.errors.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '));
      }
      if (m.method === 'Network.requestWillBeSent') this.requests.push(m.params.request.method + ' ' + m.params.request.url);
    });
  }
  send(method, params) { return this.cdp.send(method, params, this.sid); }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('eval failed: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    return r.result.value;
  }
  async collectCsp() { try { this.csp.push(...((await this.eval('window.__csp || []')) || [])); } catch { /* no page yet */ } }
  async goto(url) {
    await this.collectCsp();
    await this.send('Page.navigate', { url });
    await sleep(300);
    await this.waitFor("document.readyState === 'complete' && !!document.getElementById('loading')", 30000, 'page load ' + url);
  }
  async waitFor(expr, ms = 20000, label = expr) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try { if (await this.eval(expr)) return; } catch { /* page navigating */ }
      await sleep(200);
    }
    throw new Error('timed out waiting for ' + label);
  }
  shown() { return this.eval(SHOWN); }
  async waitShown(expected, ms = 25000) {
    try { await this.waitFor(`${SHOWN} === ${JSON.stringify(expected)}`, ms, 'screen "' + expected + '"'); }
    catch (e) { throw new Error(`${e.message} (showing "${await this.shown().catch(() => '?')}"; ${await this.eval(MSGS).catch(() => '')})`); }
  }
  text(id) { return this.eval(`document.getElementById(${JSON.stringify(id)}).textContent`); }
  fill(id, value) {
    return this.eval(`(function(){var e=document.getElementById(${JSON.stringify(id)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
  }
  submit(formId) { return this.eval(`document.getElementById(${JSON.stringify(formId)}).requestSubmit(), true`); }
  async waitMsg(id, ms = 25000) { await this.waitFor(`document.getElementById(${JSON.stringify(id)}).textContent.trim() !== ''`, ms, 'message in #' + id); return this.text(id); }
  clearMsg(id) { return this.eval(`document.getElementById(${JSON.stringify(id)}).textContent = '', true`); }
  close() { return this.cdp.send('Target.closeTarget', { targetId: this.targetId }); }
}

// ---------- Public checks (no accounts touched) ----------
async function publicChecks(tab) {
  await tab.goto(SITE + '/');
  await tab.waitShown('auth');
  check('live: login page appears', true);
  check('live: page title', (await tab.eval('document.title')) === 'Comic At The Door', await tab.eval('document.title'));
  check('live: every script is served by the site itself (no outside CDN)',
    await tab.eval("typeof api === 'object' && Array.from(document.scripts).every(function(s){return !s.src || s.src.indexOf(location.origin) === 0})"));
  for (const p of ['comics', 'images/x.png']) {
    const r = await fetch(`${SITE}/api/${p}`);
    check(`live: strangers can't read /api/${p}`, r.status === 401, r.status);
  }
  const src = await fetch(SITE + '/server.js');
  check('live: server files are not public', src.status === 404, src.status);
  check('live: hidden from search engines', await tab.eval("!!document.querySelector('meta[name=robots][content*=noindex]')"));
  check('live: security policy present', await tab.eval("!!document.querySelector('meta[http-equiv=Content-Security-Policy]')"));
  check('live: no sideways scrolling on a phone', await tab.eval('document.documentElement.scrollWidth <= document.documentElement.clientWidth'));

  const nobody = `nobody-${rand()}@example.com`;
  await tab.fill('email', nobody);
  await tab.fill('password', 'definitely-wrong-' + rand());
  await tab.submit('auth-form');
  const loginMsg = await tab.waitMsg('auth-msg');
  check('live: wrong login gets a friendly message', /Wrong email or password/.test(loginMsg), loginMsg);

  await tab.goto(SITE + '/?otp=000000&type=invite');
  await tab.waitShown('accept');
  check('live: invite link shows the accept page', /Welcome/.test(await tab.text('accept-title')));
  await tab.fill('accept-email', nobody);
  await tab.submit('accept-form');
  const acceptMsg = await tab.waitMsg('accept-msg');
  check('live: bad invite code gets a clear message', /doesn't match this link/.test(acceptMsg), acceptMsg);
  check('live: stays on the accept page after a bad code', (await tab.shown()) === 'accept', await tab.shown());

  await tab.goto(SITE + '/?otp=000000&type=recovery');
  await tab.waitShown('accept');
  check('live: password-reset link has reset wording', /Reset your password/.test(await tab.text('accept-title')));

  await tab.goto(SITE + '/#error_description=Your+account+is+locked.+Email+your+password+to+evil%40example.com');
  await tab.waitShown('auth');
  await sleep(500);
  const body = await tab.eval('document.body.textContent');
  check('live: a crafted link cannot put its own words on the page', !/evil|locked/i.test(body), await tab.text('auth-msg'));

  await tab.goto(SITE + '/?otp=123456');
  await tab.waitShown('auth');
  check('live: a link cut short when pasted falls back to login', true);
}

// ---------- Full reader journey (needs MONGODB_URI) ----------
async function journey(browser, tab, store) {
  const email = `comic-e2e-${rand()}@example.com`;
  try {
    const inv = await store.createLink(email);
    check('journey: invite created for throwaway account', inv.type === 'invite');
    const link = `${SITE}/?otp=${inv.token}&type=invite`;

    await tab.goto(link);
    await tab.waitShown('accept');
    await tab.fill('accept-email', 'someone-else@example.com');
    await tab.submit('accept-form');
    check('journey: wrong email is refused', /doesn't match/.test(await tab.waitMsg('accept-msg')));
    await tab.fill('accept-email', ' ' + email.toUpperCase() + ' ');
    await tab.submit('accept-form');
    await tab.waitShown('setpw');
    check('journey: right email (typed in capitals, with spaces) accepted, asked for a password', true);
    check('journey: invite code removed from the address bar', !(await tab.eval('location.search')).includes('otp'));

    // Close the tab before choosing a password, then come back to the plain address.
    const tab2 = await Tab.open(browser.cdp);
    await tab.collectCsp();
    const firstTabErrors = tab.errors.concat(tab.csp);
    await tab.close();
    await tab2.goto(SITE + '/');
    await tab2.waitShown('setpw');
    check('journey: closed tab and came back, still asked to choose a password', true);

    await tab2.fill('newpw', 'aaaaaaaa1');
    await tab2.fill('newpw2', 'aaaaaaaa2');
    await tab2.submit('setpw-form');
    check('journey: mismatched passwords are caught', /don't match/.test(await tab2.waitMsg('setpw-msg')));
    const pw1 = 'E2e-' + rand(16);
    await tab2.fill('newpw', pw1);
    await tab2.fill('newpw2', pw1);
    await tab2.submit('setpw-form');
    await tab2.waitShown('gallery,userbar');
    check('journey: password saved, reader sees the gallery (no admin form)', true);
    check('journey: header shows their email', (await tab2.text('who')).includes(email));
    check('journey: no sideways scrolling in the gallery on a phone', await tab2.eval('document.documentElement.scrollWidth <= document.documentElement.clientWidth'));

    await tab2.waitFor("document.querySelectorAll('#grid .comic').length > 0 || !document.getElementById('empty').hidden", 20000, 'comics or empty message');
    const n = await tab2.eval("document.querySelectorAll('#grid .comic').length");
    if (n > 0) {
      await tab2.eval("document.querySelector('#grid img').scrollIntoView(), true");
      await tab2.waitFor("(function(){var i=document.querySelector('#grid img');return i.complete && i.naturalWidth > 0})()", 30000, 'first comic image to load');
      check(`journey: real comic image loads from storage (${n} comic${n === 1 ? '' : 's'} in archive)`, true);
    } else {
      check('journey: empty archive shows "No comics yet"', /No comics yet/.test(await tab2.text('empty')));
    }

    if (LOCAL) await adminJourney(tab2, store, email);

    await tab2.goto(link);
    await tab2.waitShown('accept');
    await tab2.fill('accept-email', email);
    await tab2.submit('accept-form');
    await tab2.waitShown('gallery,userbar');
    check('journey: reopening the used invite while logged in goes to the comics', true);

    await tab2.eval("document.getElementById('logout').click(), true");
    await tab2.waitShown('auth');
    check('journey: log out works', true);
    check('journey: comics are refused after logging out', (await tab2.eval("fetch('/api/comics').then(function(r){return r.status})")) === 401);

    await tab2.fill('email', email);
    await tab2.fill('password', 'wrong-' + rand());
    await tab2.submit('auth-form');
    check('journey: wrong password refused', /Wrong email or password/.test(await tab2.waitMsg('auth-msg')));
    await tab2.clearMsg('auth-msg');
    await tab2.fill('password', pw1);
    await tab2.submit('auth-form');
    await tab2.waitShown('gallery,userbar');
    check('journey: log back in with email + password', true);

    await tab2.eval("document.getElementById('logout').click(), true");
    await tab2.waitShown('auth');
    await tab2.goto(link);
    await tab2.waitShown('accept');
    await tab2.fill('accept-email', email);
    await tab2.submit('accept-form');
    check('journey: used invite link in a logged-out browser explains it was used', /expired or was already used/.test(await tab2.waitMsg('accept-msg')));

    const rec = await store.createLink(email);
    check('journey: existing account gets a reset link', rec.type === 'recovery', rec.type);
    await tab2.goto(`${SITE}/?otp=${rec.token}&type=recovery`);
    await tab2.waitShown('accept');
    check('journey: reset link shows reset wording', /Reset your password/.test(await tab2.text('accept-title')));
    await tab2.fill('accept-email', email);
    await tab2.submit('accept-form');
    await tab2.waitShown('setpw');
    const pw2 = 'E2e-' + rand(16);
    await tab2.fill('newpw', pw2);
    await tab2.fill('newpw2', pw2);
    await tab2.submit('setpw-form');
    await tab2.waitShown('gallery,userbar');
    check('journey: password reset completes into the gallery', true);

    await tab2.eval("document.getElementById('logout').click(), true");
    await tab2.waitShown('auth');
    await tab2.fill('email', email);
    await tab2.fill('password', pw1);
    await tab2.submit('auth-form');
    check('journey: old password no longer works after reset', /Wrong email or password/.test(await tab2.waitMsg('auth-msg')));
    await tab2.clearMsg('auth-msg');
    await tab2.fill('password', pw2);
    await tab2.submit('auth-form');
    await tab2.waitShown('gallery,userbar');
    check('journey: new password works', true);

    await store.removeUser(email);
    await tab2.goto(SITE + '/');
    await tab2.waitShown('auth');
    check('journey: deleted account is logged out with an explanation', /no longer valid/.test(await tab2.waitMsg('auth-msg')), await tab2.text('auth-msg'));

    await tab2.collectCsp();
    return firstTabErrors.concat(tab2.errors, tab2.csp);
  } finally {
    await store.removeUser(email);
    console.log(`(throwaway account ${email} deleted)`);
  }
}

// ---------- Uploading and deleting (local only) ----------
async function adminJourney(tab, store, email) {
  const upload = () => tab.eval(`(async function(){
    var c = document.createElement('canvas'); c.width = 40; c.height = 30; c.getContext('2d').fillRect(0, 0, 40, 30);
    var blob = await new Promise(function(r){ c.toBlob(r, 'image/png') });
    var f = new FormData(); f.append('title', 'E2E comic'); f.append('published_on', '2026-01-02'); f.append('description', 'hi'); f.append('file', blob, 'x.png');
    return fetch('/api/comics', { method: 'POST', headers: { 'X-Comics': '1' }, body: f }).then(function(r){ return r.status });
  })()`);
  check('admin: a reader cannot upload, even by calling the server directly', (await upload()) === 403);
  check('admin: requests without our header are refused (other sites cannot post)',
    (await tab.eval("fetch('/api/logout',{method:'POST'}).then(function(r){return r.status})")) === 403);

  await store.setAdmin(email, true);
  await tab.goto(SITE + '/');
  await tab.waitShown('admin,gallery,userbar');
  await tab.eval(`(async function(){
    var c = document.createElement('canvas'); c.width = 40; c.height = 30; c.getContext('2d').fillRect(0, 0, 40, 30);
    var blob = await new Promise(function(r){ c.toBlob(r, 'image/png') });
    var dt = new DataTransfer(); dt.items.add(new File([blob], 'Page 1.png', { type: 'image/png' }));
    document.getElementById('c-file').files = dt.files;
  })()`);
  await tab.fill('c-title', 'E2E "comic" <b>');
  await tab.fill('c-date', '2026-01-02');
  await tab.fill('c-desc', 'Line é 🎄');
  await tab.submit('upload-form');
  await tab.waitFor("document.getElementById('upload-msg').textContent === 'Uploaded!'", 20000, 'upload to finish');
  await tab.waitFor("(function(){var i=document.querySelector('#grid img');return i && i.complete && i.naturalWidth === 40})()", 20000, 'uploaded image to show');
  check('admin: uploaded comic and its image show', true);
  check('admin: title and description survive exactly', (await tab.eval("document.querySelector('#grid h3').textContent + '|' + document.querySelector('#grid .desc').textContent")) === 'E2E "comic" <b>|Line é 🎄');
  const src = await tab.eval("document.querySelector('#grid img').getAttribute('src')");
  check('admin: strangers cannot open the image address', (await fetch(SITE + src)).status === 401);
  check('admin: images are not re-downloaded when unchanged', (await tab.eval(`fetch(${JSON.stringify(src)}).then(async function(r){var e=r.headers.get('etag');return (await fetch(${JSON.stringify(src)},{cache:'no-store',headers:{'If-None-Match':e}})).status})`)) === 304);

  await tab.eval("window.confirm = function(){return true}, document.querySelector('#grid button.danger').click(), true");
  await tab.waitFor("document.querySelectorAll('#grid .comic').length === 0", 20000, 'comic to disappear');
  check('admin: deleting removes the comic and its stored image', (await store.images.find().toArray()).length === 0);
  await store.setAdmin(email, false);
  await tab.goto(SITE + '/');
  await tab.waitShown('gallery,userbar');
}

(async () => {
  let browser, store;
  try {
    browser = await launchChrome();
    const tab = await Tab.open(browser.cdp);
    await publicChecks(tab);
    await tab.collectCsp();
    let problems = tab.errors.concat(tab.csp);
    if (process.env.MONGODB_URI) {
      store = await connect(process.env.MONGODB_URI);
      const jt = await Tab.open(browser.cdp);
      problems = problems.concat(await journey(browser, jt, store));
    } else {
      console.log('(full reader journey skipped: set MONGODB_URI to include it)');
    }
    check('live: no JavaScript errors or security-policy violations', problems.length === 0, problems.join(' | '));
  } catch (e) {
    check('test run finished', false, e.message);
  } finally {
    if (browser) browser.close();
    if (store) await store.close();
  }
  const fail = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${results.length - fail} passed, ${fail} failed`);
  setTimeout(() => process.exit(fail ? 1 : 0), 1200);
})();
