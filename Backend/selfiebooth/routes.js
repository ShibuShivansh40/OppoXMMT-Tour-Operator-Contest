/**
 * Public API for the Find X10 Selfie Booth contest, mounted at /api/selfiebooth.
 *
 *   GET  /booth[/:slug]        resolve booth + contest state + form settings
 *   POST /otp/send             { boothSlug, mobile }
 *   POST /otp/verify           { mobile, code }               -> verificationToken
 *   POST /upload-ticket        { boothSlug, mobile, fileType, fileSize, verificationToken }
 *   PUT  /local-upload/:ticket (local storage driver only)    raw image body
 *   POST /entries              final submission (idempotent on idempotencyKey)
 */
const express = require('express');
const crypto = require('crypto');
const { rateLimit } = require('express-rate-limit');

const cfg = require('./config');
const { MESSAGES, SelfieError, contestNotOpenMessage } = require('./messages');
const store = require('./store');
const storage = require('./storage');
const otp = require('./otp');
const { processPhoto, hammingDistance } = require('./image');

const router = express.Router();
const { contest } = cfg;

const TICKET_UPLOAD_WINDOW_MS = 15 * 60 * 1000;   // time allowed to upload after getting a ticket
const TICKET_SUBMIT_WINDOW_MS = 2 * 60 * 60 * 1000; // time allowed to submit the entry after that
const SIMILAR_PHOTO_MAX_DISTANCE = 6;               // dHash bits (of 64) for a "similar photo" flag
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const IDEMPOTENCY_RE = /^[A-Za-z0-9-]{16,64}$/;

// Kick off the DB connection/indexes at startup (errors are retried on first request).
store.init().catch(() => {});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Booths are scanned on mobile data, where many people share one IP, so these limits are generous.
const limiter = (windowMinutes, limit) => rateLimit({
  windowMs: windowMinutes * 60 * 1000,
  limit,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  handler: (req, res) => res.status(429).json({ success: false, code: 'RATE_LIMITED', message: MESSAGES.RATE_LIMITED })
});

function requireBooth(slug) {
  const booth = cfg.resolveBooth(slug);
  if (!booth) throw new SelfieError('INVALID_BOOTH', 404);
  return booth;
}

function requireOpen() {
  const status = cfg.contestStatus();
  if (status === 'not_open') throw new SelfieError('CONTEST_NOT_OPEN', 403);
  if (status === 'closed') throw new SelfieError('CONTEST_CLOSED', 403);
}

function requireMobile(raw) {
  const mobile = otp.normalizeMobile(raw);
  if (!mobile) throw new SelfieError('INVALID_MOBILE', 400);
  return mobile;
}

function requireVerified(token, mobile) {
  if (contest.otp.enabled && !otp.checkToken(token, mobile)) throw new SelfieError('OTP_REQUIRED', 401);
}

function entryResponse(entry) {
  return {
    success: true,
    entryId: entry.entryId,
    booth: { name: entry.booth.name, city: entry.booth.city },
    submittedAtIST: entry.submittedAtIST
  };
}

// Preview mode: the page works, but no photo or entry is accepted.
function requireSubmissionsOn() {
  if (contest.previewMode) throw new SelfieError('PREVIEW_ONLY', 403);
}

function contestInfo() {
  const status = cfg.contestStatus();
  return {
    status,
    previewMode: contest.previewMode,
    opensAt: contest.opensAt,
    closesAt: contest.closesAt,
    opensAtLabel: cfg.formatIST(cfg.opensAtMs, false),
    closesAtLabel: cfg.formatIST(cfg.closesAtMs, false),
    closingTimeLabel: new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(cfg.closesAtMs)),
    message: status === 'not_open' ? contestNotOpenMessage() : status === 'closed' ? MESSAGES.CONTEST_CLOSED : null
  };
}

// ---------------------------------------------------------------------------
// GET /booth  and  /booth/:slug
// ---------------------------------------------------------------------------
router.get(['/booth', '/booth/:slug'], limiter(1, 120), (req, res) => {
  const booth = cfg.resolveBooth(req.params.slug);
  if (!booth) {
    return res.status(404).json({ success: false, code: 'INVALID_BOOTH', message: MESSAGES.INVALID_BOOTH });
  }
  res.set('Cache-Control', 'no-store');
  return res.json({
    success: true,
    booth: cfg.publicBooth(booth),
    contest: contestInfo(),
    form: {
      otpEnabled: contest.otp.enabled,
      otpLength: contest.otp.length,
      resendCooldownSeconds: contest.otp.resendCooldownSeconds,
      maxFileMB: contest.maxFileMB,
      allowedTypes: contest.allowedTypes,
      captionMax: contest.captionMax,
      nameMax: contest.nameMax
    },
    legal: { termsUrl: contest.legal.termsUrl, privacyUrl: contest.legal.privacyUrl }
  });
});

// ---------------------------------------------------------------------------
// OTP
// ---------------------------------------------------------------------------
router.post('/otp/send', limiter(10, 60), asyncRoute(async (req, res) => {
  if (!contest.otp.enabled) return res.json({ success: true, otpEnabled: false });
  const booth = requireBooth(req.body.boothSlug);
  requireOpen();
  const mobile = requireMobile(req.body.mobile);

  // Tell people straight away if they've already entered at this booth.
  if (await store.findEntryByMobileBooth(contest.campaignId, booth.boothId, mobile)) {
    throw new SelfieError('DUPLICATE_ENTRY', 409);
  }

  const result = await otp.sendOtp(mobile);
  return res.json({ success: true, ...result });
}));

router.post('/otp/verify', limiter(10, 60), asyncRoute(async (req, res) => {
  const mobile = requireMobile(req.body.mobile);
  const verificationToken = await otp.verifyOtp(mobile, String(req.body.code || '').trim());
  return res.json({ success: true, verificationToken });
}));

// ---------------------------------------------------------------------------
// Upload ticket: permission to upload exactly one photo for this booth + mobile
// ---------------------------------------------------------------------------
router.post('/upload-ticket', limiter(10, 60), asyncRoute(async (req, res) => {
  requireSubmissionsOn();
  const booth = requireBooth(req.body.boothSlug);
  requireOpen();
  const mobile = requireMobile(req.body.mobile);
  requireVerified(req.body.verificationToken, mobile);

  const fileType = String(req.body.fileType || '').toLowerCase();
  const fileSize = Number(req.body.fileSize);
  if (!contest.allowedTypes.includes(fileType)) throw new SelfieError('UNSUPPORTED_IMAGE', 400);
  if (!Number.isFinite(fileSize) || fileSize <= 0) throw new SelfieError('NO_PHOTO', 400);
  if (fileSize > cfg.maxFileBytes) throw new SelfieError('IMAGE_TOO_LARGE', 400);

  const ticketId = crypto.randomUUID();
  const ext = fileType === 'image/png' ? 'png' : 'jpg';
  const objectKey = storage.key('originals', booth.boothId, cfg.istDate(), `${ticketId}.${ext}`);
  const now = Date.now();

  await store.createTicket({
    ticketId,
    objectKey,
    contentType: fileType,
    boothId: booth.boothId,
    mobile,
    createdAt: new Date(now),
    uploadBy: new Date(now + TICKET_UPLOAD_WINDOW_MS),
    submitBy: new Date(now + TICKET_SUBMIT_WINDOW_MS),
    purgeAt: new Date(now + 7 * 24 * 60 * 60 * 1000),
    usedAt: null
  });

  const target = await storage.createUploadTarget({ ticketId, objectKey, contentType: fileType, maxBytes: cfg.maxFileBytes });
  return res.json({ success: true, ticketId, upload: target });
}));

// ---------------------------------------------------------------------------
// Local-disk upload target (only when SELFIE_STORAGE=local)
// ---------------------------------------------------------------------------
if (storage.driver === 'local') {
  router.put(
    '/local-upload/:ticketId',
    limiter(10, 60),
    express.raw({ type: () => true, limit: cfg.maxFileBytes }),
    asyncRoute(async (req, res) => {
      requireSubmissionsOn();
      const ticket = await store.getTicket(req.params.ticketId);
      if (!ticket || ticket.usedAt || Date.now() > new Date(ticket.uploadBy).getTime()) {
        throw new SelfieError('UPLOAD_FAILED', 400);
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new SelfieError('NO_PHOTO', 400);
      await storage.putObject(ticket.objectKey, req.body, ticket.contentType);
      return res.status(200).json({ success: true });
    })
  );
}

// ---------------------------------------------------------------------------
// POST /entries
// ---------------------------------------------------------------------------
router.post('/entries', limiter(10, 40), asyncRoute(async (req, res) => {
  requireSubmissionsOn();
  const body = req.body || {};
  const idempotencyKey = String(body.idempotencyKey || '');
  if (!IDEMPOTENCY_RE.test(idempotencyKey)) throw new SelfieError('SUBMISSION_FAILED', 400);

  // Retried request (double tap, network retry) -> return the entry we already saved.
  const replay = await store.findEntryByIdempotencyKey(idempotencyKey);
  if (replay) return res.status(200).json(entryResponse(replay));

  const booth = requireBooth(body.boothSlug);
  requireOpen();

  // ---- field validation (same order as the form) ----
  const fullName = String(body.fullName || '').replace(/\s+/g, ' ').trim();
  if (fullName.length < 2 || fullName.length > contest.nameMax) throw new SelfieError('NAME_MISSING', 400, { field: 'fullName' });
  const mobile = requireMobile(body.mobile);
  requireVerified(body.verificationToken, mobile);
  const email = String(body.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) throw new SelfieError('INVALID_EMAIL', 400, { field: 'email' });
  if (!body.ticketId) throw new SelfieError('NO_PHOTO', 400, { field: 'photo' });
  const caption = String(body.caption || '').trim();
  if ([...caption].length > contest.captionMax) throw new SelfieError('CAPTION_TOO_LONG', 400, { field: 'caption' });
  const c = body.consents || {};
  if (c.ageEligibility !== true || c.photoRights !== true || c.termsPrivacy !== true) {
    throw new SelfieError('CHECKBOX_MISSING', 400, { field: 'consents' });
  }

  // ---- one entry per mobile per booth ----
  if (await store.findEntryByMobileBooth(contest.campaignId, booth.boothId, mobile)) {
    throw new SelfieError('DUPLICATE_ENTRY', 409);
  }

  // ---- the uploaded photo ----
  const ticket = await store.getTicket(String(body.ticketId));
  if (!ticket || ticket.boothId !== booth.boothId || ticket.mobile !== mobile) throw new SelfieError('NO_PHOTO', 400, { field: 'photo' });
  if (ticket.usedAt || Date.now() > new Date(ticket.submitBy).getTime()) throw new SelfieError('UPLOAD_FAILED', 400, { field: 'photo' });

  let original;
  try {
    original = await storage.getObject(ticket.objectKey, cfg.maxFileBytes);
  } catch (err) {
    if (err.code === 'TOO_LARGE') throw new SelfieError('IMAGE_TOO_LARGE', 400, { field: 'photo' });
    throw err;
  }
  if (!original) throw new SelfieError('UPLOAD_FAILED', 400, { field: 'photo' });

  let photo;
  try {
    photo = await processPhoto(original);
  } catch (err) {
    if (err.code === 'UNSUPPORTED_IMAGE') throw new SelfieError('UNSUPPORTED_IMAGE', 400, { field: 'photo' });
    throw err;
  }

  const day = cfg.istDate();
  const derivativeKey = storage.key('derivatives', booth.boothId, day, `${ticket.ticketId}.jpg`);
  const thumbKey = storage.key('thumbs', booth.boothId, day, `${ticket.ticketId}.jpg`);
  await Promise.all([
    storage.putObject(derivativeKey, photo.derivative, 'image/jpeg'),
    storage.putObject(thumbKey, photo.thumbnail, 'image/jpeg')
  ]);

  // ---- duplicate-photo flags (for moderators; never auto-rejects) ----
  const exact = await store.findEntriesBySha256(contest.campaignId, photo.sha256);
  const exactIds = new Set(exact.map((e) => e.entryId));
  const similar = (await store.listPhotoHashes(contest.campaignId))
    .filter((e) => !exactIds.has(e.entryId) && hammingDistance(e.photo.dHash, photo.dHash) <= SIMILAR_PHOTO_MAX_DISTANCE);
  const duplicateFlags = [
    ...exact.map((e) => ({ type: 'exact', entryId: e.entryId })),
    ...similar.map((e) => ({ type: 'similar', entryId: e.entryId }))
  ];

  // ---- save ----
  const now = new Date();
  const buildEntry = (seq) => ({
    entryId: `FX10-${booth.boothId.replace(/[^A-Za-z0-9]/g, '')}-${String(seq).padStart(6, '0')}`,
    campaignId: contest.campaignId,
    booth: { boothId: booth.boothId, slug: booth.slug, name: booth.name, city: booth.city, state: booth.state },
    submittedAt: now,
    submittedAtIST: cfg.istTimestamp(now),
    fullName,
    mobile,
    mobileVerified: contest.otp.enabled,
    email,
    caption: caption || null,
    photo: {
      objectKey: ticket.objectKey,
      derivativeKey,
      thumbKey,
      mime: photo.mime,
      bytes: original.length,
      width: photo.width,
      height: photo.height,
      sha256: photo.sha256,
      dHash: photo.dHash
    },
    consents: {
      ageEligibility: { accepted: true, at: now },
      photoRights: { accepted: true, at: now },
      termsPrivacy: { accepted: true, at: now, termsVersion: contest.legal.termsVersion, privacyVersion: contest.legal.privacyVersion }
    },
    marketingOptIn: { value: body.marketingOptIn === true, at: now, wordingVersion: contest.legal.marketingWordingVersion },
    client: { ip: req.ip, userAgent: String(req.get('user-agent') || '').slice(0, 400) },
    idempotencyKey,
    duplicateFlags,
    moderation: { status: 'pending', reason: null, by: null, at: null },
    scores: [],
    finalScore: null,
    prize: { stage: 'none', type: null, notes: null },
    isDeleted: false,
    createdAt: now,
    updatedAt: now
  });

  let entry;
  for (let attempt = 0; attempt < 3 && !entry; attempt++) {
    try {
      entry = await store.insertEntry(buildEntry(await store.nextEntrySeq(contest.campaignId)));
    } catch (err) {
      if (!(err instanceof store.DuplicateKeyError)) throw err;
      if (err.key === 'idempotency') {
        const existing = await store.findEntryByIdempotencyKey(idempotencyKey);
        if (existing) return res.status(200).json(entryResponse(existing));
      }
      if (err.key === 'mobile_booth') throw new SelfieError('DUPLICATE_ENTRY', 409);
      if (err.key !== 'entryId') throw err; // entryId clash -> take the next number
    }
  }
  if (!entry) throw new Error('Could not allocate an entry ID');

  await store.markTicketUsed(ticket.ticketId, entry.entryId);
  await Promise.all(duplicateFlags.map((f) => store.addDuplicateFlag(f.entryId, { type: f.type, entryId: entry.entryId })));
  await store.addAudit({ entryId: entry.entryId, action: 'entry_created', by: 'participant', at: now });

  console.log(`[SelfieBooth] Entry ${entry.entryId} saved (${booth.boothId}, ${duplicateFlags.length} duplicate flag(s)).`);
  return res.status(201).json(entryResponse(entry));
}));

// ---------------------------------------------------------------------------
// Errors -> participant-facing copy
// ---------------------------------------------------------------------------
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err instanceof SelfieError) {
    return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...err.extra });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, code: 'IMAGE_TOO_LARGE', message: MESSAGES.IMAGE_TOO_LARGE, field: 'photo' });
  }
  console.error('[SelfieBooth] Unexpected error:', err);
  const isUpload = req.path.startsWith('/local-upload') || req.path.startsWith('/upload-ticket');
  return res.status(500).json({
    success: false,
    code: isUpload ? 'UPLOAD_FAILED' : 'SUBMISSION_FAILED',
    message: isUpload ? MESSAGES.UPLOAD_FAILED : MESSAGES.SUBMISSION_FAILED
  });
});

module.exports = router;
