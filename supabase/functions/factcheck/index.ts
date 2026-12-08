// Edge Function: the fact-checking proxy (see ../_shared/factcheck-handler.js).
// The logic lives in ../_shared as plain JavaScript, unit-tested in Node.
import { readConfig } from '../_shared/env.js';
import { createSupa } from '../_shared/supa.js';
import { createChecker } from '../_shared/checker.js';
import { createFactcheckHandler } from '../_shared/factcheck-handler.js';

const config = readConfig((name: string) => Deno.env.get(name));

Deno.serve(
  createFactcheckHandler({
    supa: createSupa({ url: config.supabaseUrl, serviceKey: config.serviceKey }),
    checker: createChecker({ config: config.openrouter }),
  })
);
