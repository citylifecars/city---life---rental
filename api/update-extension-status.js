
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
      return res.status(500).json({
        error: "Service not configured"
      });
    }

    const supabase = createClient(url, key, {
      auth: { persistSession: false }
    });

    const token = (req.headers.authorization || "")
      .replace(/^Bearer\s+/i, "").trim();

    if (!token) {
      return res.status(401).json({
        error: "Employee sign-in required"
      });
    }

    const { data: authData, error: authError } =
      await supabase.auth.getUser(token);

    if (authError || !authData.user) {
      return res.status(401).json({
        error: "Invalid employee session"
      });
    }

    const { data: employee, error: employeeError } =
      await supabase
        .from("employee_profiles")
        .select("role, active")
        .eq("id", authData.user.id)
        .maybeSingle();

    if (
      employeeError ||
      !employee ||
      employee.active !== true ||
      !["owner", "manager"].includes(employee.role)
    ) {
      return res.status(403).json({
        error: "Not authorized to approve extensions"
      });
    }

    const { requestId, decision } = req.body || {};

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (
      typeof requestId !== "string" ||
      !uuidPattern.test(requestId) ||
      !["approved", "declined"].includes(decision)
    ) {
      return res.status(400).json({
        error: "Invalid approval request"
      });
    }

if (decision === "approved") {
  const { data: request, error: requestError } =
    await supabase
      .from("rental_extension_requests")
      .select("rental_id")
      .eq("id", requestId)
      .eq("status", "pending")
      .maybeSingle();

  if (requestError || !request) {
    return res.status(409).json({
      error: "Extension request not found or no longer pending"
    });
  }

  const { data: rental, error: rentalError } =
    await supabase
      .from("rentals")
      .select("balance_due, late_fee_total, due_at")
      .eq("id", request.rental_id)
      .maybeSingle();

  if (rentalError || !rental) {
    return res.status(409).json({
      error: "Rental requires staff review"
    });
  }

  const balance = Number(rental.balance_due);
  const lateFees = Number(rental.late_fee_total);
  const dueTime = Date.parse(rental.due_at);

  if (
    rental.balance_due == null ||
    rental.late_fee_total == null ||
    !Number.isFinite(balance) ||
    !Number.isFinite(lateFees) ||
    !Number.isFinite(dueTime) ||
    balance < 0 ||
    lateFees < 0 ||
    balance > 0 ||
    lateFees > 0 ||
    dueTime < Date.now()
  ) {
    return res.status(409).json({
      error: "Outstanding balance, late fees, or overdue rental. Financial review required before approval."
    });
  }
}

    const changes = { status: decision };

    if (decision === "approved") {
      changes.approved_at = new Date().toISOString();
    }

    const { data: updated, error: updateError } =
      await supabase
        .from("rental_extension_requests")
        .update(changes)
        .eq("id", requestId)
        .eq("status", "pending")
        .select("id, status")
        .maybeSingle();

    if (updateError) {
      console.error("Approval failed:", updateError.code);
      return res.status(500).json({
        error: "Unable to update extension request"
      });
    }

    if (!updated) {
      return res.status(409).json({
        error: "Request not found or no longer pending"
      });
    }

    return res.status(200).json({
      success: true,
      requestId: updated.id,
      status: updated.status
    });

  } catch (error) {
    console.error("Approval error:", error);
    return res.status(500).json({
      error: "Unable to process approval"
    });
  }
};
