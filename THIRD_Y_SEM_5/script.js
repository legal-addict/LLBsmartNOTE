console.log("SCRIPT START");

const BACKEND_URL = "https://backend-kxr2.onrender.com";

// Helper to build the note access URL
function getNoteUrl(email, noteName) {
  return `${BACKEND_URL}/notes?email=${encodeURIComponent(email)}&noteName=${encodeURIComponent(noteName)}`;
}

// Show a clean "Visit at Note" popup after payment
function showVisitNotePopup(noteName, noteUrl) {
  const existing = document.getElementById("visit-note-modal");
  if (existing) existing.remove();

  const overlay = document.createElement("div");
  overlay.id = "visit-note-modal";
  overlay.style.cssText = `
    position: fixed;
    top: 0; left: 0; width: 100%; height: 100%;
    background: rgba(0, 0, 0, 0.75);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 99999;
    font-family: Arial, sans-serif;
  `;

  overlay.innerHTML = `
    <div style="
      background: #ffffff;
      padding: 28px 24px;
      border-radius: 12px;
      max-width: 380px;
      width: 90%;
      text-align: center;
      box-shadow: 0 10px 30px rgba(0,0,0,0.3);
    ">
      <div style="font-size: 42px; margin-bottom: 10px;">✅</div>
      <h2 style="margin: 0 0 8px; color: #111; font-size: 20px;">Payment Successful!</h2>
      <p style="margin: 0 0 20px; color: #555; font-size: 14px;">
        Your access to <strong>${noteName}</strong> is unlocked.
      </p>
      <a href="${noteUrl}" style="
        display: inline-block;
        background: #28a745;
        color: #fff;
        text-decoration: none;
        padding: 12px 24px;
        border-radius: 8px;
        font-weight: bold;
        font-size: 16px;
        width: 85%;
      ">Visit at Note</a>
      <div style="margin-top: 12px;">
        <button id="close-visit-modal" style="
          background: transparent;
          border: none;
          color: #777;
          cursor: pointer;
          font-size: 13px;
          text-decoration: underline;
        ">Close</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  document.getElementById("close-visit-modal").onclick = function () {
    overlay.remove();
  };
}

// Turn a Buy button on the page into a "Visit at Note" button
function markButtonAsPurchased(noteName, email) {
  const buttons = document.querySelectorAll("button, a");
  buttons.forEach((btn) => {
    const onClickAttr = btn.getAttribute("onclick") || "";
    if (onClickAttr.includes(`'${noteName}'`) || onClickAttr.includes(`"${noteName}"`)) {
      btn.textContent = "Visit at Note";
      btn.style.backgroundColor = "#28a745";
      btn.style.color = "#ffffff";
      btn.onclick = function (e) {
        e.preventDefault();
        window.location.href = getNoteUrl(email, noteName);
      };
    }
  });
}

// 1. ON PAGE LOAD: CHECK PENDING UPI PAYMENT & UPDATE ALREADY-PURCHASED BUTTONS
window.addEventListener("DOMContentLoaded", async () => {
  const savedEmail = localStorage.getItem("legalAddictEmail");
  const pendingNote = localStorage.getItem("pendingNoteName");

  if (!savedEmail) return;

  if (pendingNote) {
    try {
      const checkRes = await fetch(
        `${BACKEND_URL}/check-purchase?email=${encodeURIComponent(savedEmail)}&noteName=${encodeURIComponent(pendingNote)}`
      );
      const checkData = await checkRes.json();

      if (checkData.purchased) {
        localStorage.removeItem("pendingNoteName");
        markButtonAsPurchased(pendingNote, savedEmail);
        showVisitNotePopup(pendingNote, getNoteUrl(savedEmail, pendingNote));
      }
    } catch (e) {
      console.error("Auto-resume check failed:", e);
    }
  }

  const buttons = document.querySelectorAll("button, a");
  for (const btn of buttons) {
    const onClickAttr = btn.getAttribute("onclick") || "";
    const match = onClickAttr.match(/buyNote\(\s*['"]([^'"]+)['"]/);
    if (match && match[1]) {
      const noteName = match[1];
      try {
        const res = await fetch(
          `${BACKEND_URL}/check-purchase?email=${encodeURIComponent(savedEmail)}&noteName=${encodeURIComponent(noteName)}`
        );
        const data = await res.json();
        if (data.purchased) {
          markButtonAsPurchased(noteName, savedEmail);
        }
      } catch (err) {
        console.error("Status check error for:", noteName, err);
      }
    }
  }
});

// Optional helper to switch Gmail accounts
window.changeEmail = function () {
  localStorage.removeItem("legalAddictEmail");
  localStorage.removeItem("pendingNoteName");
  alert("Saved Gmail cleared. Refresh the page or click any note to enter a different Gmail.");
};

// 2. MAIN BUY / VISIT NOTE FUNCTION
window.buyNote = async function (noteName, price) {
  try {
    if (!noteName || !price) {
      alert("Invalid note");
      return;
    }

    let savedEmail = localStorage.getItem("legalAddictEmail");

    if (!savedEmail) {
      const enteredEmail = prompt("Enter your Gmail for access:");
      if (!enteredEmail) {
        return;
      }

      const cleanInput = enteredEmail.trim().toLowerCase();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      if (!emailRegex.test(cleanInput)) {
        alert("Please enter a valid Gmail");
        return;
      }

      savedEmail = cleanInput;
      localStorage.setItem("legalAddictEmail", savedEmail);
    }

    const cleanEmail = savedEmail;
    const noteDeliveryUrl = getNoteUrl(cleanEmail, noteName);

    if (window.paymentProcessing) {
      return;
    }
    window.paymentProcessing = true;

    const checkRes = await fetch(
      `${BACKEND_URL}/check-purchase?email=${encodeURIComponent(cleanEmail)}&noteName=${encodeURIComponent(noteName)}`
    );

    if (!checkRes.ok) {
      throw new Error("Purchase check failed");
    }

    const checkData = await checkRes.json();

    if (checkData.purchased) {
      window.paymentProcessing = false;
      localStorage.removeItem("pendingNoteName");
      markButtonAsPurchased(noteName, cleanEmail);
      showVisitNotePopup(noteName, noteDeliveryUrl);
      return;
    }

    const orderRes = await fetch(`${BACKEND_URL}/create-order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        amount: Math.round(Number(price) * 100),
        email: cleanEmail,
        noteName
      })
    });

    if (!orderRes.ok) {
      throw new Error("Order creation failed");
    }

    const orderData = await orderRes.json();

    if (!orderData.success || !orderData.order) {
      throw new Error("Invalid order data");
    }

    localStorage.setItem("pendingNoteName", noteName);

    const options = {
      key: orderData.key,
      amount: orderData.order.amount,
      currency: "INR",
      order_id: orderData.order.id,
      name: "Legal Addict",
      description: noteName,
      prefill: {
        email: cleanEmail
      },
      config: {
        display: {
          blocks: {
            upi_qr: {
              name: "Pay via UPI QR or UPI ID",
              instruments: [
                { method: "upi", flows: ["qr", "collect"] }
              ]
            }
          },
          sequence: ["block.upi_qr"],
          preferences: {
            show_default_blocks: true
          }
        }
      },
      handler: async function (response) {
        try {
          const verifyRes = await fetch(`${BACKEND_URL}/verify-payment`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
              email: cleanEmail,
              noteName
            })
          });

          const verifyData = await verifyRes.json();
          window.paymentProcessing = false;

          if (verifyData.success) {
            localStorage.removeItem("pendingNoteName");
            markButtonAsPurchased(noteName, cleanEmail);
            showVisitNotePopup(noteName, noteDeliveryUrl);
          } else {
            alert(verifyData.error || "Payment verification failed");
          }
        } catch (err) {
          console.error(err);
          window.paymentProcessing = false;
          markButtonAsPurchased(noteName, cleanEmail);
          showVisitNotePopup(noteName, noteDeliveryUrl);
        }
      },
      modal: {
        ondismiss: function () {
          window.paymentProcessing = false;
        }
      },
      theme: {
        color: "#3399cc"
      }
    };

    const rzp = new Razorpay(options);
    rzp.open();
  } catch (err) {
    console.error("Buy note error:", err);
    window.paymentProcessing = false;
    alert(err.message || "Something went wrong");
  }
};
