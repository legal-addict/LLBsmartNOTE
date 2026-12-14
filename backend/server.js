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
// Serve CSS, images, and static assets from the repository root
app.use(express.static(path.join(__dirname, "..")));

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
// AUTO-VERIFY HELPER (CHECKS FIRESTORE + RAZORPAY API)
// =====================================

async function verifyOrSyncPurchase(email, noteName) {
  const cleanEmail = email.trim().toLowerCase();
  const cleanNote = noteName.trim();
  const emailKey = cleanEmail.replace(/\./g, "_");
  const docId = `${emailKey}_${cleanNote}`;

  // 1. Check Firebase Firestore first
  const docSnap = await db.collection("purchases").doc(docId).get();
  if (docSnap.exists) {
    return true;
  }

  // 2. Fallback: Ask Razorpay directly if a paid order exists for this email & note
  try {
    const recentOrders = await razorpay.orders.all({ count: 50 });
    const paidOrder = recentOrders.items.find(
      (o) =>
        o.status === "paid" &&
        o.notes &&
        (o.notes.email || "").trim().toLowerCase() === cleanEmail &&
        (o.notes.noteName || "").trim().toLowerCase() === cleanNote.toLowerCase()
    );

    if (paidOrder) {
      console.log("AUTO-SYNCED PAID ORDER FROM RAZORPAY:", paidOrder.id);
      await db.collection("purchases").doc(docId).set({
        purchased: true,
        email: cleanEmail,
        noteName: cleanNote,
        orderId: paidOrder.id,
        paymentId: "auto_synced_from_razorpay",
        purchasedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      return true;
    }
  } catch (syncErr) {
    console.error("RAZORPAY FALLBACK SYNC ERROR:", syncErr.message);
  }

  return false;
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

    const isPurchased = await verifyOrSyncPurchase(email, noteName);

    return res.json({
      purchased: isPurchased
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
// DELIVER NOTE (HTML / PDF)
// =====================================

function findNoteFile(dir, targetNormalized) {
  const ignoreDirs = new Set(["node_modules", ".git", "backend"]);
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (ignoreDirs.has(entry.name)) continue;

    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      const found = findNoteFile(fullPath, targetNormalized);
      if (found) return found;
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === ".html" || ext === ".pdf") {
        const normalizedFile = entry.name
          .toLowerCase()
          .replace(/\.[^/.]+$/, "")
          .replace(/[^a-z0-9]/g, "");

        if (normalizedFile === targetNormalized) {
          return fullPath;
        }
      }
    }
  }
  return null;
}

app.get("/notes", async (req, res) => {
  try {
    const { email, noteName } = req.query;

    if (!isValidString(email) || !isValidString(noteName)) {
      return res.status(400).json({ error: "Missing email or noteName" });
    }

    const isPurchased = await verifyOrSyncPurchase(email, noteName);

    if (!isPurchased) {
      return res.status(403).json({ error: "Purchase not found" });
    }

    const repoRoot = path.join(__dirname, "..");
    const targetNormalized = noteName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");

    const matchedFilePath = findNoteFile(repoRoot, targetNormalized);

    if (!matchedFilePath) {
      console.error("NOTE FILE NOT FOUND FOR:", noteName);
      return res.status(404).json({ error: `Note file not found for ${noteName}` });
    }

    return res.sendFile(matchedFilePath);
  } catch (err) {
    console.error("DELIVER NOTE ERROR:", err);
    return res.status(500).json({ error: err.message });
  }
});
// =====================================
// 1. GENERATE SINGLE-USE NOTE LINK
// =====================================
const activeNoteTokens = new Map();

app.get("/get-note-link", async (req, res) => {
  try {
    const { email, noteName } = req.query;
    if (!isValidString(email) || !isValidString(noteName)) {
      return res.status(400).json({ error: "Missing email or noteName" });
    }

    const isPurchased = await verifyOrSyncPurchase(email, noteName);
    if (!isPurchased) {
      return res.status(403).json({ error: "Purchase not found" });
    }

    const token = crypto.randomBytes(24).toString("hex");
    activeNoteTokens.set(token, {
      noteName: noteName.trim(),
      expiresAt: Date.now() + 60 * 1000 // Valid for 60 seconds, 1 open only
    });

    return res.json({
      success: true,
      url: `https://onrender.com{token}`
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// =====================================
// 2. DELIVER NOTE (BLOCKS 3-DOT DOWNLOAD & SHARE)
// =====================================
app.get("/notes", async (req, res) => {
  try {
    const { token } = req.query;

    // If token is missing or already used (e.g., via 3-dot Share or 3-dot Download), block it!
    if (!isValidString(token) || !activeNoteTokens.has(token)) {
      return res.status(403).send(`
        <html>
          <body style="background:#000;color:#ff4d4d;font-family:Arial;text-align:center;padding:60px 20px;">
            <h2>⚠️ Downloading & Sharing Blocked</h2>
            <p style="color:#fff;">This note cannot be downloaded or opened from a shared link.</p>
          </body>
        </html>
      `);
    }

    const tokenData = activeNoteTokens.get(token);

    // Destroy token immediately on first view so Chrome's Download & Share fail
    activeNoteTokens.delete(token);

    if (Date.now() > tokenData.expiresAt) {
      return res.status(403).send("Link expired.");
    }

    const repoRoot = path.join(__dirname, "..");
    const targetNormalized = tokenData.noteName.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    const matchedFilePath = findNoteFile(repoRoot, targetNormalized);

    if (!matchedFilePath) {
      return res.status(404).json({ error: "Note file not found" });
    }

    // Tell browser NEVER to cache or save an offline copy
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("Content-Disposition", "inline");

    return res.sendFile(matchedFilePath);
  } catch (err) {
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
