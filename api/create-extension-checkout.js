
const Stripe = require("stripe");
const { createClient } = require("@supabase/supabase-js");

module.exports = async function handler(req, res) {
  
  // Temporarily disable online extension payments.
  if (process.env.STRIPE_EXTENSIONS_ENABLED !== "true") {
    return res.status(503).json({
      error: "Online extension payments are temporarily unavailable."
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  try {
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    const supabaseUrl = process.env.SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!stripeKey || !supabaseUrl || !serviceKey) {
      return res.status(500).json({
        error: "Payment service is not configured"
      });
    }

    const { extensionRequestId } = req.body || {};

    if (
      typeof extensionRequestId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(extensionRequestId)
    ) {
      return res.status(400).json({
        error: "Valid extension request ID required"
      });
    }

    const supabase = createClient(
      supabaseUrl,
      serviceKey,
      { auth: { persistSession: false } }
    );

    const { data: extension, error } = await supabase
      .from("rental_extension_requests")
      .select(
        "id, rental_id, requested_days, daily_rate, extension_amount, status, paid_at"
      )
      .eq("id", extensionRequestId)
      .single();

    if (error || !extension) {
      return res.status(404).json({
        error: "Extension request not found"
      });
    }

    if (extension.status !== "approved") {
      return res.status(403).json({
        error: "Extension must be approved before payment"
      });
    }

    if (extension.paid_at) {
      return res.status(409).json({
        error: "This extension has already been paid"
      });
    }

    const days = Number(extension.requested_days);
    const rate = Number(extension.daily_rate);
    const approvedAmount = Number(extension.extension_amount);

    if (
      !Number.isSafeInteger(days) ||
      days < 1 ||
      !Number.isFinite(rate) ||
      rate <= 0 ||
      !Number.isFinite(approvedAmount) ||
      approvedAmount <= 0
    ) {
      return res.status(400).json({
        error: "Invalid extension pricing"
      });
    }

    const amountInCents = Math.round(rate * 100) * days;

    if (
      !Number.isSafeInteger(amountInCents) ||
      amountInCents < 50 ||
      amountInCents > 99999999 ||
      Math.round(approvedAmount * 100) !== amountInCents
    ) {
      return res.status(400).json({
        error: "Extension amount needs review"
      });
    }

    const stripe = new Stripe(stripeKey);

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: {
              name: `City Life Cars - ${days} Day Rental Extension`
            },
            unit_amount: amountInCents
          },
          quantity: 1
        }
      ],
      metadata: {
        payment_type: "rental_extension",
        extension_request_id: extension.id,
        rental_id: extension.rental_id
      },
      success_url:
        "https://www.cityliferentalcars.com/payment-success.html?session_id={CHECKOUT_SESSION_ID}",
      cancel_url:
        "https://www.cityliferentalcars.com/extension"
    });

    return res.status(200).json({
      url: session.url
    });

  } catch (error) {
    console.error("Extension checkout error:", error);

    return res.status(500).json({
      error: "Unable to create extension checkout"
    });
  }
};

