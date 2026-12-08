// Settings for the Edge Functions, read from the environment. Supabase
// provides SUPABASE_URL and the keys; the rest are set with
// `supabase secrets set NAME=value` (see README, "Set up the backend").

// The secret key: new projects get SUPABASE_SECRET_KEYS, a JSON object of
// named keys ({"default": "sb_secret_..."}); older ones SUPABASE_SERVICE_ROLE_KEY.
export function serviceKeyFrom(get) {
  const raw = get('SUPABASE_SECRET_KEYS');
  if (raw) {
    try {
      const keys = JSON.parse(raw);
      const key = keys?.default || Object.values(keys || {})[0];
      if (typeof key === 'string' && key) return key;
    } catch {
      // fall back to the legacy key
    }
  }
  return get('SUPABASE_SERVICE_ROLE_KEY') || '';
}

export function readConfig(get) {
  const maxSearches = Math.round(Number(get('MAX_SEARCHES')) || 3);
  return {
    supabaseUrl: get('SUPABASE_URL') || '',
    serviceKey: serviceKeyFrom(get),
    openrouter: {
      apiKey: get('OPENROUTER_API_KEY') || '',
      extractModel: get('EXTRACT_MODEL') || 'google/gemini-3.8-flash',
      verifyModel: get('VERIFY_MODEL') || 'google/gemini-3.8-flash',
      sttModel: get('STT_MODEL') || 'elevenlabs/scribe-v2',
      maxSearches: Math.min(5, Math.max(1, maxSearches)),
    },
    razorpay: {
      keyId: get('RAZORPAY_KEY_ID') || '',
      keySecret: get('RAZORPAY_KEY_SECRET') || '',
      webhookSecret: get('RAZORPAY_WEBHOOK_SECRET') || '',
      // Number of monthly charges a subscription runs for before it completes.
      totalCount: Math.round(Number(get('RAZORPAY_TOTAL_COUNT')) || 120),
    },
  };
}
