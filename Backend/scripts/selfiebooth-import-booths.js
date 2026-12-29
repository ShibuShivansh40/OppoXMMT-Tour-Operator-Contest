#!/usr/bin/env node
/**
 * Import the selfie-booth location list from a CSV (e.g. exported from Excel / Google Sheets)
 * into config/selfie-booths.json.
 *
 *   node scripts/selfiebooth-import-booths.js booths.csv            # preview only
 *   node scripts/selfiebooth-import-booths.js booths.csv --write    # write the file (old one is backed up)
 *   node scripts/selfiebooth-import-booths.js booths.csv --write --base delhi
 *
 * CSV columns (header row required, any order, case-insensitive):
 *   name, city, state            required
 *   slug                         optional - the link: /FindX10-selfiebooth/<slug>. Made from the name if empty.
 *   boothId                      optional - e.g. JAI-01. Made from the city if empty.
 *   active                       optional - yes/no (default yes)
 *
 * The base booth (used when a link has no booth in it) stays the current one unless --base is given.
 */
const fs = require('fs');
const path = require('path');

const RESERVED = new Set(['admin', 'api', 'assets']);
const TARGET = path.join(__dirname, '../config/selfie-booths.json');

function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

const slugify = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '').slice(0, 40);
const truthy = (v) => !/^(no|n|false|0|inactive)$/i.test(String(v || '').trim());

function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const write = args.includes('--write');
  const baseIdx = args.indexOf('--base');
  if (!file) { console.error('Usage: node scripts/selfiebooth-import-booths.js <booths.csv> [--write] [--base <slug>]'); process.exit(1); }

  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  if (rows.length < 2) throw new Error('The CSV needs a header row and at least one booth.');
  const header = rows[0].map((h) => h.trim().toLowerCase().replace(/[\s_-]+/g, ''));
  const col = (name) => header.indexOf(name.toLowerCase());
  for (const required of ['name', 'city', 'state']) {
    if (col(required) < 0) throw new Error(`Missing column "${required}". Found: ${rows[0].join(', ')}`);
  }

  const errors = [];
  const booths = [];
  const cityCount = new Map();
  rows.slice(1).forEach((r, i) => {
    const line = i + 2;
    const get = (name) => (col(name) >= 0 ? String(r[col(name)] || '').trim() : '');
    const b = { slug: get('slug').toLowerCase() || slugify(get('name')), boothId: get('boothid').toUpperCase(), name: get('name'), city: get('city'), state: get('state'), active: col('active') >= 0 ? truthy(get('active')) : true };
    if (!b.name || !b.city || !b.state) errors.push(`Line ${line}: name, city and state are required.`);
    if (!/^[a-z0-9-]{2,40}$/.test(b.slug)) errors.push(`Line ${line}: slug "${b.slug}" must be 2-40 lowercase letters, numbers or dashes.`);
    if (RESERVED.has(b.slug)) errors.push(`Line ${line}: slug "${b.slug}" is reserved.`);
    if (!b.boothId) {
      const code = b.city.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'BTH';
      const n = (cityCount.get(code) || 0) + 1; cityCount.set(code, n);
      b.boothId = `${code}-${String(n).padStart(2, '0')}`;
    }
    if (!/^[A-Z0-9-]{2,20}$/.test(b.boothId)) errors.push(`Line ${line}: booth ID "${b.boothId}" must be letters, numbers or dashes.`);
    booths.push(b);
  });

  const dupes = (key) => booths.map((b) => b[key]).filter((v, i, a) => a.indexOf(v) !== i);
  for (const s of new Set(dupes('slug'))) errors.push(`Duplicate slug "${s}" - give these booths different slugs.`);
  for (const s of new Set(dupes('boothId'))) errors.push(`Duplicate booth ID "${s}".`);

  const current = fs.existsSync(TARGET) ? JSON.parse(fs.readFileSync(TARGET, 'utf8')) : {};
  const base = (baseIdx >= 0 ? args[baseIdx + 1] : current.baseBoothSlug || booths[0].slug || '').toLowerCase();
  if (!booths.some((b) => b.slug === base)) errors.push(`Base booth "${base}" is not in the list. Use --base <slug> to choose the booth for links without a booth name.`);

  console.log(`\n${booths.length} booth(s):\n`);
  console.table(booths.map((b) => ({ link: `/FindX10-selfiebooth/${b.slug}`, boothId: b.boothId, name: b.name, city: b.city, state: b.state, active: b.active ? 'yes' : 'no', base: b.slug === base ? 'BASE' : '' })));

  if (errors.length) {
    console.error('\nProblems found - nothing was written:\n  ' + errors.join('\n  '));
    process.exit(1);
  }
  if (!write) { console.log('\nPreview only. Run again with --write to save config/selfie-booths.json.'); return; }

  if (fs.existsSync(TARGET)) {
    const backup = TARGET.replace(/\.json$/, `.backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.copyFileSync(TARGET, backup);
    console.log(`\nBacked up the old list to ${path.basename(backup)}`);
  }
  const out = { _note: `Imported from ${path.basename(file)} on ${new Date().toISOString().slice(0, 10)}. Edit the CSV and re-import rather than editing by hand.`, baseBoothSlug: base, booths };
  fs.writeFileSync(TARGET, JSON.stringify(out, null, 2) + '\n');
  console.log(`Saved ${booths.length} booth(s) to config/selfie-booths.json. Restart the server to load them.`);
}

try { main(); } catch (err) { console.error('Error:', err.message); process.exit(1); }
