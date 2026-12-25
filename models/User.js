const mongoose = require("mongoose");

const userSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true },
  isVerified: { type: Boolean, default: false },
  plan: {                                                  // premium subscription (3D view, GIS Studies...)
    tier: { type: String, default: "free" },
    expiresAt: Date
  },
  project: {
    layersJSON: String,
    manifestId: String,
    fileIds: [String],
    rasterPaths: [String],
    lastEdited: Date
  }
});

module.exports = mongoose.model("User", userSchema);
