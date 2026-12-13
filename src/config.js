// Where this copy of the extension finds its server. Fill these in after
// creating the Supabase project (README, "Set up the backend"). Both values
// are public by design: the key only identifies the project, and every
// request still needs the user's own sign-in.
export const CONFIG = Object.freeze({
  supabaseUrl: 'https://fxdivemdnqmdmxnvnarn.supabase.co',
  supabaseKey: 'sb_publishable_69c8cnQKfIHGWlMfxP5aQQ_4ILGKwx4', // publishable key: public by design
  // Optional: shown under the sign-in form when set.
  termsUrl: 'https://mitovoid-ai.github.io/Fact-check-india/terms.html',
  privacyUrl: 'https://mitovoid-ai.github.io/Fact-check-india/privacy.html',
});
