
const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const DEPOSIT_CENTS = 20000;
const ALLOWED_ROLES = ['owner', 'manager', 'rental_agent'];

module.exports = async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({
            error: 'Method not allowed'
        });
    }

    try {
        if (process.env.STRIPE_DEPOSITS_ENABLED !== 'true') {
            return res.status(503).json({
                error: 'Deposit payments are temporarily disabled'
            });
        }

        const environment = process.env.VERCEL_ENV;
        const stripeKey = process.env.STRIPE_SECRET_KEY || '';
        const isLive = environment === 'production';
console.log('Stripe configuration diagnostic', {
  environmentPresent: Boolean(environment),
  isProduction: environment === 'production',
  isPreview: environment === 'preview',
  keyPresent: Boolean(stripeKey),
  hasLivePrefix: stripeKey.startsWith('sk_live_'),
  hasTestPrefix: stripeKey.startsWith('sk_test_'),
  hasExtraWhitespace: stripeKey !== stripeKey.trim()
});
        if (
            (environment !== 'production' && environment !== 'preview') ||
            !stripeKey.startsWith(isLive ? 'sk_live_' : 'sk_test_')
        ) {
            return res.status(503).json({
                error: 'Stripe environment configuration is invalid'
            });
        }

        const authHeader = req.headers.authorization || '';

        if (!authHeader.startsWith('Bearer ')) {
            return res.status(401).json({
                error: 'Employee login required'
            });
        }

        const token = authHeader.slice(7).trim();

        const supabaseUrl =
            process.env.SUPABASE_URL ||
            process.env.NEXT_PUBLIC_SUPABASE_URL;

        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

        if (!supabaseUrl || !serviceKey) {
            return res.status(500).json({
                error: 'Server configuration missing'
            });
        }

        const admin = createClient(supabaseUrl, serviceKey);

        const { data: userData, error: userError } =
            await admin.auth.getUser(token);

        if (userError || !userData?.user) {
            return res.status(401).json({
                error: 'Invalid employee login session'
            });
        }

        const { data: employee, error: employeeError } =
            await admin
                .from('employee_profiles')
                .select('id, role, active')
                .eq('id', userData.user.id)
                .maybeSingle();

        if (employeeError) {
            throw employeeError;
        }

        if (
            !employee ||
            employee.active !== true ||
            !ALLOWED_ROLES.includes(String(employee.role).toLowerCase())
        ) {
            return res.status(403).json({
                error: 'You are not authorized to process payments'
            });
        }

        const { bookingRequestId } = req.body || {};

        if (!bookingRequestId) {
            return res.status(400).json({
                error: 'Booking request ID is required'
            });
        }

        const { data: booking, error: bookingError } =
            await admin
                .from('booking_requests')
                .select('id, status, deposit_paid, stripe_session_id, first_name, last_name, email')
                .eq('id', bookingRequestId)
                .maybeSingle();

        if (bookingError) {
            throw bookingError;
        }

        if (!booking) {
            return res.status(404).json({
                error: 'Booking request not found'
            });
        }

        if (booking.status !== 'approved') {
            return res.status(409).json({
                error: 'Booking must be approved before payment'
            });
        }

        if (booking.deposit_paid === true) {
            return res.status(409).json({
                error: 'Deposit has already been paid'
            });
        }

        const stripe = new Stripe(stripeKey);

        const validSession = session =>
            session.mode === 'payment' &&
            session.livemode === isLive &&
            session.amount_total === DEPOSIT_CENTS &&
            session.currency === 'usd' &&
            session.metadata?.booking_request_id === String(booking.id) &&
            session.metadata?.payment_type === 'rental_deposit' &&
            session.payment_method_types?.length === 1 &&
            session.payment_method_types[0] === 'card' &&
            session.status === 'open' &&
            session.payment_status === 'unpaid' &&
            Boolean(session.url);

        if (booking.stripe_session_id) {
            const existing = await stripe.checkout.sessions.retrieve(
                booking.stripe_session_id
            );

            if (validSession(existing)) {
                return res.status(200).json({
                    url: existing.url
                });
            }

            return res.status(409).json({
                error: 'Existing payment session requires owner review'
            });
        }

        const previewHost =
            process.env.VERCEL_BRANCH_URL ||
            process.env.VERCEL_URL;

        if (!isLive && !previewHost) {
            return res.status(503).json({
                error: 'Preview URL configuration missing'
            });
        }

        const baseUrl = isLive
            ? 'https://www.cityliferentalcars.com'
            : `https://${previewHost}`;

        const customerName =
            `${booking.first_name || ''} ${booking.last_name || ''}`.trim();

        const session = await stripe.checkout.sessions.create({
            mode: 'payment',
            payment_method_types: ['card'],
            adaptive_pricing: {
                enabled: false
            },
            customer_email: booking.email || undefined,

            line_items: [{
                price_data: {
                    currency: 'usd',
                    product_data: {
                        name: 'City Life Cars Rental Deposit'
                    },
                    unit_amount: DEPOSIT_CENTS
                },
                quantity: 1
            }],

            metadata: {
                booking_request_id: String(booking.id),
                payment_type: 'rental_deposit',
                customer_name: customerName
            },

            success_url:
                `${baseUrl}/payment-success.html?session_id={CHECKOUT_SESSION_ID}`,

            cancel_url:
                `${baseUrl}/payment-cancelled.html`

        }, {
            idempotencyKey: `rental-deposit-${booking.id}`
        });

        if (!validSession(session)) {
            return res.status(409).json({
                error: 'Checkout session requires owner review'
            });
        }

        let update = admin
            .from('booking_requests')
            .update({
                stripe_session_id: session.id
            })
            .eq('id', booking.id)
            .eq('status', 'approved')
            .is('stripe_session_id', null);

        update = booking.deposit_paid === null
            ? update.is('deposit_paid', null)
            : update.eq('deposit_paid', false);

        const { data: saved, error: saveError } =
            await update.select('id').maybeSingle();

        if (saveError) {
            throw saveError;
        }

        if (!saved) {
            return res.status(409).json({
                error: 'Booking changed. Refresh before trying again.'
            });
        }

        return res.status(200).json({
            url: session.url
        });

    } catch (error) {
        console.error('Stripe checkout error:', error.message);

        return res.status(500).json({
            error: 'Unable to create secure checkout session'
        });
    }
};
