// Where this copy of the extension finds its server. Fill these in after
// creating the Supabase project (README, "Set up the backend"). Both values
// are public by design: the key only identifies the project, and every
// request still needs the user's own sign-in.
export const CONFIG = Object.freeze({
  supabaseUrl: '', // https://<project-ref>.supabase.co
  supabaseKey: '', // publishable key (sb_publishable_...) or the legacy anon key
  // Optional: shown under the sign-in form when set.
  termsUrl: '',
  privacyUrl: '',
});
