# Comic At The Door

An invite-only comics site: a small Node server with MongoDB Atlas (free tier) for accounts, comics and images. Deployed on Render.

- `server.js`: serves `public/` and the API, and enforces every access rule
- `db.js`: everything stored in MongoDB (images are in GridFS)
- `manage.js`: invite, list, promote and remove people
- `migrate-from-supabase.js`: one-time copy from the old Supabase project

## 1. MongoDB Atlas
1. Create a **Free** cluster at cloud.mongodb.com.
2. Database Access → add a user with a generated password and the "Read and write to any database" role.
3. Network Access → allow the outbound IP ranges Render lists for your service (service page → Connect → Outbound), plus your own IP for the commands below. `0.0.0.0/0` also works, but then the password is the only lock.
4. Connect → Drivers: copy the connection string and add the database name `comics` before the `?`:
   `mongodb+srv://USER:PASSWORD@CLUSTER.mongodb.net/comics?retryWrites=true&w=majority`
5. On your computer (Node 22.24 or newer): `npm install`, copy `.env.example` to `.env`, fill it in.

## 2. Render
New → **Web Service** from this repo (or Blueprint using `render.yaml`). Build `npm ci --omit=dev`, start `npm start`, health check `/healthz`, and set `MONGODB_URI`. Put the service's address in `.env` as `SITE_URL`.

## 3. Moving from Supabase
A Render static site can't be turned into a web service, so the new site runs beside the old one until you switch.

1. Create the token at supabase.com/dashboard/account/tokens, then run (PowerShell: set the two with `$env:NAME = '...'` first):
   ```sh
   SUPABASE_ACCESS_TOKEN=... SUPABASE_PROJECT_REF=... npm run migrate
   ```
   It only reads from Supabase. Existing passwords and admins carry over; everyone just has to log in once more. Invite links made before the switch stop working, so send new ones.
2. Check it: `npm run test:live`, then log in yourself and look through the comics.
3. Stop uploading on the old site, run the migration one last time, and send readers to the new address. To keep the old address working, set the old static site's build command to `mkdir -p moved`, its publish directory to `moved`, and add a redirect from `/*` to the new address.
4. Revoke the token. Once you're happy, delete the Supabase project.

Starting fresh instead? `npm run manage -- invite you@example.com`, then `npm run manage -- admin you@example.com`.

## Managing people
```sh
npm run manage                        # invite people one after another
npm run manage -- list
npm run manage -- admin EMAIL         # may upload comics (unadmin to undo)
npm run manage -- remove EMAIL        # delete the account, log it out everywhere
```
Nothing is emailed: you get a ready-to-send message on your clipboard. Send each person only the newest link, since another link for the same email cancels the earlier one. Links last 24 hours and work once. Someone who already has a password automatically gets a reset link instead.

## Testing
- `npm test`: everything below except the live test, on your computer. Needs Chrome or Edge; downloads a temporary MongoDB the first time.
  - `tests/migrate.js`: the Supabase copy
  - `tests/ui/run.js`: every screen and edge case with a fake API
  - `tests/e2e/run-local.js`: the full reader and admin journey with the real server
- `npm run test:live`: the reader journey on the live site with a throwaway account (deleted afterwards).

## Security
- The browser never talks to MongoDB. Comics and images need a login; uploading and deleting need an admin.
- Passwords are bcrypt hashes. Login cookies are HttpOnly, and the database holds only hashes of login and invite codes.
- Images are checked with the server on every view, so removing someone cuts off images too.
- `MONGODB_URI` gives full access to everything. Keep it in Render and your `.env` only; never commit it.

## Free tier limits
- Render puts a free web service to sleep after 15 minutes without visitors; the next visit takes about a minute to load.
- Atlas Free holds 512 MB, roughly 1,000 comics at 500 KB each, and has no backups. Keep your original images.
