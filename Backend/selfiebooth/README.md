# OPPO x MakeMyTrip — Find X10 Selfie Booth Contest

Contest page: `https://oppoxmmt.com/FindX10-selfiebooth/<booth>`

## How it fits together

| Piece | Where |
|---|---|
| Contest page (one page for every booth) | `Frontend/SelfieBooth/index.html` (+ `assets/`) |
| Participant API `/api/selfiebooth/*` | `Backend/selfiebooth/routes.js` |
| Admin API `/api/selfiebooth/admin/*` | `Backend/selfiebooth/admin.js` (not in Git, see below) |
| Admin dashboard page | `Backend/selfiebooth/admin-ui/index.html` (not in Git, see below) |
| Contest settings (dates, limits, OTP, prize slots) | `Backend/config/selfiebooth.json` |
| Booth list | `Backend/config/selfie-booths.json` (import from CSV, see below) |
| Data | MongoDB database `oppoxmmt_selfiebooth` on the same cluster as the tour contest: `entries`, `otp_codes`, `upload_tickets`, `counters`, `audit_log` |
| Photos | S3 bucket (same as the tour contest), prefix `selfie-booth/`: `originals/`, `derivatives/` (EXIF/GPS removed), `thumbs/` |

Without `MONGODB_URI` the app uses an in-memory store (lost on restart), and without AWS keys photos go to
`Backend/.local-uploads/`. That is how localhost runs by default.

**Booth links:** `/FindX10-selfiebooth` (no booth) → the base booth (`baseBoothSlug`, Delhi – Qutub Minar).
`/FindX10-selfiebooth/<slug>` → that booth. An unknown slug shows "Booth not recognised" and never falls back to Delhi.
`admin`, `api` and `assets` are reserved and cannot be booth slugs.

## Run locally

```bash
cd Backend
npm install
# Backend/.env (gitignored) — minimum for local:
#   PORT=8090
#   SELFIE_ADMIN_PASSWORD=<10+ characters>
#   SELFIE_ADMIN_SECRET=<long random string>
node app.js
```

Open `http://localhost:8090/FindX10-selfiebooth/jaipur-jal-mahal`. The mock OTP shows the code on the page.

## Admin dashboard

The dashboard files (`selfiebooth/admin.js`, `selfiebooth/admin-ui/`) are deliberately **kept out of this repository** (see `.gitignore`).
A server without them runs the contest normally and answers 404 at `/FindX10-selfiebooth/admin`. To run the dashboard, copy both
into `Backend/selfiebooth/` on that machine and restart.

Switched off until `SELFIE_ADMIN_PASSWORD` (at least 10 characters) is set. Everyone shares the password but signs
in with their own name, which is recorded against every review, score and prize change in the audit log.

* **Overview:** totals, entries per day (IST) and per booth, prize slots used.
* **Entries:** search and filter, bulk approve or reject (a reason is required), and a detail panel with the full photo, participant details,
  possible duplicates (exact = same file, similar = near-identical image), the participant's other entries, and the activity log.
* **Scoring:** each judge scores approved entries 0–10 on Storytelling 35%, Emotional impact 25%, Creativity 20% and Technical quality 20%.
  The final score is the average of the judges' weighted scores (out of 100).
* **Leaderboard:** approved and scored entries, ranked.
* **Winners:** 3 × Find X10 and 7 × voucher slots (`prizes` in `selfiebooth.json`), with the stages provisional → contacted → verified →
  dispatched, or forfeited (which frees the slot). Only approved entries can win, and only one prize per mobile number.
* **Remove / restore:** a soft delete for withdrawal requests. The record stays for the audit trail.
* **Exports:** entries CSV (current filters) and winners CSV. Photo links are valid for 24 hours, and formula injection is neutralised.
* **Booths & QR codes:** links, QR codes (PNG at 1200 px or SVG), and print-ready A5 posters for every active booth.

Sessions are signed HttpOnly, SameSite=Strict cookies lasting 12 hours. State-changing calls also need the `X-FX10-Admin` header.
Sign-in is rate-limited to 10 attempts per 15 minutes.

## Booth list (CSV import)

```bash
npm run selfie:import-booths -- booths.csv                 # preview and validate
npm run selfie:import-booths -- booths.csv --write         # save (the old file is backed up)
npm run selfie:import-booths -- booths.csv --write --base delhi
```

Columns: `name, city, state` (required) and `slug, boothId, active` (optional; generated when empty).
`config/selfie-booths.template.csv` holds the current booth list. Restart the server after importing.

## SMS OTP (MSG91)

India requires DLT registration before OTP SMS can be sent:

1. Register the entity, sender ID (header) and the OTP **content template** on a DLT portal (Jio, Vodafone Idea, Airtel, …).
   Example template: `##otp## is your OTP for the OPPO x MakeMyTrip Selfie Booth Contest. Valid for 5 minutes. - MakeMyTrip`
2. Add the DLT template in MSG91 and note its template ID.
3. Set `SELFIE_OTP_PROVIDER=msg91`, `MSG91_AUTH_KEY`, `MSG91_TEMPLATE_ID`, and `MSG91_OTP_VAR` (the variable name used in the template, `otp` by default).

The mock provider refuses to run in production.

## Deploy checklist

1. **Node 20.9 or later** (sharp). `serverless.yml` is set to `nodejs22.x`. When packaging for Lambda from Windows or macOS, run
   `npm run build:lambda` first so the Linux sharp binary is included.
2. **Environment** (production): `NODE_ENV=production`, `MONGODB_URI`, the AWS keys, `S3_BUCKET_NAME`, `SELFIE_OTP_PROVIDER=msg91` and the `MSG91_*` keys,
   `SELFIE_OTP_SECRET`, `SELFIE_ADMIN_PASSWORD`, `SELFIE_ADMIN_SECRET`, and `TRUST_PROXY` (when behind CloudFront, ALB or Nginx, so rate limits see the real IP).
3. **S3 CORS** on the bucket must allow `POST` from `https://oppoxmmt.com`, because the browser uploads photos straight to S3 with a pre-signed POST.
4. **Contest dates:** set `opensAt` and `closesAt` in `config/selfiebooth.json` (IST), or use `SELFIE_OPENS_AT` and `SELFIE_CLOSES_AT`.
5. **Legal:** replace the `draft-v0` terms and privacy versions and the `#terms` / `#privacy` links with the final ones.
6. **Booths:** the 16 booths from the dispatch checklist are in `config/selfie-booths.json`; print QR posters from the admin page.
7. **Smoke test** on the live URL: submit one entry from a phone on mobile data, then check it in the admin page.
