
const { createClient } = require("@supabase/supabase-js");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  try {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!url || !key) {
      return res.status(503).json({
        error: "Rental extensions are not configured"
      });
    }

    const supabase = createClient(url, key, {
      auth: { persistSession: false }
    });

    // Require a verified customer session.
    const token = (req.headers.authorization || "")
      .replace(/^Bearer\s+/i, "");

    if (!token) {
      return res.status(401).json({
        error: "Customer verification required"
      });
    }

    const { data: authData, error: authError } =
      await supabase.auth.getUser(token);

    if (authError || !authData.user?.email) {
      return res.status(401).json({
        error: "Customer verification required"
      });
    }

    const { rentalId, days, notes } = req.body || {};

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (
      typeof rentalId !== "string" ||
      !uuidPattern.test(rentalId) ||
      !Number.isSafeInteger(days) ||
      days < 1 ||
      days > 30 ||
      (notes != null &&
        (typeof notes !== "string" || notes.length > 1000))
    ) {
      return res.status(400).json({
        error: "Invalid extension request"
      });
    }

    const { data: rental, error: rentalError } =
      await supabase
        .from("rentals")
        .select("id, customer_id, due_at, daily_rate, security_deposit, late_fee_per_day, late_fee_total, total_amount, balance_due, status")
        .eq("id", rentalId)
        .maybeSingle();

    if (rentalError) {
      console.error("Rental lookup failed", rentalError.code);
      return res.status(500).json({
        error: "Unable to process request"
      });
    }

    if (!rental) {
      return res.status(404).json({
        error: "Rental not found"
      });
    }

    // Check that the signed-in email belongs
    // to the customer attached to this rental.
    const { data: customer, error: customerError } =
      await supabase
        .from("customers")
        .select("email")
        .eq("id", rental.customer_id)
        .maybeSingle();

    if (
      customerError ||
      !customer?.email ||
      customer.email.toLowerCase() !==
        authData.user.email.toLowerCase()
    ) {
      return res.status(403).json({
        error: "Unable to verify rental ownership"
      });
    }

    const rate = Number(rental.daily_rate);
    const dueDate = new Date(rental.due_at);

    if (
      !Number.isFinite(rate) ||
      rate <= 0 ||
      !Number.isFinite(dueDate.getTime())
    ) {
      return res.status(400).json({
        error: "Rental pricing requires staff review"
      });
    }

    const newDueDate = new Date(
      dueDate.getTime() + days * 86400000
    );

    const extensionAmount =
      Math.round(rate * days * 100) / 100;

    
    
const requiresFinancialReview =
  Number(rental.balance_due || 0) > 0 ||
  Number(rental.late_fee_total || 0) > 0 ||
  dueDate.getTime() < Date.now();

if (requiresFinancialReview) {
  return res.status(409).json({
    error: "This rental requires staff review before an extension can be processed."
  });
}

    
    
const { data: existingRequests, error: duplicateError } =
  await supabase
    .from("rental_extension_requests")
    .select("id")
    .eq("rental_id", rental.id)
    .in("status", ["pending", "approved", "awaiting_payment", "paid"])
    .limit(1);

if (duplicateError) {
  console.error("Extension duplicate check failed:", duplicateError.code);
  return res.status(500).json({
    error: "Unable to verify existing extension requests."
  });
}

if (existingRequests && existingRequests.length > 0) {
  return res.status(409).json({
    error: "An extension request already exists for this rental."
  });
}
const { data: request, error: insertError } =
      await supabase
        .from("rental_extension_requests")
        .insert({
          rental_id: rental.id,
          requested_days: days,
          original_due_at: dueDate.toISOString(),
          requested_due_at: newDueDate.toISOString(),
          daily_rate: rate,
          extension_amount: extensionAmount,
          customer_email: authData.user.email,
          notes: notes || null,
          status: "pending"
        })
        .select("id")
        .single();

    if (insertError) {
      console.error("Extension insert failed", insertError.code);
      return res.status(500).json({
        error: "Unable to submit extension request"
      });
    }

    return res.status(201).json({
      success: true,
      requestId: request.id,
      status: "pending",
      message: "Extension submitted for staff review"
    });
  } catch (error) {
    console.error("Extension endpoint error", error);
    return res.status(500).json({
      error: "Unable to process extension request"
    });
  }
};
