# SESSION_PLAN.md: idle sign-out and sliding sessions

Status: IMPLEMENTED 2026-12-08 (plan by Fable 5.2; all O1–O9 recommended options chosen). Not yet committed.

Deviations from the plan, as built:
- **Password changes** are detected with a `pwv` claim (the account's `password_changed_at`, epoch ms, when the
  sign-in started) instead of comparing `password_changed_at` with `auth_time`: same-second changes can't slip
  through. Older tokens without `pwv` are refused if the password changed after their sign-in second.
- **The cap** (`maxLifetimeHours`) shortens `exp` only while `session.refresh` is on, so with refresh off (the
  `aws` target, `deployments.aws.session.refresh: false`) tokens are exactly as before.
- **Defaults without the section:** idle 0 (off), refresh off, cap 168/24 h: nothing changes.
- **Drafts** are looked up once per load and paper (an effect), and nothing is saved or cleared for a load
  before that lookup (a QA run found the first version wiping kept drafts).
- **"Sign out now"** in the warning goes straight to the login page; the warning ignores stray typing (only
  its buttons count) while it shows.
- Web pieces: `web/src/auth/sessionKeeper.ts`, `auth/SessionGuard.tsx`, `lib/sessionEvents.ts`,
  `lib/draftStore.ts`, `styles/session.css`, `/signed-out` page.

## What the code does today
- **Logout does nothing on the server.** `logout()` in `backend/src/services/auth.service.js` only checks the token and replies "Logout successful". Python's `logout` in `python-backend/functions/auth.py` matches.
- **What a token contains.** Each token holds `{user_id, email, iat, exp}`, with no session id or first-login time. The test tokens that `backend/scripts/parity.mjs` creates (`tokenFor`) have no `iat` at all, so old tokens without one must be handled.
- **Every request already re-reads the account.** `authenticate()` in `backend/src/middleware/auth.js` checks that the user still exists, that `user_id` matches and that the account isn't suspended. It does not look at password changes.
- **No password-change timestamp exists.** In `backend/src/repositories/users.repository.js`, `setPassword` writes `updated_at`, which other updates also touch. The admin temp-password write records no time. Users are stored as `jsonb` in `gradeant.users`, so a new field needs no SQL migration.
- **Feature switches can't hold numbers.** In `config/app.yaml`, `deployments.<t>.features` only accepts true/false; both `appConfig.js` (`FEATURES`) and `config.py` reject other values. The idle settings need a new `session:` section.
- **Unsaved corrections live only in memory.** `useCorrectionDrafts` in `web/src/components/correction/CorrectionEditor.tsx` is used by both `StudentAnswerCorrection.tsx` and `TeacherQuestionCorrection.tsx`. Any 401 in `web/src/lib/api.ts` (`handleExpiredSession`) wipes these drafts and goes straight to `/session-expired`.
- **The token is read fresh on every call.** `getToken()` in `web/src/lib/session.ts` reads storage each time, so a swapped token works immediately. A "remember me" session (localStorage) is shared by all tabs; a session without it (sessionStorage) belongs to one tab only.
- **There is no web unit-test runner.** `web/package.json` has only build and lint, so web behaviour is checked by the build plus Playwright QA scenarios.

## Design in short
- **Server.** A new `POST /auth/refresh` gives a fresh token while the current one is still valid. It never goes past a fixed maximum lifetime counted from the original sign-in.
- **Client.** The browser tracks activity, shows a warning, signs the user out when idle, and refreshes the token only while the user is active. Tabs stay in step through BroadcastChannel, with the `storage` event as a fallback.
- **Unsaved work.** Corrections are kept as local drafts, so neither an idle sign-out nor a 401 loses typing.

## Group 1: config (`session:` section)
- Add to `config/app.yaml`:
  ```yaml
  session:
    idleMinutes: { student: 30, teacher: 60, admin: 30 }   # 0 = no idle sign-out for that role
    warnSeconds: 60
    maxLifetimeHours: { remember: 168, default: 12 }        # absolute cap from first sign-in
    refresh: true                                            # sliding session on/off
  ```
  Each deployment may override it with an optional `deployments.<t>.session`.
- Add `api.auth.refresh: /refresh`.
- Validate it in Node (`appConfig.js`) and Python (`config.py`): positive integers, `warnSeconds` shorter than the shortest `idleMinutes`, and the known roles only. Expose it to the web through `vite.config.ts`, like `features`. No secrets go here.
- Tests: `appConfig.test.js` (valid, bad values, defaults when the section is missing) and `test_config_providers.py`.

## Group 2: token claims and `/auth/refresh` (Node)
- **New claims** in `issueLoginToken` (`backend/src/lib/tokens.js`):
  - `sid`: a random session id.
  - `auth_time`: when the user first signed in; carried unchanged through every refresh.
  - `rem`: true or false, for remember me.
  - `exp` = min(now + `TOKEN_EXPIRY_SECONDS`, `auth_time` + maxLifetime[rem]).
  - Login reads `rememberMe` from the body, defaulting to false. The login response adds `expiresAt` and `sessionEndsAt` in epoch seconds.
- **Password-change time.** Add a `password_changed_at` field (epoch seconds). Set it in `setPassword`, the admin temp-password write, the first-login invite finish and the admin reset approval.
  - `changePassword` returns a new `token` (with a new `auth_time`) so the user's own session survives. The web replaces its stored token from that reply.
- **`refresh(authorization)`** in `auth.service.js`:
  - Requires a valid, unexpired token. If the token has no `auth_time`, fall back to `iat`; if it has neither, reply 401 "Please sign in again."
  - The user must exist with the same `user_id` and must not be suspended. If the role changed, reply 401 so the user signs in again with the new role.
  - If `password_changed_at` is after `auth_time`, reply 401.
  - If `auth_time` + maxLifetime has already passed, reply 401 "Your sign-in has reached its time limit. Please sign in again."
  - Otherwise issue a new token with the same `sid`, `auth_time` and `rem`, and reply `{ token, expiresAt, sessionEndsAt }`.
  - If `session.refresh` is false, reply 404.
- The route goes in the existing auth routes. The server cannot see activity, so the client decides when to refresh and the server enforces the hard limits.
- **Tests** (`api.test.js` plus `security.test.js`, run on the emulator and pglite drivers): ok; expired; invalid; suspended; deleted; password changed after sign-in; past the cap; old token without `iat`; new `exp` never beyond the cap; change-password returns a working token; old token still works on other routes until it expires (expected for now).

## Group 3: Python twin parity
- In `python-backend/functions/auth.py`:
  - Mirror the new claims in `generate_token`, plus the `rememberMe` handling and the new login reply fields.
  - Add a `refresh` handler and route it in `_route`.
  - Add the `password_changed_at` writes to change_password and to the admin flows in `functions/admin.py`.
  - Return a token from change_password.
- Tests: `python-backend/tests/test_session_refresh.py` with the same cases as Group 2.
- Parity:
  - Add `auth.refresh.*` cases to `backend/scripts/parity/cases.json`; tokens are already masked as `<token>`. Extend `tokenFor` with `@noiat`, `@capped` and `@pwchanged` specs.
  - Mask `expiresAt` and `sessionEndsAt` as random-by-design values.
  - Aim for zero new entries in `KNOWN_DIFFERENCES`.
- **The original Lambdas** (`lambda_python_files/authetication.py` and `admin/lambda_admin.py`) are not changed. The web must handle a 404 from refresh (Group 4), so the `aws` target keeps today's behaviour.

## Group 4: web session keeper (refresh, idle, cross-tab)
- **New file `web/src/auth/sessionKeeper.ts`**, started from `AuthProvider` while signed in.
- **What counts as activity:** `keydown`, `pointerdown`, `input`, `wheel`, `touchstart` and `scroll` (passive listeners), plus the tab becoming visible (only the check runs, it does not count as activity).
  - Mouse movement alone does not count, so someone walking past a shared computer doesn't keep a session alive.
  - The shared `lastActivity` is written at most once every 15 seconds, to localStorage for remember-me sessions and sessionStorage otherwise.
- **Idle timing:**
  - Deadline = `lastActivity` + `idleMinutes[role]`.
  - At the deadline minus `warnSeconds`, show an accessible modal (`role="alertdialog"`, focus on the main button): "You'll be signed out in 60 seconds because there's been no activity for a while." Buttons: **Stay signed in** and **Sign out now**, with a live countdown.
  - At the deadline: keep drafts (Group 5), make a best-effort `/auth/logout` call, run `clearSession()`, tell the other tabs, and go to `/signed-out?reason=idle&returnTo=…`.
- **Timers and sleep:** check every 5 seconds against wall-clock time instead of relying on one long `setTimeout`. A laptop waking from sleep then signs out correctly, possibly straight away, without the warning.
- **When to refresh:**
  - Refresh if there was activity since the last refresh and at least half the token's life has passed (or under 15 minutes remain).
  - Never refresh while idle, and never after `sessionEndsAt`.
  - Use `navigator.locks.request('ga-refresh')` so only one tab refreshes, with a localStorage timestamp as the fallback.
  - Save the new token with a new `replaceToken()` in `session.ts`, keeping the same storage.
  - If refresh returns 404 (old Lambdas or the switch is off), turn sliding off for the session.
- **Hard end of the session** (no refresh possible, or `sessionEndsAt` reached): 5 minutes before, show a notice: "Your sign-in ends in 5 minutes. Save your work, then sign in again to keep going."
- **Cross-tab:** BroadcastChannel `gradeant-session`, with the `storage` event as the fallback. Messages are `activity`, `warn`, `stay`, `refreshed`, `logout{reason}` and `login{userId}`.
  - "Stay signed in" in one tab closes the warning in every tab.
  - A sign-out in one tab signs out every tab.
  - If a different user signs in from another tab, this tab reloads to the login page.
- **The signed-out page:** a new `/signed-out` page (reason `idle`) in `SessionPages.tsx`: "You were signed out because you were away for a while. Sign in again to carry on where you left off." The existing SessionExpired page stays for token expiry.
- **QA (Playwright, `page.clock`):**
  - Warning appears at 29 minutes for a student and 59 for a teacher.
  - "Stay signed in" resets the timer.
  - Two pages in one context: stay and sign-out are synced.
  - Activity triggers a refresh and the token changes.
  - Idle never triggers a refresh.
  - A 404 from refresh falls back cleanly.
  - Sleep is simulated by jumping the clock.
- `npm run build` and lint must pass.

## Group 5: protecting unsaved work
- **New file `web/src/lib/draftStore.ts`.**
  - Key: `ga.draft.<userId>.<page>.<assignmentId>.<qpId>`.
  - Value: `{ savedAt, items: [{index, text, latex, blank}] }`.
  - Only unsaved, edited cards are stored. Drafts are kept for 7 days at most and are cleared after a successful save or a discard.
- **Saving drafts:**
  - `useCorrectionDrafts` saves edited drafts 2 seconds after typing stops, which covers crashes.
  - It also registers a flush handler on a small `sessionEnding` event bus. `handleExpiredSession` in `api.ts` and the idle sign-out both call the flush synchronously before `clearSession()`.
- **Restoring:** after signing in again and returning via `returnTo`, the page loads its data and, if a draft exists for this user, shows a banner: "We kept the corrections you hadn't saved yet. [Put them back] [Discard]". Drafts never load for a different user.
- **Leaving the page:** add a `beforeunload` prompt only while there are unsaved edits.
- **In the idle warning:** if unsaved edits exist, add "Your unsaved corrections will be kept on this computer for when you sign back in."
- Typing counts as activity, so someone actively correcting is never idle-signed-out. The token refreshes underneath them, so a mid-correction save no longer fails at 24 hours.
- **QA:** type, force a 401 (tamper with the token), sign in again, then restore; idle out with an unsaved edit, then restore; a different student on the same computer sees nothing.

## Group 6: docs, rollout, rollback
- **Docs:**
  - `backend/README.md`: the refresh endpoint, the claims, `password_changed_at`, and a note on behaviour changes.
  - The comments in `config/app.yaml` for `session`.
  - `python-backend/WHAT_CHANGED.md`.
  - A FREE_TIER_HYBRID note about the new optional login field.
  - A short user-facing FAQ line: "Shared computer? We sign you out after 30 minutes of inactivity."
- **Rollout:**
  1. Deploy the backend (Render) first. Old clients ignore the new fields and old tokens still work through the `iat` fallback.
  2. Deploy the web (Netlify) with the `hybrid` session settings.
  3. Watch the logs for refresh 401 rates.
  4. The `aws` target stays on the old behaviour until the Lambdas are replaced.
- **Rollback:**
  - Set `session.refresh: false` and/or `idleMinutes: 0` and rebuild the web; no code revert is needed.
  - The backend changes are additive. `password_changed_at` is harmless if left in place.
  - Reverting the web alone is safe, because tokens still expire after 24 hours as before.

## Room for "sign out everywhere" and a device list later
- `sid` is already in every token, and refresh is the single place where sessions are renewed.
- Later, add a `sessions` record keyed by `sid` (user, user agent, created, last refresh) that refresh updates. It can also be a field on the user item.
- "Sign out everywhere" then means setting `sessions_valid_after` on the user, checked in refresh and in `authenticate()`. `/auth/logout` can then revoke its own `sid`.
- Keep the token time-to-live (TTL) short (see O5) so revocation takes effect quickly even if only refresh checks.

## Open decisions (recommended option first)
- **O1 – Idle limits per role:** student 30 min, teacher 60, admin 30 (admins are the most sensitive). Alternative: admin 60.
- **O2 – Remember me and idle:** idle sign-out still applies with remember me (remember me only keeps the session after the browser closes). Alternative: double the idle limit when remember me is on.
- **O3 – Maximum lifetime:** 7 days with remember me, 12 hours without. Alternative: 30 days / 24 hours.
- **O4 – Where drafts are kept:** local, tied to the user, for 7 days at most. Alternatives: server autosave (but it would submit half-typed corrections through `submitAnswerCorrections`), or only warning before leaving.
- **O5 – Token lifetime once refresh exists:** keep 24 hours for this release, lower `TOKEN_EXPIRY_SECONDS` to 2 hours in a follow-up once refresh is proven. Alternative: 2 hours now.
- **O6 – Password-change check in every request:** only in refresh for now, so parity and behaviour stay unchanged. Alternative: also in `authenticate()` (stronger, but needs parity and Lambda work).
- **O7 – Changing your own password:** return a new token so the session continues. Alternative: sign the user out and ask them to sign in again.
- **O8 – Where the session settings live:** a top-level `session:` section with an optional per-deployment override. Alternative: inside `deployments.<t>` only.
- **O9 – Expired-token grace on refresh:** none (refresh needs a valid token). Alternative: a 5-minute grace window, which adds complexity and risk.

## Critical files
`backend/src/lib/tokens.js`, `backend/src/services/auth.service.js`, `python-backend/functions/auth.py`, `web/src/lib/api.ts`, `web/src/components/correction/CorrectionEditor.tsx`. Also: `config/app.yaml`, `backend/src/config/appConfig.js`, `python-backend/gradeant_common/config.py`, `backend/src/repositories/users.repository.js`, `web/src/lib/session.ts`, `web/src/auth/AuthContext.tsx`, `web/src/pages/session/SessionPages.tsx`, `backend/scripts/parity.mjs`, `backend/scripts/parity/cases.json`.
