require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const multer = require('multer');
const path = require('path');
const helmet = require('helmet');
const archiver = require('archiver');
const axios = require('axios');
const PDFDocument = require('pdfkit');
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app = express();

// --- Security Middleware ---
// CSP is disabled to allow inline script buttons (onclick) to work properly in the browser
app.use(helmet({
  contentSecurityPolicy: false,
}));
app.use(express.json({ limit: '15mb' })); // raised for story photos (data URLs)
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: function (res, filePath) {
    // HTML must always come fresh from the server — never cached, so
    // normal F5 refresh always shows the current version
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
    }
  }
}));
// API responses are live data — forbid all browser/proxy caching
app.use('/api', function (req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log('✅ MongoDB Connected'))
  .catch(err => console.error('MongoDB Error:', err));

// --- Models ---
const Village = mongoose.model('Village', new mongoose.Schema({
  District: String, 
  Tehsil: String, 
  'Village Councils': String
}));

const User = mongoose.model('User', new mongoose.Schema({
  username: { type: String, unique: true, required: true },
  password: String,
  role: { type: String, default: 'officer' },
  vcId: { type: mongoose.Schema.Types.ObjectId, ref: 'Village', default: null, unique: true, sparse: true },
  district: String, tehsil: String, vcName: String,
  mustChangePassword: { type: Boolean, default: false }
}));

const DateEntry = mongoose.model('DateEntry', new mongoose.Schema({
  vcId: { type: mongoose.Schema.Types.ObjectId, ref: 'Village' },
  date: String,
  pairs: [{
    slot: Number,
    before: { url: String, cloudinaryId: String },
    after: { url: String, cloudinaryId: String }
  }]
}));

// --- Cloudflare R2 Client (Video Storage - direct browser upload, bypasses Render bandwidth) ---
const s3 = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_KEY
  }
});

// --- Video Model: same pattern as DateEntry, 4 slots/day, 6-working-day retention ---
const VideoEntry = mongoose.model('VideoEntry', new mongoose.Schema({
  vcId: { type: mongoose.Schema.Types.ObjectId, ref: 'Village' },
  date: String,
  videos: [{
    slot: Number,
    key: String,        // R2 object key
    url: String,        // R2 public URL
    thumbKey: String,   // R2 thumbnail key
    thumbUrl: String,
    sizeMB: Number,
    durationSec: Number,
    uploadedAt: { type: Date, default: Date.now }
  }]
}));

// --- Success Story Model: permanent storage, hidden until admin approves ---
const Story = mongoose.model('Story', new mongoose.Schema({
  vcId: { type: mongoose.Schema.Types.ObjectId, ref: 'Village', default: null },
  officerName: String,
  district: String, tehsil: String, vcName: String,
  title: { type: String, required: true },
  description: String,
  photos: [{ url: String, publicId: String }], // legacy: old photo-based stories
  videos: [{ key: String, url: String, thumbKey: String, thumbUrl: String, sizeMB: Number, durationSec: Number }],
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  submittedAt: { type: Date, default: Date.now },
  reviewedAt: Date,
  reviewedBy: String
}));

const VIDEO_LIMITS = { maxPerDay: 4, maxDurationSec: 120, maxSizeMB: 20 };
// Story videos: up to 4 inside ONE story, and 4 in TOTAL per Village Council (permanent storage)
const STORY_VIDEO_LIMITS = { maxCount: 4, maxDurationSec: 120, maxSizeMB: 20 };
const STORY_VC_MAX_VIDEOS = 4;

// Admin acts on behalf of a VC (vcId in request body); officers always act on their own VC
function resolveTargetVc(req) {
  if (req.user.role === 'admin') {
    const v = req.body && req.body.vcId;
    return (v && mongoose.Types.ObjectId.isValid(String(v))) ? String(v) : null;
  }
  return req.user.vcId || null;
}

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: { folder: 'pak-saaf-gallery', allowed_formats: ['jpg', 'png', 'jpeg', 'webp'] }
});
// SECURITY FIX: Enforce 500KB server-side limit to prevent compression bypass
const upload = multer({ 
  storage: storage, 
  limits: { fileSize: 500 * 1024 } 
});

function auth(req, res, next) {
  // Check both the Authorization header AND the URL query parameter (for CSV download)
  const token = req.header('Authorization') || req.query.token;
  if (!token) return res.status(401).json({ msg: 'No token' });
  try {
    req.user = jwt.verify(token.replace('Bearer ', ''), process.env.JWT_SECRET);
    next();
  } catch (e) { res.status(403).json({ msg: 'Invalid or expired token' }); }
}

// --- Pakistan Standard Time (PKT) Date Helpers ---
// This ensures the 12 AM rollover and Sunday skips happen strictly on Pakistan Time
function getPakistanDateString(date = new Date()) {
  const pkTime = new Date(date.getTime() + (5 * 60 * 60 * 1000));
  const year = pkTime.getUTCFullYear();
  const month = String(pkTime.getUTCMonth() + 1).padStart(2, '0');
  const day = String(pkTime.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
function getRecentPakistanDates(count) {
  const dates = [];
  let daysAgo = 0;
  while(dates.length < count) {
    const d = new Date();
    d.setDate(d.getDate() - daysAgo);
    const pkDate = new Date(d.getTime() + (5 * 60 * 60 * 1000));
    if (pkDate.getUTCDay() !== 0) { // 0 is Sunday
      dates.push(getPakistanDateString(d));
    }
    daysAgo++;
  }
  return dates;
}

// --- AUTO-DELETE LOGIC (Strict 6 Calendar Days) ---
async function cleanupOldDates() {
  try {
    // Get the strict 6 valid working dates (e.g., Sep 16, 15, 14, 12, 11, 10)
    const recentValidDates = getRecentPakistanDates(6);
    
    // Find ALL entries in the database where the date is NOT in the valid list
    const oldEntries = await DateEntry.find({ date: { $nin: recentValidDates } });
    
    for (const entry of oldEntries) {
      for (const pair of entry.pairs) {
        await cloudinary.uploader.destroy(pair.before.cloudinaryId);
        await cloudinary.uploader.destroy(pair.after.cloudinaryId);
      }
      await DateEntry.findByIdAndDelete(entry._id);
      console.log(`🧹 Deleted old entry for date: ${entry.date}`);
    }

    // --- Purge expired videos from R2 + database (same 6-working-day rule) ---
    const oldVideoEntries = await VideoEntry.find({ date: { $nin: recentValidDates } });
    for (const vEntry of oldVideoEntries) {
      for (const vid of vEntry.videos) {
        try {
          if (vid.key) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: vid.key }));
          if (vid.thumbKey) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: vid.thumbKey }));
        } catch (e) { console.error('R2 delete error:', e.message); }
      }
      await VideoEntry.findByIdAndDelete(vEntry._id);
      console.log(`🧹 Deleted old video entry for date: ${vEntry.date}`);
    }
  } catch (err) { console.error('Cleanup error:', err); }
}
cleanupOldDates();
setInterval(cleanupOldDates, 60 * 60 * 1000);

// --- Routes ---
app.get('/api/hierarchy', async (req, res) => { try { res.json(await Village.find()); } catch(e) { res.json([]); } });

// --- DISTRICT THUMBNAILS API (Optimized for speed) ---
app.get('/api/district-thumbnails', async (req, res) => {
  try {
    // Use MongoDB Aggregation to find the latest upload per district efficiently
    const pipeline = [
      { $sort: { date: -1 } },
      { $lookup: { from: "villages", localField: "vcId", foreignField: "_id", as: "village" } },
      { $unwind: "$village" },
      { $group: { _id: "$village.District", latestEntry: { $first: "$$ROOT" } } }
    ];
    const results = await DateEntry.aggregate(pipeline);
    
    const thumbnails = {};
    results.forEach(r => {
      const pairs = r.latestEntry.pairs;
      if (pairs && pairs.length > 0) {
        // Get up to 4 image URLs and apply Cloudinary thumbnail transformation (w_200,h_125,c_fill)
        thumbnails[r._id] = pairs.slice(0, 4).map(p => p.before.url.replace('/upload/', '/upload/w_200,h_125,c_fill/'));
      }
    });
    res.json(thumbnails);
  } catch (e) {
    res.json({}); // Return empty object on error so frontend doesn't crash
  }
});

app.get('/api/images', async (req, res) => {
  try {
    const { vcId, date } = req.query;
    let filter = {};
    if (vcId) filter.vcId = vcId;
    if (date) filter.date = date;
    res.json(await DateEntry.find(filter).sort({ date: -1 }));
  } catch (e) { res.json([]); }
});

app.post('/api/login', async (req, res) => {
  await cleanupOldDates(); // NEW: Clean up old images before logging in
  const user = await User.findOne({ username: req.body.username });
  if (!user || !(await bcrypt.compare(req.body.password, user.password))) return res.status(401).json({ msg: 'Invalid credentials' });
  const token = jwt.sign({ id: user._id, role: user.role, vcId: user.vcId, mustChangePassword: user.mustChangePassword }, process.env.JWT_SECRET, { expiresIn: '8h' });
  res.json({ token, role: user.role, vcId: user.vcId, mustChangePassword: user.mustChangePassword, district: user.district, tehsil: user.tehsil, vcName: user.vcName });
});

app.post('/api/change-password', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    user.password = await bcrypt.hash(req.body.newPassword, 10);
    user.mustChangePassword = false;
    await user.save();
    res.json({ msg: 'Password changed successfully' });
  } catch(e) { res.status(500).json({ msg: 'Failed to change password' }); }
});

app.post('/api/register', async (req, res) => {
  try {
    const userCount = await User.countDocuments();
    const isFirstUser = userCount === 0;
    if (!isFirstUser) {
      const token = req.header('Authorization');
      if (!token) return res.status(403).json({ msg: 'Admin access only' });
      const verifiedUser = jwt.verify(token.replace('Bearer ', ''), process.env.JWT_SECRET);
      if (verifiedUser.role !== 'admin') return res.status(403).json({ msg: 'Admin access only' });
    }
    const { username, password, vcId, district, tehsil, vcName } = req.body;
    const existingUser = await User.findOne({ username: username.toLowerCase() });
    if (existingUser) return res.status(400).json({ msg: 'Username already exists.' });
    if (vcId) {
      const existingVcUser = await User.findOne({ vcId });
      if (existingVcUser) return res.status(400).json({ msg: 'This Village Council already has an account.' });
    }
    const hash = await bcrypt.hash(password || '12345', 10);
    await User.create({ username: username.toLowerCase(), password: hash, role: isFirstUser ? 'admin' : 'officer', vcId: vcId || null, district: district || 'All', tehsil: tehsil || '', vcName: vcName || '', mustChangePassword: !isFirstUser });
    res.json({ msg: 'Account created successfully' });
  } catch (e) { res.status(400).json({ msg: e.code === 11000 ? 'Duplicate detected.' : 'Error creating user' }); }
});

// --- USER PAGINATED ROUTE (With Date Filter & Pairs Status) ---
app.get('/api/users/paginated', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = 50; 
    const search = req.query.search || '';
    const dateFilter = req.query.date || '';
    
    let query = { role: 'officer' };
    if (search) {
      query = { role: 'officer', $or: [{ username: { $regex: search, $options: 'i' } }, { vcName: { $regex: search, $options: 'i' } }] };
    }
    
    const totalUsers = await User.countDocuments(query);
    // Use .lean() so we can attach a dynamic upload status to the user objects
    const users = await User.find(query).select('-password').skip((page - 1) * limit).limit(limit).lean();
    
    // NEW: If a date is selected, fetch the upload status for these 50 users on that date:
    // images (pairs), videos (of that date) and story videos (permanent, max 4 per VC)
    if (dateFilter && users.length > 0) {
      const vcIds = users.map(u => u.vcId).filter(id => id);
      const entries = await DateEntry.find({ vcId: { $in: vcIds }, date: dateFilter });
      const entryMap = {};
      entries.forEach(e => entryMap[e.vcId.toString()] = e.pairs.length);

      const videoEntries = await VideoEntry.find({ vcId: { $in: vcIds }, date: dateFilter });
      const videoMap = {};
      videoEntries.forEach(e => videoMap[e.vcId.toString()] = e.videos.length);

      const storyDocs = await Story.find({ vcId: { $in: vcIds }, status: { $ne: 'rejected' } }).select('vcId videos');
      const storyMap = {};
      storyDocs.forEach(s => { storyMap[String(s.vcId)] = (storyMap[String(s.vcId)] || 0) + ((s.videos || []).length); });

      users.forEach(u => {
        const key = u.vcId ? u.vcId.toString() : '';
        u.uploadedPairs = key ? (entryMap[key] || 0) : 0;
        u.uploadedVideos = key ? (videoMap[key] || 0) : 0;
        u.storyVideos = key ? (storyMap[key] || 0) : 0;
      });
    }
    
    res.json({ users, totalPages: Math.ceil(totalUsers / limit), currentPage: page, totalUsers });
  } catch(e) { res.status(500).json({ msg: 'Failed' }); }
});

app.post('/api/users/generate', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const villages = await Village.find().sort({ District: 1, Tehsil: 1, 'Village Councils': 1 });
    const existingUsers = await User.find({ role: 'officer' });
    const existingUsernames = new Set(existingUsers.map(u => u.username));
    const existingVcIds = new Set(existingUsers.map(u => u.vcId?.toString()));
    const districtCounters = {};
    const newUsers = [];
    
    // OPTIMIZATION: Hash the password only ONCE to save server CPU time
    const hashedPassword = await bcrypt.hash('12345', 10);
    
    for (const v of villages) {
      if (existingVcIds.has(v._id.toString())) continue;
      let distCode = v.District.substring(0, 3).toLowerCase().replace(/[^a-z]/g, '');
      if (!districtCounters[distCode]) districtCounters[distCode] = 0;
      let username;
      do {
        districtCounters[distCode]++;
        username = `${distCode}_${String(districtCounters[distCode]).padStart(3, '0')}`;
      } while (existingUsernames.has(username)); 
      existingUsernames.add(username);
      newUsers.push({ 
        username, 
        password: hashedPassword, 
        role: 'officer', 
        vcId: v._id, 
        district: v.District, 
        tehsil: v.Tehsil, 
        vcName: v['Village Councils'], 
        mustChangePassword: true 
      });
    }
    if (newUsers.length > 0) await User.insertMany(newUsers);
    res.json({ msg: `Generated ${newUsers.length} new accounts. Existing VCs skipped.` });
  } catch (err) { res.status(500).json({ msg: 'Generation failed' }); }
});

app.post('/api/users/reset/:id', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const user = await User.findById(req.params.id);
    user.password = await bcrypt.hash('12345', 10);
    user.mustChangePassword = true;
    await user.save();
    res.json({ msg: 'Password reset to 12345' });
  } catch(e) { res.status(500).json({ msg: 'Failed' }); }
});

app.delete('/api/users/:id', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try { await User.findByIdAndDelete(req.params.id); res.json({ msg: 'User deleted' }); } catch(e) { res.status(500).json({ msg: 'Failed' }); }
});

app.get('/api/users/csv', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const users = await User.find();
    let csv = 'Username,Temp Password,District,Tehsil,Village Council,Role,Password Changed\n';
    users.forEach(u => {
      csv += `${u.username},${u.mustChangePassword ? '12345' : 'Changed'},${u.district || 'All'},${u.tehsil || ''},${u.vcName || ''},${u.role},${u.mustChangePassword ? 'No' : 'Yes'}\n`;
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=vc_accounts.csv');
    res.send(csv);
  } catch(e) { res.status(500).json({ msg: 'Failed' }); }
});

// --- ANALYTICS ROUTE (Date-wise Split · District / Tehsil / VC filters) ---
function fmtDateLabel(d) { return new Date(d + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }); }

app.get('/api/stats/compliance', auth, async (req, res) => {
  try {
    const today = getPakistanDateString();
    const recentDates = getRecentPakistanDates(6);
    // Officers always see their own VC; admins may filter by vcId, district or tehsil
    const targetVcId = req.user.role === 'admin' ? (req.query.vcId || null) : null;
    let scopeVcIds = null;
    if (req.user.role === 'admin' && !targetVcId && (req.query.district || req.query.tehsil)) {
      const vm = {};
      if (req.query.district) vm.District = req.query.district;
      if (req.query.tehsil) vm.Tehsil = req.query.tehsil;
      scopeVcIds = (await Village.find(vm).distinct('_id')).map(String);
    }
    const scoped = (q) => scopeVcIds ? Object.assign(q, { vcId: { $in: scopeVcIds } }) : q;

    let totalVcs, uploadedTodayCount, uploaded6DaysCount;
    let chartLabels = [];
    let chartData = [];

    // One specific VC (admin filter)
    if (targetVcId) {
      totalVcs = 1;
      uploadedTodayCount = await DateEntry.countDocuments({ vcId: targetVcId, date: today, 'pairs.3': { $exists: true } }) > 0 ? 1 : 0;
      uploaded6DaysCount = await DateEntry.countDocuments({ vcId: targetVcId, date: { $in: recentDates }, 'pairs.3': { $exists: true } }) > 0 ? 1 : 0;
      for (const d of recentDates) {
        chartLabels.push(fmtDateLabel(d));
        const entry = await DateEntry.findOne({ vcId: targetVcId, date: d });
        chartData.push(Math.round(((entry ? entry.pairs.length : 0) / 4) * 100));
      }
    } else if (req.user.role === 'admin') {
      // ADMIN VIEW — global, or scoped to a district / tehsil
      totalVcs = scopeVcIds ? scopeVcIds.length : await Village.countDocuments();
      uploadedTodayCount = await DateEntry.countDocuments(scoped({ date: today, 'pairs.3': { $exists: true } }));
      uploaded6DaysCount = (await DateEntry.find(scoped({ date: { $in: recentDates }, 'pairs.3': { $exists: true } })).distinct('vcId')).length;
      for (const d of recentDates) {
        chartLabels.push(fmtDateLabel(d));
        const compliantCount = await DateEntry.countDocuments(scoped({ date: d, 'pairs.3': { $exists: true } }));
        chartData.push(totalVcs > 0 ? Math.round((compliantCount / totalVcs) * 100) : 0);
      }
    } else {
      // OFFICER VIEW — shows ONLY their own VC stats (Total VCs = 1)
      totalVcs = 1;
      const vcId = req.user.vcId;
      uploadedTodayCount = await DateEntry.countDocuments({ vcId, date: today, 'pairs.3': { $exists: true } }) > 0 ? 1 : 0;
      uploaded6DaysCount = await DateEntry.countDocuments({ vcId, date: { $in: recentDates }, 'pairs.3': { $exists: true } }) > 0 ? 1 : 0;

      for (const d of recentDates) {
        const formattedDate = new Date(d+'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
        chartLabels.push(formattedDate);
        const entry = await DateEntry.findOne({ vcId, date: d });
        const pairs = entry ? entry.pairs.length : 0;
        chartData.push(Math.round((pairs / 4) * 100));
      }
    }
    
    res.json({ totalVcs, uploadedTodayCount, uploaded6DaysCount, chartLabels, chartData });
  } catch(e) { res.status(500).json({ msg: 'Stats failed' }); }
});

// --- ZERO COMPLIANCE ROUTE (Date Specific & Overall - Requires 4 Pairs) ---
app.get('/api/stats/noncompliant', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const selectedDate = req.query.date;
    
    // A VC is only compliant if they have 4 pairs (pairs array length is 4)
    let query = { 'pairs.3': { $exists: true } }; 
    
    if (selectedDate === 'overall') {
      // Check the entire 6-day window
      const recentDates = getRecentPakistanDates(6);
      query.date = { $in: recentDates };
    } else {
      // Check specific date (or default to today)
      query.date = selectedDate || getPakistanDateString();
    }
    
    // Find VCs that DID complete 4 pairs
    const compliantVcIds = await DateEntry.find(query).distinct('vcId');
    
    // Find VCs that are NOT in the compliant list — scoped to the selected District / Tehsil when given
    const scope = {};
    if (req.query.district && req.query.district !== 'all') scope.District = req.query.district;
    if (req.query.tehsil) scope.Tehsil = req.query.tehsil;
    const nonCompliantVillages = await Village.find(Object.assign({ _id: { $nin: compliantVcIds } }, scope)).sort({ District: 1, Tehsil: 1, 'Village Councils': 1 });
    
    const officers = await User.find({ vcId: { $in: nonCompliantVillages.map(v => v._id) } });
    const officerMap = {};
    officers.forEach(o => officerMap[o.vcId] = o.username);

    const result = nonCompliantVillages.map(v => ({
      district: v.District, tehsil: v.Tehsil, vcName: v['Village Councils'], officer: officerMap[v._id] || 'No Account'
    }));
    res.json({ count: result.length, villages: result, date: selectedDate });
  } catch(e) { res.status(500).json({ msg: 'Failed' }); }
});

// --- UPLOAD LOGIC (With Orphan Cleanup, Multer Error Handler, & Strict Date Validation) ---
app.post('/api/upload', auth, (req, res, next) => {
  upload.fields([
    { name: 'pair1_before', maxCount: 1 }, { name: 'pair1_after', maxCount: 1 },
    { name: 'pair2_before', maxCount: 1 }, { name: 'pair2_after', maxCount: 1 },
    { name: 'pair3_before', maxCount: 1 }, { name: 'pair3_after', maxCount: 1 },
    { name: 'pair4_before', maxCount: 1 }, { name: 'pair4_after', maxCount: 1 }
  ])(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ msg: `Upload Error: ${err.message}` });
    } else if (err) {
      return res.status(500).json({ msg: 'Server Error during upload.' });
    }
    next();
  });
}, async (req, res) => {
  try {
    await cleanupOldDates(); // NEW: Clean up old images before uploading new ones
    const vcId = req.user.role === 'admin' ? req.body.vcId : req.user.vcId;
    const { date } = req.body;
    
    // SECURITY CHECK - Verify the date is valid and not a Sunday
    const recentValidDates = getRecentPakistanDates(6);
    if (!recentValidDates.includes(date)) {
      // If the date is not in the allowed 6 days, delete any uploaded files and reject
      if (req.files) Object.values(req.files).flat().forEach(f => cloudinary.uploader.destroy(f.filename));
      return res.status(400).json({ msg: 'Invalid date. You can only upload for the current or last 5 working days (Sundays skipped).' });
    }

    let entry = await DateEntry.findOne({ vcId, date });
    let isNew = false;
    
    if (!entry) {
      const dateCount = await DateEntry.countDocuments({ vcId });
      if (dateCount >= 6) {
        Object.values(req.files).flat().forEach(f => cloudinary.uploader.destroy(f.filename));
        return res.status(400).json({ msg: 'Your 6 days are complete. Wait for next day.' });
      }
      entry = new DateEntry({ vcId, date, pairs: [] }); isNew = true;
    }

    let uploadedCount = 0; let rejectedMsg = '';
    for (let i = 1; i <= 4; i++) {
      const beforeFile = req.files[`pair${i}_before`]?.[0];
      const afterFile = req.files[`pair${i}_after`]?.[0];
      if (beforeFile && afterFile) {
        if (entry.pairs.some(p => p.slot === i)) {
          cloudinary.uploader.destroy(beforeFile.filename); cloudinary.uploader.destroy(afterFile.filename);
          rejectedMsg += `Pair ${i} already exists. Admin must delete first. `;
        } else {
          entry.pairs.push({ slot: i, before: { url: beforeFile.path, cloudinaryId: beforeFile.filename }, after: { url: afterFile.path, cloudinaryId: afterFile.filename } });
          uploadedCount++;
        }
      } else if (beforeFile || afterFile) {
        if (beforeFile) cloudinary.uploader.destroy(beforeFile.filename);
        if (afterFile) cloudinary.uploader.destroy(afterFile.filename);
        rejectedMsg += `Pair ${i} needs BOTH Before and After. `;
      }
    }
    
    if (uploadedCount === 0 && !isNew) return res.json({ msg: rejectedMsg || 'No new pairs uploaded.' });

    // SECURITY FIX: If DB fails, delete from Cloudinary to prevent orphans
    try {
      await entry.save();
    } catch (dbErr) {
      console.error("DB Save Failed! Deleting orphaned Cloudinary files.");
      for (let i = 1; i <= 4; i++) {
        const bFile = req.files[`pair${i}_before`]?.[0];
        const aFile = req.files[`pair${i}_after`]?.[0];
        if (bFile) cloudinary.uploader.destroy(bFile.filename);
        if (aFile) cloudinary.uploader.destroy(aFile.filename);
      }
      return res.status(500).json({ msg: 'Database error. Images rejected.' });
    }

    res.json({ msg: `Uploaded ${uploadedCount} pair(s) successfully. ${rejectedMsg}` });
  } catch (err) { res.status(500).json({ msg: 'Upload failed' }); }
});

// Delete a whole upload day — admin for any VC, officer for their OWN VC (fix wrong uploads themselves)
app.delete('/api/dateentry/:entryId', auth, async (req, res) => {
  try {
    const entry = await DateEntry.findById(req.params.entryId);
    if (!entry) return res.status(404).json({ msg: 'Not found' });
    if (req.user.role !== 'admin' && String(entry.vcId || '') !== String(req.user.vcId || '')) {
      return res.status(403).json({ msg: 'You can only delete your own Village Council uploads.' });
    }
    for (const pair of entry.pairs) {
      await cloudinary.uploader.destroy(pair.before.cloudinaryId);
      await cloudinary.uploader.destroy(pair.after.cloudinaryId);
    }
    await DateEntry.findByIdAndDelete(entry._id);
    res.json({ msg: 'Date deleted successfully' });
  } catch (err) { res.status(500).json({ msg: 'Failed' }); }
});

// Delete ONE before/after pair — admin for any VC, officer for their OWN VC (slot becomes free again)
app.delete('/api/dateentry/:entryId/pair/:slot', auth, async (req, res) => {
  try {
    const entry = await DateEntry.findById(req.params.entryId);
    if (!entry) return res.status(404).json({ msg: 'Not found' });
    if (req.user.role !== 'admin' && String(entry.vcId || '') !== String(req.user.vcId || '')) {
      return res.status(403).json({ msg: 'You can only delete your own Village Council uploads.' });
    }
    const slot = parseInt(req.params.slot, 10);
    const pair = entry.pairs.find(p => Number(p.slot) === slot);
    if (!pair) return res.status(404).json({ msg: 'Pair not found' });
    try {
      await cloudinary.uploader.destroy(pair.before.cloudinaryId);
      await cloudinary.uploader.destroy(pair.after.cloudinaryId);
    } catch (e) { console.error('Cloudinary delete error:', e.message); }
    entry.pairs = entry.pairs.filter(p => Number(p.slot) !== slot);
    if (entry.pairs.length === 0) await DateEntry.findByIdAndDelete(entry._id);
    else await entry.save();
    res.json({ msg: 'Pair deleted successfully' });
  } catch (err) { res.status(500).json({ msg: 'Failed' }); }
});

// --- PDF & ZIP ARCHIVE ROUTES ---

// Helper function to generate PDF pages (LEGAL SIZE — 3 pairs/page, official government style)
async function generatePdf(doc, entries, villages) {
  const marginX = 35;
  const marginTop = 35;
  const marginBottom = 55;
  const pageWidth = doc.page.width - (marginX * 2);
  const pageHeight = doc.page.height;

  const imgGap = 12;
  const imgWidth = (pageWidth - imgGap) / 2;
  const imgHeight = 195;

  const headerHeight = 24;
  const labelHeight = 14;
  const pairSpacing = 8;
  const pairBlockHeight = headerHeight + 6 + imgHeight + 4 + labelHeight + pairSpacing;

  const villageMap = {};
  villages.forEach(v => villageMap[v._id] = v);

  let pairCount = 0;
  let pageNumber = 1;

  // First page: set starting position after the title section
  doc.y = 130;

  // Draw page border + footer on first page
  drawPageDecorations(doc, marginX, marginTop, pageWidth, pageHeight, pageNumber, villages[0], entries.length);

  // Reset doc.y because drawPageDecorations may have changed it
  doc.y = 130;

  for (const entry of entries) {
    const village = villageMap[entry.vcId];
    if (!village) continue;

    for (const pair of entry.pairs) {
      pairCount++;

      const neededSpace = doc.y + pairBlockHeight;
      const availableSpace = pageHeight - marginBottom;
      if (neededSpace > availableSpace) {
        doc.addPage();
        pageNumber++;
        drawPageDecorations(doc, marginX, marginTop, pageWidth, pageHeight, pageNumber, villages[0], entries.length);
        doc.y = 50;
      }

      let currentY = doc.y;

      // === HEADER BAR (green with white text) ===
      doc.save();
      doc.rect(marginX, currentY, pageWidth, headerHeight).fillColor('#0d7d4f').fill();
      doc.restore();

      // Pair number badge (gold circle)
      doc.save();
      doc.circle(marginX + 14, currentY + headerHeight/2, 9).fillColor('#ffd76b').fill();
      doc.restore();
      doc.fontSize(10).fillColor('#04130d').font('Helvetica-Bold').text(
        String(pairCount), marginX + 9, currentY + headerHeight/2 - 5,
        { width: 10, align: 'center' }
      );

      // Header text
      doc.fontSize(9).fillColor('#ffffff').font('Helvetica-Bold').text(
        `${village.District}  ›  ${village.Tehsil}  ›  ${village['Village Councils']}`,
        marginX + 30, currentY + 4, { width: pageWidth - 200 }
      );
      doc.fontSize(8).fillColor('#a7c4b6').font('Helvetica').text(
        `${entry.date}  |  Pair ${pair.slot} of 4`,
        marginX + 30, currentY + 13, { width: pageWidth - 200 }
      );

      // Right side badge
      doc.fontSize(8).fillColor('#ffd76b').font('Helvetica-Bold').text(
        'OFFICIAL', marginX + pageWidth - 70, currentY + 8,
        { width: 70, align: 'right' }
      );

      currentY += headerHeight + 6;

      // === IMAGES ===
      const bUrl = pair.before.url.replace('/upload/', '/upload/w_600,h_460,c_fill,g_auto,q_auto:best/');
      const aUrl = pair.after.url.replace('/upload/', '/upload/w_600,h_460,c_fill,g_auto,q_auto:best/');

      // BEFORE image with border
      try {
        const bRes = await axios.get(bUrl, {
          responseType: 'arraybuffer',
          timeout: 12000,
          maxContentLength: 2 * 1024 * 1024
        });
        doc.save();
        doc.rect(marginX - 1, currentY - 1, imgWidth + 2, imgHeight + 2)
           .lineWidth(1).strokeColor('#0d7d4f').stroke();
        doc.restore();
        doc.image(Buffer.from(bRes.data), marginX, currentY, { width: imgWidth, height: imgHeight });
      } catch(e) {
        console.log(`Before image failed (Pair ${pair.slot}):`, e.message);
        doc.save();
        doc.rect(marginX, currentY, imgWidth, imgHeight)
           .lineWidth(1.5).strokeColor('#ff5a6e').fillColor('#f8f8f8').fillAndStroke();
        doc.restore();
        doc.fontSize(11).fillColor('#999999').font('Helvetica-Bold').text(
          'Image unavailable', marginX, currentY + imgHeight/2 - 6,
          { width: imgWidth, align: 'center' }
        );
      }

      // AFTER image with border
      try {
        const aRes = await axios.get(aUrl, {
          responseType: 'arraybuffer',
          timeout: 12000,
          maxContentLength: 2 * 1024 * 1024
        });
        doc.save();
        doc.rect(marginX + imgWidth + imgGap - 1, currentY - 1, imgWidth + 2, imgHeight + 2)
           .lineWidth(1).strokeColor('#0d7d4f').stroke();
        doc.restore();
        doc.image(Buffer.from(aRes.data), marginX + imgWidth + imgGap, currentY, { width: imgWidth, height: imgHeight });
      } catch(e) {
        console.log(`After image failed (Pair ${pair.slot}):`, e.message);
        doc.save();
        doc.rect(marginX + imgWidth + imgGap, currentY, imgWidth, imgHeight)
           .lineWidth(1.5).strokeColor('#ff5a6e').fillColor('#f8f8f8').fillAndStroke();
        doc.restore();
        doc.fontSize(11).fillColor('#999999').font('Helvetica-Bold').text(
          'Image unavailable', marginX + imgWidth + imgGap, currentY + imgHeight/2 - 6,
          { width: imgWidth, align: 'center' }
        );
      }

      currentY += imgHeight + 4;

      // === LABELS (red/green boxes) ===
      doc.save();
      doc.rect(marginX, currentY, imgWidth, labelHeight).fillColor('#cc3046').fill();
      doc.restore();
      doc.fontSize(9).fillColor('#ffffff').font('Helvetica-Bold').text(
        'BEFORE', marginX, currentY + 3,
        { width: imgWidth, align: 'center' }
      );

      doc.save();
      doc.rect(marginX + imgWidth + imgGap, currentY, imgWidth, labelHeight).fillColor('#0d7d4f').fill();
      doc.restore();
      doc.fillColor('#ffffff').text(
        'AFTER', marginX + imgWidth + imgGap, currentY + 3,
        { width: imgWidth, align: 'center' }
      );

      doc.font('Helvetica').fillColor('#074822');
      doc.y = currentY + labelHeight + pairSpacing;
    }
  }
}

// Helper: Draw official page decorations + title section
function drawPageDecorations(doc, marginX, marginTop, pageWidth, pageHeight, pageNumber, village, totalEntries) {
  // OUTER DOUBLE BORDER
  doc.save();
  doc.rect(15, 15, doc.page.width - 30, pageHeight - 30)
     .lineWidth(2.5).strokeColor('#0d7d4f').stroke();
  doc.rect(20, 20, doc.page.width - 40, pageHeight - 40)
     .lineWidth(0.5).strokeColor('#0d7d4f').stroke();
  doc.restore();

  if (pageNumber === 1) {
    // Top accent bar
    doc.save();
    doc.rect(35, 35, pageWidth, 6).fillColor('#ffd76b').fill();
    doc.restore();

    // Title
    doc.fontSize(14).fillColor('#0d7d4f').font('Helvetica-Bold').text(
      'PAK SAAF IMAGE GALLERY',
      35, 50, { width: pageWidth, align: 'center' }
    );
    doc.fontSize(9).fillColor('#6f8a7e').font('Helvetica').text(
      'Directorate General, Local Government & Rural Development Department',
      35, 65, { width: pageWidth, align: 'center' }
    );
    doc.fontSize(9).fillColor('#6f8a7e').text(
      'Government of Khyber Pakhtunkhwa',
      35, 76, { width: pageWidth, align: 'center' }
    );

    // Metadata box
    let metaY = 92;
    doc.save();
    doc.rect(35, metaY, pageWidth, 22).lineWidth(1).strokeColor('#0d7d4f').fillColor('#f4f8f5').fillAndStroke();
    doc.restore();

    if (village) {
      doc.fontSize(9).fillColor('#074822').font('Helvetica-Bold').text(
        `VC: ${village['Village Councils']}`,
        45, metaY + 4, { width: pageWidth/2 - 50 }
      );
      doc.fontSize(8).fillColor('#6f8a7e').font('Helvetica').text(
        `${village.District} › ${village.Tehsil}`,
        45, metaY + 14, { width: pageWidth/2 - 50 }
      );
    }

    doc.fontSize(8).fillColor('#6f8a7e').font('Helvetica').text(
      `Generated: ${new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })}`,
      pageWidth/2, metaY + 4, { width: pageWidth/2 - 40, align: 'right' }
    );
    doc.fontSize(8).fillColor('#6f8a7e').text(
      `Total Pairs: ${totalEntries * 4}  |  Report ID: RPT-${Date.now().toString().slice(-6)}`,
      pageWidth/2, metaY + 14, { width: pageWidth/2 - 40, align: 'right' }
    );
  } else {
    // Small page header for continuation pages
    doc.fontSize(8).fillColor('#6f8a7e').font('Helvetica').text(
      `PAK SAAF IMAGE GALLERY  ·  ${village ? village['Village Councils'] : 'VC Report'}  ·  Continued (Page ${pageNumber})`,
      35, 30, { width: pageWidth, align: 'center' }
    );
  }

  // FOOTER
  const footerY = pageHeight - 35;

  // Footer separator line
  doc.save();
  doc.moveTo(35, footerY - 5).lineTo(doc.page.width - 35, footerY - 5)
     .lineWidth(0.5).strokeColor('#0d7d4f').stroke();
  doc.restore();

  doc.fontSize(7).fillColor('#6f8a7e').font('Helvetica').text(
    'Pak Saaf Image Gallery  ·  Directorate General, LG&RDD, Khyber Pakhtunkhwa  ·  Confidential',
    marginX, footerY, { width: pageWidth - 100, align: 'left' }
  );
  doc.fontSize(7).fillColor('#0d7d4f').font('Helvetica-Bold').text(
    `Page ${pageNumber}`,
    marginX + pageWidth - 60, footerY,
    { width: 60, align: 'right' }
  );

  // Reset
  doc.font('Helvetica').fillColor('#074822');
}

// 1. Tehsil-wise PDF
app.get('/api/download/pdf/tehsil/:district/:tehsil', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const { district, tehsil } = req.params;
    const villages = await Village.find({ District: district, Tehsil: tehsil });
    const vcIds = villages.map(v => v._id);
    const entries = await DateEntry.find({ vcId: { $in: vcIds } }).sort({ date: 1, vcId: 1 });
    if (entries.length === 0) return res.status(404).send('No images found.');
    if (entries.length > 50) return res.status(400).send('Too many images for one PDF (Server limit). Please use ZIP Archive.');
    
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=${district}_${tehsil}_Report.pdf`);
    const doc = new PDFDocument({ size: [612, 1008], margin: 40 });
    doc.pipe(res);
    await generatePdf(doc, entries, villages);
    doc.end();
  } catch (err) { res.status(500).send('PDF Generation Failed'); }
});

// 2. District-wise PDF
app.get('/api/download/pdf/district/:district', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const { district } = req.params;
    const villages = await Village.find({ District: district });
    const vcIds = villages.map(v => v._id);
    const entries = await DateEntry.find({ vcId: { $in: vcIds } }).sort({ date: 1, vcId: 1 });
    if (entries.length === 0) return res.status(404).send('No images found.');
    if (entries.length > 50) return res.status(400).send('Too many images for one PDF (Server limit). Please use ZIP Archive.');
    
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=${district}_Report.pdf`);
    const doc = new PDFDocument({ size: [612, 1008], margin: 40 });
    doc.pipe(res);
    await generatePdf(doc, entries, villages);
    doc.end();
  } catch (err) { res.status(500).send('PDF Generation Failed'); }
});

// 3. Overall PDF (All Districts)
app.get('/api/download/pdf/overall', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const villages = await Village.find();
    const entries = await DateEntry.find().sort({ date: 1, vcId: 1 });
    if (entries.length === 0) return res.status(404).send('No images found.');
    if (entries.length > 50) return res.status(400).send('Too many images for one PDF (Server limit). Please use ZIP Archive.');
    
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=Overall_Provincial_Report.pdf`);
    const doc = new PDFDocument({ size: [612, 1008], margin: 40 });
    doc.pipe(res);
    await generatePdf(doc, entries, villages);
    doc.end();
  } catch (err) { res.status(500).send('PDF Generation Failed'); }
});

// 4. District-wise ZIP Archive
app.get('/api/download/zip/district/:district', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const district = req.params.district;
    const villages = await Village.find({ District: district });
    const vcIds = villages.map(v => v._id);
    const entries = await DateEntry.find({ vcId: { $in: vcIds } });
    if (entries.length === 0) return res.status(404).send('No images found.');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename=${district}_6Day_Archive.zip`);
    const zip = archiver('zip', { zlib: { level: 9 } });
    zip.pipe(res);
    const villageMap = {};
    villages.forEach(v => villageMap[v._id] = v);
    for (const entry of entries) {
      const village = villageMap[entry.vcId];
      for (const pair of entry.pairs) {
        const bRes = await axios.get(pair.before.url, { responseType: 'arraybuffer' });
        zip.append(Buffer.from(bRes.data, 'binary'), { name: `${village.Tehsil}/${village['Village Councils']}/${entry.date}/pair${pair.slot}_before.jpg` });
        const aRes = await axios.get(pair.after.url, { responseType: 'arraybuffer' });
        zip.append(Buffer.from(aRes.data, 'binary'), { name: `${village.Tehsil}/${village['Village Councils']}/${entry.date}/pair${pair.slot}_after.jpg` });
      }
    }
    await zip.finalize();
  } catch (err) { res.status(500).send('Failed'); }
});

// 5. Overall Provincial ZIP Archive
app.get('/api/download/zip/overall', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const villages = await Village.find();
    const entries = await DateEntry.find();
    if (entries.length === 0) return res.status(404).send('No images found.');
    
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename=Overall_Provincial_Archive.zip`);
    const zip = archiver('zip', { zlib: { level: 9 } });
    zip.pipe(res);
    
    const villageMap = {};
    villages.forEach(v => villageMap[v._id] = v);
    
    for (const entry of entries) {
      const village = villageMap[entry.vcId];
      if (!village) continue;
      for (const pair of entry.pairs) {
        const bRes = await axios.get(pair.before.url, { responseType: 'arraybuffer' });
        zip.append(Buffer.from(bRes.data, 'binary'), { name: `${village.District}/${village.Tehsil}/${village['Village Councils']}/${entry.date}/pair${pair.slot}_before.jpg` });
        const aRes = await axios.get(pair.after.url, { responseType: 'arraybuffer' });
        zip.append(Buffer.from(aRes.data, 'binary'), { name: `${village.District}/${village.Tehsil}/${village['Village Councils']}/${entry.date}/pair${pair.slot}_after.jpg` });
      }
    }
    await zip.finalize();
  } catch (err) { res.status(500).send('Failed'); }
});

// =====================================================
// VC-SPECIFIC ARCHIVE ENDPOINTS (NEW — for VC Officers)
// Officers can ONLY download their own VC's reports
// Admins can download any VC's reports
// =====================================================

// 6. VC PDF Report (All Dates for one VC)
app.get('/api/download/pdf/vc/:vcId', auth, async (req, res) => {
  try {
    const requestedVcId = req.params.vcId;
    if (req.user.role === 'officer' && req.user.vcId.toString() !== requestedVcId) {
      return res.status(403).json({ msg: 'Not authorized for this VC' });
    }
    const village = await Village.findById(requestedVcId);
    if (!village) return res.status(404).send('Village Council not found.');
    const entries = await DateEntry.find({ vcId: requestedVcId }).sort({ date: 1 });
    if (entries.length === 0) return res.status(404).send('No images found for this VC.');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=${village['Village Councils']}_VC_Report.pdf`);
    const doc = new PDFDocument({ size: [612, 1008], margin: 40 });
    doc.pipe(res);
    await generatePdf(doc, entries, [village]);
    doc.end();
  } catch (err) { console.error('VC PDF Error:', err); res.status(500).send('PDF Generation Failed'); }
});

// 7. VC PDF Report (Single Date for one VC)
app.get('/api/download/pdf/vc/:vcId/:date', auth, async (req, res) => {
  try {
    const requestedVcId = req.params.vcId;
    const requestedDate = req.params.date;
    if (req.user.role === 'officer' && req.user.vcId.toString() !== requestedVcId) {
      return res.status(403).json({ msg: 'Not authorized for this VC' });
    }
    const village = await Village.findById(requestedVcId);
    if (!village) return res.status(404).send('Village Council not found.');
    const entries = await DateEntry.find({ vcId: requestedVcId, date: requestedDate }).sort({ date: 1 });
    if (entries.length === 0) return res.status(404).send(`No images found for date ${requestedDate}.`);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=${village['Village Councils']}_${requestedDate}_Report.pdf`);
    const doc = new PDFDocument({ size: [612, 1008], margin: 40 });
    doc.pipe(res);
    await generatePdf(doc, entries, [village]);
    doc.end();
  } catch (err) { console.error('VC Date PDF Error:', err); res.status(500).send('PDF Generation Failed'); }
});

// 8. VC ZIP Archive (All Dates for one VC)
app.get('/api/download/zip/vc/:vcId', auth, async (req, res) => {
  try {
    const requestedVcId = req.params.vcId;
    if (req.user.role === 'officer' && req.user.vcId.toString() !== requestedVcId) {
      return res.status(403).json({ msg: 'Not authorized for this VC' });
    }
    const village = await Village.findById(requestedVcId);
    if (!village) return res.status(404).send('Village Council not found.');
    const entries = await DateEntry.find({ vcId: requestedVcId });
    if (entries.length === 0) return res.status(404).send('No images found for this VC.');

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename=${village['Village Councils']}_VC_Archive.zip`);
    const zip = archiver('zip', { zlib: { level: 9 } });
    zip.pipe(res);
    for (const entry of entries) {
      for (const pair of entry.pairs) {
        const bRes = await axios.get(pair.before.url, { responseType: 'arraybuffer' });
        zip.append(Buffer.from(bRes.data, 'binary'), { name: `${entry.date}/pair${pair.slot}_before.jpg` });
        const aRes = await axios.get(pair.after.url, { responseType: 'arraybuffer' });
        zip.append(Buffer.from(aRes.data, 'binary'), { name: `${entry.date}/pair${pair.slot}_after.jpg` });
      }
    }
    await zip.finalize();
  } catch (err) { console.error('VC ZIP Error:', err); res.status(500).send('Failed'); }
});

// --- CLOUDINARY USAGE API (Admin Only) ---
app.get('/api/cloudinary/usage', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const result = await cloudinary.api.usage();
    const MB = 1024 * 1024;
    
    const rawStorage = result.storage || {};
    const rawBandwidth = result.bandwidth || {};
    
    // BULLETPROOF CHECK: Grabs the used amount regardless of what Cloudinary names the property
    const storageUsed = Math.round((rawStorage.used || rawStorage.usage || rawStorage.used_bytes || 0) / MB);
    const storageLimit = 25600; // 25 GB Hardcoded Limit
    
    const bandwidthUsed = Math.round((rawBandwidth.used || rawBandwidth.usage || rawBandwidth.used_bytes || 0) / MB);
    const bandwidthLimit = 25600; // 25 GB Hardcoded Limit
    
    res.json({
      storage: { used: storageUsed, limit: storageLimit },
      bandwidth: { used: bandwidthUsed, limit: bandwidthLimit }
    });
  } catch (error) {
    console.error('Cloudinary Usage Error:', error);
    res.status(500).json({ msg: 'Failed to fetch Cloudinary usage' });
  }
});

// --- CLOUDFLARE R2 STORAGE REPORT (Admin Only) ---
// Real position of video storage: Gallery videos (6-day rolling window) + Success Story videos (permanent).
// Sizes come from the metadata saved at upload time (thumbnails add roughly 15 KB each, not counted).
app.get('/api/storage/r2', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const villages = await Village.find();
    const vmap = {};
    villages.forEach(v => { vmap[String(v._id)] = v.District || 'Unknown'; });

    const tally = (items) => {
      const byDistrict = {};
      let count = 0, sizeMB = 0;
      items.forEach(it => {
        const d = vmap[String(it.vcId)] || 'Unknown';
        if (!byDistrict[d]) byDistrict[d] = { district: d, count: 0, sizeMB: 0 };
        byDistrict[d].count += it.n;
        byDistrict[d].sizeMB += it.sizeMB;
        count += it.n;
        sizeMB += it.sizeMB;
      });
      return { count, sizeMB: Math.round(sizeMB * 10) / 10, byDistrict: Object.values(byDistrict).sort((a, b) => b.sizeMB - a.sizeMB) };
    };

    const videoEntries = await VideoEntry.find();
    const videoItems = videoEntries.map(e => ({
      vcId: e.vcId, n: e.videos.length,
      sizeMB: e.videos.reduce((s, v) => s + (Number(v.sizeMB) || 0), 0)
    }));
    const stories = await Story.find();
    const storyItems = stories.map(s => ({
      vcId: s.vcId, n: (s.videos || []).length,
      sizeMB: (s.videos || []).reduce((t, v) => t + (Number(v.sizeMB) || 0), 0)
    }));

    res.json({
      freeTierGB: 10, // Cloudflare R2 free tier: 10 GB-month storage (reference only)
      videos: Object.assign(tally(videoItems), { entries: videoEntries.length, days: 6 }),
      stories: Object.assign(tally(storyItems), { stories: stories.length })
    });
  } catch (e) { res.status(500).json({ msg: 'Failed to read R2 storage report' }); }
});

// ============================================================
// --- VIDEO GALLERY ROUTES (Cloudflare R2 Presigned Uploads) ---
// ============================================================

// Step 1: Officer asks permission -> server checks limits -> returns 2 signed URLs
app.post('/api/video/presign', auth, async (req, res) => {
  try {
    if (!['officer', 'admin'].includes(req.user.role)) return res.status(403).json({ msg: 'Not allowed' });
    const { date, fileName, contentType, sizeMB, durationSec } = req.body;
    const targetVcId = resolveTargetVc(req);
    if (!targetVcId) return res.status(400).json({ msg: 'Admin: select a Village Council first. Officer: your account has no VC assigned.' });
    if (!date || !fileName || !contentType) return res.status(400).json({ msg: 'Missing fields' });
    if (durationSec > VIDEO_LIMITS.maxDurationSec) return res.status(400).json({ msg: `Video is too long. Maximum 120 seconds (2 minutes).` });
    if (sizeMB > VIDEO_LIMITS.maxSizeMB) return res.status(400).json({ msg: `Video is too large. Maximum ${VIDEO_LIMITS.maxSizeMB}MB after compression.` });

    // Same date rule as images: only the current + last 5 working days (PKT, Sundays skipped)
    const recentValidDates = getRecentPakistanDates(6);
    if (!recentValidDates.includes(date)) {
      return res.status(400).json({ msg: 'Invalid date. You can only upload for the current or last 5 working days (Sundays skipped).' });
    }

    const entry = await VideoEntry.findOne({ vcId: targetVcId, date });
    if (entry && entry.videos.length >= VIDEO_LIMITS.maxPerDay) {
      return res.status(400).json({ msg: 'Daily limit reached (4 videos per day).' });
    }
    // A VC can have at most 6 video days (one entry per working day) in the rolling window
    if (!entry && (await VideoEntry.countDocuments({ vcId: targetVcId, date: { $in: recentValidDates } })) >= 6) {
      return res.status(400).json({ msg: 'Your 6 days are complete. Wait for next day.' });
    }

    const slot = entry ? Math.max(...entry.videos.map(v => v.slot)) + 1 : 1;
    const safeName = String(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const stamp = Date.now();
    const key = `videos/${targetVcId}/${date}/slot${slot}-${stamp}-${safeName}`;
    const thumbKey = `videos/${targetVcId}/${date}/slot${slot}-${stamp}-thumb.jpg`;

    const [uploadUrl, thumbUploadUrl] = await Promise.all([
      getSignedUrl(s3, new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key, ContentType: contentType }), { expiresIn: 300 }),
      getSignedUrl(s3, new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: thumbKey, ContentType: 'image/jpeg' }), { expiresIn: 300 })
    ]);

    const base = String(process.env.R2_PUBLIC_URL || '').replace(/\/$/, '');
    res.json({ uploadUrl, thumbUploadUrl, key, thumbKey, publicUrl: `${base}/${key}`, thumbUrl: `${base}/${thumbKey}`, slot });
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// Step 2: Officer's browser uploaded the file straight to R2 -> now save metadata
app.post('/api/video/confirm', auth, async (req, res) => {
  try {
    if (!['officer', 'admin'].includes(req.user.role)) return res.status(403).json({ msg: 'Not allowed' });
    const { date, key, publicUrl, thumbKey, thumbUrl, sizeMB, durationSec } = req.body;
    const targetVcId = resolveTargetVc(req);
    if (!targetVcId || !date || !key || !publicUrl) return res.status(400).json({ msg: 'Missing fields' });
    if (!getRecentPakistanDates(6).includes(date)) return res.status(400).json({ msg: 'Invalid date (outside the 6 working days).' });

    let entry = await VideoEntry.findOne({ vcId: targetVcId, date });
    if (!entry) entry = await VideoEntry.create({ vcId: targetVcId, date, videos: [] });
    if (entry.videos.length >= VIDEO_LIMITS.maxPerDay) return res.status(400).json({ msg: 'Daily limit reached (4 videos per day).' });

    const maxSlot = entry.videos.length ? Math.max(...entry.videos.map(v => v.slot)) : 0;
    entry.videos.push({ slot: maxSlot + 1, key, url: publicUrl, thumbKey: thumbKey || '', thumbUrl: thumbUrl || '', sizeMB: sizeMB || 0, durationSec: durationSec || 0, uploadedAt: new Date() });
    await entry.save();
    res.json({ msg: 'Video saved', entryId: entry._id, slot: maxSlot + 1 });
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// Officer deletes own video (own VC, any day inside the 6-working-day window) · Admin can delete any video
app.delete('/api/video/:videoId', auth, async (req, res) => {
  try {
    const entry = await VideoEntry.findOne({ 'videos._id': req.params.videoId });
    if (!entry) return res.status(404).json({ msg: 'Not found' });
    if (req.user.role !== 'admin') {
      if (String(entry.vcId || '') !== String(req.user.vcId || '')) return res.status(403).json({ msg: 'Not your VC' });
      if (!getRecentPakistanDates(6).includes(entry.date)) return res.status(403).json({ msg: 'This video is outside the 6-day window and cannot be deleted' });
    }
    const vid = entry.videos.id(req.params.videoId);
    if (!vid) return res.status(404).json({ msg: 'Not found' });
    try {
      if (vid.key) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: vid.key }));
      if (vid.thumbKey) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: vid.thumbKey }));
    } catch (e) { console.error('R2 delete error:', e.message); }
    vid.deleteOne();
    await entry.save();
    res.json({ msg: 'Video deleted' });
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// Delete ALL videos of one date for one VC — admin for any VC, officer for their OWN VC (inside the 6-day window)
app.delete('/api/videoentry/:entryId', auth, async (req, res) => {
  try {
    const entry = await VideoEntry.findById(req.params.entryId);
    if (!entry) return res.status(404).json({ msg: 'Not found' });
    if (req.user.role !== 'admin') {
      if (String(entry.vcId || '') !== String(req.user.vcId || '')) return res.status(403).json({ msg: 'Not your VC' });
      if (!getRecentPakistanDates(6).includes(entry.date)) return res.status(403).json({ msg: 'This date is outside the 6-day window' });
    }
    for (const vid of entry.videos) {
      try {
        if (vid.key) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: vid.key }));
        if (vid.thumbKey) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: vid.thumbKey }));
      } catch (e) { console.error('R2 delete error:', e.message); }
    }
    const n = entry.videos.length;
    await VideoEntry.findByIdAndDelete(entry._id);
    res.json({ msg: `${n} video(s) of ${entry.date} deleted` });
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// Public: all videos of one VC (only within 6-working-day retention)
app.get('/api/videos/vc/:vcId', async (req, res) => {
  try {
    const dates = getRecentPakistanDates(6);
    res.json(await VideoEntry.find({ vcId: req.params.vcId, date: { $in: dates } }).sort({ date: -1 }));
  } catch (e) { res.json([]); }
});

// Public: latest video thumbnail per district (for the district cards)
app.get('/api/video-district-thumbnails', async (req, res) => {
  try {
    const dates = getRecentPakistanDates(6);
    const results = await VideoEntry.aggregate([
      { $match: { date: { $in: dates } } },
      { $sort: { date: -1 } },
      { $lookup: { from: 'villages', localField: 'vcId', foreignField: '_id', as: 'village' } },
      { $unwind: '$village' },
      { $group: { _id: '$village.District', latest: { $first: '$$ROOT' } } }
    ]);
    const thumbs = {};
    results.forEach(r => {
      const withThumb = r.latest.videos.find(v => v.thumbUrl);
      if (withThumb) thumbs[r._id] = withThumb.thumbUrl;
    });
    res.json(thumbs);
  } catch (e) { res.json({}); }
});

// ============================================================
// --- ADMIN VIDEO TOOLS (Analytics · Management · Zero Compliance · ZIPs) ---
// ============================================================

// Admin: all video entries (6-day window) with VC info, optional filters
app.get('/api/videos/all', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
    const q = { date: { $in: getRecentPakistanDates(6) } };
    if (req.query.date) q.date = req.query.date;
    const vcMatch = {};
    if (req.query.district) vcMatch.District = req.query.district;
    if (req.query.tehsil) vcMatch.Tehsil = req.query.tehsil;
    if (req.query.vcId && mongoose.Types.ObjectId.isValid(String(req.query.vcId))) vcMatch._id = req.query.vcId;
    const villages = await Village.find(vcMatch).sort({ District: 1, Tehsil: 1, 'Village Councils': 1 });
    const vmap = {};
    villages.forEach(v => vmap[v._id] = { district: v.District, tehsil: v.Tehsil, vcName: v['Village Councils'] });
    q.vcId = { $in: villages.map(v => v._id) };
    const entries = await VideoEntry.find(q).sort({ date: -1 });
    res.json(entries.map(e => ({
      _id: e._id, vcId: e.vcId, date: e.date,
      district: (vmap[e.vcId] || {}).district || '', tehsil: (vmap[e.vcId] || {}).tehsil || '', vcName: (vmap[e.vcId] || {}).vcName || '',
      videos: e.videos
    })));
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// --- VIDEO COMPLIANCE ANALYTICS (a VC is compliant with 4 videos/day · District / Tehsil / VC filters) ---
app.get('/api/stats/videos', auth, async (req, res) => {
  try {
    const today = getPakistanDateString();
    const recentDates = getRecentPakistanDates(6);
    // Officers always see their own VC; admins may filter by vcId, district or tehsil
    const scopedVcId = req.user.role === 'admin' ? (req.query.vcId || null) : req.user.vcId;
    let scopeVcIds = null;
    if (req.user.role === 'admin' && !scopedVcId && (req.query.district || req.query.tehsil)) {
      const vm = {};
      if (req.query.district) vm.District = req.query.district;
      if (req.query.tehsil) vm.Tehsil = req.query.tehsil;
      scopeVcIds = (await Village.find(vm).distinct('_id')).map(String);
    }
    const scoped = (q) => scopeVcIds ? Object.assign(q, { vcId: { $in: scopeVcIds } }) : q;

    let totalVcs, uploadedTodayCount, uploaded6DaysCount, videosTodayCount = 0;
    let chartLabels = [], chartData = [];

    if (scopedVcId) {
      totalVcs = 1;
      uploadedTodayCount = (await VideoEntry.countDocuments({ vcId: scopedVcId, date: today, 'videos.3': { $exists: true } })) > 0 ? 1 : 0;
      uploaded6DaysCount = (await VideoEntry.find({ vcId: scopedVcId, date: { $in: recentDates }, 'videos.3': { $exists: true } }).distinct('vcId')).length > 0 ? 1 : 0;
      for (const d of recentDates) {
        chartLabels.push(fmtDateLabel(d));
        const entry = await VideoEntry.findOne({ vcId: scopedVcId, date: d });
        const vids = entry ? entry.videos.length : 0;
        if (d === today) videosTodayCount = vids;
        chartData.push(Math.round((vids / 4) * 100));
      }
    } else {
      totalVcs = scopeVcIds ? scopeVcIds.length : await Village.countDocuments();
      uploadedTodayCount = await VideoEntry.countDocuments(scoped({ date: today, 'videos.3': { $exists: true } }));
      uploaded6DaysCount = (await VideoEntry.find(scoped({ date: { $in: recentDates }, 'videos.3': { $exists: true } })).distinct('vcId')).length;
      const todaysEntries = await VideoEntry.find(scoped({ date: today }));
      todaysEntries.forEach(e => videosTodayCount += e.videos.length);
      for (const d of recentDates) {
        chartLabels.push(fmtDateLabel(d));
        const compliantCount = await VideoEntry.countDocuments(scoped({ date: d, 'videos.3': { $exists: true } }));
        chartData.push(totalVcs > 0 ? Math.round((compliantCount / totalVcs) * 100) : 0);
      }
    }
    res.json({ totalVcs, uploadedTodayCount, uploaded6DaysCount, videosTodayCount, chartLabels, chartData });
  } catch (e) { res.status(500).json({ msg: 'Video stats failed' }); }
});

// --- ZERO COMPLIANCE VIDEOS (VCs without all 4 videos on selected date / overall) ---
app.get('/api/stats/videononcompliant', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const selectedDate = req.query.date;
    let query = { 'videos.3': { $exists: true } };
    if (selectedDate === 'overall') query.date = { $in: getRecentPakistanDates(6) };
    else query.date = selectedDate || getPakistanDateString();
    const compliantVcIds = await VideoEntry.find(query).distinct('vcId');
    const scope = {};
    if (req.query.district && req.query.district !== 'all') scope.District = req.query.district;
    if (req.query.tehsil) scope.Tehsil = req.query.tehsil;
    const nonCompliantVillages = await Village.find(Object.assign({ _id: { $nin: compliantVcIds } }, scope)).sort({ District: 1, Tehsil: 1, 'Village Councils': 1 });
    const officers = await User.find({ vcId: { $in: nonCompliantVillages.map(v => v._id) } });
    const officerMap = {};
    officers.forEach(o => officerMap[o.vcId] = o.username);
    const result = nonCompliantVillages.map(v => ({
      district: v.District, tehsil: v.Tehsil, vcName: v['Village Councils'], officer: officerMap[v._id] || 'No Account'
    }));
    res.json({ count: result.length, villages: result, date: selectedDate });
  } catch (e) { res.status(500).json({ msg: 'Failed' }); }
});

// --- SUCCESS STORIES ANALYTICS (admin · District / Tehsil / VC filters) ---
// Stories are permanent: a VC counts as "active" when it has at least one story that is not rejected.
app.get('/api/stats/stories', auth, async (req, res) => {
  try {
    const targetVcId = req.user.role === 'admin' ? (req.query.vcId || null) : req.user.vcId;
    let scopeVcIds = null;
    if (req.user.role === 'admin' && !targetVcId && (req.query.district || req.query.tehsil)) {
      const vm = {};
      if (req.query.district) vm.District = req.query.district;
      if (req.query.tehsil) vm.Tehsil = req.query.tehsil;
      scopeVcIds = (await Village.find(vm).distinct('_id')).map(String);
    }
    const inScope = (id) => !scopeVcIds || scopeVcIds.includes(String(id));
    const q = targetVcId ? { vcId: targetVcId } : {};
    const stories = (await Story.find(q)).filter(s => inScope(s.vcId));
    const active = stories.filter(s => s.status !== 'rejected');
    const totalVcs = targetVcId ? 1 : (scopeVcIds ? scopeVcIds.length : await Village.countDocuments());
    const vcsWithStories = new Set(active.map(s => String(s.vcId))).size;
    const storyVideos = active.reduce((n, s) => n + (Array.isArray(s.videos) ? s.videos.length : 0), 0);
    const pending = active.filter(s => s.status === 'pending').length;
    const approved = active.filter(s => s.status === 'approved').length;
    const recentDates = getRecentPakistanDates(6);
    const chartLabels = [], chartData = [];
    for (const d of recentDates) {
      chartLabels.push(fmtDateLabel(d));
      chartData.push(active.filter(s => getPakistanDateString(new Date(s.submittedAt || Date.now())) === d).length);
    }
    res.json({ totalVcs, vcsWithStories, totalStories: active.length, storyVideos, pending, approved, chartLabels, chartData });
  } catch (e) { res.status(500).json({ msg: 'Story stats failed' }); }
});

// --- ZERO COMPLIANCE SUCCESS STORIES (admin · VCs without any story · District / Tehsil filters) ---
app.get('/api/stats/storynoncompliant', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const vm = {};
    if (req.query.district) vm.District = req.query.district;
    if (req.query.tehsil) vm.Tehsil = req.query.tehsil;
    const villages = await Village.find(vm).sort({ District: 1, Tehsil: 1, 'Village Councils': 1 });
    const withStories = new Set((await Story.find({ status: { $ne: 'rejected' } }).select('vcId')).map(s => String(s.vcId)));
    const zero = villages.filter(v => !withStories.has(String(v._id)));
    const officers = await User.find({ vcId: { $in: zero.map(v => v._id) } });
    const officerMap = {};
    officers.forEach(o => officerMap[String(o.vcId)] = o.username);
    const result = zero.map(v => ({ district: v.District, tehsil: v.Tehsil, vcName: v['Village Councils'], officer: officerMap[String(v._id)] || 'No Account' }));
    res.json({ count: result.length, total: villages.length, withStories: villages.length - result.length, villages: result });
  } catch (e) { res.status(500).json({ msg: 'Failed' }); }
});

// Admin: District-wise Videos ZIP (6-day rolling window videos)
app.get('/api/download/videos/zip/district/:district', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const villages = await Village.find({ District: req.params.district });
    const entries = await VideoEntry.find({ vcId: { $in: villages.map(v => v._id) } });
    if (entries.length === 0) return res.status(404).send('No videos found.');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename=${req.params.district}_Videos_Archive.zip`);
    const zip = archiver('zip', { zlib: { level: 0 } }); // videos are already compressed - store them raw for speed
    zip.pipe(res);
    const villageMap = {};
    villages.forEach(v => villageMap[v._id] = v);
    for (const entry of entries) {
      const village = villageMap[entry.vcId];
      if (!village) continue;
      for (const vid of entry.videos) {
        if (!vid.url) continue;
        try {
          const vRes = await axios.get(vid.url, { responseType: 'arraybuffer', timeout: 120000 });
          zip.append(Buffer.from(vRes.data), { name: `${village.Tehsil}/${village['Village Councils']}/${entry.date}/slot${vid.slot}.mp4` });
        } catch (e) { /* skip missing object */ }
      }
    }
    await zip.finalize();
  } catch (err) { res.status(500).send('Failed'); }
});

// Admin: Overall Provincial Videos ZIP
app.get('/api/download/videos/zip/overall', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const villages = await Village.find();
    const entries = await VideoEntry.find();
    if (entries.length === 0) return res.status(404).send('No videos found.');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename=Overall_Videos_Archive.zip`);
    const zip = archiver('zip', { zlib: { level: 0 } });
    zip.pipe(res);
    const villageMap = {};
    villages.forEach(v => villageMap[v._id] = v);
    for (const entry of entries) {
      const village = villageMap[entry.vcId];
      if (!village) continue;
      for (const vid of entry.videos) {
        if (!vid.url) continue;
        try {
          const vRes = await axios.get(vid.url, { responseType: 'arraybuffer', timeout: 120000 });
          zip.append(Buffer.from(vRes.data), { name: `${village.District}/${village.Tehsil}/${village['Village Councils']}/${entry.date}/slot${vid.slot}.mp4` });
        } catch (e) { /* skip missing object */ }
      }
    }
    await zip.finalize();
  } catch (err) { res.status(500).send('Failed'); }
});

// ============================================================
// --- SUCCESS STORY ROUTES (Permanent + Admin Approval) ---
// ============================================================

// Total story videos a VC already has stored (all stories, permanent)
async function countStoryVideosForVc(targetVcId) {
  const stories = await Story.find({ vcId: targetVcId }).select('videos');
  let used = 0;
  stories.forEach(s => { used += (Array.isArray(s.videos) ? s.videos.length : 0); });
  return used;
}

// Live usage for the upload panel: { used, limit } — admin passes ?vcId=, officers get their own VC
app.get('/api/story/usage', auth, async (req, res) => {
  try {
    const targetVcId = req.user.role === 'admin'
      ? ((req.query.vcId && mongoose.Types.ObjectId.isValid(String(req.query.vcId))) ? String(req.query.vcId) : null)
      : req.user.vcId;
    if (!targetVcId) return res.json({ used: 0, limit: STORY_VC_MAX_VIDEOS });
    res.json({ used: await countStoryVideosForVc(targetVcId), limit: STORY_VC_MAX_VIDEOS });
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// Step 1 for stories: officer asks permission -> server validates -> returns 2 signed URLs
// Story videos are PERMANENT (no 6-day cleanup). Max 4 per story and 4 IN TOTAL per Village Council.
app.post('/api/story/presign', auth, async (req, res) => {
  try {
    if (!['officer', 'admin'].includes(req.user.role)) return res.status(403).json({ msg: 'Not allowed' });
    const { fileName, contentType, sizeMB, durationSec } = req.body;
    if (!fileName || !contentType) return res.status(400).json({ msg: 'Missing fields' });
    const targetVcId = resolveTargetVc(req);
    if (!targetVcId) return res.status(400).json({ msg: 'Admin: select a Village Council first. Officer: your account has no VC assigned.' });
    if (durationSec > STORY_VIDEO_LIMITS.maxDurationSec) return res.status(400).json({ msg: 'Video is too long. Maximum 120 seconds (2 minutes).' });
    if (sizeMB > STORY_VIDEO_LIMITS.maxSizeMB) return res.status(400).json({ msg: `Video is too large. Maximum ${STORY_VIDEO_LIMITS.maxSizeMB}MB.` });

    const usedCount = await countStoryVideosForVc(targetVcId);
    if (usedCount >= STORY_VC_MAX_VIDEOS) {
      return res.status(400).json({ msg: `Limit reached: ${STORY_VC_MAX_VIDEOS} story videos per VC. Delete a previous story first to upload new ones.` });
    }

    const safeName = String(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const stamp = Date.now();
    const folder = `stories/${targetVcId}`;
    const key = `${folder}/${stamp}-${safeName}`;
    const thumbKey = `${folder}/${stamp}-thumb.jpg`;

    const [uploadUrl, thumbUploadUrl] = await Promise.all([
      getSignedUrl(s3, new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key, ContentType: contentType }), { expiresIn: 300 }),
      getSignedUrl(s3, new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: thumbKey, ContentType: 'image/jpeg' }), { expiresIn: 300 })
    ]);

    const base = String(process.env.R2_PUBLIC_URL || '').replace(/\/$/, '');
    res.json({ uploadUrl, thumbUploadUrl, key, thumbKey, publicUrl: `${base}/${key}`, thumbUrl: `${base}/${thumbKey}` });
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// Officer / admin submits a story (videos are already uploaded to R2 via /api/story/presign)
// Enforced: max 4 videos per story AND max 4 story videos in total per Village Council
app.post('/api/stories', auth, async (req, res) => {
  try {
    if (!['officer', 'admin'].includes(req.user.role)) return res.status(403).json({ msg: 'Not allowed' });
    const { title, description, videos } = req.body;
    if (!title || !String(title).trim()) return res.status(400).json({ msg: 'Title is required' });
    const targetVcId = resolveTargetVc(req);
    if (!targetVcId) return res.status(400).json({ msg: 'Admin: select a Village Council first. Officer: your account has no VC assigned.' });

    const usedCount = await countStoryVideosForVc(targetVcId);
    const remaining = STORY_VC_MAX_VIDEOS - usedCount;
    if (remaining <= 0) {
      // Nothing saved yet — remove the freshly uploaded R2 objects so they do not become orphans
      for (const v of (Array.isArray(videos) ? videos : [])) {
        try { if (v && v.key) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: String(v.key) })); } catch (e) {}
        try { if (v && v.thumbKey) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: String(v.thumbKey) })); } catch (e) {}
      }
      return res.status(400).json({ msg: `Limit reached: ${STORY_VC_MAX_VIDEOS} story videos per VC. Delete a previous story first to upload new ones.` });
    }
    const maxForThisStory = Math.min(STORY_VIDEO_LIMITS.maxCount, remaining);
    const incoming = Array.isArray(videos) ? videos : [];
    const videoList = incoming.slice(0, maxForThisStory);
    // Surplus files (beyond the per-VC cap) are removed from R2 so they never become orphans
    for (const v of incoming.slice(maxForThisStory)) {
      try { if (v && v.key) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: String(v.key) })); } catch (e) {}
      try { if (v && v.thumbKey) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: String(v.thumbKey) })); } catch (e) {}
    }
    const cleaned = videoList.map(v => ({
      key: String((v && v.key) || ''),
      url: String((v && (v.publicUrl || v.url)) || ''),
      thumbKey: String((v && v.thumbKey) || ''),
      thumbUrl: String((v && v.thumbUrl) || ''),
      sizeMB: Number(v && v.sizeMB) || 0,
      durationSec: Number(v && v.durationSec) || 0
    })).filter(v => v.key && v.url);
    if (cleaned.length === 0) return res.status(400).json({ msg: 'Please choose at least one video for the story.' });

    const village = await Village.findById(targetVcId);
    if (!village) return res.status(400).json({ msg: 'Village Council not found' });
    const isAdmin = req.user.role === 'admin';
    const user = await User.findById(req.user.id);
    const story = await Story.create({
      vcId: targetVcId,
      officerName: user ? user.username : 'unknown',
      district: village.District || '',
      tehsil: village.Tehsil || '',
      vcName: village['Village Councils'] || '',
      title: String(title).trim(),
      description: description || '',
      videos: cleaned,
      status: isAdmin ? 'approved' : 'pending',
      reviewedAt: isAdmin ? new Date() : undefined,
      reviewedBy: isAdmin ? String(req.user.id || '') : undefined
    });
    const usedNow = usedCount + cleaned.length;
    const note = cleaned.length < incoming.length
      ? ` Only ${cleaned.length} video(s) were saved — this VC has ${usedNow}/${STORY_VC_MAX_VIDEOS} story video slots used.`
      : '';
    res.json({ msg: (isAdmin ? 'Story published immediately (admin).' : 'Story submitted. Waiting for admin approval.') + note, storyId: story._id, savedVideos: cleaned.length, used: usedNow, limit: STORY_VC_MAX_VIDEOS });
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// Officer: my own submissions with their status
app.get('/api/stories/mine', auth, async (req, res) => {
  try { res.json(await Story.find({ vcId: req.user.vcId }).sort({ submittedAt: -1 }).limit(20)); }
  catch (e) { res.json([]); }
});

// Admin: all stories, optional status + district/tehsil/vcId filters (full approval management)
app.get('/api/stories/all', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
    const filter = {};
    if (req.query.status && ['pending', 'approved', 'rejected'].includes(req.query.status)) filter.status = req.query.status;
    if (req.query.district) filter.district = req.query.district;
    if (req.query.tehsil) filter.tehsil = req.query.tehsil;
    if (req.query.vcId && mongoose.Types.ObjectId.isValid(String(req.query.vcId))) filter.vcId = req.query.vcId;
    res.json(await Story.find(filter).sort({ submittedAt: -1 }).limit(200));
  } catch (e) { res.json([]); }
});

// Officer deletes OWN story (any status) · Admin deletes ANY story — removes videos from R2
app.delete('/api/stories/:id', auth, async (req, res) => {
  try {
    const story = await Story.findById(req.params.id);
    if (!story) return res.status(404).json({ msg: 'Story not found' });
    const isOwner = req.user.role === 'officer' && story.vcId && String(story.vcId) === String(req.user.vcId || '');
    if (!isOwner && req.user.role !== 'admin') return res.status(403).json({ msg: 'Not allowed' });
    for (const v of (story.videos || [])) {
      try { if (v.key) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: v.key })); } catch (e) {}
      try { if (v.thumbKey) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: v.thumbKey })); } catch (e) {}
    }
    for (const p of (story.photos || [])) { try { await cloudinary.uploader.destroy(p.publicId); } catch (e) {} }
    await Story.findByIdAndDelete(req.params.id);
    res.json({ msg: 'Story deleted permanently' });
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// Public: approved stories only (optional district/tehsil/vcId filters)
app.get('/api/stories/public', async (req, res) => {
  try {
    const filter = { status: 'approved' };
    if (req.query.district) filter.district = req.query.district;
    if (req.query.tehsil) filter.tehsil = req.query.tehsil;
    if (req.query.vcId) filter.vcId = req.query.vcId;
    res.json(await Story.find(filter).sort({ submittedAt: -1 }).limit(100));
  } catch (e) { res.json([]); }
});

// Admin: pending approval queue
app.get('/api/stories/pending', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
    res.json(await Story.find({ status: 'pending' }).sort({ submittedAt: -1 }));
  } catch (e) { res.json([]); }
});

// Admin: approve (goes public) or reject.
// REJECT = videos/photos are deleted from storage PERMANENTLY (nothing is kept), but a small
// "rejected" record stays so the VC officer sees "your story was rejected — upload another one".
app.post('/api/stories/:id/review', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
    const { action } = req.body; // 'approve' | 'reject'
    if (!['approve', 'reject'].includes(action)) return res.status(400).json({ msg: 'Invalid action' });
    const story = await Story.findById(req.params.id);
    if (!story) return res.status(404).json({ msg: 'Story not found' });
    if (action === 'reject') {
      // Delete story videos from R2 (new stories) and legacy photos from Cloudinary (old stories)
      for (const v of (story.videos || [])) {
        try { if (v.key) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: v.key })); } catch (e) {}
        try { if (v.thumbKey) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: v.thumbKey })); } catch (e) {}
      }
      for (const p of (story.photos || [])) { try { await cloudinary.uploader.destroy(p.publicId); } catch (e) {} }
      story.status = 'rejected';
      story.videos = [];
      story.photos = [];
      story.reviewedAt = new Date();
      story.reviewedBy = req.user.id;
      await story.save();
      return res.json({ msg: 'Story rejected. Its videos were deleted permanently; the VC account has been notified to upload another one.' });
    }
    if (story.status === 'rejected') return res.status(400).json({ msg: 'This story was rejected and its videos no longer exist.' });
    story.status = 'approved';
    story.reviewedAt = new Date();
    story.reviewedBy = req.user.id;
    await story.save();
    res.json({ msg: 'Story approved - now public' });
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// Admin: reject ALL stories of one VC at once (videos deleted permanently, VC gets the "upload another one" notice)
app.post('/api/stories/reject-all', auth, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
    const vcId = req.body && req.body.vcId;
    if (!vcId || !mongoose.Types.ObjectId.isValid(String(vcId))) return res.status(400).json({ msg: 'vcId required' });
    const stories = await Story.find({ vcId, status: { $ne: 'rejected' } });
    for (const story of stories) {
      for (const v of (story.videos || [])) {
        try { if (v.key) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: v.key })); } catch (e) {}
        try { if (v.thumbKey) await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: v.thumbKey })); } catch (e) {}
      }
      for (const p of (story.photos || [])) { try { await cloudinary.uploader.destroy(p.publicId); } catch (e) {} }
      story.status = 'rejected'; story.videos = []; story.photos = [];
      story.reviewedAt = new Date(); story.reviewedBy = req.user.id;
      await story.save();
    }
    res.json({ msg: `${stories.length} story(ies) rejected — videos deleted permanently, the VC account was notified.` });
  } catch (e) { res.status(500).json({ msg: e.message }); }
});

// Admin: District-wise Success Stories Videos ZIP (approved stories, permanent)
app.get('/api/download/stories/zip/district/:district', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const villages = await Village.find({ District: req.params.district });
    const stories = await Story.find({ status: 'approved', vcId: { $in: villages.map(v => v._id) } }).sort({ submittedAt: -1 });
    if (stories.length === 0) return res.status(404).send('No approved stories found.');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename=${req.params.district}_Success_Stories_Videos.zip`);
    const zip = archiver('zip', { zlib: { level: 0 } });
    zip.pipe(res);
    const villageMap = {};
    villages.forEach(v => villageMap[v._id] = v);
    for (const s of stories) {
      const village = villageMap[s.vcId];
      if (!village) continue;
      const safeTitle = String(s.title || 'story').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60);
      const day = s.submittedAt ? s.submittedAt.toISOString().slice(0, 10) : 'undated';
      let n = 0;
      for (const v of (s.videos || [])) {
        if (!v.url) continue;
        n++;
        try {
          const vRes = await axios.get(v.url, { responseType: 'arraybuffer', timeout: 120000 });
          zip.append(Buffer.from(vRes.data), { name: `${village.Tehsil}/${village['Village Councils']}/${day}_${safeTitle}/video${n}.mp4` });
        } catch (e) { /* skip missing object */ }
      }
    }
    await zip.finalize();
  } catch (err) { res.status(500).send('Failed'); }
});

// Admin: Overall Success Stories Videos ZIP (all districts, approved stories, permanent)
app.get('/api/download/stories/zip/overall', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ msg: 'Admin only' });
  try {
    const villages = await Village.find();
    const stories = await Story.find({ status: 'approved' }).sort({ submittedAt: -1 });
    if (stories.length === 0) return res.status(404).send('No approved stories found.');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename=Overall_Success_Stories_Videos.zip`);
    const zip = archiver('zip', { zlib: { level: 0 } });
    zip.pipe(res);
    const villageMap = {};
    villages.forEach(v => villageMap[v._id] = v);
    for (const s of stories) {
      const village = villageMap[s.vcId];
      if (!village) continue;
      const safeTitle = String(s.title || 'story').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60);
      const day = s.submittedAt ? s.submittedAt.toISOString().slice(0, 10) : 'undated';
      let n = 0;
      for (const v of (s.videos || [])) {
        if (!v.url) continue;
        n++;
        try {
          const vRes = await axios.get(v.url, { responseType: 'arraybuffer', timeout: 120000 });
          zip.append(Buffer.from(vRes.data), { name: `${village.District}/${village.Tehsil}/${village['Village Councils']}/${day}_${safeTitle}/video${n}.mp4` });
        } catch (e) { /* skip missing object */ }
      }
    }
    await zip.finalize();
  } catch (err) { res.status(500).send('Failed'); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));