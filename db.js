// Everything that touches MongoDB: accounts, sessions, comics and the images (in GridFS).
// Shared by the server, manage.js, the migration and the tests.
const crypto = require('crypto');
const { MongoClient, GridFSBucket, ObjectId } = require('mongodb');
const bcrypt = require('bcryptjs');

const DAY = 24 * 3600 * 1000;
const LINK_MS = DAY;           // invite / reset links last 24 hours
const SESSION_MS = 90 * DAY;   // stay logged in this long after the last visit

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomToken = () => crypto.randomBytes(24).toString('base64url');
const cleanEmail = (s) => String(s || '').trim().toLowerCase();

async function connect(uri) {
  if (!uri) throw new Error('MONGODB_URI is not set (see .env.example).');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000, maxPoolSize: 10 });
  try {
    await client.connect();
    const db = client.db(); // database name comes from the URI
    // Without a name the driver silently uses "test"; catch that before data lands there.
    if (db.databaseName === 'test') throw new Error('MONGODB_URI has no database name. Add /comics before the "?" in it.');
    await Promise.all([
      db.collection('users').createIndex({ email: 1 }, { unique: true }),
      db.collection('users').createIndex({ 'link.hash': 1 }, { sparse: true }),
      db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection('sessions').createIndex({ userId: 1 }),
      db.collection('comics').createIndex({ published_on: -1, _id: -1 }),
    ]);
    return new Store(client, db);
  } catch (e) {
    await client.close().catch(() => {});
    throw e;
  }
}

class Store {
  constructor(client, db) {
    this.client = client;
    this.db = db;
    this.users = db.collection('users');
    this.sessions = db.collection('sessions');
    this.comics = db.collection('comics');
    this.images = new GridFSBucket(db, { bucketName: 'images' });
  }
  close() { return this.client.close(); }

  // ---------- Accounts ----------
  // Makes a one-time link code, creating the account if needed. A newer code replaces the older one.
  // Only a hash is stored, so reading the database doesn't give anyone a working link.
  async createLink(rawEmail) {
    const email = cleanEmail(rawEmail);
    const token = randomToken();
    const existing = await this.users.findOne({ email });
    const type = existing?.passwordHash ? 'recovery' : 'invite';
    await this.users.updateOne({ email }, {
      $set: { link: { hash: sha256(token), type, expiresAt: new Date(Date.now() + LINK_MS) } },
      $setOnInsert: { passwordHash: null, admin: false, createdAt: new Date() },
    }, { upsert: true });
    return { email, token, type };
  }

  // Uses up a code. Needs the matching email; a wrong email leaves the code usable.
  async acceptLink(email, token) {
    const user = await this.users.findOneAndUpdate(
      { email: cleanEmail(email), 'link.hash': sha256(token), 'link.expiresAt': { $gt: new Date() } },
      { $unset: { link: '' } }, { returnDocument: 'after' });
    return user && this.createSession(user._id, true);
  }

  async checkPassword(email, password) {
    const user = await this.users.findOne({ email: cleanEmail(email) });
    // Compare against something even when there's no account, so timing doesn't reveal who has one.
    const ok = await bcrypt.compare(String(password), user?.passwordHash || DUMMY_HASH);
    return ok && user?.passwordHash ? user : null;
  }

  // Only right after accepting a link (or before a first password exists). Logs out other devices.
  async setPassword(login, password) {
    const passwordHash = await bcrypt.hash(password, 10);
    await this.users.updateOne({ _id: login.user._id }, { $set: { passwordHash }, $unset: { supabaseId: '' } });
    await this.sessions.deleteMany({ userId: login.user._id, _id: { $ne: login.session._id } });
    await this.sessions.updateOne({ _id: login.session._id }, { $set: { mustSetPassword: false } });
  }

  async setAdmin(email, admin) {
    return (await this.users.updateOne({ email: cleanEmail(email) }, { $set: { admin } })).matchedCount > 0;
  }

  async removeUser(email) {
    const user = await this.users.findOneAndDelete({ email: cleanEmail(email) });
    if (user) await this.sessions.deleteMany({ userId: user._id });
    return !!user;
  }

  // ---------- Sessions ----------
  async createSession(userId, mustSetPassword = false) {
    const token = randomToken();
    await this.sessions.insertOne({ _id: sha256(token), userId, mustSetPassword, expiresAt: new Date(Date.now() + SESSION_MS) });
    return token;
  }

  // Returns { user, session, renewed } or null. "renewed" means the cookie should be re-sent.
  async login(token) {
    if (!token) return null;
    const session = await this.sessions.findOne({ _id: sha256(token), expiresAt: { $gt: new Date() } });
    const user = session && await this.users.findOne({ _id: session.userId });
    if (!user) return null;
    const renewed = session.expiresAt - Date.now() < SESSION_MS - DAY;
    if (renewed) await this.sessions.updateOne({ _id: session._id }, { $set: { expiresAt: new Date(Date.now() + SESSION_MS) } });
    return { user, session, renewed };
  }

  endSession(token) { return this.sessions.deleteOne({ _id: sha256(token) }); }

  // ---------- Comics ----------
  async listComics() {
    const docs = await this.comics.find().sort({ published_on: -1, _id: -1 }).toArray();
    return docs.map((c) => ({ id: String(c._id), title: c.title, description: c.description, published_on: c.published_on, image: c.image_path }));
  }

  saveImage(name, type, buffer) {
    return new Promise((resolve, reject) => {
      this.images.openUploadStream(name, { metadata: { type } }).on('finish', resolve).on('error', reject).end(buffer);
    });
  }

  findImage(name) { return this.images.find({ filename: name }).next(); }

  async deleteImage(name) {
    for (const f of await this.images.find({ filename: name }).toArray()) await this.images.delete(f._id);
  }

  async addComic({ title, description, published_on, type, ext, buffer }) {
    const image_path = `${crypto.randomUUID()}.${ext}`;
    try {
      await this.saveImage(image_path, type, buffer);
      await this.comics.insertOne({ title, description, published_on, image_path, createdAt: new Date() });
    } catch (e) {
      await this.deleteImage(image_path).catch(() => {});
      throw e;
    }
  }

  async deleteComic(id) {
    if (!ObjectId.isValid(id)) return false;
    // Row first: if that fails, the image is still there and nothing is half-deleted.
    const c = await this.comics.findOneAndDelete({ _id: new ObjectId(id) });
    if (c) await this.deleteImage(c.image_path);
    return !!c;
  }
}

const DUMMY_HASH = bcrypt.hashSync(randomToken(), 10);

module.exports = { connect, cleanEmail };
