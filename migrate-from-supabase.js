// Copies accounts (with passwords), admins, comics and images from Supabase into MongoDB.
// Only reads from Supabase; nothing there is changed.
//
//   SUPABASE_ACCESS_TOKEN=... SUPABASE_PROJECT_REF=... npm run migrate
//
// Get the token at https://supabase.com/dashboard/account/tokens (revoke it afterwards).
// Safe to run again until you switch readers over: it updates what it copied before and skips images it
// already has. Don't run it after that, or comics deleted on the new site would come back.
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };

async function migrate(store, { token, ref, fetch = globalThis.fetch, log = console.log }) {
  const call = async (url, opts) => {
    const r = await fetch(url, opts);
    if (!r.ok) throw new Error(`${url} -> ${r.status} ${(await r.text()).slice(0, 300)}`);
    return r;
  };
  const mgmt = `https://api.supabase.com/v1/projects/${ref}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const sql = async (query) => (await call(`${mgmt}/database/query`, { method: 'POST', headers, body: JSON.stringify({ query }) })).json();

  const users = await sql(`select u.id, lower(u.email) as email, u.encrypted_password, u.created_at,
    u.email_confirmed_at is not null as confirmed,
    coalesce(u.raw_user_meta_data->>'needs_password', 'false') = 'true' as needs_password,
    exists (select 1 from public.admins a where a.user_id = u.id) as admin
    from auth.users u where u.email is not null and u.email <> '' and u.deleted_at is null order by u.created_at`);
  const comics = await sql(`select id::text as id, title, description, image_path, published_on::text as published_on, created_at
    from public.comics order by id`);
  const keys = await (await call(`${mgmt}/api-keys?reveal=true`, { headers })).json();
  const service = keys.find((k) => k.name === 'service_role')?.api_key;
  if (!service) throw new Error('Could not read the service_role key (the token needs API keys read access).');

  let usersCopied = 0, needInvite = [];
  for (const u of users) {
    // Supabase stores bcrypt hashes, which work here as they are, so nobody has to reset.
    const passwordHash = u.confirmed && !u.needs_password && /^\$2[aby]\$/.test(u.encrypted_password || '') ? u.encrypted_password : null;
    const existing = await store.users.findOne({ email: u.email });
    // Once someone sets a password on the new site their account no longer follows Supabase.
    if (existing && existing.supabaseId !== u.id) { log(`Kept ${u.email} as it is on the new site`); continue; }
    await store.users.updateOne({ email: u.email }, {
      $set: { passwordHash, admin: u.admin, supabaseId: u.id },
      $setOnInsert: { createdAt: new Date(u.created_at) },
    }, { upsert: true });
    usersCopied++;
    if (!passwordHash) needInvite.push(u.email);
  }

  let imagesCopied = 0;
  for (const c of comics) {
    if (!await store.findImage(c.image_path)) {
      const r = await call(`https://${ref}.supabase.co/storage/v1/object/comics/${c.image_path.split('/').map(encodeURIComponent).join('/')}`,
        { headers: { apikey: service, Authorization: `Bearer ${service}` } });
      const type = TYPES[c.image_path.split('.').pop().toLowerCase()];
      if (!type) throw new Error(`Unexpected image type: ${c.image_path}`);
      const buffer = Buffer.from(await r.arrayBuffer());
      if (!buffer.length) throw new Error(`Image came back empty: ${c.image_path}`);
      await store.saveImage(c.image_path, type, buffer);
      imagesCopied++;
      log(`Copied ${c.title} (${(buffer.length / 1024).toFixed(0)} KB)`);
    }
    // Inserted in the old order, so comics sharing a date keep it.
    await store.comics.updateOne({ supabaseId: c.id }, {
      $set: { title: c.title, description: c.description, published_on: c.published_on, image_path: c.image_path },
      $setOnInsert: { createdAt: new Date(c.created_at) },
    }, { upsert: true });
  }

  // Check the result instead of trusting it.
  const missing = [];
  for (const c of comics) {
    if (!await store.comics.findOne({ supabaseId: c.id }) || !(await store.findImage(c.image_path))?.length) missing.push(c.title);
  }
  if (missing.length) throw new Error('Missing after copying: ' + missing.join(', '));
  return { users: users.length, usersCopied, needInvite, comics: comics.length, imagesCopied };
}

module.exports = { migrate };

if (require.main === module) {
  (async () => {
    const { SUPABASE_ACCESS_TOKEN: token, SUPABASE_PROJECT_REF: ref, MONGODB_URI } = process.env;
    if (!token || !ref) throw new Error('Set SUPABASE_ACCESS_TOKEN and SUPABASE_PROJECT_REF (see the top of this file).');
    const store = await require('./db').connect(MONGODB_URI);
    try {
      const r = await migrate(store, { token, ref });
      console.log(`\nDone. Accounts: ${r.usersCopied} of ${r.users} copied. Comics: ${r.comics}, images newly copied: ${r.imagesCopied}.`);
      if (r.needInvite.length) console.log(`These never set a password and need a new invite link (npm run manage -- invite EMAIL):\n  ${r.needInvite.join('\n  ')}`);
    } finally { await store.close(); }
  })().catch((e) => { console.error('Migration failed:', e.message); process.exit(1); });
}
