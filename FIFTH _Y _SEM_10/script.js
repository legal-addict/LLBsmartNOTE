console.log("SCRIPT START");

const BACKEND_URL = "https://backend-kxr2.onrender.com";

// 1. AUTO-RESUME DELIVERY IF PAGE RELOADED AFTER UPI PAYMENT
window.addEventListener("DOMContentLoaded", async () => {
  const pendingNote = localStorage.getItem("pendingNoteName");
  const savedEmail = localStorage.getItem("legalAddictEmail");

  if (pendingNote && savedEmail) {
    try {
      const checkRes = await fetch(
        `${BACKEND_URL}/check-purchase?email=${encodeURIComponent(savedEmail)}&noteName=${encodeURIComponent(pendingNote)}`
      );
      const checkData = await checkRes.json();

      if (checkData.purchased) {
        localStorage.removeItem("pendingNoteName");
        window.location.href =
          `${BACKEND_URL}/notes?email=${encodeURIComponent(savedEmail)}&noteName=${encodeURIComponent(pendingNote)}`;
      }
    } catch (e) {
      console.error("Auto-resume check failed:", e);
    }
  }
});

// Optional helper if you ever want a "Change Gmail" button on your site
window.changeEmail = function () {
  localStorage.removeItem("legalAddictEmail");
  alert("Saved Gmail cleared. You will be asked for your Gmail on your next click.");
};

window.buyNote = async function (noteName, price) {
  try {
    if (!noteName || !price) {
      alert("Invalid note");
      return;
    }

    // 2. USE SAVED GMAIL OR ASK ONLY ONCE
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
    const noteDeliveryUrl =
      `${BACKEND_URL}/notes?email=${encodeURIComponent(cleanEmail)}&noteName=${encodeURIComponent(noteName)}`;

    // PREVENT DOUBLE CLICK
    if (window.paymentProcessing) {
      return;
    }
    window.paymentProcessing = true;

    // 3. CHECK IF ALREADY PURCHASED (ALSO SYNCS PAID RAZORPAY ORDERS)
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
      window.location.href = noteDeliveryUrl;
      return;
    }

    // 4. CREATE ORDER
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

    // Remember which note is being purchased in case UPI app switches away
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
            window.location.href = noteDeliveryUrl;
          } else {
            alert(verifyData.error || "Payment verification failed");
          }
        } catch (err) {
          console.error(err);
          window.paymentProcessing = false;
          // Even if verify network call hiccups, /notes will auto-sync from Razorpay
          window.location.href = noteDeliveryUrl;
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
