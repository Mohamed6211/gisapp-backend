const express = require("express");
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const cors = require("cors");
const crypto = require("crypto");

const User = require("./models/User");
const PendingSignup = require("./models/PendingSignup");

const PORT = process.env.PORT || 3000;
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

mongoose.connect(MONGO_URI)
  .then(() => console.log("MongoDB connected"))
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
app.get("/", (req, res) => res.json({ status: "ok" }));      // health check (also wakes the Render service)

// SIGNUP: send a 6-digit code, the user is created only after /verify
app.post("/signup", async (req, res) => {
  try {
    const email = normEmail(req.body.email), password = String(req.body.password || "");
    if (!EMAIL_RE.test(email) || !password) return res.status(400).json({ error: "Valid email and password required" });
    if (password.length < 8) return res.status(400).json({ error: "Password must have at least 8 characters" });

    if (await User.findOne({ email })) return res.status(400).json({ error: "User already exists" });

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

    const user = await User.create({ email, passwordHash: pending.passwordHash, isVerified: true });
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
    if (!user.isVerified) return res.status(400).json({ error: "Please verify your email first" });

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

// ------------------ PROJECT ROUTES ------------------
app.post("/saveProject", authMiddleware, async (req, res) => {
  try {
    const { layersJSON } = req.body;
    if (typeof layersJSON !== "string") return res.status(400).json({ error: "layersJSON missing" });
    await User.findByIdAndUpdate(req.user.userId, { $set: { "project.layersJSON": layersJSON, "project.lastEdited": new Date() } });
    res.json({ message: "Project saved" });
  } catch (err) {
    console.error("Save error:", err);
    // a MongoDB document is limited to 16 MB
    res.status(500).json({ error: "Error saving project (is it larger than 16 MB?)" });
  }
});

app.get("/loadProject", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user || !user.project || !user.project.layersJSON) return res.status(404).json({ error: "No saved project" });
    res.json(user.project);
  } catch (err) {
    console.error("Load error:", err);
    res.status(500).json({ error: "Error loading project" });
  }
});

app.listen(PORT, () => console.log("Server running on port " + PORT));
