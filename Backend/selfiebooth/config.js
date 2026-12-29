const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const CONFIG_DIR = path.join(__dirname, '../config');

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, file), 'utf8'));
}

const contest = readJson('selfiebooth.json');
const boothFile = readJson('selfie-booths.json');

// Env overrides (handy for testing "not open" / "closed" states on localhost)
if (process.env.SELFIE_OPENS_AT) contest.opensAt = process.env.SELFIE_OPENS_AT;
if (process.env.SELFIE_CLOSES_AT) contest.closesAt = process.env.SELFIE_CLOSES_AT;
if (process.env.SELFIE_OTP_ENABLED !== undefined && process.env.SELFIE_OTP_ENABLED !== '') {
  contest.otp.enabled = process.env.SELFIE_OTP_ENABLED === 'true';
}

if (process.env.SELFIE_PREVIEW_MODE !== undefined && process.env.SELFIE_PREVIEW_MODE !== '') {
  contest.previewMode = process.env.SELFIE_PREVIEW_MODE === 'true';
}
contest.previewMode = contest.previewMode === true;
if (contest.previewMode) console.log('[SelfieBooth] PREVIEW MODE: entries and photo uploads are switched off.');

const opensAtMs = Date.parse(contest.opensAt);
const closesAtMs = Date.parse(contest.closesAt);
if (Number.isNaN(opensAtMs) || Number.isNaN(closesAtMs) || closesAtMs <= opensAtMs) {
  throw new Error('[SelfieBooth] Invalid opensAt/closesAt in config/selfiebooth.json or .env');
}

// ---- Booth registry --------------------------------------------------------
// Paths under /FindX10-selfiebooth/ that are not booths.
const RESERVED_SLUGS = new Set(['admin', 'api', 'assets']);

// Prize slots (the brief: 3 x Find X10, 7 x Rs 5,000 voucher)
contest.prizes = Object.assign({ phone: 3, voucher: 7 }, contest.prizes);

const boothsBySlug = new Map();
for (const b of boothFile.booths) {
  const slug = String(b.slug).trim().toLowerCase();
  if (!/^[a-z0-9-]+$/.test(slug)) throw new Error(`[SelfieBooth] Invalid booth slug "${b.slug}"`);
  if (boothsBySlug.has(slug)) throw new Error(`[SelfieBooth] Duplicate booth slug "${slug}"`);
  if (RESERVED_SLUGS.has(slug)) throw new Error(`[SelfieBooth] Booth slug "${slug}" is reserved`);
  boothsBySlug.set(slug, { ...b, slug });
}
const baseBoothSlug = String(boothFile.baseBoothSlug || '').trim().toLowerCase();
if (!boothsBySlug.has(baseBoothSlug)) {
  throw new Error(`[SelfieBooth] baseBoothSlug "${boothFile.baseBoothSlug}" is not in selfie-booths.json`);
}

/**
 * Resolve a URL slug to a booth.
 * - empty / missing slug  -> the base booth (Delhi)
 * - unknown or inactive   -> null (never silently falls back to Delhi)
 */
function resolveBooth(rawSlug) {
  const slug = (rawSlug === undefined || rawSlug === null) ? '' : String(rawSlug).trim().toLowerCase();
  const booth = boothsBySlug.get(slug === '' ? baseBoothSlug : slug);
  if (!booth || booth.active === false) return null;
  return booth;
}

function publicBooth(booth) {
  return { slug: booth.slug, boothId: booth.boothId, name: booth.name, city: booth.city, state: booth.state };
}

// ---- Contest window ---------------------------------------------------------
function contestStatus(now = Date.now()) {
  if (now < opensAtMs) return 'not_open';
  if (now > closesAtMs) return 'closed';
  return 'open';
}

function formatIST(dateOrMs, withTime = true) {
  const opts = { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'long', year: 'numeric' };
  if (withTime) Object.assign(opts, { hour: 'numeric', minute: '2-digit', hour12: true });
  return new Intl.DateTimeFormat('en-IN', opts).format(new Date(dateOrMs));
}

// "2026-12-21 14:05:33" in IST, for reports
function istTimestamp(date = new Date()) {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(date).reduce((acc, x) => { acc[x.type] = x.value; return acc; }, {});
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

function istDate(date = new Date()) {
  return istTimestamp(date).slice(0, 10);
}

module.exports = {
  contest,
  opensAtMs,
  closesAtMs,
  baseBoothSlug,
  resolveBooth,
  publicBooth,
  contestStatus,
  formatIST,
  istTimestamp,
  istDate,
  booths: () => [...boothsBySlug.values()],
  publicBaseUrl: (process.env.SELFIE_PUBLIC_BASE_URL || 'https://oppoxmmt.com').replace(/\/+$/, ''),
  maxFileBytes: contest.maxFileMB * 1024 * 1024,
  isProduction: process.env.NODE_ENV === 'production'
};
