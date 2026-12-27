// Runs the full journey from live.js on this computer: the real page and real server, with a real
// but temporary MongoDB (downloaded once by mongodb-memory-server). Touches nothing online.
const path = require('path');
const { spawn } = require('child_process');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createServer } = require('../../server');
const { connect } = require('../../db');

(async () => {
  const mongo = await MongoMemoryServer.create();
  const uri = mongo.getUri('comics');
  const store = await connect(uri);
  const srv = createServer(async () => store).listen(0, '127.0.0.1', () => {
    const child = spawn(process.execPath, [path.join(__dirname, 'live.js')], {
      stdio: 'inherit',
      env: { ...process.env, SITE_URL: `http://127.0.0.1:${srv.address().port}`, MONGODB_URI: uri, E2E_LOCAL: '1' },
    });
    child.on('exit', async (code) => {
      srv.closeAllConnections();
      srv.close();
      await store.close();
      await mongo.stop();
      process.exit(code ?? 1);
    });
  });
})().catch((e) => { console.error(e); process.exit(1); });
