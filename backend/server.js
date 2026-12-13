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
// SERVE IMAGES & CSS ASSETS FOR NOTES
// =====================================

app.get(/\.(jpg|jpeg|png|webp|gif|css)$/i, (req, res) => {
  const fileName = path.basename(req.path);
  const ignoreDirs = new Set(["node_modules", ".git", "backend"]);

  function findAsset(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ignoreDirs.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = findAsset(fullPath);
        if (found) return found;
      } else if (entry.name.toLowerCase() === fileName.toLowerCase()) {
        return fullPath;
      }
    }
    return null;
  }

  const assetPath = findAsset(path.join(__dirname, ".."));
  if (assetPath) {
    return res.sendFile(assetPath);
  }
  return res.status(404).send("Asset not found");
});

// =====================================
// AUTO-VERIFY HELPER (CHECKS FIRESTORE + RAZORPAY API)
// =====================================

async function verifyOrSyncPurchase(email, noteName) {
  const cleanEmail = email.trim().toLowerCase();
  const cleanNote = noteName.trim();
  const emailKey = cleanEmail.replace(/\./g, "_");
  const docId = `${emailKey}_${cleanNote}`;

  const docSnap = await db.collection("purchases").doc(docId).get();
  if (docSnap.exists) {
    return true;
  }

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
      return res.status(400).json({ purchased: false });
    }

    const isPurchased = await verifyOrSyncPurchase(email, noteName);
    return res.json({ purchased: isPurchased });
  } catch (err) {
    console.error("CHECK PURCHASE ERROR:", err);
    return res.status(500).json({ purchased: false, error: err.message });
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
    return res.status(500).json({ success: false, error: err.message });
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
      return res.status(400).json({ success: false, error: "Missing fields" });
    }

    const generatedSignature = crypto
      .createHmac("sha256", RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (generatedSignature !== razorpay_signature) {
      return res.status(400).json({ success: false, error: "Invalid signature" });
    }

    const paymentRef = db.collection("payments").doc(razorpay_payment_id);
    const paymentSnap = await paymentRef.get();

    if (paymentSnap.exists) {
      return res.status(400).json({ success: false, error: "Payment already processed" });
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

    return res.json({ success: true });
  } catch (err) {
    console.error("VERIFY PAYMENT ERROR:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================
// GLOBAL NOTE CSS THEME (AUTO-INJECTED)
// =====================================

const GLOBAL_NOTE_CSS = `
<style id="legal-addict-global-theme">
  * {
    box-sizing: border-box;
  }
  body {
    margin: 0 !important;
    padding: 15px !important;
    background: #0d0d0d url("/adv.jpg") no-repeat center center fixed !important;
    background-size: cover !important;
    color: rgba(255, 255, 255, 0.9) !important;
    font-family: "Segoe UI", Roboto, Arial, sans-serif !important;
    font-size: 20px !important;
    line-height: 1.7 !important;
  }
  .column, .container, .note-box {
    background: rgba(0, 0, 0, 0.82) !important;
    padding: 28px !important;
    margin: 30px auto !important;
    max-width: 920px !important;
    width: 92% !important;
    border-radius: 12px !important;
    border: 1px solid rgba(255, 255, 0, 0.25) !important;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6) !important;
    display: flex;
    flex-direction: column;
  }
  h1, .a {
    color: #f5e642 !important;
    text-align: center !important;
    font-size: 32px !important;
    font-weight: bold !important;
    margin-bottom: 12px !important;
    line-height: 1.3 !important;
  }
  h2, h3 {
    color: #ffe66d !important;
    margin-top: 20px !important;
    margin-bottom: 8px !important;
  }
  b, strong {
    color: #fff380 !important;
    font-size: 1.05em;
  }
  p, li {
    color: rgba(255, 255, 255, 0.88) !important;
    margin-bottom: 12px !important;
  }
  table {
    width: 100% !important;
    border-collapse: collapse !important;
    margin: 16px 0 !important;
    background: rgba(20, 20, 20, 0.85) !important;
  }
  th, td {
    border: 1px solid rgba(255, 255, 0, 0.35) !important;
    padding: 10px 12px !important;
    text-align: left !important;
  }
  th {
    background: rgba(255, 255, 0, 0.15) !important;
    color: #f5e642 !important;
  }
  @media only screen and (max-width: 600px) {
    body {
      font-size: 16px !important;
      padding: 8px !important;
    }
    .column, .container, .note-box {
      padding: 18px !important;
      width: 96% !important;
      margin: 16px auto !important;
    }
    h1, .a {
      font-size: 22px !important;
    }
  }
</style>
`;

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
.replace(/.[^/.]+$/, "")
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
return res.status(404).json({ error: Note file not found for ${noteName} });
}
if (path.extname(matchedFilePath).toLowerCase() === ".html") {
let htmlContent = fs.readFileSync(matchedFilePath, "utf8");
if (htmlContent.includes("")) {
htmlContent = htmlContent.replace("", ${GLOBAL_NOTE_CSS}\n</head>);
} else {
htmlContent = ${GLOBAL_NOTE_CSS}\n${htmlContent};
}
res.setHeader("Content-Type", "text/html; charset=utf-8");
return res.send(htmlContent);
}
return res.sendFile(matchedFilePath);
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
