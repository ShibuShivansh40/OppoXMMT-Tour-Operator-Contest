/**
 * Admin API for the Find X10 Selfie Booth contest, mounted at /api/selfiebooth/admin.
 *
 * One shared admin password (SELFIE_ADMIN_PASSWORD) and no user name: everyone who has the
 * password signs in as "Admin", and the audit log records actions under that name.
 * The admin is switched off entirely when no password is configured.
 *
 *   POST /login  { password }        GET /me        POST /logout
 *   GET  /stats
 *   GET  /entries?status&booth&flagged&prize&scored&q&sort&page&pageSize
 *   GET  /entries/:entryId
 *   POST /entries/:entryId/moderate  { status, reason, note }
 *   POST /entries/bulk-moderate      { entryIds, status, reason, note }
 *   POST /entries/:entryId/score     { storytelling, emotional, creativity, technical }   (0-10 each)
 *   POST /entries/:entryId/prize     { type: null|phone|voucher, stage, notes }
 *   POST /entries/:entryId/remove    { reason }   (soft delete, e.g. a participant's removal request)
 *   POST /entries/:entryId/restore
 *   GET  /leaderboard
 *   GET  /export/entries.csv  /export/winners.csv
 *   GET  /booths   /booths/:slug/qr.svg|png   /booths/print
 *   GET  /local-file?key=      (local storage driver only)
 */
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const QRCode = require('qrcode');
const { rateLimit } = require('express-rate-limit');

const cfg = require('./config');
const store = require('./store');
const storage = require('./storage');

const router = express.Router();
const { contest } = cfg;
const CAMPAIGN = contest.campaignId;

const PASSWORD = process.env.SELFIE_ADMIN_PASSWORD || '';
const SESSION_HOURS = 12;
const COOKIE = 'fx10_admin';
const ADMIN_NAME = 'Admin'; // single shared login, no user names

// The dashboard only switches on with a strong password: 16+ characters using at least three of
// lower case, upper case, digits and symbols, and not a placeholder. Otherwise every admin call answers 503.
function passwordProblem(pw) {
  if (!pw) return 'SELFIE_ADMIN_PASSWORD is not set';
  if (pw.length < 16) return 'SELFIE_ADMIN_PASSWORD must be at least 16 characters';
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(pw)).length;
  if (classes < 3) return 'SELFIE_ADMIN_PASSWORD must mix at least three of: lower case, upper case, digits, symbols';
  if (/password|admin|oppo|makemytrip|findx10|changeme|123456|qwerty/i.test(pw)) return 'SELFIE_ADMIN_PASSWORD is too easy to guess';
  if (/(.)\1{3,}/.test(pw)) return 'SELFIE_ADMIN_PASSWORD repeats a character too often';
  return null;
}
const PASSWORD_PROBLEM = passwordProblem(PASSWORD);
const ENABLED = !PASSWORD_PROBLEM;

// Sessions are signed with a key derived from both the secret and the password, so changing
// either one signs everybody out at once.
const SESSION_SECRET = ENABLED
  ? crypto.createHmac('sha256', process.env.SELFIE_ADMIN_SECRET || 'fx10-admin').update('session:' + PASSWORD).digest('hex')
  : '';

if (!ENABLED) {
  console.warn(`[SelfieBooth] Admin dashboard is OFF: ${PASSWORD_PROBLEM}.`);
} else if (!process.env.SELFIE_ADMIN_SECRET || process.env.SELFIE_ADMIN_SECRET.length < 32) {
  console.warn('[SelfieBooth] Set SELFIE_ADMIN_SECRET to a long random string (32+ characters) for admin sessions.');
}

// Judging criteria from the brief (weights add up to 100)
const CRITERIA = [
  { key: 'storytelling', label: 'Storytelling', weight: 35 },
  { key: 'emotional', label: 'Emotional impact', weight: 25 },
  { key: 'creativity', label: 'Creativity', weight: 20 },
  { key: 'technical', label: 'Technical quality', weight: 20 }
];
const STATUSES = ['pending', 'approved', 'rejected'];
const PRIZE_TYPES = ['phone', 'voucher'];
const PRIZE_STAGES = ['provisional', 'contacted', 'verified', 'dispatched', 'forfeited'];
const REJECT_REASONS = [
  'Booth not visible in photo',
  'Not an original photo / AI-generated or composite',
  'Inappropriate content',
  'Duplicate entry',
  'Photo unclear or unusable',
  'Ineligible participant',
  'Other'
];

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

class AdminError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------
const sign = (payload) => crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');

function issueSession(name) {
  const payload = Buffer.from(JSON.stringify({ n: name, exp: Date.now() + SESSION_HOURS * 3600 * 1000 })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function readSession(req) {
  const raw = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
  if (!raw) return null;
  const token = decodeURIComponent(raw.slice(COOKIE.length + 1));
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.exp > Date.now() ? { name: data.n } : null;
  } catch {
    return null;
  }
}

function setCookie(req, res, value, maxAgeSeconds) {
  const secure = cfg.isProduction || req.secure;
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`);
}

function passwordMatches(input) {
  const a = crypto.createHash('sha256').update(String(input || '')).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  if (!ENABLED) return res.status(503).json({ success: false, message: 'The admin dashboard is not configured on this server (SELFIE_ADMIN_PASSWORD).' });
  next();
});

router.use(express.json({ limit: '50kb' }));

// Brute-force protection. Only failed attempts count (successful sign-ins are skipped):
//  - per address: 5 wrong passwords in 15 minutes locks that address out for the rest of the window;
//  - across all addresses: 30 wrong passwords in an hour locks sign-in for everyone, which stops
//    guessing spread over many addresses (people already signed in are not affected).
const tooMany = (wait) => (req, res) => res.status(429).json({ success: false, message: `Too many wrong passwords. Please wait ${wait} and try again.` });
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 5, skipSuccessfulRequests: true, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: tooMany('15 minutes')
});
const globalLoginLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, limit: 30, skipSuccessfulRequests: true, standardHeaders: false, legacyHeaders: false,
  keyGenerator: () => 'all-addresses',
  handler: (req, res, next, options) => {
    console.warn(`[SelfieBooth][admin] Sign-in locked for everyone: ${options.limit} wrong passwords in the last hour.`);
    tooMany('an hour')(req, res);
  }
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

router.post('/login', globalLoginLimiter, loginLimiter, async (req, res) => {
  const name = ADMIN_NAME;
  if (!passwordMatches(req.body && req.body.password)) {
    console.warn(`[SelfieBooth][admin] Failed sign-in from ${req.ip}`);
    await sleep(800 + Math.floor(Math.random() * 400)); // slows guessing further
    return res.status(401).json({ success: false, field: 'password', message: 'That password is not correct.' });
  }
  setCookie(req, res, issueSession(name), SESSION_HOURS * 3600);
  console.log(`[SelfieBooth][admin] ${name} signed in from ${req.ip}`);
  return res.json({ success: true, name });
});

router.post('/logout', (req, res) => {
  setCookie(req, res, '', 0);
  res.json({ success: true });
});

// Everything below needs a session. State-changing calls also need the custom header,
// which a cross-site form cannot send (belt and braces with SameSite=Strict).
router.use((req, res, next) => {
  const session = readSession(req);
  if (!session) return res.status(401).json({ success: false, message: 'Please sign in.' });
  if (req.method !== 'GET' && req.get('X-FX10-Admin') !== '1') return res.status(403).json({ success: false, message: 'Request blocked.' });
  req.admin = session;
  next();
});

router.get('/me', (req, res) => {
  res.json({
    success: true,
    name: req.admin.name,
    campaign: { id: CAMPAIGN, name: contest.campaignName, opensAt: contest.opensAt, closesAt: contest.closesAt, status: cfg.contestStatus() },
    criteria: CRITERIA,
    statuses: STATUSES,
    prizeSlots: contest.prizes,
    prizeStages: PRIZE_STAGES,
    rejectReasons: REJECT_REASONS,
    booths: cfg.booths().map((b) => ({ boothId: b.boothId, slug: b.slug, name: b.name, city: b.city, active: b.active !== false })),
    storage: storage.driver,
    database: store.mode
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const istDay = (d) => cfg.istDate(new Date(d));
const isPrizeActive = (p) => p && PRIZE_TYPES.includes(p.type) && p.stage !== 'forfeited';

async function photoUrls(entry, { full = false } = {}) {
  const p = entry.photo || {};
  const urls = { thumb: await storage.signedGetUrl(p.thumbKey || p.derivativeKey) };
  if (full) {
    urls.display = await storage.signedGetUrl(p.derivativeKey || p.objectKey);
    urls.original = await storage.signedGetUrl(p.objectKey);
  }
  return urls;
}

function summary(entry) {
  return {
    entryId: entry.entryId,
    fullName: entry.fullName,
    mobile: entry.mobile,
    booth: entry.booth,
    submittedAt: entry.submittedAt,
    submittedAtIST: entry.submittedAtIST,
    caption: entry.caption,
    status: entry.moderation.status,
    reason: entry.moderation.reason,
    flags: (entry.duplicateFlags || []).length,
    finalScore: entry.finalScore,
    judges: (entry.scores || []).length,
    prize: entry.prize,
    isDeleted: !!entry.isDeleted
  };
}

function weighted(score) {
  return Math.round(CRITERIA.reduce((sum, c) => sum + (score[c.key] / 10) * c.weight, 0) * 10) / 10;
}

async function audit(entryId, action, by, details) {
  await store.addAudit({ entryId, action, by, at: new Date(), details: details || null });
}

async function mustGetEntry(entryId) {
  const entry = await store.getEntry(String(entryId || ''));
  if (!entry || entry.campaignId !== CAMPAIGN) throw new AdminError(404, 'Entry not found.');
  return entry;
}

function parseQuery(query) {
  const q = { campaignId: CAMPAIGN };
  if (STATUSES.includes(query.status)) q.status = query.status;
  if (query.booth) q.boothId = String(query.booth);
  if (query.flagged === '1') q.flagged = true;
  if (PRIZE_TYPES.includes(query.prize)) q.prizeType = query.prize;
  if (query.prize === 'any') q.hasPrize = true;
  if (query.scored === '1') q.scored = true;
  if (query.scored === '0') q.scored = false;
  if (query.deleted === '1') q.includeDeleted = true;
  if (query.q) q.search = String(query.q).trim().slice(0, 80);
  return q;
}

const SORTS = {
  newest: { submittedAt: -1 },
  oldest: { submittedAt: 1 },
  score: { finalScore: -1, submittedAt: 1 },
  booth: { 'booth.boothId': 1, submittedAt: -1 }
};

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------
router.get('/stats', asyncRoute(async (req, res) => {
  const all = (await store.listEntriesLite(CAMPAIGN)).filter((e) => !e.isDeleted);
  const byStatus = { pending: 0, approved: 0, rejected: 0 };
  const byBooth = new Map(cfg.booths().map((b) => [b.boothId, { boothId: b.boothId, name: b.name, city: b.city, total: 0, approved: 0, pending: 0, rejected: 0 }]));
  const byDay = new Map();
  let flagged = 0; let scored = 0; let approvedUnscored = 0;
  const prizes = { phone: 0, voucher: 0 };
  const participants = new Set();

  for (const e of all) {
    const st = e.moderation.status;
    byStatus[st] = (byStatus[st] || 0) + 1;
    if (!byBooth.has(e.booth.boothId)) byBooth.set(e.booth.boothId, { boothId: e.booth.boothId, name: e.booth.name, city: e.booth.city, total: 0, approved: 0, pending: 0, rejected: 0 });
    const b = byBooth.get(e.booth.boothId);
    b.total++; b[st] = (b[st] || 0) + 1;
    const day = istDay(e.submittedAt);
    byDay.set(day, (byDay.get(day) || 0) + 1);
    if ((e.duplicateFlags || []).length) flagged++;
    if (e.finalScore != null) scored++;
    if (st === 'approved' && e.finalScore == null) approvedUnscored++;
    if (isPrizeActive(e.prize)) prizes[e.prize.type]++;
    participants.add(e.mobile);
  }

  // continuous day axis from the first entry (or opening day) to today
  const days = [];
  if (all.length) {
    const first = [...byDay.keys()].sort()[0];
    const last = istDay(new Date());
    for (let d = new Date(first + 'T00:00:00Z'); ; d.setUTCDate(d.getUTCDate() + 1)) {
      const key = d.toISOString().slice(0, 10);
      days.push({ date: key, count: byDay.get(key) || 0 });
      if (key >= last || days.length > 400) break;
    }
  }

  res.json({
    success: true,
    totals: { entries: all.length, participants: participants.size, ...byStatus, flagged, scored, approvedUnscored },
    prizes: { phone: { used: prizes.phone, slots: contest.prizes.phone }, voucher: { used: prizes.voucher, slots: contest.prizes.voucher } },
    byBooth: [...byBooth.values()].sort((a, b) => b.total - a.total),
    byDay: days
  });
}));

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------
router.get('/entries', asyncRoute(async (req, res) => {
  const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 24, 1), 100);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const { items, total } = await store.queryEntries(parseQuery(req.query), {
    sort: SORTS[req.query.sort] || SORTS.newest,
    skip: (page - 1) * pageSize,
    limit: pageSize
  });
  const out = await Promise.all(items.map(async (e) => ({ ...summary(e), urls: await photoUrls(e) })));
  res.json({ success: true, page, pageSize, total, items: out });
}));

router.get('/entries/:entryId', asyncRoute(async (req, res) => {
  const entry = await mustGetEntry(req.params.entryId);
  const related = (entry.duplicateFlags || []).length ? await store.getEntriesByIds(entry.duplicateFlags.map((f) => f.entryId)) : [];
  const relatedOut = await Promise.all(related.map(async (r) => ({
    ...summary(r),
    type: (entry.duplicateFlags.find((f) => f.entryId === r.entryId) || {}).type,
    urls: await photoUrls(r)
  })));
  // other entries from the same person (allowed: one per booth) - useful when awarding prizes
  const sameMobile = (await store.queryEntries({ campaignId: CAMPAIGN, search: entry.mobile, includeDeleted: true }, { limit: 20 })).items
    .filter((e) => e.entryId !== entry.entryId && e.mobile === entry.mobile)
    .map(summary);

  res.json({
    success: true,
    entry: {
      ...summary(entry),
      email: entry.email,
      mobileVerified: entry.mobileVerified,
      photo: { width: entry.photo.width, height: entry.photo.height, bytes: entry.photo.bytes, mime: entry.photo.mime, sha256: entry.photo.sha256 },
      consents: entry.consents,
      marketingOptIn: entry.marketingOptIn,
      moderation: entry.moderation,
      scores: entry.scores || [],
      myScore: (entry.scores || []).find((s) => s.by === req.admin.name) || null,
      removed: entry.removed || null,
      urls: await photoUrls(entry, { full: true })
    },
    duplicates: relatedOut,
    sameParticipant: sameMobile,
    audit: await store.listAudit(entry.entryId)
  });
}));

async function moderate(entry, status, reason, note, by) {
  if (!STATUSES.includes(status)) throw new AdminError(400, 'Unknown status.');
  if (status === 'rejected' && !REJECT_REASONS.includes(reason)) throw new AdminError(400, 'Please choose a reason for rejecting.');
  const set = {
    'moderation.status': status,
    'moderation.reason': status === 'rejected' ? reason : null,
    'moderation.note': note ? String(note).slice(0, 300) : null,
    'moderation.by': by,
    'moderation.at': new Date()
  };
  // a rejected or re-opened entry cannot hold a prize
  if (status !== 'approved' && isPrizeActive(entry.prize)) {
    set.prize = { type: null, stage: 'none', notes: null };
  }
  const updated = await store.updateEntry(entry.entryId, set);
  await audit(entry.entryId, `moderation_${status}`, by, { reason: set['moderation.reason'], note: set['moderation.note'], prizeCleared: !!set.prize });
  return updated;
}

router.post('/entries/bulk-moderate', asyncRoute(async (req, res) => {
  const ids = Array.isArray(req.body.entryIds) ? req.body.entryIds.slice(0, 200).map(String) : [];
  if (!ids.length) throw new AdminError(400, 'Select at least one entry.');
  const done = [];
  for (const id of ids) {
    const entry = await store.getEntry(id);
    if (!entry || entry.campaignId !== CAMPAIGN || entry.isDeleted) continue;
    await moderate(entry, req.body.status, req.body.reason, req.body.note, req.admin.name);
    done.push(id);
  }
  res.json({ success: true, updated: done.length });
}));

router.post('/entries/:entryId/moderate', asyncRoute(async (req, res) => {
  const entry = await mustGetEntry(req.params.entryId);
  if (entry.isDeleted) throw new AdminError(409, 'This entry has been removed. Restore it first.');
  const updated = await moderate(entry, req.body.status, req.body.reason, req.body.note, req.admin.name);
  res.json({ success: true, entry: summary(updated) });
}));

router.post('/entries/:entryId/score', asyncRoute(async (req, res) => {
  const entry = await mustGetEntry(req.params.entryId);
  if (entry.moderation.status !== 'approved' || entry.isDeleted) throw new AdminError(409, 'Only approved entries can be scored.');
  const score = { by: req.admin.name, at: new Date() };
  for (const c of CRITERIA) {
    const v = Number(req.body[c.key]);
    if (!Number.isFinite(v) || v < 0 || v > 10) throw new AdminError(400, `${c.label} must be a number from 0 to 10.`);
    score[c.key] = Math.round(v * 2) / 2; // half points
  }
  score.weighted = weighted(score);
  const scores = (entry.scores || []).filter((s) => s.by !== req.admin.name).concat(score);
  const finalScore = Math.round((scores.reduce((sum, s) => sum + s.weighted, 0) / scores.length) * 10) / 10;
  const updated = await store.updateEntry(entry.entryId, { scores, finalScore });
  await audit(entry.entryId, 'scored', req.admin.name, { weighted: score.weighted, finalScore });
  res.json({ success: true, entry: summary(updated), myScore: score });
}));

router.post('/entries/:entryId/prize', asyncRoute(async (req, res) => {
  const entry = await mustGetEntry(req.params.entryId);
  const type = req.body.type || null;
  const stage = type ? (req.body.stage || 'provisional') : 'none';
  if (type !== null && !PRIZE_TYPES.includes(type)) throw new AdminError(400, 'Unknown prize type.');
  if (type && !PRIZE_STAGES.includes(stage)) throw new AdminError(400, 'Unknown prize stage.');
  const next = { type, stage, notes: req.body.notes ? String(req.body.notes).slice(0, 300) : null, by: req.admin.name, at: new Date() };

  if (isPrizeActive(next)) {
    if (entry.isDeleted || entry.moderation.status !== 'approved') throw new AdminError(409, 'Only approved entries can win a prize.');
    const lite = (await store.listEntriesLite(CAMPAIGN)).filter((e) => !e.isDeleted && e.entryId !== entry.entryId);
    const used = lite.filter((e) => isPrizeActive(e.prize) && e.prize.type === type).length;
    if (used >= contest.prizes[type]) {
      throw new AdminError(409, `All ${contest.prizes[type]} ${type === 'phone' ? 'Find X10' : 'voucher'} prizes are already assigned. Forfeit or remove one first.`);
    }
    const other = lite.find((e) => e.mobile === entry.mobile && isPrizeActive(e.prize));
    if (other) throw new AdminError(409, `This participant already holds a prize on entry ${other.entryId}. Each person can win only one prize.`);
  }

  const updated = await store.updateEntry(entry.entryId, { prize: next });
  await audit(entry.entryId, 'prize_updated', req.admin.name, { from: entry.prize, to: { type: next.type, stage: next.stage, notes: next.notes } });
  res.json({ success: true, entry: summary(updated) });
}));

router.post('/entries/:entryId/remove', asyncRoute(async (req, res) => {
  const entry = await mustGetEntry(req.params.entryId);
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (reason.length < 3) throw new AdminError(400, 'Please give a reason for removing this entry.');
  const updated = await store.updateEntry(entry.entryId, {
    isDeleted: true,
    removed: { by: req.admin.name, at: new Date(), reason },
    prize: { type: null, stage: 'none', notes: null }
  });
  await audit(entry.entryId, 'removed', req.admin.name, { reason });
  res.json({ success: true, entry: summary(updated) });
}));

router.post('/entries/:entryId/restore', asyncRoute(async (req, res) => {
  const entry = await mustGetEntry(req.params.entryId);
  const updated = await store.updateEntry(entry.entryId, { isDeleted: false, removed: null });
  await audit(entry.entryId, 'restored', req.admin.name);
  res.json({ success: true, entry: summary(updated) });
}));

router.get('/leaderboard', asyncRoute(async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
  const { items } = await store.queryEntries({ campaignId: CAMPAIGN, status: 'approved', scored: true }, { sort: SORTS.score, limit });
  const out = await Promise.all(items.map(async (e, i) => ({ rank: i + 1, ...summary(e), urls: await photoUrls(e) })));
  const unscored = (await store.queryEntries({ campaignId: CAMPAIGN, status: 'approved', scored: false }, { limit: 1 })).total;
  res.json({ success: true, items: out, unscored });
}));

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------
function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csvRow = (cells) => cells.map(csvCell).join(',') + '\r\n';
const mobile10 = (m) => String(m || '').replace(/^\+91/, '');

async function sendCsv(req, res, filename, entries) {
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  let out = '\uFEFF' + csvRow([
    'Entry ID', 'Submitted (IST)', 'Booth ID', 'Booth', 'City', 'Full name', 'Mobile', 'Email', 'Caption',
    'Status', 'Reject reason', 'Reviewed by', 'Final score', 'Judges', 'Prize', 'Prize stage', 'Duplicate flags',
    'Marketing opt-in', 'Photo link (valid 24h)'
  ]);
  for (const e of entries) {
    out += csvRow([
      e.entryId, e.submittedAtIST, e.booth.boothId, e.booth.name, e.booth.city, e.fullName, mobile10(e.mobile), e.email, e.caption,
      e.moderation.status, e.moderation.reason, e.moderation.by, e.finalScore, (e.scores || []).length,
      e.prize && e.prize.type ? (e.prize.type === 'phone' ? 'OPPO Find X10' : 'MakeMyTrip voucher Rs 5,000') : '',
      e.prize && e.prize.type ? e.prize.stage : '',
      (e.duplicateFlags || []).map((f) => `${f.type}:${f.entryId}`).join(' '),
      e.marketingOptIn && e.marketingOptIn.value ? 'yes' : 'no',
      await storage.signedGetUrl(e.photo.derivativeKey || e.photo.objectKey, 24 * 3600)
    ]);
  }
  await store.addAudit({ entryId: null, action: 'export', by: req.admin.name, at: new Date(), details: { filename, rows: entries.length } });
  res.send(out);
}

const stamp = () => cfg.istDate(new Date());

router.get('/export/entries.csv', asyncRoute(async (req, res) => {
  const { items } = await store.queryEntries(parseQuery(req.query), { sort: SORTS[req.query.sort] || SORTS.oldest, limit: 100000 });
  await sendCsv(req, res, `findx10-selfiebooth-entries-${stamp()}.csv`, items);
}));

router.get('/export/winners.csv', asyncRoute(async (req, res) => {
  const { items } = await store.queryEntries({ campaignId: CAMPAIGN, hasPrize: true }, { sort: { 'prize.type': 1, finalScore: -1 }, limit: 1000 });
  await sendCsv(req, res, `findx10-selfiebooth-winners-${stamp()}.csv`, items);
}));

// ---------------------------------------------------------------------------
// Booths & QR codes
// ---------------------------------------------------------------------------
const boothUrl = (b) => `${cfg.publicBaseUrl}/FindX10-selfiebooth/${b.slug}`;

function mustGetBooth(slug) {
  const booth = cfg.booths().find((b) => b.slug === String(slug || '').toLowerCase());
  if (!booth) throw new AdminError(404, 'Booth not found.');
  return booth;
}

router.get('/booths', asyncRoute(async (req, res) => {
  const counts = new Map();
  for (const e of await store.listEntriesLite(CAMPAIGN)) {
    if (!e.isDeleted) counts.set(e.booth.boothId, (counts.get(e.booth.boothId) || 0) + 1);
  }
  res.json({
    success: true,
    baseUrl: cfg.publicBaseUrl,
    items: cfg.booths().map((b) => ({
      ...b, active: b.active !== false, url: boothUrl(b), isBase: b.slug === cfg.baseBoothSlug, entries: counts.get(b.boothId) || 0
    }))
  });
}));

const QR_OPTS = { errorCorrectionLevel: 'M', margin: 2, color: { dark: '#0b1220', light: '#ffffff' } };

router.get('/booths/:slug/qr.svg', asyncRoute(async (req, res) => {
  const booth = mustGetBooth(req.params.slug);
  const svg = await QRCode.toString(boothUrl(booth), { ...QR_OPTS, type: 'svg' });
  res.set('Content-Type', 'image/svg+xml');
  if (req.query.download === '1') res.set('Content-Disposition', `attachment; filename="qr-${booth.slug}.svg"`);
  res.send(svg);
}));

router.get('/booths/:slug/qr.png', asyncRoute(async (req, res) => {
  const booth = mustGetBooth(req.params.slug);
  const png = await QRCode.toBuffer(boothUrl(booth), { ...QR_OPTS, type: 'png', width: 1200 });
  res.set('Content-Type', 'image/png');
  res.set('Content-Disposition', `attachment; filename="qr-${booth.slug}.png"`);
  res.send(png);
}));

const escHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Printable A5-ish standees: one booth per page
router.get('/booths/print', asyncRoute(async (req, res) => {
  const booths = cfg.booths().filter((b) => b.active !== false);
  const cards = await Promise.all(booths.map(async (b) => {
    const svg = await QRCode.toString(boothUrl(b), { ...QR_OPTS, type: 'svg' });
    return `<section class="sheet">
      <div class="brand">OPPO <span>&times;</span> MakeMyTrip</div>
      <h1>Find X10<br><small>Selfie Booth Contest</small></h1>
      <p class="lead">Take a selfie here, scan the code and upload your best shot for a chance to win an <b>OPPO Find X10</b> or a <b>MakeMyTrip voucher worth Rs 5,000</b>.</p>
      <div class="qr">${svg}</div>
      <p class="scan">Scan to enter</p>
      <p class="booth">${escHtml(b.name)} &middot; ${escHtml(b.city)}</p>
      <p class="url">${escHtml(boothUrl(b).replace(/^https?:\/\//, ''))}</p>
      <p class="tc">Booth ID ${escHtml(b.boothId)} &middot; Terms and conditions apply.</p>
    </section>`;
  }));
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Booth QR posters</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&family=Outfit:wght@600;800&display=swap" rel="stylesheet">
<style>
  @page { size: A5 portrait; margin: 0; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Inter, system-ui, sans-serif; color: #0b1220; background: #e2e8f0; }
  .bar { position: sticky; top: 0; padding: 12px 20px; background: #0b1220; color: #fff; display: flex; justify-content: space-between; align-items: center; font-size: 14px; }
  .bar button { font: 600 14px Inter, sans-serif; padding: 9px 18px; border: 0; border-radius: 99px; color: #fff; background: linear-gradient(135deg, #46a3fb, #1d74f6); cursor: pointer; }
  .sheet { width: 148mm; height: 210mm; margin: 16px auto; padding: 14mm 12mm; background: #fff; text-align: center; display: flex; flex-direction: column; align-items: center; page-break-after: always; break-after: page; border-top: 8mm solid #0b1220; }
  .brand { font: 600 11pt Outfit, sans-serif; letter-spacing: .08em; }
  .brand span { color: #94a3b8; }
  h1 { margin: 6mm 0 0; font: 800 30pt/0.95 Outfit, sans-serif; letter-spacing: -0.04em; color: #1d74f6; }
  h1 small { display: block; margin-top: 2mm; font-size: 14pt; font-weight: 600; color: #0b1220; letter-spacing: -0.01em; }
  .lead { margin: 5mm 0 0; font-size: 10pt; line-height: 1.45; color: #475569; max-width: 110mm; }
  .qr { width: 74mm; margin-top: 7mm; padding: 3mm; border: 1.5mm solid #1d74f6; border-radius: 6mm; }
  .qr svg { display: block; width: 100%; height: auto; }
  .scan { margin: 4mm 0 0; font: 800 15pt Outfit, sans-serif; text-transform: uppercase; letter-spacing: .12em; }
  .booth { margin: 3mm 0 0; font: 600 12pt Outfit, sans-serif; }
  .url { margin: 1mm 0 0; font-size: 9pt; color: #0284c7; word-break: break-all; }
  .tc { margin: auto 0 0; font-size: 7.5pt; color: #94a3b8; }
  @media print { body { background: #fff; } .bar { display: none; } .sheet { margin: 0; } }
</style></head><body>
<div class="bar"><span>${booths.length} booth poster(s) &middot; A5 portrait</span><button onclick="window.print()">Print / Save as PDF</button></div>
${cards.join('\n')}
</body></html>`);
}));

// ---------------------------------------------------------------------------
// Photos on the local storage driver (S3 uses pre-signed URLs instead)
// ---------------------------------------------------------------------------
router.get('/local-file', (req, res) => {
  if (storage.driver !== 'local') return res.status(404).end();
  const key = String(req.query.key || '');
  if (!key.startsWith(storage.prefix)) return res.status(404).end();
  let file;
  try { file = storage.localPath(key); } catch { return res.status(404).end(); }
  if (!fs.existsSync(file)) return res.status(404).end();
  res.set('Content-Type', /\.png$/i.test(file) ? 'image/png' : 'image/jpeg');
  res.sendFile(path.resolve(file));
});

// ---------------------------------------------------------------------------
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err instanceof AdminError) return res.status(err.status).json({ success: false, message: err.message });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ success: false, message: 'Invalid request.' });
  console.error('[SelfieBooth][admin] Unexpected error:', err);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
});

module.exports = { router, enabled: ENABLED };
