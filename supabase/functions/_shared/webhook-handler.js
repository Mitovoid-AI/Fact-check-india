// POST /functions/v1/razorpay-webhook: Razorpay calls this when a
// subscription changes, a payment is charged or a refund is processed.
// The signature is checked on the raw bytes before anything is parsed; the
// database function then applies the event once (Razorpay may send an event
// twice, and in any order).
import { HttpError, json, errorResponse } from './http.js';
import { verifyWebhookSignature } from './razorpay.js';

const MAX_BYTES = 1_000_000;

export function createWebhookHandler({ supa, secret, log = console.error }) {
  return async function handle(req) {
    try {
      if (req.method !== 'POST') throw new HttpError(405, 'method', 'Use POST.');
      const raw = new Uint8Array(await req.arrayBuffer());
      if (raw.length > MAX_BYTES) throw new HttpError(413, 'too_large', 'Payload too large.');
      if (!(await verifyWebhookSignature(raw, req.headers.get('x-razorpay-signature'), secret))) {
        throw new HttpError(400, 'signature', 'Invalid signature.');
      }
      let event;
      try {
        event = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        throw new HttpError(400, 'bad_request', 'Payload is not JSON.');
      }
      const p = event?.payload || {};
      const eventId =
        req.headers.get('x-razorpay-event-id') ||
        [event?.event, event?.created_at, p.subscription?.entity?.id, p.payment?.entity?.id, p.refund?.entity?.id].filter(Boolean).join(':');
      const result = await supa.rpc('rzp_apply_event', { p_event_id: eventId, p_event: event });
      if (result === 'unknown_subscription') log('Webhook for a subscription this app did not create:', event?.event, p.subscription?.entity?.id);
      return json(200, { ok: true, result });
    } catch (e) {
      return errorResponse(e, log);
    }
  };
}
