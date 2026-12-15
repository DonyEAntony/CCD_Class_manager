// JSON API for the Faith Formation iOS app (see ios/README.md).
//
// Any active account can sign in. What it can reach depends on its role, the same as
// on the website: catechists and staff get their classes (roster, attendance, schedule,
// emailing families); parents get their own children, class schedules, attendance and
// payment balance. Both can use the two-way class conversations from /messages.
//
// The web app authenticates with a cookie session; a native app instead signs in once
// and sends `Authorization: Bearer <token>` on every request. Only a SHA-256 hash of each
// token is stored, so a database leak does not hand out working tokens. Everything a
// catechist can do here they can already do on the class detail page — this module
// reuses app.js's own roster, schedule and attendance helpers (injected below) rather
// than re-implementing them, so both clients always agree on who is in a class.
const crypto = require('crypto');
const express = require('express');
const { getDashboardPayments } = require('./dashboard-payments');
const { canRead, canWrite, postFamilyMessage, validateMessage } = require('./communications');

const TEACHING_ROLES = new Set(['admin', 'catechist', 'family_faith_leader']);
const TOKEN_TTL_DAYS = 90;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ATTENDANCE_STATUSES = new Set(['present', 'absent', 'unmarked']);
const MAX_LOGIN_FAILURES = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
// Sign in with Google: the app opens /auth/google/start in a private browser sheet, the
// server's normal Google login runs, and the callback hands the app a one-time code via
// this custom URL scheme. The code only works together with the PKCE verifier the app
// kept to itself, so another app that grabs the link cannot use it.
const APP_CALLBACK_URL = 'ccdcatechist://auth';
const GOOGLE_PENDING_TTL_MS = 10 * 60 * 1000;
const AUTH_CODE_TTL_MINUTES = 2;
const PKCE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const APP_STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const STAFF_ONLY_MESSAGE = 'This part of the app is for catechists and parish staff.';
// Registrations a parent sees as their children's current enrollment (as on the dashboard).
const ACTIVE_CHILD_STATUSES = new Set(['in_progress', 'conditionally_accepted', 'admitted']);
const CHILD_STATUS_LABELS = {
  in_progress: 'Registration received',
  conditionally_accepted: 'Conditionally accepted',
  admitted: 'Enrolled',
};
const SUBMISSION_KEY_PATTERN = /^[a-f0-9-]{36}$/;

const validDate = (value) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
};
const dateOnly = (value) => validDate(value)?.toISOString().slice(0, 10) ?? null;
const isoTime = (value) => validDate(value)?.toISOString() ?? null;

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const createToken = () => crypto.randomBytes(32).toString('base64url');

const ensureSchema = async (db) => {
  await db.prepare(`CREATE TABLE IF NOT EXISTS mobile_api_tokens (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    device_name VARCHAR(120) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at DATETIME NULL,
    expires_at DATETIME NOT NULL,
    INDEX idx_mobile_tokens_user (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS mobile_auth_codes (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    code_hash CHAR(64) NOT NULL UNIQUE,
    code_challenge VARCHAR(128) NOT NULL,
    expires_at DATETIME NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`).run();
};

// PKCE S256: the challenge is base64url(sha256(verifier)).
const pkceChallenge = (verifier) => crypto.createHash('sha256').update(verifier).digest('base64url');

const timingSafeEqualStrings = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

const appCallbackUrl = (params) => `${APP_CALLBACK_URL}?${new URLSearchParams(params).toString()}`;

// Validates a batch of attendance marks from the app. Returns the cleaned list, or null
// when anything in it is malformed (the whole batch is then rejected, never half-applied).
const parseAttendanceBatch = (body) => {
  const date = typeof body?.date === 'string' ? body.date : '';
  if (!DATE_PATTERN.test(date) || !Array.isArray(body?.records) || body.records.length > 500) return null;
  const records = [];
  for (const record of body.records) {
    const studentId = Number(record?.studentId);
    if (!Number.isInteger(studentId) || studentId <= 0 || !ATTENDANCE_STATUSES.has(record?.status)) return null;
    records.push({ studentId, status: record.status });
  }
  return { date, records };
};

// Simple in-memory brute-force guard for the password endpoint (per email and per IP).
const createLoginLimiter = (now = () => Date.now()) => {
  const failures = new Map();
  const prune = (key) => {
    const recent = (failures.get(key) || []).filter((t) => now() - t < LOGIN_WINDOW_MS);
    if (recent.length) failures.set(key, recent); else failures.delete(key);
    return recent;
  };
  return {
    blocked: (keys) => keys.some((key) => prune(key).length >= MAX_LOGIN_FAILURES),
    fail: (keys) => keys.forEach((key) => failures.set(key, [...prune(key), now()])),
    reset: (keys) => keys.forEach((key) => failures.delete(key)),
  };
};

const publicUser = (user) => ({
  id: user.id,
  email: user.email,
  fullName: user.full_name || '',
  role: user.role,
  isStaff: TEACHING_ROLES.has(user.role),
});

const createMobileApi = ({
  db, bcrypt, helpers, googleConfigured = () => false, googleStartPath = '/auth/google',
  notifyAccountDeleted = () => {},
}) => {
  const {
    getCcdClasses, getClassRoster, getCombinedPartnerClass, getEnrolledRegistrationIds,
    getActiveAdultRegistrations, getActiveFamilyFaithRegistrations, getClassSessionDates,
    getUpcomingSessionDates, formatSessionDateValue, getClassLabel, isClassCatechist,
    calculateAge, isPendingAcceptance, sendClassMessageEmail,
    findClassForStudentReg, getGradeLabel, registrationPayments,
    getCommunicationStore, getCommunicationGroups,
  } = helpers;
  const limiter = createLoginLimiter();

  const issueToken = async (user, rawDeviceName) => {
    const token = createToken();
    const deviceName = typeof rawDeviceName === 'string' ? rawDeviceName.slice(0, 120) : null;
    await db.prepare(`INSERT INTO mobile_api_tokens (user_id, token_hash, device_name, expires_at)
      VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ${TOKEN_TTL_DAYS} DAY))`).run(user.id, hashToken(token), deviceName);
    await db.prepare('UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
    return { token, user: publicUser(user) };
  };

  // Called from the website's /auth/google/callback (app.js). Returns the pending app
  // sign-in for this browser session, if any, removing it so it cannot be replayed.
  const takePendingGoogle = (req) => {
    const pending = req.session?.mobileGoogle;
    if (!pending) return null;
    delete req.session.mobileGoogle;
    return Date.now() - pending.startedAt < GOOGLE_PENDING_TTL_MS ? pending : null;
  };

  // Step 2: Google has identified the user; send the app a one-time code (or an error).
  const finishGoogle = async (res, pending, user, failureMessage) => {
    if (!user) return res.redirect(appCallbackUrl({ state: pending.state, error: failureMessage || 'Google sign-in failed.' }));
    if (db.isDeletedAccount(user) || !Number(user.is_active)) {
      return res.redirect(appCallbackUrl({ state: pending.state, error: 'This account is no longer active.' }));
    }
    const code = createToken();
    await db.prepare(`INSERT INTO mobile_auth_codes (user_id, code_hash, code_challenge, expires_at)
      VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ${AUTH_CODE_TTL_MINUTES} MINUTE))`).run(user.id, hashToken(code), pending.challenge);
    await db.prepare('DELETE FROM mobile_auth_codes WHERE expires_at < NOW()').run();
    return res.redirect(appCallbackUrl({ state: pending.state, code }));
  };
  const router = express.Router();
  router.use(express.json({ limit: '200kb' }));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

  const requireToken = wrap(async (req, res, next) => {
    const match = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
    if (!match) return res.status(401).json({ error: 'Sign in required.' });
    const row = await db.prepare(`
      SELECT t.id AS token_id, u.* FROM mobile_api_tokens t
      JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.expires_at > NOW()
    `).get(hashToken(match[1]));
    if (!row || db.isDeletedAccount(row) || Number(row.is_active) === 0) {
      return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    }
    await db.prepare('UPDATE mobile_api_tokens SET last_used_at = NOW() WHERE id = ?').run(row.token_id);
    req.tokenId = row.token_id;
    req.user = row;
    return next();
  });

  const requireStaff = (req, res, next) => (TEACHING_ROLES.has(req.user.role)
    ? next() : res.status(403).json({ error: STAFF_ONLY_MESSAGE }));

  // Registrations and classes are loaded once per request, then each class's roster is
  // derived from them — the class list would otherwise re-query every table per class.
  const loadRosterData = async () => {
    const [allClasses, studentRegs, enrolled, adultRegs, familyRegs] = await Promise.all([
      getCcdClasses(),
      db.prepare('SELECT * FROM student_registrations WHERE archived_at IS NULL').all(),
      getEnrolledRegistrationIds(),
      getActiveAdultRegistrations(),
      getActiveFamilyFaithRegistrations(),
    ]);
    return { allClasses, studentRegs, enrolled, adultRegs, familyRegs };
  };

  const canTeach = (user, ccdClass) => user.role === 'admin' || isClassCatechist(ccdClass, user.id);

  // One class plus its combined partner (two sections meeting as one room), with the
  // merged roster. Each row keeps its real owning class id for writes.
  const buildClass = (data, ccdClass) => {
    const partner = getCombinedPartnerClass(ccdClass, data.allClasses);
    const rosterFor = (c) => getClassRoster(c, data.studentRegs, data.enrolled, data.adultRegs, data.familyRegs, data.allClasses)
      .map((r) => ({ ...r, sourceClassId: c.id }));
    const roster = [...rosterFor(ccdClass), ...(partner ? rosterFor(partner) : [])]
      .sort((a, b) => (a.student_full_name || '').localeCompare(b.student_full_name || ''));
    return { ccdClass, partner, roster, classIds: partner ? [ccdClass.id, partner.id] : [ccdClass.id] };
  };

  const loadClass = async (user, classId) => {
    const data = await loadRosterData();
    const ccdClass = data.allClasses.find((c) => c.id === classId);
    if (!ccdClass || !canTeach(user, ccdClass)) return null;
    return buildClass(data, ccdClass);
  };

  const loadSessions = async (ccdClass) => {
    const stored = await getClassSessionDates(ccdClass.id);
    if (stored.length) {
      return stored.map((s) => ({ date: formatSessionDateValue(s.date), eventType: s.eventType, description: s.description }));
    }
    return getUpcomingSessionDates(ccdClass.class_time).map((d) => ({
      date: formatSessionDateValue(d), eventType: 'class_day', description: '', tentative: true,
    }));
  };

  const pickNextSession = (sessions) => {
    const today = formatSessionDateValue(new Date());
    return (sessions.find((s) => s.date >= today) || sessions[sessions.length - 1] || null);
  };

  const classSummary = (ccdClass, partner) => ({
    id: ccdClass.id,
    name: getClassLabel(ccdClass),
    combinedWith: partner ? getClassLabel(partner) : null,
    kind: ccdClass.classKind === 'adult' ? 'adult' : 'children',
    classTime: ccdClass.class_time || '',
    classroom: ccdClass.classroom || '',
    catechists: (ccdClass.catechists || []).map((c) => ({
      id: c.id, name: c.name || c.email, email: c.email || '', phone: c.phone || '', role: c.role,
    })),
  });

  router.post('/auth/login', wrap(async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const keys = [`email:${email}`, `ip:${req.ip}`];
    if (limiter.blocked(keys)) {
      return res.status(429).json({ error: 'Too many sign-in attempts. Please wait a few minutes and try again.' });
    }
    const user = email ? await db.prepare('SELECT * FROM users WHERE email = ?').get(email) : null;
    const valid = user && user.password_hash && bcrypt.compareSync(password, user.password_hash);
    if (!valid || db.isDeletedAccount(user) || !Number(user.is_active)) {
      limiter.fail(keys);
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    if (Number(user.must_change_password) === 1) {
      return res.status(403).json({ error: 'Please sign in on the website once to set a new password, then try again.' });
    }
    limiter.reset(keys);
    return res.json(await issueToken(user, req.body?.deviceName));
  }));

  // Step 1 of Sign in with Google. Remembers the app's PKCE challenge and state in the
  // (private, per-sheet) browser session, then hands off to the website's Google login.
  router.get('/auth/google/start', (req, res) => {
    const challenge = typeof req.query.code_challenge === 'string' ? req.query.code_challenge : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!PKCE_PATTERN.test(challenge) || !APP_STATE_PATTERN.test(state)) {
      return res.status(400).send('Invalid sign-in request.');
    }
    if (!googleConfigured()) {
      return res.redirect(appCallbackUrl({ state, error: 'Sign in with Google is not set up on this server.' }));
    }
    req.session.mobileGoogle = { challenge, state, startedAt: Date.now() };
    return req.session.save((error) => (error ? res.status(500).send('Could not start sign-in.') : res.redirect(googleStartPath)));
  });

  // Step 3: the app trades the one-time code plus its PKCE verifier for an API token.
  router.post('/auth/google/exchange', wrap(async (req, res) => {
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const verifier = typeof req.body?.codeVerifier === 'string' ? req.body.codeVerifier : '';
    if (!code || !PKCE_PATTERN.test(verifier)) return res.status(400).json({ error: 'Invalid sign-in request.' });
    const row = await db.prepare(
      'SELECT id, user_id, code_challenge FROM mobile_auth_codes WHERE code_hash = ? AND expires_at > NOW()'
    ).get(hashToken(code));
    // Single use: the code is deleted whether or not the verifier matches.
    if (row) await db.prepare('DELETE FROM mobile_auth_codes WHERE id = ?').run(row.id);
    if (!row || !timingSafeEqualStrings(pkceChallenge(verifier), row.code_challenge)) {
      return res.status(401).json({ error: 'This sign-in link has expired. Please try again.' });
    }
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
    if (!user || db.isDeletedAccount(user) || !Number(user.is_active)) {
      return res.status(401).json({ error: 'This account is no longer active.' });
    }
    return res.json(await issueToken(user, req.body?.deviceName));
  }));

  router.post('/auth/logout', requireToken, wrap(async (req, res) => {
    await db.prepare('DELETE FROM mobile_api_tokens WHERE id = ?').run(req.tokenId);
    res.json({ ok: true });
  }));

  router.get('/me', requireToken, (req, res) => res.json({ user: publicUser(req.user) }));

  router.get('/classes', requireToken, requireStaff, wrap(async (req, res) => {
    const data = await loadRosterData();
    const classes = [];
    for (const ccdClass of data.allClasses.filter((c) => canTeach(req.user, c))) {
      const { partner, roster } = buildClass(data, ccdClass);
      classes.push({
        ...classSummary(ccdClass, partner),
        studentCount: roster.length,
        nextSession: pickNextSession(await loadSessions(ccdClass)),
      });
    }
    res.json({ classes });
  }));

  router.get('/classes/:id', requireToken, requireStaff, wrap(async (req, res) => {
    const loaded = await loadClass(req.user, Number.parseInt(req.params.id, 10));
    if (!loaded) return res.status(404).json({ error: 'Class not found.' });
    const { ccdClass, partner, roster, classIds } = loaded;
    const sessions = await loadSessions(ccdClass);
    const requested = typeof req.query.date === 'string' && DATE_PATTERN.test(req.query.date) ? req.query.date : null;
    const selectedDate = requested || pickNextSession(sessions)?.date || formatSessionDateValue(new Date());
    const placeholders = classIds.map(() => '?').join(',');

    const attendanceRows = await db.prepare(
      `SELECT student_registration_id, session_date, status FROM ccd_class_attendance WHERE ccd_class_id IN (${placeholders})`
    ).all(...classIds);
    const tableRows = await db.prepare(
      `SELECT student_registration_id, table_number FROM ccd_class_table_assignments WHERE ccd_class_id IN (${placeholders})`
    ).all(...classIds);
    const tableByStudent = new Map(tableRows.map((row) => [row.student_registration_id, row.table_number]));

    const today = formatSessionDateValue(new Date());
    const pastDates = new Set(sessions.filter((s) => !s.tentative && s.date <= today).map((s) => s.date));
    const statusByKey = new Map();
    const statsByStudent = new Map();
    attendanceRows.forEach((row) => {
      const date = formatSessionDateValue(new Date(row.session_date));
      statusByKey.set(`${row.student_registration_id}|${date}`, row.status);
      if (!pastDates.has(date)) return;
      const stats = statsByStudent.get(row.student_registration_id) || { present: 0, absent: 0 };
      stats[row.status] = (stats[row.status] || 0) + 1;
      statsByStudent.set(row.student_registration_id, stats);
    });

    res.json({
      class: classSummary(ccdClass, partner),
      sessions,
      selectedDate,
      students: roster.map((r) => {
        const stats = statsByStudent.get(r.id) || { present: 0, absent: 0 };
        return {
          id: r.id,
          name: r.student_full_name || '',
          age: calculateAge(r.student_dob),
          birthday: typeof r.student_dob === 'string' ? r.student_dob.slice(0, 10) : null,
          parentName: r.parent_name || '',
          relationship: r.primary_contact_relationship || '',
          email: r.primary_contact_email || r.email || '',
          phone: r.primary_contact_phone || '',
          notes: r.disabilities_comments || '',
          pending: isPendingAcceptance(r),
          altarServer: Boolean(r.is_altar_server),
          table: tableByStudent.get(r.id) ?? null,
          status: statusByKey.get(`${r.id}|${selectedDate}`) || 'unmarked',
          presentCount: stats.present,
          absentCount: stats.absent,
          attendanceRate: pastDates.size ? Math.round((stats.present / pastDates.size) * 100) : null,
        };
      }),
    });
  }));

  // Saves a whole session's marks at once (the app queues taps while offline and sends
  // them together). Each mark is filed under the student's real owning class so data
  // stays correct if a combined class is later split, same as the web route.
  router.put('/classes/:id/attendance', requireToken, requireStaff, wrap(async (req, res) => {
    const loaded = await loadClass(req.user, Number.parseInt(req.params.id, 10));
    if (!loaded) return res.status(404).json({ error: 'Class not found.' });
    const batch = parseAttendanceBatch(req.body);
    if (!batch) return res.status(400).json({ error: 'Invalid attendance data.' });
    const ownerById = new Map(loaded.roster.map((r) => [r.id, r.sourceClassId]));
    if (batch.records.some((r) => !ownerById.has(r.studentId))) {
      return res.status(400).json({ error: 'A student in this update is not on the class roster.' });
    }
    await db.transaction(async (tx) => {
      for (const { studentId, status } of batch.records) {
        const ownerClassId = ownerById.get(studentId);
        if (status === 'unmarked') {
          await tx.prepare('DELETE FROM ccd_class_attendance WHERE ccd_class_id = ? AND student_registration_id = ? AND session_date = ?')
            .run(ownerClassId, studentId, batch.date);
        } else {
          await tx.prepare(`INSERT INTO ccd_class_attendance (ccd_class_id, student_registration_id, session_date, status, marked_by)
            VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE status = VALUES(status), marked_by = VALUES(marked_by)`)
            .run(ownerClassId, studentId, batch.date, status, req.user.id);
        }
      }
    });
    res.json({ ok: true, saved: batch.records.length });
  }));

  // Emails the families of the selected students (one Bcc'd message, copy to the sender),
  // mirroring the web compose dialog's default plain-text mode.
  router.post('/classes/:id/message', requireToken, requireStaff, wrap(async (req, res) => {
    const loaded = await loadClass(req.user, Number.parseInt(req.params.id, 10));
    if (!loaded) return res.status(404).json({ error: 'Class not found.' });
    const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim().slice(0, 200) : '';
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message || message.length > 10000) return res.status(400).json({ error: 'Please enter a message.' });
    const ids = new Set((Array.isArray(req.body?.studentIds) ? req.body.studentIds : []).map(Number));
    const selected = loaded.roster.filter((r) => ids.has(r.id));
    if (!selected.length) return res.status(400).json({ error: 'Select at least one student.' });

    const recipients = new Map();
    selected.forEach((r) => [r.primary_contact_email, r.email].forEach((raw) => {
      const email = (raw || '').trim();
      if (email) recipients.set(email.toLowerCase(), email);
    }));
    const missing = selected.filter((r) => !(r.primary_contact_email || '').trim() && !(r.email || '').trim())
      .map((r) => r.student_full_name);
    if (!recipients.size) return res.status(400).json({ error: 'None of the selected students have a contact email on file.' });

    const bcc = [...recipients.values()];
    const result = await sendClassMessageEmail({
      to: req.user.email,
      bcc: bcc.join(', '),
      subject,
      message,
      senderName: req.user.full_name || req.user.email,
      replyTo: req.user.email || undefined,
      attachments: [],
    });
    if (!result?.delivered) return res.status(502).json({ error: 'The message could not be sent. Please try again later.' });
    const rejected = new Set((result.rejected || []).map((a) => String(a).toLowerCase()));
    res.json({ ok: true, sentCount: bcc.filter((a) => !rejected.has(a.toLowerCase())).length, missingEmail: missing });
  }));


  // ---- Parents -------------------------------------------------------------------

  // A parent's children (their own registrations only, as on the website dashboard),
  // each child's class, upcoming class days and attendance, plus the family balance.
  router.get('/family', requireToken, wrap(async (req, res) => {
    const registrations = await db.prepare(
      'SELECT * FROM student_registrations WHERE user_id = ? AND archived_at IS NULL ORDER BY student_full_name ASC'
    ).all(req.user.id);
    const allClasses = await getCcdClasses();
    const today = formatSessionDateValue(new Date());

    const children = [];
    for (const reg of registrations.filter((r) => ACTIVE_CHILD_STATUSES.has(r.status))) {
      // Only an accepted child is placed in a class; an application still in review
      // shows its status without a class, schedule or teachers.
      const accepted = reg.status !== 'in_progress';
      const ccdClass = accepted ? findClassForStudentReg(reg, allClasses) : null;
      let upcoming = [];
      let present = 0;
      let absent = 0;
      if (ccdClass) {
        const sessions = await loadSessions(ccdClass);
        upcoming = sessions.filter((item) => item.date >= today).slice(0, 8);
        const pastDates = new Set(sessions.filter((item) => !item.tentative && item.date <= today).map((item) => item.date));
        const rows = await db.prepare(
          'SELECT session_date, status FROM ccd_class_attendance WHERE ccd_class_id = ? AND student_registration_id = ?'
        ).all(ccdClass.id, reg.id);
        rows.forEach((row) => {
          if (!pastDates.has(formatSessionDateValue(new Date(row.session_date)))) return;
          if (row.status === 'present') present += 1;
          if (row.status === 'absent') absent += 1;
        });
      }
      children.push({
        id: reg.id,
        name: reg.student_full_name || '',
        grade: getGradeLabel(reg),
        status: reg.status,
        statusLabel: CHILD_STATUS_LABELS[reg.status] || reg.status,
        schoolYear: reg.school_year || '',
        class: ccdClass ? {
          id: ccdClass.id,
          name: getClassLabel(ccdClass),
          classTime: ccdClass.class_time || '',
          classroom: ccdClass.classroom || '',
          catechists: (ccdClass.catechists || []).map((c) => c.name || 'Catechist'),
        } : null,
        upcomingSessions: upcoming,
        attendance: { present, absent },
      });
    }

    const summary = getDashboardPayments(registrations, req.user.id, await registrationPayments(db, req.user.id));
    res.json({
      children,
      payments: {
        // null when the office still has to confirm the family's charges (see
        // dashboard-payments.js); the app then says so instead of showing a number.
        balance: summary.balance,
        totalPaid: summary.totalRecorded,
        needsOfficeReview: summary.issues.length > 0,
        years: summary.years.map((year) => ({ schoolYear: year.year, fees: year.fees, paid: year.paid, balance: year.balance })),
        history: summary.payments.map((payment) => ({
          id: String(payment.id),
          amount: payment.amount,
          date: dateOnly(payment.date),
          method: payment.method || '',
          students: payment.names,
        })),
      },
    });
  }));

  // ---- Messages (parents and staff) -------------------------------------------------
  // The same class conversations as the website's /messages page, with the same
  // permission rules (communications.js canRead/canWrite).

  const loadMessaging = async () => ({ store: getCommunicationStore(), groups: await getCommunicationGroups() });

  router.get('/conversations', requireToken, wrap(async (req, res) => {
    const { store, groups } = await loadMessaging();
    const groupById = new Map(groups.map((group) => [group.id, group]));
    const rows = await store.list(req.user);
    const manages = (group) => req.user.role === 'admin' || group.teachers.some((t) => t.id === req.user.id);
    res.json({
      conversations: rows
        .filter((row) => canRead(req.user, row, groupById.get(row.class_id)))
        .map((row) => ({
          id: row.id,
          classId: row.class_id,
          parentId: row.parent_id,
          classLabel: groupById.get(row.class_id).label,
          familyName: row.parent_name || 'Family',
          preview: row.preview || '',
          updatedAt: isoTime(row.updated_at),
          unread: Number(row.unread) || 0,
        })),
      // Who this user can start a conversation with: a parent writes to each of their
      // children's class teams; staff write to the families in classes they teach.
      contacts: groups.flatMap((group) => group.families
        .filter((family) => family.id === req.user.id || manages(group))
        .map((family) => ({
          classId: group.id,
          parentId: family.id,
          label: family.id === req.user.id ? group.label : `${family.name} (${family.members.join(', ')})`,
          detail: family.id === req.user.id ? `Class team · ${family.members.join(', ')}` : group.label,
        }))),
    });
  }));

  router.get('/conversations/:id', requireToken, wrap(async (req, res) => {
    const { store, groups } = await loadMessaging();
    const conversation = await store.conversation(Number.parseInt(req.params.id, 10) || 0);
    const group = groups.find((item) => item.id === conversation?.class_id);
    if (!canRead(req.user, conversation, group)) return res.status(404).json({ error: 'Conversation not found.' });
    const messages = await store.messages(conversation.id);
    if (messages.length) await store.markRead(conversation.id, req.user.id, messages[messages.length - 1].id);
    res.json({
      id: conversation.id,
      classId: conversation.class_id,
      parentId: conversation.parent_id,
      classLabel: group.label,
      familyName: conversation.parent_name || 'Family',
      canReply: canWrite(req.user, conversation, group),
      messages: messages.map((message) => ({
        id: message.id,
        body: message.body,
        senderName: message.sender_name || '',
        fromStaff: TEACHING_ROLES.has(message.sender_role),
        mine: message.sender_id === req.user.id,
        createdAt: message.created_at,
      })),
    });
  }));

  // Posts to a family's class conversation, creating it on first use. submissionKey (a
  // UUID the app generates per message) makes a retried send land only once.
  router.post('/conversations/messages', requireToken, wrap(async (req, res) => {
    const classId = Number(req.body?.classId);
    const parentId = Number(req.body?.parentId);
    const body = req.body?.body;
    const submissionKey = typeof req.body?.submissionKey === 'string' ? req.body.submissionKey.toLowerCase() : '';
    if (!validateMessage(body) || !SUBMISSION_KEY_PATTERN.test(submissionKey)) {
      return res.status(400).json({ error: 'Enter a message of 1–5,000 characters.' });
    }
    const { store, groups } = await loadMessaging();
    const group = groups.find((item) => item.id === classId);
    const conversation = { class_id: classId, parent_id: parentId };
    if (!group || !canWrite(req.user, conversation, group)) {
      return res.status(403).json({ error: 'This conversation is not available for messaging.' });
    }
    const id = await postFamilyMessage({ store, user: req.user, conversation, group, body, submissionKey });
    res.json({ conversationId: id });
  }));


  // ---- Account deletion (App Store guideline 5.1.1(v)) ------------------------------
  //
  // Deletes the signed-in account. Registrations, attendance, payment and message records
  // stay as parish records (other tables reference users.id, and the privacy policy says
  // sacramental records may be kept), but the account itself is anonymized: name, phone,
  // password and Google link are removed and the email is replaced, so it can never be
  // signed into or reactivated (the website's Google sign-in reactivates soft-deleted
  // accounts by email), and the address is free for a brand-new account. Every app sign-in
  // is revoked; web sessions end on their next request (requireAuth rejects deleted users).
  // The office is emailed so it can review the records left behind.
  router.post('/account/delete', requireToken, wrap(async (req, res) => {
    if (req.body?.confirm !== 'DELETE') {
      return res.status(400).json({ error: 'Please confirm that you want to delete your account.' });
    }
    const user = req.user;
    if (user.role === 'admin') {
      const others = await db.prepare(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND id <> ?
        AND is_active = 1 AND COALESCE(account_status, 'active') <> 'deleted'`).get(user.id);
      if (!Number(others?.count)) {
        return res.status(409).json({ error: 'You are the only administrator. Make someone else an administrator on the website before deleting your account.' });
      }
    }
    const former = { id: user.id, name: user.full_name || '', email: user.email, role: user.role };
    await db.transaction(async (tx) => {
      await tx.prepare(`UPDATE users SET is_active = 0, account_status = 'deleted', email = ?,
          full_name = NULL, first_name = NULL, last_name = NULL, phone = NULL,
          password_hash = NULL, provider = 'local', provider_id = NULL, must_change_password = 0,
          email_verification_token = NULL, email_verification_expires_at = NULL,
          password_reset_token = NULL, password_reset_expires_at = NULL
        WHERE id = ?`).run(`deleted-user-${user.id}@deleted.invalid`, user.id);
      await tx.prepare('DELETE FROM mobile_api_tokens WHERE user_id = ?').run(user.id);
      await tx.prepare('DELETE FROM mobile_auth_codes WHERE user_id = ?').run(user.id);
      await tx.prepare('DELETE FROM ccd_class_catechists WHERE catechist_user_id = ?').run(user.id);
      await tx.prepare('DELETE FROM communication_preferences WHERE user_id = ?').run(user.id);
    });
    // Fire-and-forget: the deletion is done whether or not the email goes out.
    Promise.resolve().then(() => notifyAccountDeleted(former))
      .catch((error) => console.error('[mobile-api] Account deletion notice failed:', error.code || error.name));
    res.json({ ok: true });
  }));

  router.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  // eslint-disable-next-line no-unused-vars
  router.use((error, req, res, _next) => {
    if (error?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    console.error('[mobile-api]', error);
    return res.status(500).json({ error: 'Something went wrong on the server.' });
  });

  return { router, takePendingGoogle, finishGoogle };
};

module.exports = { createMobileApi, ensureSchema, parseAttendanceBatch, createLoginLimiter, hashToken, pkceChallenge };
