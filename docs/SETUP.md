# Life RPG cloud sync: Supabase setup

## 1. Create the database tables (once)
The file `supabase/migrations/20261127000000_life_rpg_sync.sql` creates every table, the security rules and the sync functions.

Option A (works from a phone browser):
1. Supabase dashboard -> your project -> **SQL Editor** -> New query.
2. Paste the whole contents of the migration file and press **Run**. It should finish with "Success".
3. Run it only once. Running it twice fails with "already exists", which is harmless but means it is already applied.

Option B (if your Supabase project is linked to the GitHub repo with migrations enabled):
the file is already in `supabase/migrations/`, so the integration may apply it automatically after you push. Check the project's migration history to confirm before using Option A as well.

## 1b. Apply the second migration (once, AFTER the first)
`supabase/migrations/20261128000000_sync_hardening.sql` tightens one rule (a redemption is only accepted when the Gold balance can cover it) and makes the server return its clock. Run it the same way as the first one (SQL Editor, paste, Run). It is safe: it only replaces two functions.

## 2. Authentication settings (check in the dashboard under Authentication)
- **Site URL**: `https://triple-d2000.github.io/Liferpg/`
- **Redirect URLs**: add `https://triple-d2000.github.io/Liferpg/` (needed for password-recovery links).
- Email sign-up must be enabled. Decide whether "confirm email" is on; the app will handle both.

## 3. Keys
- `js/supabaseClient.js` holds the project URL and the **publishable** key. Both are meant to be public.
- Never commit a secret or `service_role` key.

## 4. Trying cloud sync (two devices)
1. Upload the app files, then open the app and sign in (Profile -> Account).
2. The first time on a device you are asked what to do (upload this device's progress, restore, or merge). Nothing moves until you choose.
3. In Supabase -> Table Editor, check `completions`, `currency_ledger`, `quests` for your rows.
4. On a second device or browser, sign in and choose Restore. XP, Gold, quests and history should match.
5. Turn on airplane mode, complete a quest, turn it off: the badge goes Offline, then Synced.

## 5. Tests (developers)
Browser: open `tests/test.html`. Node (needs `psql`, `npm i fake-indexeddb jsdom pg`):
- `sh supabase/tests/run_local.sh` : SQL migration + security checks.
- `sh tests/node/setup_db.sh` then `node tests/node/sync.integration.mjs` : sync engine against the real database functions.
- `node tests/node/app-sync.e2e.mjs` : the whole app against the real database functions.

`sh supabase/tests/run_local.sh` runs the migration plus 73 checks against a throwaway local Postgres (needs `psql`). It uses stand-ins for Supabase's auth schema, so it must never be run on the real project.
