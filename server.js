// Sixer Live server v7 (v6 accounts + in-app update fields) — config sync, SERVER accounts (mobile+password),
// admin password-reset codes, admin notifications, matches/BBB.
// SECURITY: passwords are only ever stored as salted scrypt hashes and are
// never returned. Login issues a random session token; only its SHA-256
// hash is stored (90-day expiry, revocable on logout/password change).
// This makes an ID survive app update AND uninstall/reinstall: the user
// just logs in again with the same mobile + same password, no new ID.
// Legacy users (registered before v6, profile on server but no password
// hash) claim their account once via /register with the same mobile+name,
// which sets their password hash; after that normal /login works forever.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { getMatches, getBBB } = require('./matches');
const PORT = process.env.PORT || 3000, ADMIN_KEY = process.env.ADMIN_KEY || '';
const DB = path.join(__dirname, 'data.json');
const UPDATE_DEFAULTS = { latestVersion: '5.9', latestVersionCode: 26, downloadUrl: 'https://personalbusiness7355-maker.github.io/sixer-live-download/SixerLive-v5.9-NEW.apk', updateMessage: '', forceUpdate: false };
let db = { config: { phase: 1, ads: false, premium: false, news: [], announcement: '', announcementMeta: null, announcements: [], ...UPDATE_DEFAULTS }, users: [] };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB, 'utf8'))); } catch (e) {}
if (!Array.isArray(db.users)) db.users = [];
if (!db.config || typeof db.config !== 'object') db.config = { phase: 1, ads: false, premium: false, news: [], announcement: '', announcementMeta: null, announcements: [] };
if (!Array.isArray(db.config.news)) db.config.news = [];
if (typeof db.config.announcement !== 'string') db.config.announcement = '';
if (!Array.isArray(db.config.announcements)) db.config.announcements = [];
if (!('announcementMeta' in db.config)) db.config.announcementMeta = null;
for (const k in UPDATE_DEFAULTS) if (!(k in db.config)) db.config[k] = UPDATE_DEFAULTS[k];
const save = () => { try { const t = DB + '.tmp'; fs.writeFileSync(t, JSON.stringify(db, null, 1)); fs.renameSync(t, DB); } catch (e) {} };
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,x-admin-key,Authorization,x-session-token', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
  res.end(JSON.stringify(obj));
};
const body = req => new Promise(r => {
  let d = '';
  req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
  req.on('end', () => { try { r(JSON.parse(d || '{}')); } catch (e) { r({}); } });
});
const isAdmin = req => !!ADMIN_KEY && req.headers['x-admin-key'] === ADMIN_KEY;
const cleanMobile = v => {
  let m = String(v || '').replace(/\D/g, '');
  if (m.length === 12 && m.startsWith('91')) m = m.slice(2);
  if (m.length === 11 && m.startsWith('0')) m = m.slice(1);
  return m;
};
const cleanStr = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 60);
// Only safe fields ever leave the server — no password, no hash, no reset hash.
const publicUser = u => ({
  name: u.name || '',
  mobile: u.mobile || '',
  favTeam: u.favTeam || '',
  referral: u.referral || '',          // code this user registered with (referred by)
  refCode: u.refCode || '',            // this user's own referral code
  at: u.at || u.created || null,       // join timestamp (ms)
  created: u.at || u.created || null,  // alias for older admin builds
  resetPending: !!(u.resetHash && u.resetExpires && u.resetExpires > Date.now()),
  passwordResetAt: u.passwordResetAt || null
});
const hashCode = (salt, mobile, code) =>
  crypto.createHash('sha256').update(salt + ':' + mobile + ':' + code).digest('hex');
// --- Server accounts: scrypt password hash + hashed session tokens ---
const hashPassword = pw => {
  const salt = crypto.randomBytes(16).toString('hex');
  return 'scrypt$' + salt + '$' + crypto.scryptSync(String(pw), salt, 64).toString('hex');
};
const verifyPassword = (pw, stored) => {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const given = crypto.scryptSync(String(pw), parts[1], 64);
    const want = Buffer.from(parts[2], 'hex');
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  } catch (e) { return false; }
};
const tokenHash = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const SESSION_MS = 90 * 24 * 3600 * 1000;
function issueSession(u) {
  const token = crypto.randomBytes(32).toString('hex');
  if (!Array.isArray(u.sessions)) u.sessions = [];
  u.sessions = u.sessions.filter(x => x && x.exp > Date.now()).slice(-4);
  u.sessions.push({ h: tokenHash(token), exp: Date.now() + SESSION_MS, at: Date.now() });
  return token;
}
function userForToken(req) {
  const raw = String(req.headers['x-session-token'] || req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
  if (!raw) return null;
  const h = tokenHash(raw);
  for (const u of db.users) {
    if (Array.isArray(u.sessions) && u.sessions.some(x => x.h === h && x.exp > Date.now())) return u;
  }
  return null;
}
// simple login rate limit: 10 failures / 15 min per mobile+IP
const loginFails = new Map();
const failKey = (req, mobile) => mobile + '|' + (req.socket && req.socket.remoteAddress || '');
function loginBlocked(req, mobile) {
  const e = loginFails.get(failKey(req, mobile));
  return !!(e && e.n >= 10 && Date.now() - e.first < 15 * 60 * 1000);
}
function loginFailed(req, mobile) {
  const k = failKey(req, mobile), e = loginFails.get(k);
  if (!e || Date.now() - e.first > 15 * 60 * 1000) loginFails.set(k, { n: 1, first: Date.now() });
  else e.n++;
}

// --- Admin notifications ---
// announcement stays a plain string so existing user apps keep showing it;
// announcementMeta {id,title,message,at} + announcements[] history are additive.
const cleanNotif = n => {
  if (!n || typeof n !== 'object') return null;
  const title = cleanStr(n.title, 120), message = cleanStr(n.message, 500);
  if (!title && !message) return null;
  const at = Number(n.at) > 0 ? Number(n.at) : Date.now();
  const id = cleanStr(n.id, 64) || ('n' + at.toString(36) + crypto.randomBytes(3).toString('hex'));
  return { id, title, message, at };
};
const notifText = n => n.title && n.message ? n.title + ' — ' + n.message : (n.title || n.message);

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') return send(res, 200, { ok: true });
  if (u.pathname === '/' || u.pathname === '/health')
    return send(res, 200, { ok: true, app: 'Sixer Live Server', version: 11, accounts: true, inAppUpdate: true, users: db.users.length, phase: db.config.phase, resetPassword: true, notifications: true, matches: true, bbb: true });
  if (u.pathname === '/config' && req.method === 'GET') return send(res, 200, db.config);
  if (u.pathname === '/config' && req.method === 'POST') {
    if (!isAdmin(req)) return send(res, 401, { error: 'admin key required' });
    const b = await body(req);
    const prev = db.config;
    const ads = b.ads === undefined ? !!prev.ads : !!b.ads;
    const premium = b.premium === undefined ? !!prev.premium : !!b.premium;
    let announcement = typeof prev.announcement === 'string' ? prev.announcement : '';
    let announcementMeta = prev.announcementMeta || null;
    let announcements = Array.isArray(prev.announcements) ? prev.announcements : [];
    // History replace (admin clear-history / delete sends the trimmed list).
    if (Array.isArray(b.announcements))
      announcements = b.announcements.map(cleanNotif).filter(Boolean).slice(0, 30);
    // Notification send: object announcement or announcementMeta {id,title,message,at}.
    const notif = cleanNotif(
      (b.announcement && typeof b.announcement === 'object') ? b.announcement : b.announcementMeta);
    if (notif) {
      announcement = notifText(notif);
      announcementMeta = notif;
      // If client sent explicit history (clear/delete), respect it exactly;
      // otherwise prepend the new notification to history.
      if (!Array.isArray(b.announcements))
        announcements = [notif].concat(announcements.filter(x => x.id !== notif.id)).slice(0, 30);
    } else if (typeof b.announcement === 'string') {
      announcement = b.announcement.slice(0, 620);
      if (!announcement) announcementMeta = null;
    }
    if (b.clearAnnouncement) { announcement = ''; announcementMeta = null; }
    // In-app update fields (admin-set; preserved when omitted, https URL only).
    const upd = {};
    upd.latestVersion = b.latestVersion !== undefined ? cleanStr(b.latestVersion, 20).replace(/^v/i,'') : (prev.latestVersion || UPDATE_DEFAULTS.latestVersion);
    upd.latestVersionCode = b.latestVersionCode !== undefined ? Math.max(0, parseInt(b.latestVersionCode,10)||0) : (Number(prev.latestVersionCode)||UPDATE_DEFAULTS.latestVersionCode);
    upd.downloadUrl = (typeof b.downloadUrl === 'string' && /^https:\/\//i.test(b.downloadUrl.trim()))
      ? b.downloadUrl.trim().slice(0,500) : (prev.downloadUrl || UPDATE_DEFAULTS.downloadUrl);
    upd.updateMessage = b.updateMessage !== undefined ? cleanStr(b.updateMessage, 300) : (prev.updateMessage || '');
    upd.forceUpdate = b.forceUpdate !== undefined ? !!b.forceUpdate : !!prev.forceUpdate;
    if (b.clearAnnouncementHistory) announcements = [];
    db.config = { phase: premium ? 3 : (ads ? 2 : 1), ads, premium,
      news: Array.isArray(b.news) ? b.news.slice(0, 30) : (prev.news || []),
      announcement, announcementMeta, announcements, ...upd };
    save(); return send(res, 200, { ok: true, config: db.config });
  }
  if (u.pathname === '/register' && req.method === 'POST') {
    const b = await body(req);
    const mobile = cleanMobile(b.mobile);
    if (mobile.length < 10) return send(res, 400, { error: 'mobile required' });
    const pw = String(b.password || '');
    let ex = db.users.find(x => cleanMobile(x.mobile) === mobile);
    const at = Number(b.created || b.at) > 0 ? Number(b.created || b.at) : Date.now();
    if (!ex) {
      if (pw.length < 6) return send(res, 400, { error: 'password must be at least 6 characters' });
      // Referral codes must be unique server-side (phones guess SL10001...).
      let rc = cleanStr(b.refCode, 30);
      if (!rc || db.users.some(x => x.refCode === rc)) {
        do { rc = 'SL' + crypto.randomInt(10000, 100000); } while (db.users.some(x => x.refCode === rc));
        b.refCode = rc;
      }
      ex = { name: cleanStr(b.name), mobile, favTeam: cleanStr(b.favTeam, 30),
        referral: cleanStr(b.referral || b.referredBy, 30), refCode: cleanStr(b.refCode, 30), at,
        passwordHash: hashPassword(pw), sessions: [] };
      db.users.push(ex);
      const token = issueSession(ex); save();
      return send(res, 200, { ok: true, created: true, token, user: publicUser(ex) });
    }
    if (ex.passwordHash) {
      // Duplicate mobile: never overwrite the password. Same password = login.
      if (pw && verifyPassword(pw, ex.passwordHash)) {
        const token = issueSession(ex); save();
        return send(res, 200, { ok: true, created: false, token, user: publicUser(ex) });
      }
      return send(res, 409, { error: 'already_registered', message: 'This number is already registered, please log in with your password' });
    }
    // Legacy account (pre-v6 profile, no password yet): claim it once.
    // Require the name to match the stored profile (when we have one) so a
    // stranger who only knows the number cannot silently take the ID.
    const storedName = cleanStr(ex.name).toLowerCase(), givenName = cleanStr(b.name).toLowerCase();
    if (storedName && givenName && storedName !== givenName)
      return send(res, 409, { error: 'already_registered', message: 'This number is already registered, please log in or ask admin for a reset code' });
    if (pw.length < 6) return send(res, 400, { error: 'password must be at least 6 characters' });
    ex.passwordHash = hashPassword(pw);
    if (cleanStr(b.name)) ex.name = cleanStr(b.name);
    if (cleanStr(b.favTeam, 30)) ex.favTeam = cleanStr(b.favTeam, 30);
    if (!ex.refCode && cleanStr(b.refCode, 30)) ex.refCode = cleanStr(b.refCode, 30);
    delete ex.password; delete ex.pass;
    const token = issueSession(ex); save();
    return send(res, 200, { ok: true, created: false, claimed: true, token, user: publicUser(ex) });
  }
  if (u.pathname === '/login' && req.method === 'POST') {
    const b = await body(req);
    const mobile = cleanMobile(b.mobile), pw = String(b.password || '');
    if (mobile.length < 10 || !pw) return send(res, 400, { error: 'mobile and password required' });
    if (loginBlocked(req, mobile)) return send(res, 429, { error: 'too many tries, wait 15 minutes' });
    const ex = db.users.find(x => cleanMobile(x.mobile) === mobile);
    if (!ex) return send(res, 404, { error: 'account_not_found', message: 'Account not found, please register first' });
    if (!ex.passwordHash)
      return send(res, 409, { error: 'legacy_account', message: 'Purani ID hai — Register me wahi number, apna naam aur wahi password daalo, ID wapas mil jayegi. Nayi ID nahi banegi.' });
    if (!verifyPassword(pw, ex.passwordHash)) { loginFailed(req, mobile); return send(res, 401, { error: 'wrong_password', message: 'Wrong password' }); }
    loginFails.delete(failKey(req, mobile));
    const token = issueSession(ex); save();
    return send(res, 200, { ok: true, token, user: publicUser(ex) });
  }
  if (u.pathname === '/me' && req.method === 'GET') {
    const me = userForToken(req);
    if (!me) return send(res, 401, { error: 'session expired, please log in again' });
    return send(res, 200, { ok: true, user: publicUser(me) });
  }
  if (u.pathname === '/logout' && req.method === 'POST') {
    const raw = String(req.headers['x-session-token'] || req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
    if (raw) { const h = tokenHash(raw);
      db.users.forEach(x => { if (Array.isArray(x.sessions)) x.sessions = x.sessions.filter(y => y.h !== h); });
      save(); }
    return send(res, 200, { ok: true });
  }
  if (u.pathname === '/change-password' && req.method === 'POST') {
    const me = userForToken(req);
    if (!me) return send(res, 401, { error: 'session expired, please log in again' });
    const b = await body(req);
    if (!verifyPassword(String(b.oldPassword || ''), me.passwordHash))
      return send(res, 401, { error: 'wrong_password', message: 'Current password is wrong' });
    if (String(b.newPassword || '').length < 6) return send(res, 400, { error: 'password must be at least 6 characters' });
    me.passwordHash = hashPassword(b.newPassword);
    me.sessions = []; const token = issueSession(me); save();
    return send(res, 200, { ok: true, token, user: publicUser(me) });
  }
  if (u.pathname === '/users' && req.method === 'GET') {
    if (!isAdmin(req)) return send(res, 401, { error: 'admin key required' });
    const list = db.users.map(publicUser).sort((a, b) => (b.at || 0) - (a.at || 0));
    return send(res, 200, list);
  }
  // Admin: generate a one-time reset code for a user. Code is returned ONCE
  // to the admin (to share with that user); only its salted hash is stored.
  if (u.pathname === '/admin/reset-password' && req.method === 'POST') {
    if (!isAdmin(req)) return send(res, 401, { error: 'admin key required' });
    const b = await body(req);
    const mobile = cleanMobile(b.mobile);
    const ex = db.users.find(x => cleanMobile(x.mobile) === mobile);
    if (!ex) return send(res, 404, { error: 'user not found' });
    const code = String(crypto.randomInt(100000, 1000000)); // 6-digit
    ex.resetSalt = crypto.randomBytes(16).toString('hex');
    ex.resetHash = hashCode(ex.resetSalt, mobile, code);
    ex.resetExpires = Date.now() + 30 * 60 * 1000;
    ex.resetAttempts = 0;
    save();
    return send(res, 200, { ok: true, mobile, name: ex.name || '', resetCode: code, expiresAt: ex.resetExpires, validMinutes: 30 });
  }
  // User app: verify the reset code, then set the new password locally.
  if (u.pathname === '/reset-password' && req.method === 'POST') {
    const b = await body(req);
    const mobile = cleanMobile(b.mobile);
    const code = String(b.code || '').replace(/\D/g, '');
    const ex = db.users.find(x => cleanMobile(x.mobile) === mobile);
    if (!ex || !ex.resetHash) return send(res, 400, { error: 'no reset code for this number — ask admin for a code' });
    if (!ex.resetExpires || ex.resetExpires < Date.now()) {
      delete ex.resetHash; delete ex.resetSalt; delete ex.resetExpires; save();
      return send(res, 400, { error: 'reset code expired — ask admin for a new code' });
    }
    ex.resetAttempts = (ex.resetAttempts || 0) + 1;
    const given = Buffer.from(hashCode(ex.resetSalt, mobile, code));
    const stored = Buffer.from(ex.resetHash);
    const match = given.length === stored.length && crypto.timingSafeEqual(given, stored);
    if (!match) {
      if (ex.resetAttempts >= 5) { delete ex.resetHash; delete ex.resetSalt; delete ex.resetExpires; }
      save();
      return send(res, 400, { error: 'wrong reset code', attemptsLeft: Math.max(0, 5 - ex.resetAttempts) });
    }
    delete ex.resetHash; delete ex.resetSalt; delete ex.resetExpires; delete ex.resetAttempts;
    ex.passwordResetAt = Date.now();
    const np = String(b.newPassword || '');
    if (np.length >= 6) { ex.passwordHash = hashPassword(np); ex.sessions = []; }
    save();
    return send(res, 200, { ok: true, mobile, name: ex.name || '', passwordUpdated: np.length >= 6 });
  }
  if (u.pathname === '/matches' && req.method === 'GET') {
    try { return send(res, 200, await getMatches(u.searchParams.get('force') === '1')); }
    catch (e) { return send(res, 502, { ok: false, error: 'match feed unavailable' }); }
  }
  if (u.pathname === '/bbb' && req.method === 'GET') {
    try { return send(res, 200, await getBBB(u.searchParams.get('series'), u.searchParams.get('event'))); }
    catch (e) { return send(res, 502, { ok: false, error: 'ball-by-ball unavailable' }); }
  }
  if (u.pathname === '/stats') return send(res, 200, { users: db.users.length, config: db.config });
  send(res, 404, { error: 'not found' });
}).listen(PORT, () => console.log('Sixer Live server on ' + PORT + (ADMIN_KEY ? '' : ' WARNING: set ADMIN_KEY env')));
