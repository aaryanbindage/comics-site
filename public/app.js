const $ = (id) => document.getElementById(id);
const SECTIONS = ['loading', 'auth', 'accept', 'setpw', 'admin', 'gallery', 'userbar'];
// Formats every browser can show. iPhone HEIC photos only display in Safari, so they're refused.
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const BIG_IMAGE = 5 * 1024 * 1024;  // ask first
const MAX_IMAGE = 24 * 1024 * 1024; // refuse (the server's limit is 25 MB for the whole form)

// Invite / reset links look like /?otp=CODE&type=invite. The code is only used when the person
// submits the form with the invited email, so link scanners and chat previews can't use it up,
// and a stray link alone isn't enough to get in.
const qs = new URLSearchParams(location.search);
const linkType = qs.get('type');
let pendingToken = qs.get('otp') && ['invite', 'recovery'].includes(linkType)
  ? { token: qs.get('otp'), type: linkType } : null;

let isAdmin = false;
let loadSeq = 0; // ignore results from an older gallery load

if (!window.api) {
  $('loading').textContent = 'The site could not load. Please refresh the page.';
  throw new Error('api.js missing');
}

if (pendingToken && pendingToken.type === 'recovery') {
  $('accept-title').textContent = 'Reset your password';
  $('accept-text').textContent = 'Enter the email address this link was sent to, then choose a new password.';
  $('accept-btn').textContent = 'Continue';
}

function show(id, on) { $(id).hidden = !on; }
function showOnly(...ids) { SECTIONS.forEach((id) => show(id, ids.includes(id))); }

function setMsg(id, text, err = false) {
  const el = $(id);
  el.textContent = text || '';
  el.classList.toggle('err', err);
}

// Today's date in the viewer's time zone (valueAsDate would use UTC and can be a day ahead).
function today() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

// ---------- Log in ----------
// No signup: accounts exist only if invited.
$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('auth-submit');
  btn.disabled = true;
  setMsg('auth-msg', '');
  try {
    const { user } = await api.login($('email').value.trim().toLowerCase(), $('password').value);
    e.target.reset();
    render(user);
  } catch (err) {
    setMsg('auth-msg', err.message, true);
  } finally {
    btn.disabled = false;
  }
});

// ---------- Accept invitation / reset link ----------
$('accept-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('accept-btn');
  btn.disabled = true;
  setMsg('accept-msg', '');
  const email = $('accept-email').value.trim().toLowerCase();
  const done = (user) => {
    pendingToken = null;
    history.replaceState(null, '', location.pathname);
    render(user);
  };
  try {
    done((await api.accept(email, pendingToken.token)).user);
  } catch (err) {
    // Link already used, but this browser is already signed in as that same person
    // (e.g. they closed the tab before setting a password): carry on from where they were.
    const me = err.status === 403 ? await api.me().catch(() => ({})) : {};
    if (me.user && me.user.email === email) done(me.user);
    else setMsg('accept-msg', err.message, true); // a wrong email leaves the link usable
  } finally {
    btn.disabled = false;
  }
});

// ---------- Set password ----------
$('setpw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = $('newpw').value;
  if (pw !== $('newpw2').value) return setMsg('setpw-msg', 'The two passwords don\'t match.', true);
  const btn = $('setpw-btn');
  btn.disabled = true;
  setMsg('setpw-msg', '');
  try {
    const { user } = await api.setPassword(pw);
    e.target.reset();
    render(user);
  } catch (err) {
    if (err.status === 401) loggedOut(true);
    else setMsg('setpw-msg', err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$('logout').addEventListener('click', async () => {
  try {
    await api.logout();
    render(null);
  } catch (err) {
    alert('You are still logged in. ' + err.message);
  }
});

// ---------- Gallery ----------
async function loadComics() {
  const seq = ++loadSeq;
  const empty = $('empty');
  try {
    const comics = await api.comics();
    if (seq !== loadSeq) return;
    empty.hidden = comics.length > 0;
    empty.textContent = 'No comics yet. Check back soon!';

    const frag = document.createDocumentFragment();
    for (const c of comics) frag.append(comicCard(c));
    $('grid').replaceChildren(frag);
  } catch (err) {
    if (seq !== loadSeq) return;
    if (err.status === 401) return loggedOut(true);
    console.warn('loading comics failed', err);
    $('grid').replaceChildren();
    empty.hidden = false;
    empty.textContent = 'Could not load comics. Please check your connection and refresh the page.';
  }
}

function comicCard(c) {
  const card = document.createElement('article');
  card.className = 'comic';

  const img = document.createElement('img');
  img.loading = 'lazy';
  img.alt = c.title;
  img.src = api.imageUrl(c.image);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const row = document.createElement('div');
  row.className = 'row';
  const h = document.createElement('h3');
  h.textContent = c.title;
  row.append(h);
  if (isAdmin) {
    const del = document.createElement('button');
    del.className = 'danger';
    del.textContent = 'Delete';
    del.addEventListener('click', () => deleteComic(c));
    row.append(del);
  }
  const date = document.createElement('small');
  date.className = 'muted';
  date.textContent = new Date(c.published_on + 'T00:00:00').toLocaleDateString(undefined, { dateStyle: 'long' });
  meta.append(row, date);
  if (c.description) {
    const p = document.createElement('p');
    p.className = 'desc';
    p.textContent = c.description;
    meta.append(p);
  }
  card.append(img, meta);
  return card;
}

async function deleteComic(c) {
  if (!confirm(`Delete "${c.title}"?`)) return;
  try {
    await api.deleteComic(c.id);
    loadComics();
  } catch (err) {
    alert(err.message);
  }
}

// ---------- Admin upload ----------
$('upload-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const file = $('c-file').files[0];
  if (!file) return;
  if (!IMAGE_TYPES.includes(file.type)) {
    return setMsg('upload-msg', 'Please choose a JPG, PNG, WebP or GIF image. iPhone HEIC photos don\'t show in most browsers, so export them as JPG first.', true);
  }
  if (file.size > MAX_IMAGE) return setMsg('upload-msg', 'That image is too big (the limit is 24 MB).', true);
  if (file.size > BIG_IMAGE && !confirm(`This image is ${(file.size / 1048576).toFixed(1)} MB. Big images load slowly on phones and fill up the free storage faster. Upload anyway?`)) return;

  const btn = $('upload-btn');
  btn.disabled = true;
  setMsg('upload-msg', 'Uploading…');
  try {
    const form = new FormData();
    form.append('title', $('c-title').value.trim());
    form.append('description', $('c-desc').value.trim());
    form.append('published_on', $('c-date').value);
    form.append('file', file);
    await api.addComic(form);
    e.target.reset();
    $('c-date').value = today();
    setMsg('upload-msg', 'Uploaded!');
    loadComics();
  } catch (err) {
    setMsg('upload-msg', err.message, true);
  } finally {
    btn.disabled = false;
  }
});

// ---------- Which screen to show ----------
// user is what the server says: { email, admin, needsPassword }, or null when logged out.
function render(user) {
  loadSeq++;
  isAdmin = !!user && user.admin;
  $('grid').replaceChildren();
  $('empty').hidden = true;
  if (!user) return showOnly('auth');
  setMsg('auth-msg', '');
  if (user.needsPassword) return showOnly('setpw');
  $('who').textContent = user.email + (isAdmin ? ' (admin)' : '');
  $('c-date').value = today();
  showOnly('userbar', 'gallery', ...(isAdmin ? ['admin'] : []));
  loadComics();
}

function loggedOut(expired) {
  render(null);
  if (expired) setMsg('auth-msg', 'Your login is no longer valid. Log in again, or ask us for a new invitation link.', true);
}

// "Loading…" stays up until a screen is chosen, so a slow network never shows a blank page.
(async () => {
  // An invite link always wins, even if this browser is already logged in as someone else.
  if (pendingToken) return showOnly('accept');
  try {
    const { user, expired } = await api.me();
    if (user) render(user);
    else loggedOut(expired);
  } catch (err) {
    $('loading').textContent = err.message + ' Then refresh the page.';
  }
})();
