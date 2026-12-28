const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const DEPOSIT_CENTS = 20000;

async function getRawBody(req) {
    const chunks = [];

    for await (const chunk of req) {
        chunks.push(
            typeof chunk === 'string'
                ? Buffer.from(chunk)
                : chunk
        );
    }

    return Buffer.concat(chunks);
}

module.exports = async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({
            error: 'Method not allowed'
        });
    }

    const environment = process.env.VERCEL_ENV;
    const isLive = environment === 'production';
    const stripeKey = process.env.STRIPE_SECRET_KEY || '';

    const validKey = isLive
    ? /^(sk|rk)_live_/.test(stripeKey)
    : /^(sk|rk)_test_/.test(stripeKey);

  if (
    (environment !== 'production' &&
      environment !== 'preview') ||
    !validKey ||
    stripeKey !== stripeKey.trim() ||
    !process.env.STRIPE_WEBHOOK_SECRET ||
    !process.env.SUPABASE_URL ||
    !process.env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    return res.status(503).json({
      error: 'Webhook configuration invalid'
    });
  }

    const stripe = new Stripe(stripeKey);

    const supabase = createClient(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    let event;

    try {
        const rawBody = await getRawBody(req);

        event = stripe.webhooks.constructEvent(
            rawBody,
            req.headers['stripe-signature'],
            process.env.STRIPE_WEBHOOK_SECRET
        );
    } catch (err) {
        console.error(
            'Webhook signature verification failed:',
            err.message
        );

        return res.status(400).json({
            error: 'Invalid webhook signature'
        });
    }

    try {
        if (
            event.type !== 'checkout.session.completed' &&
            event.type !== 'checkout.session.async_payment_succeeded'
        ) {
            return res.status(200).json({
                received: true
            });
        }

        const session = event.data.object;

        if (
            event.livemode !== isLive ||
            session.livemode !== isLive
        ) {
            throw new Error(
                'Stripe payment environment mismatch'
            );
        }

        const paymentType = session.metadata?.payment_type;

        if (paymentType === 'rental_extension') {
            console.error(
                'Extension payment requires reconciliation:',
                session.id
            );

            return res.status(503).json({
                error: 'Extension processing temporarily disabled'
            });
        }

        if (paymentType !== 'rental_deposit') {
            if (session.metadata?.booking_request_id) {
                throw new Error(
                    'Invalid deposit payment type'
                );
            }

            return res.status(200).json({
                received: true
            });
        }

        const verifiedSession =
            await stripe.checkout.sessions.retrieve(
                session.id,
                {
                    expand: ['payment_intent']
                }
            );

        const paymentIntent =
            verifiedSession.payment_intent;

        const bookingRequestId =
            verifiedSession.metadata?.booking_request_id;

        if (
            event.type === 'checkout.session.completed' &&
            verifiedSession.payment_status === 'unpaid'
        ) {
            return res.status(200).json({
                received: true,
                awaiting_payment: true
            });
        }

        if (
            !bookingRequestId ||
            verifiedSession.metadata?.payment_type !==
                'rental_deposit' ||
            verifiedSession.livemode !== isLive ||
            verifiedSession.mode !== 'payment' ||
            verifiedSession.status !== 'complete' ||
            verifiedSession.payment_status !== 'paid' ||
            verifiedSession.currency !== 'usd' ||
            verifiedSession.amount_total !== DEPOSIT_CENTS ||
            !paymentIntent ||
            typeof paymentIntent !== 'object' ||
            !paymentIntent.id ||
            paymentIntent.status !== 'succeeded' ||
            paymentIntent.amount_received !== DEPOSIT_CENTS ||
            paymentIntent.currency !== 'usd' ||
            paymentIntent.livemode !== isLive
        ) {
            throw new Error(
                'Rental deposit payment verification failed'
            );
        }

        const { data: result, error: depositError } =
            await supabase.rpc(
                'record_verified_deposit',
                {
                    p_booking_id: bookingRequestId,
                    p_session_id: verifiedSession.id,
                    p_payment_intent_id: paymentIntent.id,
                    p_paid_at: new Date(
                        event.created * 1000
                    ).toISOString()
                }
            );

        if (depositError) {
            console.error(
                'Deposit transaction failed:',
                depositError.message
            );

            throw new Error(
                'Unable to record verified deposit'
            );
        }

        if (
            result !== 'recorded' &&
            result !== 'already_processed'
        ) {
            throw new Error(
                'Unexpected deposit transaction result'
            );
        }

        console.log(
            'Verified deposit:',
            bookingRequestId,
            result
        );

        return res.status(200).json({
            received: true,
            already_processed:
                result === 'already_processed'
        });

    } catch (err) {
        console.error(
            'Webhook processing error:',
            err.message
        );

        return res.status(500).json({
            error: 'Webhook processing failed'
        });
    }
};

module.exports.config = {
    api: {
        bodyParser: false
    }
};
