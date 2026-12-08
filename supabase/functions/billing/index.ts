// Edge Function: start or cancel a Razorpay subscription (see ../_shared/billing-handler.js).
import { readConfig } from '../_shared/env.js';
import { createSupa } from '../_shared/supa.js';
import { createRazorpay } from '../_shared/razorpay.js';
import { createBillingHandler } from '../_shared/billing-handler.js';

const config = readConfig((name: string) => Deno.env.get(name));

Deno.serve(
  createBillingHandler({
    supa: createSupa({ url: config.supabaseUrl, serviceKey: config.serviceKey }),
    razorpay: createRazorpay({ keyId: config.razorpay.keyId, keySecret: config.razorpay.keySecret }),
    totalCount: config.razorpay.totalCount,
  })
);
