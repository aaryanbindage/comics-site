// Manage readers from your computer. Needs MONGODB_URI and SITE_URL in .env (see .env.example).
//
//   npm run manage                       invite people one after another (asks for each email)
//   npm run manage -- invite EMAIL [NAME]
//   npm run manage -- list
//   npm run manage -- admin EMAIL        let someone upload comics   (unadmin EMAIL to undo)
//   npm run manage -- remove EMAIL       delete an account and log it out everywhere
//
// Inviting never sends email: it prints a message (and copies it) for you to send yourself.
// Send each person only their newest link; making another cancels the earlier one.
const readline = require('readline/promises');
const { spawnSync } = require('child_process');
const { connect } = require('./db');

const SITE = (process.env.SITE_URL || '').replace(/\/$/, '');

function copy(text) {
  const [cmd, ...args] = { darwin: ['pbcopy'], win32: ['clip'] }[process.platform] || ['xclip', '-selection', 'clipboard'];
  return spawnSync(cmd, args, { input: text }).status === 0;
}

async function invite(store, email, name) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return console.log("That doesn't look like an email address.");
  const { email: to, token, type } = await store.createLink(email);
  const link = `${SITE}/?otp=${token}&type=${type}`;
  const hi = name ? `Hi ${name},` : 'Hi,';
  const msg = type === 'invite'
    ? `${hi}

Welcome to Comic At The Door! You've been invited to our private comic archive.

Use the link below to accept your invitation and choose a password. When it asks, type in this email address (${to}).

${link}

Once you're set up, you can log in any time at ${SITE}

Please note: the invitation link expires in 24 hours and can only be used once. If it runs out, just let us know and we'll send you a fresh one.`
    : `${hi}

Here is your link to choose a new password for Comic At The Door. When it asks, type in this email address (${to}).

${link}

After that, you can log in any time at ${SITE}

Please note: this link expires in 24 hours and can only be used once.`;
  if (type === 'recovery') console.log('This person already has an account, so this is a password-reset link.');
  console.log(`\n${msg}\n`);
  if (copy(msg)) console.log(`(copied to clipboard - paste it into your message to ${to})`);
}

async function main() {
  const [cmd, email, ...rest] = process.argv.slice(2);
  if (cmd && !['invite', 'list', 'admin', 'unadmin', 'remove'].includes(cmd)) throw new Error(`Unknown command "${cmd}". See the top of manage.js.`);
  if (cmd && cmd !== 'list' && !email) throw new Error(`Which email? npm run manage -- ${cmd} EMAIL`);
  if ((!cmd || cmd === 'invite') && !/^https?:/.test(SITE)) throw new Error('SITE_URL is not set, so links would go nowhere (see .env.example).');
  const store = await connect(process.env.MONGODB_URI);
  try {
    if (cmd === 'invite') await invite(store, email, rest.join(' '));
    else if (cmd === 'list') {
      const users = await store.users.find().sort({ email: 1 }).toArray();
      for (const u of users) console.log(`${u.email}${u.admin ? '  (admin)' : ''}${u.passwordHash ? '' : '  (no password yet)'}`);
      console.log(`${users.length} account(s)`);
    } else if (cmd === 'admin' || cmd === 'unadmin') {
      console.log(await store.setAdmin(email, cmd === 'admin') ? 'Done. They need to refresh the page.' : 'No account with that email. Invite them first.');
    } else if (cmd === 'remove') {
      console.log(await store.removeUser(email) ? 'Account removed and logged out.' : 'No account with that email.');
    } else {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      for (;;) {
        const who = (await rl.question('\nEmail to invite (blank to finish): ')).trim();
        if (!who) break;
        await invite(store, who, (await rl.question('First name (optional, for the greeting): ')).trim());
      }
      rl.close();
    }
  } finally { await store.close(); }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
