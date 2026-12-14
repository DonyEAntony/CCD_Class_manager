// JSON API for the "CCD Catechist" iOS app (see ios/README.md).
//
// The web app authenticates with a cookie session; a native app instead signs in once
// and sends `Authorization: Bearer <token>` on every request. Only a SHA-256 hash of each
// token is stored, so a database leak does not hand out working tokens. Everything a
// catechist can do here they can already do on the class detail page — this module
// reuses app.js's own roster, schedule and attendance helpers (injected below) rather
// than re-implementing them, so both clients always agree on who is in a class.
const crypto = require('crypto');
const express = require('express');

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
const NOT_STAFF_MESSAGE = 'This app is for catechists and parish staff. Parents can use the website.';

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
});

const createMobileApi = ({ db, bcrypt, helpers, googleConfigured = () => false, googleStartPath = '/auth/google' }) => {
  const {
    getCcdClasses, getClassRoster, getCombinedPartnerClass, getEnrolledRegistrationIds,
    getActiveAdultRegistrations, getActiveFamilyFaithRegistrations, getClassSessionDates,
    getUpcomingSessionDates, formatSessionDateValue, getClassLabel, isClassCatechist,
    calculateAge, isPendingAcceptance, sendClassMessageEmail,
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
    if (!TEACHING_ROLES.has(user.role)) {
      return res.redirect(appCallbackUrl({ state: pending.state, error: NOT_STAFF_MESSAGE }));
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
    if (!row || db.isDeletedAccount(row) || Number(row.is_active) === 0 || !TEACHING_ROLES.has(row.role)) {
      return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
    }
    await db.prepare('UPDATE mobile_api_tokens SET last_used_at = NOW() WHERE id = ?').run(row.token_id);
    req.tokenId = row.token_id;
    req.user = row;
    return next();
  });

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
    if (!TEACHING_ROLES.has(user.role)) {
      return res.status(403).json({ error: NOT_STAFF_MESSAGE });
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
    if (!TEACHING_ROLES.has(user.role)) return res.status(403).json({ error: NOT_STAFF_MESSAGE });
    return res.json(await issueToken(user, req.body?.deviceName));
  }));

  router.post('/auth/logout', requireToken, wrap(async (req, res) => {
    await db.prepare('DELETE FROM mobile_api_tokens WHERE id = ?').run(req.tokenId);
    res.json({ ok: true });
  }));

  router.get('/me', requireToken, (req, res) => res.json({ user: publicUser(req.user) }));

  router.get('/classes', requireToken, wrap(async (req, res) => {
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

  router.get('/classes/:id', requireToken, wrap(async (req, res) => {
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
  router.put('/classes/:id/attendance', requireToken, wrap(async (req, res) => {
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
  router.post('/classes/:id/message', requireToken, wrap(async (req, res) => {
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
