const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');
async function getRawBody(req) {
  const chunks = [];

  for await (const chunk of req) {
    chunks.push(
      typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    );
  }

  return Buffer.concat(chunks);
}
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );

  const sig = req.headers['stripe-signature'];

  let event;

  try {
  const rawBody = await getRawBody(req);

event = stripe.webhooks.constructEvent(
  rawBody,
  sig,
  process.env.STRIPE_WEBHOOK_SECRET
);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;

const paymentType = session.metadata?.payment_type;

const extensionRequestId = session.metadata?.extension_request_id;

if (paymentType === "rental_extension") {

if (!extensionRequestId) {
  throw new Error("Missing rental extension request ID");
}

const { data: extension, error: extensionError } = await supabase
  .from("rental_extension_requests")
  .select("id, rental_id, status, paid_at, extension_amount")
  .eq("id", extensionRequestId)
  .single();

if (extensionError || !extension) {
  throw new Error("Rental extension request not found");
}

if (extension.status !== "approved") {
  throw new Error("Rental extension is not approved");
}

if (extension.paid_at) {
  throw new Error("Rental extension already paid");
}

if (
  session.payment_status !== "paid" ||
  session.currency?.toLowerCase() !== "usd" ||
  session.amount_total !==
    Math.round(Number(extension.extension_amount) * 100)
) {
  throw new Error("Rental extension payment verification failed");
}

const { data: updatedExtension, error: updateError } = await supabase
  .from("rental_extension_requests")
  .update({
    paid_at: new Date().toISOString(),
    stripe_session_id: session.id
  })
  .eq("id", extensionRequestId)
  .eq("status", "approved")
  .is("paid_at", null)
  .select("id")
  .single();

if (updateError || !updatedExtension) {
  throw new Error("Unable to record rental extension payment");
}

return res.status(200).json({ received: true });
}

if (paymentType !== 'rental_deposit') {
    if (!paymentType && session.metadata?.booking_request_id) {
        throw new Error('Deposit payment type missing');
    }

    return res.status(200).json({ received: true });
}

const environment = process.env.VERCEL_ENV;
const isLive = environment === 'production';

if (
    (environment !== 'production' && environment !== 'preview') ||
    event.livemode !== isLive ||
    session.livemode !== isLive
) {
    throw new Error('Stripe payment environment mismatch');
}

const verifiedSession = await stripe.checkout.sessions.retrieve(
    session.id,
    {
        expand: ['payment_intent']
    }
);

const paymentIntent = verifiedSession.payment_intent;

const bookingRequestId =
    verifiedSession.metadata?.booking_request_id;

if (
    !bookingRequestId ||
    verifiedSession.metadata?.payment_type !== 'rental_deposit' ||
    verifiedSession.livemode !== isLive ||
    verifiedSession.mode !== 'payment' ||
    verifiedSession.status !== 'complete' ||
    verifiedSession.payment_status !== 'paid' ||
    verifiedSession.currency !== 'usd' ||
    verifiedSession.amount_total !== 20000 ||
    !paymentIntent ||
    typeof paymentIntent !== 'object' ||
    paymentIntent.status !== 'succeeded' ||
    paymentIntent.amount_received !== 20000 ||
    paymentIntent.currency !== 'usd' ||
    paymentIntent.livemode !== isLive
) {
    throw new Error('Rental deposit payment verification failed');
}

const { data: booking, error: bookingError } =
    await supabase
        .from('booking_requests')
        .select('id, status, deposit_paid, stripe_session_id, stripe_payment_intent_id')
        .eq('id', bookingRequestId)
        .maybeSingle();

if (bookingError || !booking) {
    throw new Error('Booking request not found');
}

if (booking.stripe_session_id !== verifiedSession.id) {
    throw new Error('Stripe session does not match booking');
}

if (booking.deposit_paid === true) {
    if (booking.stripe_payment_intent_id === paymentIntent.id) {
        return res.status(200).json({
            received: true,
            already_processed: true
        });
    }

    throw new Error('Booking already has a different payment');
}

if (booking.status !== 'approved') {
    throw new Error('Booking is not approved');
}

let updateBooking = supabase
    .from('booking_requests')
    .update({
        deposit_paid: true,
        deposit_paid_at: new Date(event.created * 1000).toISOString(),
        deposit_amount_paid: 200,
        stripe_session_id: verifiedSession.id,
        stripe_payment_intent_id: paymentIntent.id
    })
    .eq('id', bookingRequestId)
    .eq('status', 'approved')
    .eq('stripe_session_id', verifiedSession.id);

updateBooking = booking.deposit_paid === null
    ? updateBooking.is('deposit_paid', null)
    : updateBooking.eq('deposit_paid', false);

const { data: updatedBooking, error: updateError } =
    await updateBooking.select('id').maybeSingle();

if (updateError || !updatedBooking) {
    throw new Error('Unable to record verified rental deposit');
}

console.log(
    `Verified $200 deposit recorded for booking ${bookingRequestId}`
);

    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error('Webhook processing error:', err);
    return res.status(500).json({
      error: 'Webhook processing failed'
    });
  };
  module.exports.config = {
  api: {
    bodyParser: false
  }
};
};
