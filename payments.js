// ===================================================================
// Premium plans: PayPal, Skrill and bank transfer (RIB). One payment = one period (1 month / 1 year) added to the user's plan.
//
// Environment variables (Render):
//   PUBLIC_API_URL      https://api.mapwingis.com          (this server, used by the PayPal / Skrill return pages and Skrill status_url)
//   PRICE_MONTH 9.99   PRICE_3MONTHS 26.99   PRICE_6MONTHS 49.99   PRICE_YEAR 89           CURRENCY  USD   (Skrill: USD or EUR ...)
//   PAYPAL_ENV          live | sandbox (default sandbox)    PAYPAL_CLIENT_ID   PAYPAL_SECRET
//   SKRILL_EMAIL        your Skrill merchant e-mail         SKRILL_SECRET_WORD  (Skrill > Settings > Developer settings)
//   BANK_HOLDER  BANK_NAME  BANK_RIB  BANK_IBAN  BANK_SWIFT   (the transfer details shown to the customer)
//   ADMIN_EMAILS        you@mapwingis.com[,other@...]       (they are always premium and can confirm the bank transfers)
// A method whose variables are missing is simply not offered.
// ===================================================================
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const jwt = require("jsonwebtoken");
const Payment = require("./models/Payment");

module.exports = function (app, { User, authMiddleware, sendMail, express }) {
  const CUR = process.env.CURRENCY || "USD";
  const pr = (v, d) => (v === undefined || String(v).trim() === "" || !isFinite(+v)) ? d : +v;      // empty variable = default price; 0 = this duration is not offered
  const PRICES = { month: pr(process.env.PRICE_MONTH, 9.99), quarter: pr(process.env.PRICE_3MONTHS, 26.99), semester: pr(process.env.PRICE_6MONTHS, 49.99), year: pr(process.env.PRICE_YEAR, 89) };
  const DAYS = { month: 31, quarter: 92, semester: 183, year: 366 };
  const LABEL = { month: "1 month", quarter: "3 months", semester: "6 months", year: "1 year" };
  const API_URL = (process.env.PUBLIC_API_URL || "").replace(/\/$/, "");
  const PP_BASE = process.env.PAYPAL_ENV === "live" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";
  const has = {
    paypal: !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_SECRET),
    skrill: !!(process.env.SKRILL_EMAIL && process.env.SKRILL_SECRET_WORD && API_URL),
    bank: !!(process.env.BANK_RIB || process.env.BANK_IBAN)
  };
  const admins = (process.env.ADMIN_EMAILS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  const isAdminEmail = e => admins.includes(String(e || "").toLowerCase());
  const isPro = u => !!u && (isAdminEmail(u.email) || (u.plan && u.plan.expiresAt && new Date(u.plan.expiresAt) > new Date()));
  const money = n => (Math.round(n * 100) / 100).toFixed(2);
  const newRef = () => "MWG-" + crypto.randomBytes(4).toString("hex").toUpperCase();
  const okPeriod = p => (Object.prototype.hasOwnProperty.call(PRICES, p) && PRICES[p] > 0) ? p : null;

  // ---- activation (idempotent: a payment already paid is never counted twice)
  async function activate(pay, providerId) {
    const done = await Payment.findOneAndUpdate({ _id: pay._id, status: { $ne: "paid" } }, { status: "paid", paidAt: new Date(), providerId: providerId || pay.providerId }, { new: true });
    if (!done) return false;
    const user = await User.findById(pay.userId);
    if (!user) return false;
    const from = user.plan && user.plan.expiresAt && user.plan.expiresAt > new Date() ? user.plan.expiresAt : new Date();
    const until = new Date(from.getTime() + DAYS[pay.period] * 86400000);
    user.plan = { tier: "pro", expiresAt: until };
    await user.save();
    sendMail(user.email, "Your premium plan is active", "Thank you! Your premium plan (3D view, GIS Studies...) is active until " + until.toISOString().slice(0, 10) + ".\nReference: " + pay.ref + "\n").catch(e => console.error("mail", e.message));
    return true;
  }

  async function me(req) { return User.findById(req.user.userId); }

  // ---- public: prices and the methods that are available
  app.get("/plans", (req, res) => res.json({ currency: CUR, prices: PRICES, methods: has }));

  app.get("/me/plan", authMiddleware, async (req, res) => {
    const u = await me(req); if (!u) return res.status(404).json({ error: "User not found" });
    res.json({ pro: isPro(u), admin: isAdminEmail(u.email), expiresAt: u.plan && u.plan.expiresAt || null, email: u.email });
  });

  // ---- PayPal (Orders v2): create -> the customer approves in a window -> capture
  async function ppToken() {
    const r = await fetch(PP_BASE + "/v1/oauth2/token", { method: "POST", headers: { Authorization: "Basic " + Buffer.from(process.env.PAYPAL_CLIENT_ID + ":" + process.env.PAYPAL_SECRET).toString("base64"), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
    const j = await r.json(); if (!r.ok) throw new Error("PayPal token: " + JSON.stringify(j).slice(0, 200)); return j.access_token;
  }
  app.post("/pay/paypal/create", authMiddleware, async (req, res) => {
    try {
      if (!has.paypal) return res.status(400).json({ error: "PayPal is not available" });
      const period = okPeriod(req.body.period); if (!period) return res.status(400).json({ error: "Invalid period" });
      const u = await me(req), ref = newRef(), amount = money(PRICES[period]), t = await ppToken();
      const r = await fetch(PP_BASE + "/v2/checkout/orders", {
        method: "POST", headers: { Authorization: "Bearer " + t, "content-type": "application/json", "PayPal-Request-Id": ref },
        body: JSON.stringify({ intent: "CAPTURE", purchase_units: [{ reference_id: ref, custom_id: ref, description: "MapWinGIS premium - " + LABEL[period], amount: { currency_code: CUR, value: amount } }],
          payment_source: { paypal: { experience_context: { brand_name: "MapWinGIS", user_action: "PAY_NOW", shipping_preference: "NO_SHIPPING", return_url: API_URL + "/pay/return?m=paypal", cancel_url: API_URL + "/pay/return?m=paypal&cancel=1" } } } })
      });
      const j = await r.json();
      const link = (j.links || []).find(l => l.rel === "payer-action" || l.rel === "approve");
      if (!r.ok || !link) { console.error("PayPal create", JSON.stringify(j).slice(0, 400)); return res.status(502).json({ error: "PayPal refused the order" }); }
      await Payment.create({ userId: u._id, email: u.email, ref, method: "paypal", period, amount: +amount, currency: CUR, providerId: j.id });
      res.json({ url: link.href, orderId: j.id });
    } catch (e) { console.error("PayPal create", e); res.status(500).json({ error: "PayPal error" }); }
  });
  app.post("/pay/paypal/capture", authMiddleware, async (req, res) => {
    try {
      const orderId = String(req.body.orderId || "");
      const pay = await Payment.findOne({ method: "paypal", providerId: orderId, userId: req.user.userId });
      if (!pay) return res.status(404).json({ error: "Unknown order" });
      if (pay.status === "paid") return res.json({ ok: true });
      const t = await ppToken();
      const r = await fetch(PP_BASE + "/v2/checkout/orders/" + encodeURIComponent(orderId) + "/capture", { method: "POST", headers: { Authorization: "Bearer " + t, "content-type": "application/json", "PayPal-Request-Id": "cap-" + pay.ref } });
      const j = await r.json();
      const cap = j.purchase_units && j.purchase_units[0] && j.purchase_units[0].payments && j.purchase_units[0].payments.captures && j.purchase_units[0].payments.captures[0];
      if (j.status === "COMPLETED" && cap && cap.status === "COMPLETED" && cap.amount && cap.amount.currency_code === pay.currency && Math.abs(+cap.amount.value - pay.amount) < 0.005) {
        await activate(pay, cap.id); return res.json({ ok: true });
      }
      console.error("PayPal capture", JSON.stringify(j).slice(0, 400));
      res.status(402).json({ error: "The payment was not completed" });
    } catch (e) { console.error("PayPal capture", e); res.status(500).json({ error: "PayPal error" }); }
  });

  // ---- Skrill (Quick Checkout): prepare a session -> redirect -> Skrill calls status_url (signed) -> activation
  app.post("/pay/skrill/create", authMiddleware, async (req, res) => {
    try {
      if (!has.skrill) return res.status(400).json({ error: "Skrill is not available" });
      const period = okPeriod(req.body.period); if (!period) return res.status(400).json({ error: "Invalid period" });
      const u = await me(req), ref = newRef(), amount = money(PRICES[period]);
      const body = new URLSearchParams({ pay_to_email: process.env.SKRILL_EMAIL, transaction_id: ref, amount, currency: CUR, language: "EN", prepare_only: "1",
        return_url: API_URL + "/pay/return?m=skrill", cancel_url: API_URL + "/pay/return?m=skrill&cancel=1", status_url: API_URL + "/pay/skrill/status",
        pay_from_email: u.email, detail1_description: "MapWinGIS premium", detail1_text: LABEL[period] });
      const r = await fetch("https://pay.skrill.com", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
      const sid = (await r.text()).trim();
      if (!r.ok || !/^[a-z0-9]{16,}$/i.test(sid)) { console.error("Skrill prepare", r.status, sid.slice(0, 200)); return res.status(502).json({ error: "Skrill refused the payment" }); }
      await Payment.create({ userId: u._id, email: u.email, ref, method: "skrill", period, amount: +amount, currency: CUR });
      res.json({ url: "https://pay.skrill.com/?sid=" + sid, ref });
    } catch (e) { console.error("Skrill create", e); res.status(500).json({ error: "Skrill error" }); }
  });
  app.post("/pay/skrill/status", async (req, res) => {                       // called by Skrill itself (no login): the signature decides
    try {
      const b = req.body || {}, md5 = s => crypto.createHash("md5").update(s).digest("hex").toUpperCase();
      const sig = md5(String(b.merchant_id || "") + String(b.transaction_id || "") + md5(process.env.SKRILL_SECRET_WORD || "") + String(b.mb_amount || "") + String(b.mb_currency || "") + String(b.status || ""));
      if (!b.md5sig || sig !== String(b.md5sig).toUpperCase()) { console.error("Skrill: bad signature", b.transaction_id); return res.status(400).end(); }
      const pay = await Payment.findOne({ ref: String(b.transaction_id), method: "skrill" });
      if (!pay) return res.status(404).end();
      if (String(b.pay_to_email || "").toLowerCase() !== String(process.env.SKRILL_EMAIL).toLowerCase()) return res.status(400).end();
      if (String(b.status) === "2") {
        if (String(b.currency) !== pay.currency || Math.abs(+b.amount - pay.amount) > 0.005) { console.error("Skrill: wrong amount", b.transaction_id); return res.status(400).end(); }
        await activate(pay, String(b.mb_transaction_id || ""));
      } else if (String(b.status) === "-2" || String(b.status) === "-1") await Payment.updateOne({ _id: pay._id, status: "pending" }, { status: "failed" });
      res.status(200).end();
    } catch (e) { console.error("Skrill status", e); res.status(500).end(); }
  });

  // page opened in the payment window when the customer comes back: it tells the app and closes itself
  app.get("/pay/return", (req, res) => {
    const m = String(req.query.m || ""), cancel = !!req.query.cancel, order = String(req.query.token || "").replace(/[^A-Za-z0-9]/g, "");
    res.set("Cache-Control", "no-store").type("html").send("<!doctype html><meta charset=utf-8><title>Payment</title><body style='font-family:sans-serif;text-align:center;padding:40px'>" + (cancel ? "Payment cancelled." : "Thank you! You can close this window.") + "<script>try{window.opener&&window.opener.postMessage({mwgPay:true,method:" + JSON.stringify(m) + ",cancel:" + (cancel ? "true" : "false") + ",order:" + JSON.stringify(order) + "},'*')}catch(e){}setTimeout(function(){window.close()},1200)</script>");
  });

  // ---- bank transfer (RIB): a reference is created, the customer pays, YOU confirm in /admin
  app.post("/pay/bank/request", authMiddleware, async (req, res) => {
    try {
      if (!has.bank) return res.status(400).json({ error: "Bank transfer is not available" });
      const period = okPeriod(req.body.period); if (!period) return res.status(400).json({ error: "Invalid period" });
      const u = await me(req), ref = newRef(), amount = money(PRICES[period]);
      await Payment.create({ userId: u._id, email: u.email, ref, method: "bank", period, amount: +amount, currency: CUR });
      const details = { holder: process.env.BANK_HOLDER || "", bank: process.env.BANK_NAME || "", rib: process.env.BANK_RIB || "", iban: process.env.BANK_IBAN || "", swift: process.env.BANK_SWIFT || "", amount, currency: CUR, reference: ref };
      sendMail(u.email, "Bank transfer details - MapWinGIS premium", "To activate your premium plan (" + LABEL[period] + "), transfer " + amount + " " + CUR + " to:\n\nBeneficiary: " + details.holder + "\nBank: " + details.bank + "\nRIB: " + details.rib + "\nIBAN: " + details.iban + "\nSWIFT/BIC: " + details.swift + "\n\nIMPORTANT: write this reference in the transfer reason: " + ref + "\nYour plan is activated as soon as we receive the transfer (a few days for international transfers).\n").catch(e => console.error("mail", e.message));
      res.json({ details });
    } catch (e) { console.error("bank", e); res.status(500).json({ error: "Error" }); }
  });

  // ---- admin: bank transfers waiting for confirmation
  async function adminOnly(req, res, next) { const u = await me(req); if (!u || !isAdminEmail(u.email)) return res.status(403).json({ error: "Forbidden" }); next(); }
  app.get("/admin/payments", authMiddleware, adminOnly, async (req, res) => {
    const st = ["pending", "paid", "rejected", "failed"].includes(req.query.status) ? req.query.status : "pending";
    res.json(await Payment.find({ status: st }).sort({ createdAt: -1 }).limit(200).lean());
  });
  app.post("/admin/payments/:ref/confirm", authMiddleware, adminOnly, async (req, res) => {
    const p = await Payment.findOne({ ref: req.params.ref }); if (!p) return res.status(404).json({ error: "Not found" });
    res.json({ ok: await activate(p, p.providerId) });
  });
  app.post("/admin/payments/:ref/reject", authMiddleware, adminOnly, async (req, res) => {
    await Payment.updateOne({ ref: req.params.ref, status: "pending" }, { status: "rejected", note: String(req.body.note || "").slice(0, 200) }); res.json({ ok: true });
  });
  app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public", "admin.html")));

  // ---- premium code: files of ./premium are sent ONLY to users with an active plan (the code is never public)
  app.get("/premium/:file", authMiddleware, async (req, res) => {
    const u = await me(req); if (!isPro(u)) return res.status(402).json({ error: "Premium plan required" });
    const f = String(req.params.file || ""); if (!/^[\w.-]+\.js$/.test(f)) return res.status(400).end();
    const fp = path.join(__dirname, "premium", f); if (!fs.existsSync(fp)) return res.status(404).end();
    res.set("Cache-Control", "private, no-store").type("application/javascript").send(fs.readFileSync(fp, "utf8"));
  });
};
