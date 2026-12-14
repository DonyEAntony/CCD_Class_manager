# CCD Catechist (iOS)

A native iPhone and iPad app for catechists and Faith Formation staff. It connects to
this server's mobile API (`/api/mobile/v1`, implemented in `mobile-api.js`) and covers
what a catechist needs during class:

- **My Classes**: every class you are assigned to, with the time, room, student count and
  next class day. Combined sections show as one class, as on the website.
- **Attendance**: pick a class day, tap ✓ (present) or ✕ (absent) for each student, or
  mark everyone else present at once. Changes save automatically. If the connection
  drops, unsaved marks stay on screen with a **Retry** button.
- **Roster**: searchable list. A student's page shows notes for the catechist,
  attendance totals and rate, and parent contact details with one-tap call, text and
  email.
- **Schedule**: the class calendar (class days, retreats, rehearsals, Masses). Tap a day to
  take attendance for it.
- **Message families**: email the families of selected students. It sends one Bcc'd
  email, with a copy to you, the same as the website's compose dialog.

Catechists can sign in with their website email and password, or with **Sign in with
Google** when the server has Google login configured (`GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET`). Google sign-in reuses the website's existing Google OAuth
client and callback, so you don't need any extra Google Cloud setup.

Signing in requires an account with the **catechist**, **family_faith_leader** or
**admin** role. Parent accounts are refused. Catechists see only their assigned classes;
admins see every class.

## Requirements

- Xcode 16 or later (the project uses Xcode 16 folder-synced groups)
- iOS / iPadOS 17 or later
- The server deployed with this branch's `mobile-api.js`, reachable over **HTTPS**

## Run it

1. Open `ios/CCDCatechist.xcodeproj` in Xcode.
2. Select the **CCDCatechist** target, then **Signing & Capabilities**. Choose your team.
   If `org.stmatthew.ccdcatechist` is already taken, change the bundle identifier.
3. Choose a simulator or your iPhone and press **Run** (⌘R).
4. In the app, enter the parish website address (for example
   `https://faithformation.example.org`) and a catechist's email and password.

New Swift files added under `ios/CCDCatechist/` are picked up automatically; you do not
need to add them to the project.

## Distributing to catechists

- **TestFlight** (recommended): Product › Archive, then upload to App Store Connect and
  invite catechists by email. Requires an Apple Developer Program membership.
- **Apple Business Manager / custom app**: an option for distributing privately to parish
  staff without a public App Store listing.

## Server API

All endpoints are under `/api/mobile/v1`. Requests and responses use JSON. Every endpoint
except the sign-in endpoints needs `Authorization: Bearer <token>`.

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/auth/login` | `{email, password, deviceName}` → `{token, user}` |
| GET | `/auth/google/start?code_challenge=…&state=…` | Opened in the app's browser sheet; runs the website's Google login |
| POST | `/auth/google/exchange` | `{code, codeVerifier, deviceName}` → `{token, user}` |
| POST | `/auth/logout` | Revokes the current token |
| GET | `/me` | The signed-in user |
| GET | `/classes` | Classes you teach, with student count and next session |
| GET | `/classes/:id?date=YYYY-MM-DD` | Class info, schedule, roster with status for that date |
| PUT | `/classes/:id/attendance` | `{date, records:[{studentId, status}]}` where status is `present`, `absent` or `unmarked` |
| POST | `/classes/:id/message` | `{subject, message, studentIds}` → `{sentCount, missingEmail}` |

Security notes:

- Tokens are random 256-bit values. The server stores only their SHA-256 hash (table
  `mobile_api_tokens`, created automatically at startup). Tokens expire after 90 days, and
  signing out deletes the token. The app keeps the token in the iOS Keychain.
- Deactivating, deleting or changing the role of an account takes effect on its next
  request.
- After repeated failed sign-ins, the server blocks further attempts for 15 minutes,
  per email address and per IP address.
- **How Sign in with Google works:**
  1. The app opens `/auth/google/start` in a private (ephemeral) browser sheet, sending
     a PKCE challenge and a random state value.
  2. The server runs its normal Google login. The callback does not create a web session.
     It redirects to `ccdcatechist://auth` with a single-use code that expires after
     2 minutes, or with an error message.
  3. The app checks the state value, then exchanges the code together with its PKCE
     verifier for a token. A code is deleted after one attempt.
- Google accounts are matched to parish accounts by email, as on the website. A Google
  account that isn't a catechist or staff account is refused.
- Accounts flagged to change their password must sign in on the website first.
- GitHub-only accounts cannot sign in to the app.

Tests: `node --test tests/mobile-api.test.js`
