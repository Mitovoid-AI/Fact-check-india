// Edge Function: receives Razorpay webhooks (see ../_shared/webhook-handler.js).
import { readConfig } from '../_shared/env.js';
import { createSupa } from '../_shared/supa.js';
import { createWebhookHandler } from '../_shared/webhook-handler.js';

const config = readConfig((name: string) => Deno.env.get(name));

Deno.serve(
  createWebhookHandler({
    supa: createSupa({ url: config.supabaseUrl, serviceKey: config.serviceKey }),
    secret: config.razorpay.webhookSecret,
  })
);
