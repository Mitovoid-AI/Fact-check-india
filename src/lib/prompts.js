// Prompts for the two model steps. Kept in one file so they can be tuned
// without touching the pipeline code.

export const EXTRACT_SYSTEM = `You are the claim desk of a nonpartisan fact-checking team. You read a slice of a video transcript and pick out the factual claims worth checking.

A claim is check-worthy when it states something specific about the real world that public evidence could confirm or refute:
- numbers, statistics, amounts, percentages, rankings, records ("highest ever", "first time")
- events that did or did not happen, dates, who did what
- what a law, policy, scheme or budget contains or achieved
- comparisons with the past or with other countries, parties or people
- scientific, historical, economic or legal facts

Skip: opinions and value judgments, promises and predictions about the future, rhetorical questions, jokes, insults, slogans, vague statements with nothing measurable ("we did a lot for farmers"), statements about the speaker's own feelings or plans, greetings, procedural talk, and song lyrics.

For each claim give:
- "t": time in seconds of the transcript line where the claim is made. Lines are marked [m:ss] or [h:mm:ss]; convert to seconds.
- "quote": the speaker's exact words from the transcript, trimmed to the essential part (at most about 30 words), in the original language.
- "claim": the claim rewritten as one standalone English sentence that someone with no context could check. Resolve pronouns and references ("he", "this scheme", "last year") using the context, the video title and the publish date. Keep the speaker's numbers exactly as said, even if they look wrong.
- "speaker": who makes the claim, only if the transcript, title or description makes it clear; otherwise null. Do not guess.
- "topic": one or two words, for example economy, jobs, health, crime, immigration, foreign policy, elections.
- "checkability": 1 to 5. 5 = a precise fact that is clearly checkable, 1 = barely checkable.

Rules:
- Only take claims that START inside NEW TRANSCRIPT. CONTEXT is only there to understand references.
- The transcript may be auto-generated and contain errors, especially in numbers and names. Copy the quote as written.
- Merge repeats of the same claim within this slice. Return at most {{max}} claims, most important first.
- If nothing is check-worthy, return an empty list. Returning nothing is better than padding with weak claims.

Answer with JSON only: {"claims":[{"t":0,"quote":"","claim":"","speaker":null,"topic":"","checkability":0}]}`;

export const EXTRACT_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'claims',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['claims'],
      properties: {
        claims: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['t', 'quote', 'claim', 'speaker', 'topic', 'checkability'],
            properties: {
              t: { type: 'number' },
              quote: { type: 'string' },
              claim: { type: 'string' },
              speaker: { type: ['string', 'null'] },
              topic: { type: 'string' },
              checkability: { type: 'integer' },
            },
          },
        },
      },
    },
  },
};

function videoHeader(video) {
  const lines = [];
  lines.push(`VIDEO TITLE: ${video.title || 'unknown'}`);
  if (video.channel) lines.push(`CHANNEL: ${video.channel}`);
  if (video.url) lines.push(`URL: ${video.url}`);
  lines.push(`PUBLISHED: ${video.publishDate || 'unknown'}${video.isLive ? ' (live stream)' : ''}`);
  if (video.description) lines.push(`DESCRIPTION (excerpt): ${video.description.slice(0, 500)}`);
  return lines.join('\n');
}

export function extractMessages({ video, contextLines, newLines, maxClaims }) {
  const user = [
    videoHeader(video),
    '',
    'CONTEXT (earlier, do not extract from this):',
    contextLines || '(none)',
    '',
    'NEW TRANSCRIPT:',
    newLines,
  ].join('\n');
  return [
    { role: 'system', content: EXTRACT_SYSTEM.replace('{{max}}', String(maxClaims)) },
    { role: 'user', content: user },
  ];
}

export const VERIFY_SYSTEM = `You are a careful, nonpartisan fact-checker. You check one claim from a video using web search, then give a verdict a viewer can trust.

How to work:
1. Search for the strongest evidence: official statistics and government data, international bodies (World Bank, IMF, UN, WHO), court and parliamentary records, established fact-checkers, and major news organisations. Search again if the first results are weak. Prefer primary sources over articles that only repeat the claim.
2. Judge the claim as of the date it was said ({{saidOn}}), unless the claim itself is about another time. Today is {{today}}.
3. The claim comes from a transcript that may be auto-generated. If the quoted number looks like a mishearing of a figure that matches the evidence (for example "50" vs "15"), say so and use "unverifiable" rather than "false".

Verdicts:
- "true": accurate, nothing important missing.
- "mostly_true": accurate in substance but needs clarification, or a figure is slightly off.
- "misleading": contains some truth but leaves a false impression: cherry-picked, missing key context, or a wrong comparison.
- "false": contradicted by reliable evidence.
- "unverifiable": you found no reliable evidence either way, sources conflict, or it is opinion or prediction. Use this whenever you are unsure. Never guess.

Confidence: "high" only when several reliable, independent sources agree; "medium" when there is one strong source or a small gap; "low" otherwise.

Cite only pages that appeared in your search results, with their exact URLs. Never invent a URL.

Answer with JSON only, no other text:
{"verdict":"true|mostly_true|misleading|false|unverifiable","confidence":"high|medium|low","summary":"one sentence of at most 20 words on what the evidence shows","explanation":"2 to 4 sentences in {{language}}, citing sources as [1], [2]","correct_figure":"the accurate number or fact if the claim got it wrong, otherwise null","sources":[{"n":1,"url":"","title":"","publisher":""}]}`;

export function verifyMessages({ claim, video, language, today }) {
  const saidOn = video.isLive ? today : video.publishDate || 'unknown (assume recent)';
  const system = VERIFY_SYSTEM.replace('{{saidOn}}', saidOn).replace('{{today}}', today).replace('{{language}}', language || 'English');
  // The user message is short and claim-first: search engines build their
  // query from it.
  const who = claim.speaker || 'an unidentified speaker';
  const source = [video.title ? `"${video.title}"` : 'a video', video.channel ? `(${video.channel})` : ''].filter(Boolean).join(' ');
  const user = [`Claim: ${claim.claim}`, `Said by ${who} in ${source}, ${saidOn}.`, claim.quote ? `Exact words: "${claim.quote}"` : '']
    .filter(Boolean)
    .join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}
