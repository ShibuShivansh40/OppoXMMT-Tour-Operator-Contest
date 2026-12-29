/**
 * Mobile OTP verification.
 *
 * Provider is pluggable (SELFIE_OTP_PROVIDER):
 *   mock  - prints the code in the server console and, outside production, returns it to the
 *           page for a dev banner. Refuses to run in production.
 *   msg91 - sends the code by SMS through MSG91's Flow API. Needs a DLT-approved template
 *           (sender ID + template registered on the DLT portal, then added in MSG91):
 *             MSG91_AUTH_KEY      MSG91 auth key
 *             MSG91_TEMPLATE_ID   MSG91 template (flow) ID whose text contains the OTP variable
 *             MSG91_OTP_VAR       name of that variable in the template (default "otp")
 *           e.g. template: "##otp## is your OTP for the OPPO x MakeMyTrip Selfie Booth Contest. Valid for 5 minutes. - MakeMyTrip"
 */
const crypto = require('crypto');
const { contest, isProduction } = require('./config');
const { SelfieError } = require('./messages');
const store = require('./store');

const SECRET = process.env.SELFIE_OTP_SECRET || process.env.JWT_SECRET || 'selfiebooth-dev-secret-change-me';
const PROVIDER = (process.env.SELFIE_OTP_PROVIDER || 'mock').toLowerCase();
const cfg = contest.otp;

if (PROVIDER === 'msg91' && (!process.env.MSG91_AUTH_KEY || !process.env.MSG91_TEMPLATE_ID)) {
  console.warn('[SelfieBooth] WARNING: SELFIE_OTP_PROVIDER=msg91 but MSG91_AUTH_KEY / MSG91_TEMPLATE_ID are missing - OTPs will fail.');
}
if (isProduction && PROVIDER === 'mock' && cfg.enabled && !contest.previewMode) {
  console.warn('[SelfieBooth] WARNING: OTP provider is "mock" in production - OTPs cannot be sent. Set SELFIE_OTP_PROVIDER=msg91.');
}
if (isProduction && (!process.env.SELFIE_OTP_SECRET && !process.env.JWT_SECRET)) {
  console.warn('[SelfieBooth] WARNING: set SELFIE_OTP_SECRET (or JWT_SECRET) in production.');
}

const providers = {
  mock: {
    async send(mobile, code) {
      // Allowed in preview mode: nothing is saved, and the page shows the code.
      if (isProduction && !contest.previewMode) throw new Error('Mock OTP provider is disabled in production');
      console.log(`[SelfieBooth][MOCK SMS] OTP for ${mobile}: ${code}`);
      return { devCode: process.env.SELFIE_OTP_DEV_ECHO === 'false' ? undefined : code };
    }
  }
};

providers.msg91 = {
  async send(mobile, code) {
    const authKey = process.env.MSG91_AUTH_KEY;
    const templateId = process.env.MSG91_TEMPLATE_ID;
    if (!authKey || !templateId) throw new Error('MSG91_AUTH_KEY / MSG91_TEMPLATE_ID are not set');
    const recipient = { mobiles: mobile.replace(/^\+/, '') };
    recipient[process.env.MSG91_OTP_VAR || 'otp'] = code;
    const res = await fetch(process.env.MSG91_API_URL || 'https://control.msg91.com/api/v5/flow', {
      method: 'POST',
      headers: { authkey: authKey, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ template_id: templateId, short_url: '0', recipients: [recipient] }),
      signal: AbortSignal.timeout(8000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.type === 'error') throw new Error(`MSG91 responded ${res.status}: ${data.message || 'send failed'}`);
    return {};
  }
};

if (!providers[PROVIDER]) {
  throw new Error(`[SelfieBooth] Unknown SELFIE_OTP_PROVIDER "${PROVIDER}"`);
}

/** Accepts 9876543210, +91 98765 43210, 09876543210 … → "+919876543210" or null. */
function normalizeMobile(input) {
  let digits = String(input || '').replace(/[\s\-().]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (!/^\d+$/.test(digits)) return null;
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (!/^[6-9]\d{9}$/.test(digits)) return null;
  return '+91' + digits;
}

const hmac = (value) => crypto.createHmac('sha256', SECRET).update(value).digest('hex');

function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a), 'hex');
  const bb = Buffer.from(String(b), 'hex');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

async function sendOtp(mobile) {
  const now = Date.now();
  const existing = await store.getOtp(mobile);
  const windowMs = cfg.sendWindowSeconds * 1000;
  const recentSends = ((existing && existing.sends) || []).map((d) => new Date(d).getTime()).filter((t) => now - t < windowMs);

  if (existing && existing.lastSentAt && now - new Date(existing.lastSentAt).getTime() < cfg.resendCooldownSeconds * 1000) {
    const retryAfter = Math.ceil((cfg.resendCooldownSeconds * 1000 - (now - new Date(existing.lastSentAt).getTime())) / 1000);
    throw new SelfieError('OTP_COOLDOWN', 429, { retryAfter });
  }
  if (recentSends.length >= cfg.maxSendsPerWindow) {
    throw new SelfieError('OTP_TOO_MANY', 429);
  }

  const code = String(crypto.randomInt(0, 10 ** cfg.length)).padStart(cfg.length, '0');
  let result;
  try {
    result = await providers[PROVIDER].send(mobile, code);
  } catch (err) {
    console.error('[SelfieBooth] OTP send failed:', err.message);
    throw new SelfieError('OTP_SEND_FAILED', 502);
  }

  await store.saveOtp({
    mobile,
    codeHash: hmac(`${mobile}:${code}`),
    expiresAt: new Date(now + cfg.ttlSeconds * 1000),
    attempts: 0,
    sends: [...recentSends.map((t) => new Date(t)), new Date(now)],
    lastSentAt: new Date(now),
    purgeAt: new Date(now + Math.max(windowMs, cfg.ttlSeconds * 1000) + 60 * 1000)
  });

  return {
    expiresInSeconds: cfg.ttlSeconds,
    resendAfterSeconds: cfg.resendCooldownSeconds,
    devCode: result && result.devCode
  };
}

async function verifyOtp(mobile, code) {
  const record = await store.getOtp(mobile);
  if (!record || !record.codeHash || Date.now() > new Date(record.expiresAt).getTime() || (record.attempts || 0) >= cfg.maxAttempts) {
    throw new SelfieError('OTP_EXPIRED', 400);
  }
  if (!/^\d+$/.test(String(code || '')) || !safeEqualHex(hmac(`${mobile}:${code}`), record.codeHash)) {
    await store.incrementOtpAttempts(mobile);
    throw new SelfieError('OTP_INCORRECT', 400);
  }
  await store.deleteOtpCode(mobile);
  return issueToken(mobile);
}

// ---- Verification token (proves this browser verified this mobile) ------------
function issueToken(mobile) {
  const payload = Buffer.from(JSON.stringify({
    m: mobile,
    p: 'selfie-otp',
    exp: Date.now() + cfg.verificationTokenMinutes * 60 * 1000
  })).toString('base64url');
  return `${payload}.${hmac(payload)}`;
}

/** Returns true only if the token is valid, unexpired and for this mobile. */
function checkToken(token, mobile) {
  if (typeof token !== 'string' || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  if (!safeEqualHex(hmac(payload), sig)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.p === 'selfie-otp' && data.m === mobile && data.exp > Date.now();
  } catch {
    return false;
  }
}

module.exports = { normalizeMobile, sendOtp, verifyOtp, checkToken, provider: PROVIDER };
