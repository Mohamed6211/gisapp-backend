const express = require("express");
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const cors = require("cors");
const crypto = require("crypto");

const User = require("./models/User");
const PendingSignup = require("./models/PendingSignup");

const PORT = process.env.PORT || 3000;
const MAX_FILE_MB = +process.env.MAX_FILE_MB || 50;          // one stored file (a raster, an image, a video, the project itself)
const USER_QUOTA_MB = +process.env.USER_QUOTA_MB || 120;     // all the files of one user (Atlas free plan: 512 MB for everybody)
const JWT_SECRET = process.env.JWT_SECRET;
const MONGO_URI = process.env.MONGO_URI;

if (!JWT_SECRET || !MONGO_URI) {
  console.error("Missing environment variable: JWT_SECRET and MONGO_URI are required.");
  process.exit(1);
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

let bucket = null;                                           // GridFS: the files of the projects live in the same MongoDB database
mongoose.connect(MONGO_URI)
  .then(() => {
    bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: "projectFiles" });
    console.log("MongoDB connected");
  })
  .catch(err => console.error("MongoDB error:", err));

// ------------------ E-MAIL (HTTPS only: Render's free plan blocks the SMTP ports) ------------------
// Choose ONE provider with environment variables (the first one found is used):
//   Google Apps Script (free, sends from your own Gmail / Google Workspace account):
//        GAS_WEBHOOK_URL + GAS_SECRET                      (see apps-script-mailer.gs)
//   Mailjet  : MAILJET_API_KEY + MAILJET_API_SECRET + EMAIL_FROM   (EMAIL_FROM validated as a sender in Mailjet)
//   Brevo    : BREVO_API_KEY    + EMAIL_FROM
//   SendGrid : SENDGRID_API_KEY + EMAIL_FROM
const EMAIL_FROM = process.env.EMAIL_FROM;
const EMAIL_FROM_NAME = process.env.EMAIL_FROM_NAME || "GIS App";

async function sendMail(to, subject, text) {
  let resp;
  if (process.env.GAS_WEBHOOK_URL) {
    resp = await fetch(process.env.GAS_WEBHOOK_URL, {                     // Apps Script answers with a redirect: fetch follows it
      method: "POST",
      headers: { "content-type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ secret: process.env.GAS_SECRET || "", to, subject, text, name: EMAIL_FROM_NAME })
    });
    const out = await resp.text().catch(() => "");
    let ok = false; try { ok = JSON.parse(out).ok === true; } catch (e) { /* not JSON */ }
    if (!resp.ok || !ok) throw new Error("Apps Script answered " + resp.status + " " + out.slice(0, 200));
    return;
  }
  if (!EMAIL_FROM) throw new Error("EMAIL_FROM is not set");
  if (process.env.MAILJET_API_KEY && process.env.MAILJET_API_SECRET) {
    resp = await fetch("https://api.mailjet.com/v3.1/send", {
      method: "POST",
      headers: { Authorization: "Basic " + Buffer.from(process.env.MAILJET_API_KEY + ":" + process.env.MAILJET_API_SECRET).toString("base64"), "content-type": "application/json" },
      body: JSON.stringify({ Messages: [{ From: { Email: EMAIL_FROM, Name: EMAIL_FROM_NAME }, To: [{ Email: to }], Subject: subject, TextPart: text }] })
    });
  } else if (process.env.BREVO_API_KEY) {
    resp = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sender: { name: EMAIL_FROM_NAME, email: EMAIL_FROM }, to: [{ email: to }], subject, textContent: text })
    });
  } else if (process.env.SENDGRID_API_KEY) {
    resp = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.SENDGRID_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ personalizations: [{ to: [{ email: to }] }], from: { email: EMAIL_FROM, name: EMAIL_FROM_NAME }, subject, content: [{ type: "text/plain", value: text }] })
    });
  } else {
    throw new Error("No e-mail provider configured (GAS_WEBHOOK_URL, MAILJET_*, BREVO_API_KEY or SENDGRID_API_KEY)");
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error("E-mail provider answered " + resp.status + " " + body.slice(0, 300));
  }
}

// ------------------ HELPERS ------------------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const normEmail = e => String(e || "").trim().toLowerCase();

// ------------------ AUTH ROUTES ------------------
require("./pointinfo")(app);                                    // /point-info : soil moisture, NDVI, emissivity (Earth Engine)
app.get("/", (req, res) => res.json({ status: "ok" }));      // health check (also wakes the Render service)

// SIGNUP: send a 6-digit code, the user is created only after /verify
app.post("/signup", async (req, res) => {
  try {
    const email = normEmail(req.body.email), password = String(req.body.password || "");
    if (!EMAIL_RE.test(email) || !password) return res.status(400).json({ error: "Valid email and password required" });
    if (password.length < 8) return res.status(400).json({ error: "Password must have at least 8 characters" });

    const exists = await User.findOne({ email });
    if (exists && exists.isVerified) return res.status(400).json({ error: "User already exists" });
    
    const old = await PendingSignup.findOne({ email });
    if (old && Date.now() - old.createdAt.getTime() < 60 * 1000)
      return res.status(429).json({ error: "A code was just sent: wait one minute before asking for another one" });

    const passwordHash = await bcrypt.hash(password, 10);
    const code = String(crypto.randomInt(100000, 1000000));

    await PendingSignup.findOneAndUpdate(
      { email },
      { email, passwordHash, code, attempts: 0, createdAt: new Date(), expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    try {
      await sendMail(email, "Your verification code", "Your verification code is: " + code + "\nIt is valid for 10 minutes.");
      console.log("Verification e-mail sent to", email);
      res.json({ message: "Verification code sent" });
    } catch (mailErr) {
      console.error("EMAIL ERROR:", mailErr.message);       // the exact reason is in the Render logs
      await PendingSignup.deleteOne({ email });
      res.status(500).json({ error: "Failed to send verification email" });
    }
  } catch (err) {
    console.error("Signup error:", err);
    res.status(500).json({ error: "Signup failed" });
  }
});

// VERIFY the code and create the user
app.post("/verify", async (req, res) => {
  try {
    const email = normEmail(req.body.email), code = String(req.body.code || "").trim();
    const pending = await PendingSignup.findOne({ email });
    if (!pending) return res.status(400).json({ error: "No pending signup for this email (the code may have expired)" });

    if (pending.attempts >= 5) {
      await PendingSignup.deleteOne({ email });
      return res.status(400).json({ error: "Too many attempts: sign up again to get a new code" });
    }
    if (pending.expiresAt < new Date() || pending.code !== code) {
      await PendingSignup.updateOne({ email }, { $inc: { attempts: 1 } });
      return res.status(400).json({ error: "Invalid or expired verification code" });
    }

    let user = await User.findOne({ email });
    if (user && user.isVerified === true) { await PendingSignup.deleteOne({ email }); return res.status(400).json({ error: "User already exists" }); }
    if (user) { user.passwordHash = pending.passwordHash; user.isVerified = true; await user.save(); }       // an account created before the verification existed: it is completed (not duplicated)
    else user = await User.create({ email, passwordHash: pending.passwordHash, isVerified: true });
    await PendingSignup.deleteOne({ email });

    const token = jwt.sign({ userId: user._id }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ token });
  } catch (err) {
    console.error("Verify error:", err);
    res.status(500).json({ error: "Verification failed" });
  }
});

// LOGIN (verified users only)
app.post("/login", async (req, res) => {
  try {
    const email = normEmail(req.body.email), password = String(req.body.password || "");
    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ error: "Invalid credentials" });
    if (!user.isVerified) return res.status(400).json({ error: "Please verify your email first: choose Sign Up with the same e-mail to receive a new code" });

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) return res.status(400).json({ error: "Invalid credentials" });

    const token = jwt.sign({ userId: user._id }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ token });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ error: "Login failed" });
  }
});

// ------------------ AUTH MIDDLEWARE ------------------
function authMiddleware(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth) return res.status(401).json({ error: "Missing token" });
  try {
    req.user = jwt.verify(auth.split(" ")[1], JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
}

// ------------------ PREMIUM PLANS / PAYMENTS (PayPal, Skrill, bank transfer) ------------------
require("./payments")(app, { User, authMiddleware, sendMail, express });

// ------------------ PROJECT FILES (GridFS) ------------------
// A project = one "manifest" file (the description of all the layers) + one file per raster / image / video.
// Files are stored once per user: the same content (same SHA-256) is never uploaded twice.
const ObjectId = mongoose.Types.ObjectId;
const sha256 = buf => crypto.createHash("sha256").update(buf).digest("hex");
const isId = v => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);

async function userUsage(userId) {
  const files = await bucket.find({ "metadata.userId": userId }).toArray();
  return { files, used: files.reduce((a, f) => a + f.length, 0) };
}

// which of these contents are already stored? -> { found: { sha256: fileId } }
app.post("/files/check", authMiddleware, async (req, res) => {
  try {
    if (!bucket) return res.status(503).json({ error: "Database not ready" });
    const hashes = Array.isArray(req.body.hashes) ? req.body.hashes.filter(h => /^[a-f0-9]{64}$/.test(h)) : [];
    const files = await bucket.find({ "metadata.userId": req.user.userId, "metadata.sha256": { $in: hashes } }).toArray();
    const found = {}; files.forEach(f => { found[f.metadata.sha256] = String(f._id); });
    res.json({ found });
  } catch (err) {
    console.error("Check error:", err);
    res.status(500).json({ error: "Check failed" });
  }
});

// store a file (raw body)
app.post("/files", authMiddleware, express.raw({ type: "*/*", limit: MAX_FILE_MB + "mb" }), async (req, res) => {
  try {
    if (!bucket) return res.status(503).json({ error: "Database not ready" });
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: "Empty file" });
    const userId = req.user.userId, hash = sha256(buf);

    const { files, used } = await userUsage(userId);
    const same = files.find(f => f.metadata && f.metadata.sha256 === hash);
    if (same) return res.json({ id: String(same._id), size: same.length, reused: true });
    if (used + buf.length > USER_QUOTA_MB * 1024 * 1024)
      return res.status(413).json({ error: "Storage quota exceeded (" + USER_QUOTA_MB + " MB per user): remove big layers or rasters from the project" });

    const name = decodeURIComponent(String(req.headers["x-filename"] || "file")).slice(0, 200);
    const kind = String(req.headers["x-kind"] || "file").slice(0, 30);
    const up = bucket.openUploadStream(name, { metadata: { userId, sha256: hash, kind } });
    up.on("error", err => { console.error("Upload error:", err); if (!res.headersSent) res.status(500).json({ error: "Upload failed" }); });
    up.on("finish", () => res.json({ id: String(up.id), size: buf.length }));
    up.end(buf);
  } catch (err) {
    console.error("File error:", err);
    res.status(500).json({ error: "Upload failed" });
  }
});

// read a file (owner only)
app.get("/files/:id", authMiddleware, async (req, res) => {
  try {
    if (!bucket) return res.status(503).json({ error: "Database not ready" });
    if (!isId(req.params.id)) return res.status(400).json({ error: "Bad id" });
    const id = new ObjectId(req.params.id);
    const f = (await bucket.find({ _id: id }).limit(1).toArray())[0];
    if (!f || !f.metadata || f.metadata.userId !== req.user.userId) return res.status(404).json({ error: "File not found" });
    res.set("Content-Type", "application/octet-stream");
    res.set("Content-Length", String(f.length));
    bucket.openDownloadStream(id).on("error", () => res.end()).pipe(res);
  } catch (err) {
    console.error("Download error:", err);
    res.status(500).json({ error: "Download failed" });
  }
});

// ------------------ PROJECT ROUTES ------------------
// body: { manifestId, fileIds: [every file of the project, manifest included] }
// (the old format { layersJSON } is still accepted)
app.post("/saveProject", authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId, { manifestId, fileIds, layersJSON } = req.body;

    if (manifestId) {
      if (!bucket) return res.status(503).json({ error: "Database not ready" });
      const ids = (Array.isArray(fileIds) ? fileIds : []).concat([manifestId]).filter(isId);
      const uniq = Array.from(new Set(ids));
      const { files } = await userUsage(userId);
      const mine = new Set(files.map(f => String(f._id)));
      if (!isId(manifestId) || !mine.has(manifestId) || uniq.some(i => !mine.has(i)))
        return res.status(400).json({ error: "Unknown file in the project" });

      await User.findByIdAndUpdate(userId, {
        $set: { "project.manifestId": manifestId, "project.fileIds": uniq, "project.lastEdited": new Date() },
        $unset: { "project.layersJSON": "" }
      });
      // the files of the previous versions of the project are removed
      for (const f of files) if (!uniq.includes(String(f._id))) { try { await bucket.delete(f._id); } catch (e) { /* already gone */ } }
      return res.json({ message: "Project saved", files: uniq.length });
    }

    if (typeof layersJSON !== "string") return res.status(400).json({ error: "Nothing to save" });
    await User.findByIdAndUpdate(userId, { $set: { "project.layersJSON": layersJSON, "project.lastEdited": new Date() } });
    res.json({ message: "Project saved" });
  } catch (err) {
    console.error("Save error:", err);
    res.status(500).json({ error: "Error saving project" });
  }
});

app.get("/loadProject", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    const p = user && user.project;
    if (!p || (!p.manifestId && !p.layersJSON)) return res.status(404).json({ error: "No saved project" });
    if (p.manifestId) return res.json({ manifestId: p.manifestId, lastEdited: p.lastEdited });
    res.json({ layersJSON: p.layersJSON, lastEdited: p.lastEdited });          // project saved with the old version
  } catch (err) {
    console.error("Load error:", err);
    res.status(500).json({ error: "Error loading project" });
  }
});

app.listen(PORT, () => console.log("Server running on port " + PORT));
