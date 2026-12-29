/**
 * Data access for the selfie-booth campaign.
 *
 * Uses its own database (SELFIE_DB_NAME, default "oppoxmmt_selfiebooth") on the same
 * Atlas cluster as the tour contest, so its entries never mix with the old
 * traveller/operator collections. Falls back to an in-memory store when no
 * MongoDB URI is configured (data is lost on restart).
 */
const { MongoClient } = require('mongodb');
require('./config');

const MONGO_URI = process.env.SELFIE_MONGODB_URI || process.env.MONGODB_URI;
const DB_NAME = process.env.SELFIE_DB_NAME || 'oppoxmmt_selfiebooth';

let client = null;
let col = null; // { entries, otps, tickets, counters, audit }
let ready = null;

class DuplicateKeyError extends Error {
  constructor(key) {
    super(`Duplicate key: ${key}`);
    this.key = key; // 'idempotency' | 'mobile_booth' | 'entryId' | 'other'
  }
}

function classifyDuplicate(err) {
  const kp = err.keyPattern || {};
  if (kp.idempotencyKey) return 'idempotency';
  if (kp.mobile && kp['booth.boothId']) return 'mobile_booth';
  if (kp.entryId) return 'entryId';
  return 'other';
}

// ---------------------------------------------------------------------------
// Admin query helpers (shared by both implementations)
//   q = { campaignId, status, boothId, flagged, prizeType, hasPrize, scored, search, includeDeleted }
// ---------------------------------------------------------------------------
const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function mongoFilter(q) {
  const f = { campaignId: q.campaignId };
  if (!q.includeDeleted) f.isDeleted = { $ne: true };
  if (q.status) f['moderation.status'] = q.status;
  if (q.boothId) f['booth.boothId'] = q.boothId;
  if (q.flagged) f['duplicateFlags.0'] = { $exists: true };
  if (q.prizeType) f['prize.type'] = q.prizeType;
  if (q.hasPrize) f['prize.type'] = { $in: ['phone', 'voucher'] };
  if (q.scored === true) f.finalScore = { $ne: null };
  if (q.scored === false) f.finalScore = null;
  if (q.search) {
    const rx = new RegExp(escapeRegex(q.search), 'i');
    f.$or = [{ entryId: rx }, { fullName: rx }, { mobile: rx }, { email: rx }];
  }
  return f;
}

function matchEntry(e, q) {
  if (e.campaignId !== q.campaignId) return false;
  if (!q.includeDeleted && e.isDeleted) return false;
  if (q.status && e.moderation.status !== q.status) return false;
  if (q.boothId && e.booth.boothId !== q.boothId) return false;
  if (q.flagged && !(e.duplicateFlags && e.duplicateFlags.length)) return false;
  if (q.prizeType && e.prize.type !== q.prizeType) return false;
  if (q.hasPrize && !['phone', 'voucher'].includes(e.prize.type)) return false;
  if (q.scored === true && e.finalScore == null) return false;
  if (q.scored === false && e.finalScore != null) return false;
  if (q.search) {
    const needle = String(q.search).toLowerCase();
    if (![e.entryId, e.fullName, e.mobile, e.email].some((v) => String(v || '').toLowerCase().includes(needle))) return false;
  }
  return true;
}

// sort: { field: 1 | -1 } using dotted paths; nulls last for descending scores
function compareBy(sort) {
  const keys = Object.entries(sort);
  const get = (o, p) => p.split('.').reduce((v, k) => (v == null ? v : v[k]), o);
  return (a, b) => {
    for (const [k, dir] of keys) {
      let va = get(a, k); let vb = get(b, k);
      if (va instanceof Date) va = va.getTime();
      if (vb instanceof Date) vb = vb.getTime();
      if (va == null && vb == null) continue;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (va < vb) return -dir;
      if (va > vb) return dir;
    }
    return 0;
  };
}

function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let o = obj;
  for (let i = 0; i < parts.length - 1; i++) { if (o[parts[i]] == null) o[parts[i]] = {}; o = o[parts[i]]; }
  o[parts[parts.length - 1]] = value;
}

const LITE_FIELDS = ['entryId', 'booth', 'submittedAt', 'moderation', 'duplicateFlags', 'prize', 'finalScore', 'scores', 'mobile', 'isDeleted'];

// ---------------------------------------------------------------------------
// MongoDB implementation
// ---------------------------------------------------------------------------
async function initMongo() {
  // Reuse the tour contest's client when it points at the same cluster.
  if (!process.env.SELFIE_MONGODB_URI || process.env.SELFIE_MONGODB_URI === process.env.MONGODB_URI) {
    const shared = require('../config/db').client;
    client = shared || new MongoClient(MONGO_URI);
  } else {
    client = new MongoClient(MONGO_URI);
  }
  await client.connect();
  const db = client.db(DB_NAME);
  col = {
    entries: db.collection('entries'),
    otps: db.collection('otp_codes'),
    tickets: db.collection('upload_tickets'),
    counters: db.collection('counters'),
    audit: db.collection('audit_log')
  };

  await Promise.all([
    col.entries.createIndex({ entryId: 1 }, { unique: true }),
    col.entries.createIndex({ idempotencyKey: 1 }, { unique: true }),
    col.entries.createIndex({ campaignId: 1, 'booth.boothId': 1, mobile: 1 }, { unique: true, name: 'one_entry_per_mobile_per_booth' }),
    col.entries.createIndex({ campaignId: 1, 'photo.sha256': 1 }),
    col.entries.createIndex({ campaignId: 1, 'booth.city': 1, submittedAt: -1 }),
    col.entries.createIndex({ campaignId: 1, 'moderation.status': 1 }),
    col.entries.createIndex({ campaignId: 1, 'prize.stage': 1 }),
    col.otps.createIndex({ mobile: 1 }, { unique: true }),
    col.otps.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
    col.tickets.createIndex({ ticketId: 1 }, { unique: true }),
    col.tickets.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
    col.audit.createIndex({ entryId: 1, at: -1 })
  ]);
  console.log(`[SelfieBooth] MongoDB ready (database "${DB_NAME}").`);
}

const mongoImpl = {
  mode: 'mongodb',
  async findEntryByIdempotencyKey(key) {
    return col.entries.findOne({ idempotencyKey: key }, { projection: { _id: 0 } });
  },
  async findEntryByMobileBooth(campaignId, boothId, mobile) {
    return col.entries.findOne({ campaignId, 'booth.boothId': boothId, mobile }, { projection: { _id: 0 } });
  },
  async nextEntrySeq(campaignId) {
    const res = await col.counters.findOneAndUpdate(
      { _id: `entry:${campaignId}` },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: 'after' }
    );
    const doc = res && res.value !== undefined ? res.value : res;
    return doc.seq;
  },
  async insertEntry(doc) {
    try {
      await col.entries.insertOne({ ...doc });
      return doc;
    } catch (err) {
      if (err && err.code === 11000) throw new DuplicateKeyError(classifyDuplicate(err));
      throw err;
    }
  },
  async findEntriesBySha256(campaignId, sha256) {
    return col.entries.find({ campaignId, 'photo.sha256': sha256 }, { projection: { _id: 0, entryId: 1 } }).toArray();
  },
  async listPhotoHashes(campaignId) {
    return col.entries.find({ campaignId, 'photo.dHash': { $exists: true } }, { projection: { _id: 0, entryId: 1, 'photo.dHash': 1 } }).toArray();
  },
  async addDuplicateFlag(entryId, flag) {
    await col.entries.updateOne({ entryId }, { $addToSet: { duplicateFlags: flag } });
  },
  async getOtp(mobile) {
    return col.otps.findOne({ mobile });
  },
  async saveOtp(record) {
    await col.otps.replaceOne({ mobile: record.mobile }, record, { upsert: true });
  },
  async incrementOtpAttempts(mobile) {
    await col.otps.updateOne({ mobile }, { $inc: { attempts: 1 } });
  },
  async deleteOtpCode(mobile) {
    // keep the send-rate history, drop the code itself
    await col.otps.updateOne({ mobile }, { $unset: { codeHash: '', expiresAt: '' } });
  },
  async createTicket(ticket) {
    await col.tickets.insertOne({ ...ticket });
  },
  async getTicket(ticketId) {
    return col.tickets.findOne({ ticketId });
  },
  async markTicketUsed(ticketId, entryId) {
    await col.tickets.updateOne({ ticketId }, { $set: { usedAt: new Date(), entryId } });
  },
  async addAudit(record) {
    await col.audit.insertOne(record);
  },

  // ---- admin ----
  async getEntry(entryId) {
    return col.entries.findOne({ entryId }, { projection: { _id: 0 } });
  },
  async queryEntries(q, { sort = { submittedAt: -1 }, skip = 0, limit = 50 } = {}) {
    const f = mongoFilter(q);
    const [items, total] = await Promise.all([
      col.entries.find(f, { projection: { _id: 0 } }).sort(sort).skip(skip).limit(limit).toArray(),
      col.entries.countDocuments(f)
    ]);
    return { items, total };
  },
  async listEntriesLite(campaignId) {
    const projection = { _id: 0 };
    LITE_FIELDS.forEach((k) => { projection[k] = 1; });
    return col.entries.find({ campaignId }, { projection }).toArray();
  },
  async getEntriesByIds(entryIds) {
    return col.entries.find({ entryId: { $in: entryIds } }, { projection: { _id: 0 } }).toArray();
  },
  async updateEntry(entryId, set) {
    const res = await col.entries.findOneAndUpdate(
      { entryId },
      { $set: { ...set, updatedAt: new Date() } },
      { returnDocument: 'after', projection: { _id: 0 } }
    );
    return res && res.value !== undefined ? res.value : res;
  },
  async listAudit(entryId) {
    return col.audit.find({ entryId }, { projection: { _id: 0 } }).sort({ at: -1 }).limit(200).toArray();
  }
};

// ---------------------------------------------------------------------------
// In-memory implementation (localhost without MongoDB)
// ---------------------------------------------------------------------------
const mem = { entries: [], otps: new Map(), tickets: new Map(), counters: new Map(), audit: [] };
const clone = (o) => (o ? structuredClone(o) : o);

const memoryImpl = {
  mode: 'memory',
  async findEntryByIdempotencyKey(key) {
    return clone(mem.entries.find((e) => e.idempotencyKey === key) || null);
  },
  async findEntryByMobileBooth(campaignId, boothId, mobile) {
    return clone(mem.entries.find((e) => e.campaignId === campaignId && e.booth.boothId === boothId && e.mobile === mobile) || null);
  },
  async nextEntrySeq(campaignId) {
    const seq = (mem.counters.get(campaignId) || 0) + 1;
    mem.counters.set(campaignId, seq);
    return seq;
  },
  async insertEntry(doc) {
    if (mem.entries.some((e) => e.idempotencyKey === doc.idempotencyKey)) throw new DuplicateKeyError('idempotency');
    if (mem.entries.some((e) => e.campaignId === doc.campaignId && e.booth.boothId === doc.booth.boothId && e.mobile === doc.mobile)) {
      throw new DuplicateKeyError('mobile_booth');
    }
    if (mem.entries.some((e) => e.entryId === doc.entryId)) throw new DuplicateKeyError('entryId');
    mem.entries.push(clone(doc));
    return doc;
  },
  async findEntriesBySha256(campaignId, sha256) {
    return mem.entries.filter((e) => e.campaignId === campaignId && e.photo.sha256 === sha256).map((e) => ({ entryId: e.entryId }));
  },
  async listPhotoHashes(campaignId) {
    return mem.entries.filter((e) => e.campaignId === campaignId && e.photo.dHash).map((e) => ({ entryId: e.entryId, photo: { dHash: e.photo.dHash } }));
  },
  async addDuplicateFlag(entryId, flag) {
    const e = mem.entries.find((x) => x.entryId === entryId);
    if (e && !e.duplicateFlags.some((f) => f.entryId === flag.entryId && f.type === flag.type)) e.duplicateFlags.push(flag);
  },
  async getOtp(mobile) {
    return clone(mem.otps.get(mobile) || null);
  },
  async saveOtp(record) {
    mem.otps.set(record.mobile, clone(record));
  },
  async incrementOtpAttempts(mobile) {
    const r = mem.otps.get(mobile);
    if (r) r.attempts = (r.attempts || 0) + 1;
  },
  async deleteOtpCode(mobile) {
    const r = mem.otps.get(mobile);
    if (r) { delete r.codeHash; delete r.expiresAt; }
  },
  async createTicket(ticket) {
    mem.tickets.set(ticket.ticketId, clone(ticket));
  },
  async getTicket(ticketId) {
    return clone(mem.tickets.get(ticketId) || null);
  },
  async markTicketUsed(ticketId, entryId) {
    const t = mem.tickets.get(ticketId);
    if (t) { t.usedAt = new Date(); t.entryId = entryId; }
  },
  async addAudit(record) {
    mem.audit.push(clone(record));
  },

  // ---- admin ----
  async getEntry(entryId) {
    return clone(mem.entries.find((e) => e.entryId === entryId) || null);
  },
  async queryEntries(q, { sort = { submittedAt: -1 }, skip = 0, limit = 50 } = {}) {
    const all = mem.entries.filter((e) => matchEntry(e, q)).sort(compareBy(sort));
    return { items: clone(all.slice(skip, skip + limit)), total: all.length };
  },
  async listEntriesLite(campaignId) {
    return mem.entries.filter((e) => e.campaignId === campaignId).map((e) => {
      const o = {}; LITE_FIELDS.forEach((k) => { o[k] = e[k]; }); return clone(o);
    });
  },
  async getEntriesByIds(entryIds) {
    return clone(mem.entries.filter((e) => entryIds.includes(e.entryId)));
  },
  async updateEntry(entryId, set) {
    const e = mem.entries.find((x) => x.entryId === entryId);
    if (!e) return null;
    for (const [k, v] of Object.entries(set)) setPath(e, k, clone(v));
    e.updatedAt = new Date();
    return clone(e);
  },
  async listAudit(entryId) {
    return clone(mem.audit.filter((a) => a.entryId === entryId).sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 200));
  },
  _dump() { return mem; }
};

// ---------------------------------------------------------------------------
const impl = MONGO_URI ? mongoImpl : memoryImpl;

function init() {
  if (!ready) {
    if (MONGO_URI) {
      ready = initMongo().catch((err) => {
        console.error('[SelfieBooth] MongoDB init failed:', err.message);
        ready = null; // allow a retry on the next request
        throw err;
      });
    } else {
      console.warn('[SelfieBooth] No MONGODB_URI set - using IN-MEMORY store (entries are lost on restart).');
      ready = Promise.resolve();
    }
  }
  return ready;
}

// Every call waits for the connection/indexes first.
const store = { DuplicateKeyError, init, get mode() { return impl.mode; }, dbName: DB_NAME };
for (const [name, fn] of Object.entries(impl)) {
  if (typeof fn === 'function') {
    store[name] = async (...args) => { await init(); return fn.apply(impl, args); };
  }
}

module.exports = store;
