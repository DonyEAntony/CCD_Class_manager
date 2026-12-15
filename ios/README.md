# Faith Formation (iOS)

A native iPhone and iPad app for St Matthew Faith Formation **families and catechists**.
It connects to this server's mobile API (`/api/mobile/v1`, implemented in
`mobile-api.js`). After sign-in it shows different screens depending on the account's
role. (The Xcode project and target are still named `CCDCatechist`; the home-screen
name is **Faith Formation**.)

## Parents and families (any non-staff account)

- **My Family**: each registered child with their registration status, class, time,
  room and catechists' names. Each child's page also shows upcoming class days
  (including retreats, rehearsals and Masses) and present/absent counts for the year.
  The **Next class** card shows the soonest class day across all children.
- **Registration fees**: balance due, total paid, a breakdown by school year and the
  payment history. If the office still has to confirm a family's charges, the app says
  so instead of showing a balance, as the website does.
- **Messages**: conversations with each child's class team, the same threads as the
  website's Messages page. A parent can start a conversation from Messages or from a
  child's page. The class team is notified by email.

An application still in review shows its status only. The class, schedule and
catechists appear once the office accepts it.

## Catechists and staff (catechist, family_faith_leader, admin)

- **Classes**: every class you are assigned to, with the time, room, student count and
  next class day. Combined sections show as one class, as on the website. Admins see
  every class.
- **Attendance**: pick a class day, tap ✓ (present) or ✕ (absent) for each student, or
  mark everyone else present at once. Changes save automatically. If the connection
  drops, unsaved marks stay on screen with a **Retry** button.
- **Roster**: searchable list. A student's page shows notes for the catechist,
  attendance totals and rate, and parent contact details with one-tap call, text and
  email.
- **Schedule**: the class calendar. Tap a day to take attendance for it.
- **Email families**: email the families of selected students. It sends one Bcc'd
  email, with a copy to you, the same as the website's compose dialog.
- **Messages**: two-way conversations with the families in your classes.
- **My Family**: appears only if you also have children registered.

## Signing in

Anyone with an active website account can sign in with their email and password, or
with **Sign in with Google** when the server has Google login configured
(`GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`). Google sign-in reuses the website's
existing Google OAuth client and callback, so you don't need any extra Google Cloud setup.
The server decides what each account can see. Teacher endpoints return 403 for parent
accounts, and parents only ever receive their own children's data.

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
   `https://faithformation.example.org`) and a parent's or catechist's email and password.

New Swift files added under `ios/CCDCatechist/` are picked up automatically; you do not
need to add them to the project.

## Distributing the app

- **TestFlight**: Product › Archive, then upload to App Store Connect and invite testers
  by email. Good for a pilot with a few catechists and families. Requires an Apple
  Developer Program membership.
- **App Store**: now that parents use the app, a public listing (or an unlisted App
  Store app) is the practical way to reach every family. An unlisted app is reachable
  only by direct link. Apple's review needs:
  - **A privacy policy URL**: `https://<your parish website>/privacy`. This public page
    is `views/privacy.ejs`, linked from the app's sign-in and Account screens and from
    the website's home and login pages. When you change the policy, also update the
    effective date on the `/privacy` route in `app.js`.
  - **App Privacy answers** in App Store Connect that match that policy. The app
    collects contact info (name, email, phone), user content (messages, children's
    registration details) and identifiers (user ID). All of it is linked to the user
    and used only for app functionality. Nothing is used for tracking.
  - **A demo account**, ideally one parent and one catechist with sample data.
  - **In-app account deletion** (guideline 5.1.1(v)) is built in: Account › Delete Account.
    Tell reviewers where it is, and give them a throwaway account for trying it, because
    deletion can't be undone.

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
| GET | `/family` | Your children (status, class, upcoming days, attendance) and payment summary |
| GET | `/conversations` | Conversations you can read, plus `contacts` you can start one with |
| GET | `/conversations/:id` | Messages in one conversation (marks it read) and `canReply` |
| POST | `/conversations/messages` | `{classId, parentId, body, submissionKey}` → `{conversationId}` |
| POST | `/account/delete` | `{confirm: "DELETE"}`: deletes the signed-in account (see below) |

`/me` and the sign-in responses include `user.isStaff`. The `/classes` endpoints are staff
only (403 for others). `/family` and the conversation endpoints work for every account;
`/family` returns only the signed-in account's own registrations. The conversation
endpoints use the same `canRead`/`canWrite` rules and email notifications as the
website's Messages page (`postFamilyMessage` in `communications.js`). `submissionKey` is a
UUID per message, so a retried send is saved only once.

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
  email the parish doesn't know creates a new family account, exactly as signing in on
  the website does. That account sees no children until they register some, and it
  can't reach any class data.
- Accounts flagged to change their password must sign in on the website first.
- GitHub-only accounts cannot sign in to the app.
- **Deleting an account** (`POST /account/delete` with `{"confirm": "DELETE"}`) works for any
  signed-in account:
  - It anonymizes the `users` row. The name, phone, password and Google link are cleared,
    the email becomes `deleted-user-<id>@deleted.invalid`, and the status is `deleted`.
    The account can't be signed into, and the website's Google sign-in can't reactivate it.
  - It revokes all of the account's app sign-ins, removes catechist class assignments and
    email preferences, and emails `ACCOUNT_DELETION_NOTIFY_EMAIL` (falling back to
    `ADMIN_EMAIL`).
  - Registration, attendance, payment and message rows are kept. Other tables reference
    the user id, and the privacy policy says the office may keep sacramental records.
  - The last remaining administrator cannot delete their own account.

Tests: `node --test tests/mobile-api.test.js`
