// Models sometimes wrap JSON in code fences or add a sentence around it.
// Pull out the first complete top-level JSON object or array.
export function parseJsonLoose(text) {
  if (text == null) throw new Error('Empty model response');
  if (typeof text === 'object') return text;
  const s = String(text).trim();
  try {
    return JSON.parse(s);
  } catch {
    // fall through to extraction
  }
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // fall through
    }
  }
  const start = s.search(/[{[]/);
  if (start === -1) throw new Error('No JSON found in model response');
  const open = s[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return JSON.parse(s.slice(start, i + 1));
    }
  }
  throw new Error('Incomplete JSON in model response');
}
