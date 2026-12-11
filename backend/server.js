const path = require("path");
const fs = require("fs");
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const Razorpay = require("razorpay");
const admin = require("firebase-admin");

const app = express();

app.use(cors());
app.use(express.json());

app.use((req, res, next) => {
  console.log("REQUEST:", req.method, req.url);
  next();
});

// =====================================
// INITIALIZE FIREBASE FIRESTORE
// =====================================

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();

// =====================================
// INITIALIZE RAZORPAY
// =====================================

const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;

const razorpay = new Razorpay({
  key_id: RAZORPAY_KEY_ID,
  key_secret: RAZORPAY_KEY_SECRET
});

function isValidString(val) {
  return typeof val === "string" && val.trim().length > 0;
}

// =====================================
// CHECK PURCHASE
// =====================================

app.get("/check-purchase", async (req, res) => {
  try {
    const { email, noteName } = req.query;

    if (!isValidString(email) || !isValidString(noteName)) {
      return res.status(400).json({
        purchased: false
      });
    }

    const emailKey = email.trim().toLowerCase().replace(/\./g, "_");
    const docId = `${emailKey}_${noteName.trim()}`;

    const docSnap = await db.collection("purchases").doc(docId).get();

    return res.json({
      purchased: docSnap.exists
    });
  } catch (err) {
    console.error("CHECK PURCHASE ERROR:", err);
    return res.status(500).json({
      purchased: false,
      error: err.message
    });
  }
});

// =====================================
// CREATE ORDER
// =====================================

app.post("/create-order", async (req, res) => {
  try {
    console.log("CREATE ORDER REQUEST:", req.body);

    const { amount, currency, noteName, email } = req.body;

    // Default to 49 INR (4900 paise) if frontend does not send an amount
    const finalAmount = amount ? Number(amount) : 4900;

    const options = {
      amount: finalAmount,
      currency: currency || "INR",
      receipt: `receipt_${Date.now()}`,
      notes: {
        email: email || "",
        noteName: noteName || ""
      }
    };

    const order = await razorpay.orders.create(options);

    return res.json({
      success: true,
      order,
      id: order.id,
      amount: order.amount,
      currency: order.currency,
      key: RAZORPAY_KEY_ID
    });
  } catch (err) {
    console.error("CREATE ORDER ERROR:", err);
    return res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// =====================================
// VERIFY PAYMENT
// =====================================

app.post("/verify-payment", async (req, res) => {
  try {
    console.log("VERIFY REQUEST:", req.body);

    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      email,
      noteName
    } = req.body;

    if (
      !isValidString(razorpay_order_id) ||
      !isValidString(razorpay_payment_id) ||
      !isValidString(razorpay_signature) ||
      !isValidString(email) ||
      !isValidString(noteName)
    ) {
      return res.status(400).json({
        success: false,
        error: "Missing fields"
      });
    }

    const generatedSignature = crypto
      .createHmac("sha256", RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (generatedSignature !== razorpay_signature) {
      return res.status(400).json({
        success: false,
        error: "Invalid signature"
      });
    }

    const paymentRef = db.collection("payments").doc(razorpay_payment_id);
    const paymentSnap = await paymentRef.get();

    if (paymentSnap.exists) {
      return res.status(400).json({
        success: false,
        error: "Payment already processed"
      });
    }

    await paymentRef.set({
      email: email.trim().toLowerCase(),
      noteName: noteName.trim(),
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    const emailKey = email.trim().toLowerCase().replace(/\./g, "_");
    const purchaseDocId = `${emailKey}_${noteName.trim()}`;

    await db.collection("purchases").doc(purchaseDocId).set({
      purchased: true,
      email: email.trim().toLowerCase(),
      noteName: noteName.trim(),
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      purchasedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.json({
      success: true
    });
  } catch (err) {
    console.error("VERIFY PAYMENT ERROR:", err);
    return res.status(500).json({
      success: false,
      error: err.message
    });
  }
});
// =====================================
// DELIVER NOTE (PDF)
// =====================================

app.get("/notes", async (req, res) => {
  try {
    const { email, noteName } = req.query;

    if (!isValidString(email) || !isValidString(noteName)) {
      return res.status(400).json({ error: "Missing email or noteName" });
    }

    // 1. Verify the user actually purchased this note in Firestore
    const emailKey = email.trim().toLowerCase().replace(/\./g, "_");
    const docId = `${emailKey}_${noteName.trim()}`;
    const docSnap = await db.collection("purchases").doc(docId).get();

    if (!docSnap.exists) {
      return res.status(403).json({ error: "Purchase not found" });
    }

    // 2. Locate the PDF inside the ../notes folder
    const cleanNoteName = path.basename(noteName.trim());
    const filePath = path.join(__dirname, "..", "notes", `${cleanNoteName}.pdf`);

    if (!fs.existsSync(filePath)) {
      console.error("FILE NOT FOUND AT:", filePath);
      return res.status(404).json({ error: "Note file not found on server" });
    }

    // 3. Send the PDF file to the browser
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${cleanNoteName}.pdf"`);
    return res.sendFile(filePath);
  } catch (err) {
    console.error("DELIVER NOTE ERROR:", err);
    return res.status(500).json({ error: err.message });
  }
});

// =====================================
// START SERVER
// =====================================

const PORT = process.env.PORT || 3000;

app.listen(PORT, "0.0.0.0", () => {
  console.log("SERVER STARTED");
  console.log("PORT:", PORT);
});
