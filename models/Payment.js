const mongoose = require("mongoose");

const paymentSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
  email: String,
  ref: { type: String, unique: true, index: true },        // our own reference (also the Skrill transaction_id / the reference of the bank transfer)
  method: { type: String, enum: ["paypal", "skrill", "bank"] },
  period: { type: String, enum: ["month", "quarter", "semester", "year"] },
  amount: Number,
  currency: String,
  status: { type: String, enum: ["pending", "paid", "rejected", "failed"], default: "pending", index: true },
  providerId: String,                                      // PayPal order id / Skrill mb_transaction_id
  note: String,
  createdAt: { type: Date, default: Date.now },
  paidAt: Date
});

module.exports = mongoose.model("Payment", paymentSchema);
