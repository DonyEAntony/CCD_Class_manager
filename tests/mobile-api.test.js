const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { createMobileApi, parseAttendanceBatch, createLoginLimiter, hashToken, pkceChallenge } = require('../mobile-api');

// Minimal stand-in for db.js: answers only the queries mobile-api.js issues.
const createFakeDb = () => {
  const state = {
    users: [
      { id: 1, email: 'teacher@example.test', full_name: 'Teacher', role: 'catechist', is_active: 1, password_hash: bcrypt.hashSync('secret-pass', 4) },
      { id: 2, email: 'parent@example.test', full_name: 'Parent', role: 'user', is_active: 1, password_hash: bcrypt.hashSync('secret-pass', 4) },
      { id: 3, email: 'other@example.test', full_name: 'Other', role: 'catechist', is_active: 1, password_hash: bcrypt.hashSync('secret-pass', 4) },
      { id: 6, email: 'admin@example.test', full_name: 'Admin', role: 'admin', is_active: 1, password_hash: bcrypt.hashSync('secret-pass', 4) },
    ],
    removedAssignments: [],
    removedPreferences: [],
    tokens: [],
    codes: [],
    attendance: [],
    regs: [
      { id: 100, user_id: 2, student_full_name: 'Ana', grade: '2', primary_contact_email: 'ana-family@example.test', status: 'admitted', school_year: '2026-2027', registration_fee: 150 },
      { id: 101, user_id: 5, student_full_name: 'Ben', grade: '2b', primary_contact_email: '', status: 'admitted' },
      { id: 102, user_id: 4, student_full_name: 'Cara', grade: '5', primary_contact_email: 'cara@example.test', status: 'admitted' },
      { id: 103, user_id: 2, student_full_name: 'Dan', grade: '5', status: 'in_progress', school_year: '2026-2027', registration_fee: 0 },
    ],
  };
  const handlers = [
    [/SELECT COUNT\(\*\) AS count FROM users WHERE role = 'admin' AND id <> \?/, {
      get: ([id]) => ({ count: state.users.filter((u) => u.role === 'admin' && u.id !== id && u.is_active && u.account_status !== 'deleted').length }),
    }],
    [/UPDATE users SET is_active = 0, account_status = 'deleted', email = \?/, { run: ([email, id]) => {
      const user = state.users.find((u) => u.id === id);
      Object.assign(user, { is_active: 0, account_status: 'deleted', email, full_name: null, phone: null, password_hash: null, provider: 'local', provider_id: null });
    } }],
    [/DELETE FROM mobile_api_tokens WHERE user_id = \?/, { run: ([userId]) => { state.tokens = state.tokens.filter((t) => t.userId !== userId); } }],
    [/DELETE FROM mobile_auth_codes WHERE user_id = \?/, { run: ([userId]) => { state.codes = state.codes.filter((c) => c.user_id !== userId); } }],
    [/DELETE FROM ccd_class_catechists WHERE catechist_user_id = \?/, { run: ([userId]) => { state.removedAssignments.push(userId); } }],
    [/DELETE FROM communication_preferences WHERE user_id = \?/, { run: ([userId]) => { state.removedPreferences.push(userId); } }],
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
    [/FROM student_registrations WHERE user_id = \?/, { all: ([userId]) => state.regs.filter((r) => r.user_id === userId) }],
    [/FROM student_registrations/, { all: () => state.regs }],
    [/^SELECT session_date, status FROM ccd_class_attendance WHERE ccd_class_id = \? AND student_registration_id = \?/, {
      all: ([classId, studentId]) => state.attendance.filter((a) => a.ccd_class_id === classId && a.student_registration_id === studentId),
    }],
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

// In-memory stand-in for communications-store.js.
const createFakeMessaging = () => {
  const comm = { conversations: [], messages: [], notified: [] };
  const groups = [
    { id: 10, label: '2A', teachers: [{ id: 1 }], families: [{ id: 2, name: 'Parent', members: ['Ana'] }] },
    { id: 12, label: '5', teachers: [{ id: 3 }], families: [{ id: 4, name: 'Lee', members: ['Cara'] }] },
  ];
  const store = {
    users: async () => [],
    list: async () => comm.conversations.map((c) => ({ ...c, parent_name: 'Parent', preview: 'hi', updated_at: null, unread: 0 })),
    conversation: async (id) => comm.conversations.find((c) => c.id === id),
    messages: async (id) => comm.messages.filter((m) => m.conversation_id === id),
    markRead: async () => {},
    saveMessage: async ({ classId, parentId, senderId, body, recipientIds }) => {
      let conversation = comm.conversations.find((c) => c.class_id === classId && c.parent_id === parentId);
      if (!conversation) {
        conversation = { id: comm.conversations.length + 1, class_id: classId, parent_id: parentId };
        comm.conversations.push(conversation);
      }
      const sender = { 1: ['Teacher', 'catechist'], 2: ['Parent', 'user'] }[senderId];
      comm.messages.push({ id: comm.messages.length + 1, conversation_id: conversation.id, sender_id: senderId, body,
        sender_name: sender[0], sender_role: sender[1], created_at: '2026-12-01T10:00:00Z' });
      comm.notified.push(recipientIds);
      return conversation.id;
    },
  };
  return { comm, groups, store };
};

const startServer = async () => {
  const fake = createFakeDb();
  const messaging = createFakeMessaging();
  const sent = [];
  const app = express();
  // Stand-in for express-session: one shared browser session, like the app's sign-in sheet.
  const browserSession = { save: (cb) => cb() };
  app.use((req, _res, next) => { req.session = browserSession; next(); });
  const deletionNotices = [];
  const mobileApi = createMobileApi({
    db: fake.db,
    bcrypt,
    googleConfigured: () => true,
    notifyAccountDeleted: async (former) => { deletionNotices.push(former); },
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
      findClassForStudentReg: (reg, all) => all.find((c) => c.grade_level === reg.grade) || null,
      getGradeLabel: (reg) => `Grade ${reg.grade}`,
      registrationPayments: async (_db, userId) => (userId === 2
        ? [{ id: 'p1', registration_id: 100, user_id: 2, student_full_name: 'Ana', amount: 50, paid_at: '2026-09-01T12:00:00Z', method: 'check' }]
        : []),
      getCommunicationStore: () => messaging.store,
      getCommunicationGroups: async () => messaging.groups,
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
  return { fake, messaging, deletionNotices, sent, call, redirectOf, browserSession, root, close: () => server.close() };
};

test('parents and staff can sign in, staff endpoints stay staff-only, and tokens are stored hashed', async (t) => {
  const s = await startServer();
  t.after(s.close);
  assert.equal((await s.call('POST', '/auth/login', { body: { email: 'teacher@example.test', password: 'wrong' } })).status, 401);
  const parent = await s.call('POST', '/auth/login', { body: { email: 'parent@example.test', password: 'secret-pass' } });
  assert.equal(parent.status, 200);
  assert.equal(parent.json.user.isStaff, false);
  assert.equal((await s.call('GET', '/classes', { token: parent.json.token })).status, 403, 'parents cannot open teacher endpoints');
  assert.equal((await s.call('PUT', '/classes/10/attendance', { token: parent.json.token, body: { date: '2026-09-13', records: [] } })).status, 403);
  const ok = await s.call('POST', '/auth/login', { body: { email: 'Teacher@example.test ', password: 'secret-pass' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.role, 'catechist');
  assert.equal(ok.json.user.isStaff, true);
  const stored = s.fake.state.tokens.find((t) => t.userId === 1);
  assert.equal(stored.tokenHash, hashToken(ok.json.token));
  assert.notEqual(stored.tokenHash, ok.json.token);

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

test('Google sign-in works for parents, sends failures back to the app as errors, and rejects bad requests', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const start = `/api/auth/google/start?code_challenge=${pkceChallenge(verifier)}&state=${appState}`;
  await s.redirectOf(start);
  const parent = new URL(await s.redirectOf('/auth/google/callback?user=2'));
  assert.ok(parent.searchParams.get('code'), 'parents can sign in with Google too');

  await s.redirectOf(start);
  const denied = new URL(await s.redirectOf('/auth/google/callback?user=999'));
  assert.equal(denied.searchParams.get('error'), 'denied');
  assert.equal(denied.searchParams.get('state'), appState);

  for (const query of ['code_challenge=short&state=' + appState, `code_challenge=${pkceChallenge(verifier)}&state=x`]) {
    assert.equal((await fetch(`${s.root}/api/auth/google/start?${query}`, { redirect: 'manual' })).status, 400);
  }
  assert.equal((await s.call('POST', '/auth/google/exchange', { body: { code: 'nope', codeVerifier: 'short' } })).status, 400);
});

const signIn = async (s, email) => (await s.call('POST', '/auth/login', { body: { email, password: 'secret-pass' } })).json.token;

test('a parent sees only their own children, with class, attendance and balance', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const teacher = await signIn(s, 'teacher@example.test');
  await s.call('PUT', '/classes/10/attendance', { token: teacher, body: { date: '2026-09-13', records: [{ studentId: 100, status: 'present' }] } });

  const family = await s.call('GET', '/family', { token: await signIn(s, 'parent@example.test') });
  assert.equal(family.status, 200);
  assert.deepEqual(family.json.children.map((c) => c.name), ['Ana', 'Dan']);
  const [ana, dan] = family.json.children;
  assert.equal(ana.statusLabel, 'Enrolled');
  assert.equal(ana.class.name, 'Grade 2');
  assert.deepEqual(ana.class.catechists, ['Teacher']);
  assert.equal(ana.class.catechists.some((c) => typeof c !== 'string'), false, 'no teacher contact details');
  assert.deepEqual(ana.attendance, { present: 1, absent: 0 });
  assert.equal(dan.class, null, 'an application still in review has no class yet');
  assert.equal(family.json.payments.balance, 100);
  assert.equal(family.json.payments.totalPaid, 50);
  assert.equal(family.json.payments.history[0].date, '2026-09-01');
  assert.deepEqual(family.json.payments.history[0].students, ['Ana']);
});

test('parents and teachers share class conversations under the website\'s permission rules', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const parent = await signIn(s, 'parent@example.test');
  const teacher = await signIn(s, 'teacher@example.test');
  const other = await signIn(s, 'other@example.test');
  const key = () => crypto.randomUUID();

  const parentView = await s.call('GET', '/conversations', { token: parent });
  assert.deepEqual(parentView.json.contacts.map((c) => [c.classId, c.parentId]), [[10, 2]]);
  assert.equal((await s.call('POST', '/conversations/messages', { token: parent, body: { classId: 12, parentId: 4, body: 'hi', submissionKey: key() } })).status, 403);
  assert.equal((await s.call('POST', '/conversations/messages', { token: parent, body: { classId: 10, parentId: 2, body: '  ', submissionKey: key() } })).status, 400);

  const posted = await s.call('POST', '/conversations/messages', { token: parent, body: { classId: 10, parentId: 2, body: 'Ana will be late', submissionKey: key() } });
  assert.equal(posted.status, 200);
  assert.deepEqual(s.messaging.comm.notified[0], [1], 'the class teacher is notified');

  const teacherList = await s.call('GET', '/conversations', { token: teacher });
  assert.deepEqual(teacherList.json.conversations.map((c) => [c.id, c.parentId]), [[posted.json.conversationId, 2]]);
  assert.deepEqual(teacherList.json.contacts.map((c) => c.parentId), [2]);
  assert.equal((await s.call('GET', '/conversations', { token: other })).json.conversations.length, 0);
  assert.equal((await s.call('GET', `/conversations/${posted.json.conversationId}`, { token: other })).status, 404);

  await s.call('POST', '/conversations/messages', { token: teacher, body: { classId: 10, parentId: 2, body: 'Thanks!', submissionKey: key() } });
  const thread = await s.call('GET', `/conversations/${posted.json.conversationId}`, { token: parent });
  assert.equal(thread.json.canReply, true);
  assert.deepEqual(thread.json.messages.map((m) => [m.body, m.mine, m.fromStaff]), [['Ana will be late', true, false], ['Thanks!', false, true]]);
  assert.deepEqual(s.messaging.comm.notified[1], [2], 'the family is notified of the reply');
});

test('deleting an account in the app anonymizes it, signs out every device and notifies the office', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const phone = await signIn(s, 'teacher@example.test');
  const tablet = await signIn(s, 'teacher@example.test');
  const parent = await signIn(s, 'parent@example.test');

  assert.equal((await s.call('POST', '/account/delete', { token: phone, body: {} })).status, 400, 'needs explicit confirmation');
  assert.equal((await s.call('POST', '/account/delete', { token: phone, body: { confirm: 'yes' } })).status, 400);
  assert.equal((await s.call('POST', '/account/delete', { body: { confirm: 'DELETE' } })).status, 401);

  const deleted = await s.call('POST', '/account/delete', { token: phone, body: { confirm: 'DELETE' } });
  assert.equal(deleted.status, 200);
  const user = s.fake.state.users.find((u) => u.id === 1);
  assert.equal(user.account_status, 'deleted');
  assert.equal(user.email, 'deleted-user-1@deleted.invalid');
  assert.equal(user.full_name, null);
  assert.equal(user.password_hash, null);
  assert.deepEqual(s.fake.state.removedAssignments, [1], 'removed from the classes they taught');
  assert.deepEqual(s.fake.state.removedPreferences, [1]);

  assert.equal((await s.call('GET', '/me', { token: phone })).status, 401);
  assert.equal((await s.call('GET', '/me', { token: tablet })).status, 401, 'every device is signed out');
  assert.equal((await s.call('GET', '/me', { token: parent })).status, 200, 'other accounts are untouched');
  assert.equal((await s.call('POST', '/auth/login', { body: { email: 'teacher@example.test', password: 'secret-pass' } })).status, 401);

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(s.deletionNotices, [{ id: 1, name: 'Teacher', email: 'teacher@example.test', role: 'catechist' }]);
});

test('the only administrator cannot delete their account', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const admin = await signIn(s, 'admin@example.test');
  const refused = await s.call('POST', '/account/delete', { token: admin, body: { confirm: 'DELETE' } });
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /only administrator/);
  assert.equal(s.fake.state.users.find((u) => u.id === 6).account_status, undefined);

  s.fake.state.users.push({ id: 7, email: 'admin2@example.test', role: 'admin', is_active: 1 });
  assert.equal((await s.call('POST', '/account/delete', { token: admin, body: { confirm: 'DELETE' } })).status, 200);
});
