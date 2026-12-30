# PAK SAAF v3.0 — VIDEO GALLERY + SUCCESS STORIES
## Complete Deployment Guide (2-Day Sprint Package)

This package contains EVERYTHING: backend, both updated pages, and this guide.
No other file is needed. Follow the steps in order.

---

## WHAT IS NEW IN v3.0

| Feature | Detail |
|---|---|
| Video upload | Officers upload 4 videos/day (max 2 min, max 20MB) via Dashboard |
| Video storage | Cloudflare R2 direct browser upload (presigned URLs) — Render stays FREE |
| Video retention | Auto-deleted after 6 working days (same rule as images) |
| Video gallery | Public "Videos" tab on index.html, same District→Tehsil→VC navigation |
| Success stories | Officers submit title + description + 3 photos (Cloudinary) |
| Story approval | Stories are PERMANENT but hidden until admin approves |
| Public stories | "Success Stories" tab on index.html |
| Admin tools | Dashboard → "Story Approvals" panel (approve/reject) |

Files changed in this package: `server.js` (1206 lines), `public/index.html`,
`public/dashboard.html`, plus new `test-r2.js`.

---

## STEP 0 — VERIFY YOUR R2 SETUP (do this FIRST)

```powershell
cd E:\pak-saaf-gallery
node test-r2.js
```

**Expected output (3 green lines):**
```
✅ R2 CONNECTION OK - bucket reachable, objects: 0
✅ WRITE OK - test file uploaded
🎉 R2 IS FULLY READY FOR VIDEOS
```

If FAILED, check your `.env` — all 5 R2 lines must look like this:
```
R2_BUCKET_NAME=pak-saaf-gallery
R2_PUBLIC_URL=https://pub-xxxxxxxx.r2.dev          <- NO slash at the end
R2_ACCESS_KEY_ID=xxxxxxxx                          <- the Access Key ID
R2_SECRET_KEY=xxxxxxxx                             <- the Secret Access Key
R2_ENDPOINT=https://<accountid>.r2.cloudflarestorage.com   <- NO bucket name in it
```
Common mistakes: R2_ENDPOINT must NOT contain the bucket name.
R2_PUBLIC_URL is the pub-xxxx.r2.dev link from "Public R2.dev Bucket URL".

---

## STEP 1 — INSTALL THE PACKAGE LOCALLY

1. Extract this zip, copy all files into `E:\pak-saaf-gallery` (replace when asked).
2. Your `.env` from before stays — do not delete it.
3. Install (packages are already in package.json, nothing new to add):
```powershell
cd E:\pak-saaf-gallery
npm install --legacy-peer-deps
```

## STEP 2 — LOCAL TEST

```powershell
$env:PORT=3005
node server.js
```
Expect: `✅ MongoDB Connected` + `🚀 Server running on port 3005`.

Open http://localhost:3005 and test (WARNING: this uses the LIVE database):

**As officer (e.g. pes_001 / 12345):**
1. Dashboard → "Video Upload" → upload 1 short video (< 2 min).
   Status text goes: Getting permission → Uploading to R2 → Saving → panel refreshes.
2. Try a 3-minute video → must be rejected with "Maximum 2 minutes".
3. Upload 4 videos → 5th attempt must say "Daily limit reached".
4. Delete one video → slot becomes free again.
5. "Success Story" → submit a test story with 1 photo → appears as "Pending".

**As admin (dglg_admin / admin123):**
6. Dashboard → "Story Approvals" → see the test story → click Approve.
7. index.html → "Videos" tab → your test video plays.
8. index.html → "Success Stories" tab → the approved story appears.

## STEP 3 — DEPLOY TO PRODUCTION

1. Add the 5 R2 variables in Render → your service → Environment:
   R2_BUCKET_NAME, R2_PUBLIC_URL, R2_ACCESS_KEY_ID, R2_SECRET_KEY, R2_ENDPOINT
   (same values as local .env) → Save Changes.
2. Push the code:
```powershell
cd E:\pak-saaf-gallery
git add .
git commit -m "v3.0: Video gallery (R2 presigned) + Success stories with approval"
git push origin main
```
3. Render auto-deploys (~2-3 min). Watch "Logs" until you see
   `✅ MongoDB Connected` and `🚀 Server running`.

## STEP 4 — VERIFY PRODUCTION

Repeat officer tests 1, 3, 5 and admin tests 6-8 on the LIVE site
(same URLs users already have). Video upload must work from the live site too.

---

## TROUBLESHOOTING

| Symptom | Fix |
|---|---|
| `MONGO_URI ... undefined` | .env missing/empty/misnamed — see earlier steps |
| R2 test fails | Check the 5 R2 lines in .env (see Step 0) |
| Upload stuck at "Getting permission" | R2 variables missing in Render Environment |
| "SignatureDoesNotMatch" | R2_SECRET_KEY copied wrong — re-copy from Cloudflare |
| "NoSuchBucket" | R2_BUCKET_NAME spelling or endpoint has bucket name inside |
| Video plays locally but not live | R2_PUBLIC_URL missing in Render environment |
| npm deprecation warnings | Harmless, ignore. NEVER run `npm audit fix --force` |
| Old videos not auto-deleted | Cleanup runs hourly after server start; check Render logs for 🧹 |

## COST RECAP (monthly)

| Service | Free tier | Your usage | Cost |
|---|---|---|---|
| Render | 750 hrs | 1 service | Rs. 0 |
| MongoDB Atlas | 512MB | ~KBs of metadata | Rs. 0 |
| Cloudinary | 25GB | images (unchanged) | Rs. 0 |
| Cloudflare R2 | 10GB + free egress | ~2.4GB/day if all 38 districts upload | Rs. 0 - 500 |

Worst case R2: 38 districts x 4 videos x ~15MB x 7 days ≈ 16GB
→ over free tier by ~6GB → about Rs. 500/month. Only if EVERY district uploads daily.

## SECURITY NOTES

- `.env` and `.gitignore` included: `.env` never goes to GitHub.
- Officer videos: only own VC, only today, 4/day, 120s, 20MB — enforced SERVER-side.
- Stories: officer sees own status only; public sees APPROVED only; admin-only review.
- R2 keys live only in .env + Render — never in HTML/JS the browser can read.
