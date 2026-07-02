const ANTHROPIC_DEFAULT_BASE = 'https://api.anthropic.com';
const OPENAI_DEFAULT_BASE = 'https://api.openai.com';
const MAX_OUTPUT_TOKENS = 16384;

const SYSTEM_PROMPT =
  'You are docsync, a pre-commit assistant that keeps project documentation in sync with code changes. ' +
  'You respond with raw JSON only — no markdown fences, no commentary, no prose.';

/**
 * API keys come from environment variables ONLY.
 * DOCSYNC_API_KEY overrides; otherwise the provider-matching variable is used.
 * Key values are never logged anywhere.
 */
export function getApiKey(config, env = process.env) {
  if (env.DOCSYNC_API_KEY) return env.DOCSYNC_API_KEY;
  const key = config.provider === 'openai' ? env.OPENAI_API_KEY : env.ANTHROPIC_API_KEY;
  return key || null;
}

/** Strip a surrounding ```/```json fence if the model added one despite instructions. */
export function stripFences(text) {
  let t = String(text).trim();
  if (t.startsWith('```')) {
    t = t.replace(/^```[^\n]*\n?/, '').replace(/\n?```\s*$/, '');
  }
  return t.trim();
}

/**
 * Parse and validate the response contract:
 *   {"changes_needed": false}
 *   {"changes_needed": true, "files": [{"path", "new_content"}], "summary": "..."}
 * Throws on anything else (callers fail open).
 */
export function parseLlmResponse(text) {
  let parsed;
  try {
    parsed = JSON.parse(stripFences(text));
  } catch {
    throw new Error('LLM response was not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.changes_needed !== 'boolean') {
    throw new Error('LLM response violated the expected contract');
  }
  if (parsed.changes_needed && !Array.isArray(parsed.files)) {
    throw new Error('LLM reported changes_needed but returned no files array');
  }
  return parsed;
}

export function buildPrompt(diff, docs) {
  const docsSection = docs
    .map((doc) => `--- FILE: ${doc.path} ---\n${doc.content}`)
    .join('\n\n');
  return [
    'A git commit is in progress. Decide whether the staged code changes below make any of the project documentation files factually outdated.',
    '',
    '# Documentation files (the only files you may modify)',
    '',
    docsSection,
    '',
    '# Staged code diff',
    '',
    diff,
    '',
    '# Instructions',
    '- Most commits do NOT require documentation changes. When in doubt, report no changes.',
    '- Only report changes when the diff makes a documented fact wrong or incomplete: commands, flags, options, API signatures, config keys, defaults, file paths, or described behavior.',
    '- Never rewrite style, wording, or formatting that is still factually correct.',
    '- For each file that needs updating, return its complete new content, not a fragment.',
    '- Only touch files from the documentation list above, using their exact paths.',
    '',
    '# Response format',
    'Respond with raw JSON only — no markdown fences, no commentary. Exactly one of:',
    '{"changes_needed": false}',
    '{"changes_needed": true, "files": [{"path": "<doc path>", "new_content": "<full new file content>"}], "summary": "<one line describing the update>"}'
  ].join('\n');
}

function resolveBaseUrl(config) {
  let base = String(config.baseUrl || '').replace(/\/+$/, '');
  // provider switched to openai while baseUrl was left on the anthropic
  // default -> point at OpenAI; custom baseUrls always win
  if (config.provider === 'openai' && (base === '' || base === ANTHROPIC_DEFAULT_BASE)) {
    base = OPENAI_DEFAULT_BASE;
  }
  if (base === '') base = ANTHROPIC_DEFAULT_BASE;
  return base;
}

/** Build the provider-specific request. Exported for tests. */
export function buildRequest(config, apiKey, prompt) {
  const base = resolveBaseUrl(config);
  if (config.provider === 'openai') {
    return {
      url: `${base}/v1/chat/completions`,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`
      },
      body: {
        model: config.model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: prompt }
        ]
      },
      extract: (json) => json?.choices?.[0]?.message?.content
    };
  }
  return {
    url: `${base}/v1/messages`,
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: {
      model: config.model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: prompt }]
    },
    extract: (json) =>
      Array.isArray(json?.content) ? json.content.find((block) => block?.type === 'text')?.text : undefined
  };
}

/**
 * Single LLM round-trip with a hard timeout via AbortController.
 * Throws on any failure — the `run` command catches and fails open.
 * `fetchImpl` is injectable so tests never touch the network.
 */
export async function checkDocs({ diff, docs, config, apiKey, fetchImpl = fetch }) {
  const prompt = buildPrompt(diff, docs);
  const { url, headers, body, extract } = buildRequest(config, apiKey, prompt);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  let json;
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`LLM API responded with HTTP ${response.status}`);
    json = await response.json();
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`LLM request timed out after ${config.timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const text = extract(json);
  if (typeof text !== 'string' || text === '') {
    throw new Error('LLM response contained no text content');
  }
  return parseLlmResponse(text);
}
