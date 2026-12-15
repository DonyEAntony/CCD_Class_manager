const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ejs = require('ejs');

// The App Store requires a public privacy policy URL (/privacy). This keeps the page
// rendering with only the locals every route has, and keeps its key facts in place.
test('privacy policy page renders without signing in', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'privacy.ejs'), {
    lang: 'en',
    t: (key) => ({ app_title: 'Saint Matthew Catholic Church' }[key] || key),
    user: null,
    currentPath: '/privacy',
    pendingNotifications: [],
    communicationUnread: 0,
    effectiveDate: 'December 15, 2026',
  });
  assert.match(html, /<h1[^>]*>Privacy Policy<\/h1>/);
  assert.match(html, /Effective December 15, 2026/);
  assert.match(html, /mailto:faithformation@saintmatthewcatholicchurch\.org/);
  assert.match(html, /no advertising, no\s+analytics and no third-party tracking/);
  assert.match(html, /Deleting your account in the app/);
  assert.match(html, /go to Account, then Delete Account/);
});
