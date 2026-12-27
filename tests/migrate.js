// Runs the Supabase -> MongoDB copy against made-up Supabase answers and a temporary MongoDB.
const assert = require('assert');
const bcrypt = require('bcryptjs');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { connect } = require('../db');
const { migrate } = require('../migrate-from-supabase');

(async () => {
  const mongo = await MongoMemoryServer.create();
  const store = await connect(mongo.getUri('comics'));
  try {
    const hash = bcrypt.hashSync('old-password', 10);
    const at = '2026-11-01T00:00:00Z';
    const users = [
      { id: 'u1', email: 'boss@example.com', encrypted_password: hash, created_at: at, confirmed: true, needs_password: false, admin: true },
      { id: 'u2', email: 'reader@example.com', encrypted_password: hash, created_at: at, confirmed: true, needs_password: false, admin: false },
      { id: 'u3', email: 'invited@example.com', encrypted_password: '', created_at: at, confirmed: false, needs_password: true, admin: false },
    ];
    const comics = [
      { id: '1', title: 'One', description: null, image_path: 'a.png', published_on: '2026-11-08', created_at: at },
      { id: '2', title: 'Two', description: 'd', image_path: 'b.jpg', published_on: '2026-11-08', created_at: at },
    ];
    let downloads = 0;
    const fetch = async (url, opts) => {
      if (url.endsWith('/database/query')) return Response.json(/auth\.users/.test(JSON.parse(opts.body).query) ? users : comics);
      if (url.includes('/api-keys')) return Response.json([{ name: 'anon', api_key: 'a' }, { name: 'service_role', api_key: 's' }]);
      if (url.includes('/storage/v1/object/comics/')) { downloads++; return new Response(Buffer.from('bytes of ' + url.split('/').pop())); }
      return new Response('no', { status: 404 });
    };
    const run = () => migrate(store, { token: 't', ref: 'r', fetch, log() {} });

    const r = await run();
    assert.deepEqual([r.usersCopied, r.comics, r.imagesCopied, r.needInvite], [3, 2, 2, ['invited@example.com']]);
    assert.equal((await store.checkPassword('Boss@Example.com', 'old-password')).admin, true);
    assert.equal((await store.checkPassword('reader@example.com', 'old-password')).admin, false);
    assert.equal(await store.checkPassword('reader@example.com', 'wrong'), null);
    assert.equal(await store.checkPassword('invited@example.com', ''), null);
    assert.equal((await store.createLink('invited@example.com')).type, 'invite');
    assert.deepEqual((await store.listComics()).map((c) => c.title), ['Two', 'One']);
    const f = await store.findImage('b.jpg');
    assert.equal(f.metadata.type, 'image/jpeg');
    assert.equal(Buffer.concat(await store.images.openDownloadStream(f._id).toArray()).toString(), 'bytes of b.jpg');

    // Second run: nothing duplicated or downloaded again, and a password chosen since is kept.
    const { token } = await store.createLink('reader@example.com');
    await store.setPassword(await store.login(await store.acceptLink('reader@example.com', token)), 'new-password');
    await run();
    assert.equal(downloads, 2);
    assert.equal(await store.comics.countDocuments(), 2);
    assert.equal(await store.users.countDocuments(), 3);
    assert.ok(await store.checkPassword('reader@example.com', 'new-password'));

    // Expired links don't work.
    const late = await store.createLink('reader@example.com');
    await store.users.updateOne({ email: 'reader@example.com' }, { $set: { 'link.expiresAt': new Date(Date.now() - 1000) } });
    assert.equal(await store.acceptLink('reader@example.com', late.token), null);
    console.log('PASS migration copies accounts, passwords, admins, comics and images, and can be re-run');
  } finally { await store.close(); await mongo.stop(); }
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
