const mongoose = require("mongoose");

// Pending sign-ups are kept in MongoDB (not in memory): Render restarts / puts the free service to sleep,
// which would erase an in-memory list and make every verification code invalid.
const pendingSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true },
  code: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, index: { expires: 0 } }   // MongoDB deletes the document at this date
});

module.exports = mongoose.model("PendingSignup", pendingSchema);
