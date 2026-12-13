// POST /functions/v1/billing: start or cancel a Razorpay subscription.
//   { action: 'subscribe', plan: '<plans.id>', currency: 'INR' | 'USD' } -> { url } (Razorpay payment page)
//   { action: 'cancel' }                        -> { account, at_cycle_end }
// The plan only changes when Razorpay's webhook confirms the payment.
// Customers in India pay in rupees, everyone else in US dollars; each
// currency has its own Razorpay plan.
import { CORS_HEADERS, HttpError, json, errorResponse, readJson, bearer, str } from './http.js';
import { RazorpayError } from './razorpay.js';

export function createBillingHandler({ supa, razorpay, totalCount = 120, log = console.error }) {
  const paymentsFailure = (e) => {
    if (e instanceof RazorpayError) {
      log('Razorpay call failed:', e.status, e.message);
      throw new HttpError(502, 'payments', `The payment provider said: ${e.message}`);
    }
    throw e;
  };

  async function subscribe(user, planId, currency) {
    const st = await supa.rpc('bill_state', { p_user: user.id, p_plan: planId, p_currency: currency });
    if (!st?.plan?.active || !st.plan.razorpay_plan_id) throw new HttpError(400, 'bad_plan', "That plan can't be bought right now.");
    if (st.live) {
      throw new HttpError(
        409,
        'already_subscribed',
        st.live.status === 'halted'
          ? 'Your last payment failed, so your subscription is on hold. Cancel it in Settings, then subscribe again.'
          : 'You already have a subscription. Cancel it first to switch plans; your current plan stays until its paid month ends.'
      );
    }
    // Clicked Upgrade before and never paid: reuse that payment page.
    if (st.created?.plan_id === planId && st.created.short_url) return json(200, { url: st.created.short_url, subscription_id: st.created.id });
    if (st.created) {
      try {
        await razorpay.cancelSubscription(st.created.id, false);
        await supa.rpc('bill_mark_cancelled', { p_user: user.id, p_id: st.created.id, p_status: 'cancelled' });
      } catch (e) {
        log('Could not cancel an unpaid subscription:', st.created.id, e?.message || e);
      }
    }
    const sub = await razorpay
      .createSubscription({ planId: st.plan.razorpay_plan_id, totalCount, notes: { user_id: user.id, plan_id: planId, currency } })
      .catch(paymentsFailure);
    if (!sub?.id || !sub.short_url) throw new HttpError(502, 'payments', 'The payment provider did not return a payment page. Try again.');
    await supa.rpc('bill_save_subscription', { p_user: user.id, p_plan: planId, p_id: sub.id, p_status: sub.status || 'created', p_short_url: sub.short_url, p_currency: currency });
    return json(200, { url: sub.short_url, subscription_id: sub.id });
  }

  async function cancel(user) {
    const st = await supa.rpc('bill_state', { p_user: user.id, p_plan: null });
    const target = st?.live || st?.created;
    if (!target) throw new HttpError(404, 'no_subscription', 'There is no subscription to cancel.');
    // A paid month runs to its end; anything not yet paid ends now.
    const atCycleEnd = target.status === 'active' || target.status === 'pending';
    const res = await razorpay.cancelSubscription(target.id, atCycleEnd).catch(paymentsFailure);
    const account = await supa.rpc('bill_mark_cancelled', {
      p_user: user.id,
      p_id: target.id,
      p_status: res?.status || (atCycleEnd ? null : 'cancelled'),
    });
    return json(200, { account, at_cycle_end: atCycleEnd });
  }

  return async function handle(req) {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
    try {
      if (req.method !== 'POST') throw new HttpError(405, 'method', 'Use POST.');
      const user = await supa.getUser(bearer(req));
      if (!user) throw new HttpError(401, 'auth', 'Sign in first.');
      const body = await readJson(req, 10_000);
      if (body.action === 'subscribe') return await subscribe(user, str(body.plan, 40), body.currency === 'USD' ? 'USD' : 'INR');
      if (body.action === 'cancel') return await cancel(user);
      throw new HttpError(400, 'bad_request', 'Unknown action.');
    } catch (e) {
      return errorResponse(e, log);
    }
  };
}
