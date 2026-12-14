const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcryptjs');
const { createMobileApi, parseAttendanceBatch, createLoginLimiter, hashToken, pkceChallenge } = require('../mobile-api');

// Minimal stand-in for db.js: answers only the queries mobile-api.js issues.
const createFakeDb = () => {
  const state = {
    users: [
      { id: 1, email: 'teacher@example.test', full_name: 'Teacher', role: 'catechist', is_active: 1, password_hash: bcrypt.hashSync('secret-pass', 4) },
      { id: 2, email: 'parent@example.test', full_name: 'Parent', role: 'user', is_active: 1, password_hash: bcrypt.hashSync('secret-pass', 4) },
      { id: 3, email: 'other@example.test', full_name: 'Other', role: 'catechist', is_active: 1, password_hash: bcrypt.hashSync('secret-pass', 4) },
    ],
    tokens: [],
    codes: [],
    attendance: [],
    regs: [
      { id: 100, student_full_name: 'Ana', grade: '2', primary_contact_email: 'ana-family@example.test', status: 'admitted' },
      { id: 101, student_full_name: 'Ben', grade: '2b', primary_contact_email: '', status: 'admitted' },
      { id: 102, student_full_name: 'Cara', grade: '5', primary_contact_email: 'cara@example.test', status: 'admitted' },
    ],
  };
  const handlers = [
    [/FROM users WHERE email = \?/, { get: ([email]) => state.users.find((u) => u.email === email) }],
    [/FROM users WHERE id = \?/, { get: ([id]) => state.users.find((u) => u.id === id) }],
    [/INSERT INTO mobile_auth_codes/, { run: ([userId, codeHash, challenge]) => { state.codes.push({ id: state.codes.length + 1, user_id: userId, codeHash, code_challenge: challenge }); } }],
    [/FROM mobile_auth_codes WHERE code_hash/, { get: ([codeHash]) => state.codes.find((c) => c.codeHash === codeHash) }],
    [/DELETE FROM mobile_auth_codes WHERE id/, { run: ([id]) => { state.codes = state.codes.filter((c) => c.id !== id); } }],
    [/DELETE FROM mobile_auth_codes WHERE expires_at/, { run: () => {} }],
    [/INSERT INTO mobile_api_tokens/, { run: ([userId, tokenHash]) => { state.tokens.push({ id: state.tokens.length + 1, userId, tokenHash }); } }],
    [/FROM mobile_api_tokens t/, { get: ([tokenHash]) => {
      const token = state.tokens.find((t) => t.tokenHash === tokenHash);
      const user = token && state.users.find((u) => u.id === token.userId);
      return user ? { token_id: token.id, ...user } : undefined;
    } }],
    [/DELETE FROM mobile_api_tokens/, { run: ([id]) => { state.tokens = state.tokens.filter((t) => t.id !== id); } }],
    [/UPDATE mobile_api_tokens|UPDATE users SET last_login_at/, { run: () => {} }],
    [/FROM student_registrations/, { all: () => state.regs }],
    [/SELECT student_registration_id, session_date, status FROM ccd_class_attendance/, { all: () => state.attendance }],
    [/FROM ccd_class_table_assignments/, { all: () => [] }],
    [/INSERT INTO ccd_class_attendance/, { run: ([classId, studentId, date, status]) => {
      state.attendance = state.attendance.filter((a) => !(a.student_registration_id === studentId && a.session_date === date));
      state.attendance.push({ ccd_class_id: classId, student_registration_id: studentId, session_date: date, status });
    } }],
    [/DELETE FROM ccd_class_attendance/, { run: ([, studentId, date]) => {
      state.attendance = state.attendance.filter((a) => !(a.student_registration_id === studentId && a.session_date === date));
    } }],
  ];
  const prepare = (sql) => {
    const entry = handlers.find(([pattern]) => pattern.test(sql));
    if (!entry) throw new Error(`Unexpected SQL: ${sql}`);
    const impl = entry[1];
    return {
      get: async (...params) => impl.get(params),
      all: async (...params) => impl.all(params),
      run: async (...params) => { impl.run(params); return { changes: 1 }; },
    };
  };
  return {
    state,
    db: { prepare, isDeletedAccount: (u) => u?.account_status === 'deleted', transaction: async (fn) => fn({ prepare }) },
  };
};

const classes = [
  { id: 10, grade_level: '2', class_time: 'Sunday 9:00 AM', classroom: 'Room 1', classKind: 'children', combinedWithClassId: 11, catechists: [{ id: 1, name: 'Teacher' }] },
  { id: 11, grade_level: '2b', class_time: 'Sunday 9:00 AM', classroom: 'Room 1', classKind: 'children', catechists: [] },
  { id: 12, grade_level: '5', class_time: 'Monday 6:00 PM', classroom: 'Room 5', classKind: 'children', catechists: [{ id: 3, name: 'Other' }] },
];

const startServer = async () => {
  const fake = createFakeDb();
  const sent = [];
  const app = express();
  // Stand-in for express-session: one shared browser session, like the app's sign-in sheet.
  const browserSession = { save: (cb) => cb() };
  app.use((req, _res, next) => { req.session = browserSession; next(); });
  const mobileApi = createMobileApi({
    db: fake.db,
    bcrypt,
    googleConfigured: () => true,
    helpers: {
      getCcdClasses: async () => classes,
      getClassRoster: (c, regs) => regs.filter((r) => r.grade === c.grade_level),
      getCombinedPartnerClass: (c, all) => all.find((o) => o.id !== c.id && (o.id === c.combinedWithClassId || o.combinedWithClassId === c.id)) || null,
      getEnrolledRegistrationIds: async () => new Set([100, 101, 102]),
      getActiveAdultRegistrations: async () => [],
      getActiveFamilyFaithRegistrations: async () => [],
      getClassSessionDates: async () => [{ date: new Date('2026-09-13T00:00:00Z'), eventType: 'class_day', description: 'Week 1' }],
      getUpcomingSessionDates: () => [],
      formatSessionDateValue: (d) => d.toISOString().slice(0, 10),
      getClassLabel: (c) => `Grade ${c.grade_level}`,
      isClassCatechist: (c, userId) => c.catechists.some((t) => t.id === userId),
      calculateAge: () => null,
      isPendingAcceptance: () => false,
      sendClassMessageEmail: async (mail) => { sent.push(mail); return { delivered: true, rejected: [] }; },
    },
  });
  app.use('/api', mobileApi.router);
  // Mirrors app.js's /auth/google/callback once Google has identified the user.
  app.get('/auth/google/callback', (req, res, next) => {
    const pending = mobileApi.takePendingGoogle(req);
    if (!pending) return res.status(400).send('web login');
    const user = fake.state.users.find((u) => u.id === Number(req.query.user));
    return mobileApi.finishGoogle(res, pending, user || null, 'denied').catch(next);
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, path, { token, body } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, json: await response.json() };
  };
  const root = `http://127.0.0.1:${server.address().port}`;
  const redirectOf = async (path) => (await fetch(root + path, { redirect: 'manual' })).headers.get('location');
  return { fake, sent, call, redirectOf, browserSession, root, close: () => server.close() };
};

test('only teaching staff can sign in, and tokens are stored hashed', async (t) => {
  const s = await startServer();
  t.after(s.close);
  assert.equal((await s.call('POST', '/auth/login', { body: { email: 'teacher@example.test', password: 'wrong' } })).status, 401);
  assert.equal((await s.call('POST', '/auth/login', { body: { email: 'parent@example.test', password: 'secret-pass' } })).status, 403);
  const ok = await s.call('POST', '/auth/login', { body: { email: 'Teacher@example.test ', password: 'secret-pass' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.role, 'catechist');
  assert.equal(s.fake.state.tokens[0].tokenHash, hashToken(ok.json.token));
  assert.notEqual(s.fake.state.tokens[0].tokenHash, ok.json.token);

  assert.equal((await s.call('GET', '/me')).status, 401);
  assert.equal((await s.call('GET', '/me', { token: 'bogus' })).status, 401);
  assert.equal((await s.call('GET', '/me', { token: ok.json.token })).json.user.email, 'teacher@example.test');
  await s.call('POST', '/auth/logout', { token: ok.json.token });
  assert.equal((await s.call('GET', '/me', { token: ok.json.token })).status, 401);
});

test('a catechist sees only their own classes, with the combined partner roster merged', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { token } = (await s.call('POST', '/auth/login', { body: { email: 'teacher@example.test', password: 'secret-pass' } })).json;
  const list = await s.call('GET', '/classes', { token });
  assert.deepEqual(list.json.classes.map((c) => c.id), [10]);
  assert.equal(list.json.classes[0].studentCount, 2);
  assert.equal(list.json.classes[0].combinedWith, 'Grade 2b');

  const detail = await s.call('GET', '/classes/10?date=2026-09-13', { token });
  assert.deepEqual(detail.json.students.map((r) => r.name), ['Ana', 'Ben']);
  assert.equal(detail.json.selectedDate, '2026-09-13');
  assert.equal((await s.call('GET', '/classes/12', { token })).status, 404);
});

test('attendance batches are filed under each student\'s owning class and reject strangers', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { token } = (await s.call('POST', '/auth/login', { body: { email: 'teacher@example.test', password: 'secret-pass' } })).json;
  const saved = await s.call('PUT', '/classes/10/attendance', { token, body: { date: '2026-09-13', records: [
    { studentId: 100, status: 'present' }, { studentId: 101, status: 'absent' },
  ] } });
  assert.equal(saved.status, 200);
  assert.deepEqual(s.fake.state.attendance.map((a) => [a.student_registration_id, a.ccd_class_id, a.status]), [[100, 10, 'present'], [101, 11, 'absent']]);

  const stranger = await s.call('PUT', '/classes/10/attendance', { token, body: { date: '2026-09-13', records: [{ studentId: 102, status: 'present' }] } });
  assert.equal(stranger.status, 400);
  await s.call('PUT', '/classes/10/attendance', { token, body: { date: '2026-09-13', records: [{ studentId: 101, status: 'unmarked' }] } });
  assert.equal(s.fake.state.attendance.length, 1);

  const detail = await s.call('GET', '/classes/10?date=2026-09-13', { token });
  assert.equal(detail.json.students.find((r) => r.id === 100).status, 'present');
});

test('class messages Bcc the selected families and report students without an email', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const { token } = (await s.call('POST', '/auth/login', { body: { email: 'teacher@example.test', password: 'secret-pass' } })).json;
  const result = await s.call('POST', '/classes/10/message', { token, body: { subject: 'Hi', message: 'See you Sunday', studentIds: [100, 101, 102] } });
  assert.equal(result.status, 200);
  assert.equal(result.json.sentCount, 1);
  assert.deepEqual(result.json.missingEmail, ['Ben']);
  assert.equal(s.sent[0].bcc, 'ana-family@example.test');
  assert.equal(s.sent[0].to, 'teacher@example.test');
  assert.equal((await s.call('POST', '/classes/10/message', { token, body: { message: ' ', studentIds: [100] } })).status, 400);
});

test('attendance batch parsing rejects malformed input as a whole', () => {
  assert.deepEqual(parseAttendanceBatch({ date: '2026-09-13', records: [{ studentId: '5', status: 'present' }] }),
    { date: '2026-09-13', records: [{ studentId: 5, status: 'present' }] });
  assert.equal(parseAttendanceBatch({ date: '13/09/2026', records: [] }), null);
  assert.equal(parseAttendanceBatch({ date: '2026-09-13', records: [{ studentId: 5, status: 'late' }] }), null);
  assert.equal(parseAttendanceBatch({ date: '2026-09-13', records: 'nope' }), null);
});

test('login limiter blocks after repeated failures and recovers after the window', () => {
  let clock = 0;
  const limiter = createLoginLimiter(() => clock);
  for (let i = 0; i < 8; i += 1) limiter.fail(['email:a']);
  assert.equal(limiter.blocked(['email:a']), true);
  assert.equal(limiter.blocked(['email:b']), false);
  clock += 16 * 60 * 1000;
  assert.equal(limiter.blocked(['email:a']), false);
});

const verifier = 'v'.repeat(20) + '-verifier_0123456789abcdefghij';
const appState = 'state_0123456789abcdef';

test('Sign in with Google hands the app a single-use code that only its PKCE verifier can redeem', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const start = `/api/auth/google/start?code_challenge=${pkceChallenge(verifier)}&state=${appState}`;
  assert.equal(await s.redirectOf(start), '/auth/google');
  assert.equal(s.browserSession.mobileGoogle.state, appState);

  const back = new URL(await s.redirectOf('/auth/google/callback?user=1'));
  assert.equal(`${back.protocol}//${back.host}${back.pathname}`, 'ccdcatechist://auth');
  assert.equal(back.searchParams.get('state'), appState);
  const code = back.searchParams.get('code');
  assert.ok(code);
  assert.equal(s.browserSession.mobileGoogle, undefined, 'pending sign-in is consumed');
  assert.equal(s.fake.state.codes[0].codeHash, hashToken(code));

  const wrong = await s.call('POST', '/auth/google/exchange', { body: { code, codeVerifier: 'x'.repeat(43) } });
  assert.equal(wrong.status, 401);
  const reused = await s.call('POST', '/auth/google/exchange', { body: { code, codeVerifier: verifier } });
  assert.equal(reused.status, 401, 'a code is gone after one attempt');

  await s.redirectOf(start);
  const code2 = new URL(await s.redirectOf('/auth/google/callback?user=1')).searchParams.get('code');
  const ok = await s.call('POST', '/auth/google/exchange', { body: { code: code2, codeVerifier: verifier, deviceName: 'iPhone' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.email, 'teacher@example.test');
  assert.equal((await s.call('GET', '/me', { token: ok.json.token })).status, 200);
});

test('Google sign-in sends parents and failures back to the app as errors, and rejects bad requests', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const start = `/api/auth/google/start?code_challenge=${pkceChallenge(verifier)}&state=${appState}`;
  await s.redirectOf(start);
  const parent = new URL(await s.redirectOf('/auth/google/callback?user=2'));
  assert.match(parent.searchParams.get('error'), /catechists and parish staff/);
  assert.equal(parent.searchParams.get('code'), null);

  await s.redirectOf(start);
  const denied = new URL(await s.redirectOf('/auth/google/callback?user=999'));
  assert.equal(denied.searchParams.get('error'), 'denied');
  assert.equal(denied.searchParams.get('state'), appState);

  for (const query of ['code_challenge=short&state=' + appState, `code_challenge=${pkceChallenge(verifier)}&state=x`]) {
    assert.equal((await fetch(`${s.root}/api/auth/google/start?${query}`, { redirect: 'manual' })).status, 400);
  }
  assert.equal((await s.call('POST', '/auth/google/exchange', { body: { code: 'nope', codeVerifier: 'short' } })).status, 400);
});
