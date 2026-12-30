# Pak Saaf Image Gallery - Complete Package v2.0

This zip contains EVERYTHING needed to run the project locally
(server.js, all 4 pages, package.json with every dependency).

## Setup in 4 steps (Windows PowerShell)

### 1. Extract this zip
Extract to `E:\pak-saaf-gallery` (replace the old folder contents).

### 2. Create your .env (secrets are never included in zips)
```powershell
notepad E:\pak-saaf-gallery\.env
```
Click "Yes" to create. Copy the block from `.env.example`,
then fill the 5 old values from Render Dashboard -> Environment:
MONGO_URI, CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY,
CLOUDINARY_API_SECRET, JWT_SECRET. Save with Ctrl+S.

### 3. Install packages
```powershell
cd E:\pak-saaf-gallery
npm install --legacy-peer-deps
```
(2-5 minutes. Includes the new R2/video packages:
@aws-sdk/client-s3, @aws-sdk/s3-request-presigner, sharp)

### 4. Run
```powershell
$env:PORT=3005
node server.js
```
Open http://localhost:3005

## Warning
Local copy connects to the SAME production MongoDB as the live site.
Test uploads appear online.

## What's inside
- server.js            -> latest backend (VC archive, PDF, ZIP endpoints)
- public/login.html    -> glassmorphism login
- public/index.html    -> 4-column gallery grid
- public/change-password.html -> password strength meter
- public/dashboard.html -> Dashboard v3 (sidebar + analytics + officer archive)
- package.json         -> all dependencies
- .env.example         -> template for your secrets
