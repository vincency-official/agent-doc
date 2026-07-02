import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.js';
import { buildRequest, checkDocs, getApiKey, parseLlmResponse, stripFences } from '../src/llm.js';

const DOCS = [{ path: 'README.md', content: '# Demo\n' }];
const DIFF = 'diff --git a/src/app.js b/src/app.js\n+export const answer = 42;\n';

function mockResponse(bodyObject) {
  return { ok: true, status: 200, json: async () => bodyObject };
}

function anthropicText(text) {
  return { content: [{ type: 'text', text }] };
}

function openaiText(text) {
  return { choices: [{ message: { content: text } }] };
}

test('stripFences leaves raw JSON untouched', () => {
  assert.equal(stripFences('{"changes_needed": false}'), '{"changes_needed": false}');
});

test('stripFences removes ```json fences', () => {
  assert.equal(stripFences('```json\n{"changes_needed": false}\n```'), '{"changes_needed": false}');
  assert.equal(stripFences('```\n{"a": 1}\n```  '), '{"a": 1}');
  assert.equal(stripFences('  ```json\n{"a": 1}\n```\n'), '{"a": 1}');
});

test('parseLlmResponse accepts both contract shapes', () => {
  assert.deepEqual(parseLlmResponse('{"changes_needed": false}'), { changes_needed: false });
  const full = parseLlmResponse(
    '{"changes_needed": true, "files": [{"path": "README.md", "new_content": "# New\\n"}], "summary": "update"}'
  );
  assert.equal(full.changes_needed, true);
  assert.equal(full.files[0].path, 'README.md');
});

test('parseLlmResponse parses fenced JSON defensively', () => {
  const parsed = parseLlmResponse('```json\n{"changes_needed": false}\n```');
  assert.equal(parsed.changes_needed, false);
});

test('parseLlmResponse throws on garbage, wrong shapes and missing files', () => {
  assert.throws(() => parseLlmResponse('here you go: maybe'), /not valid JSON/);
  assert.throws(() => parseLlmResponse('[1, 2]'), /contract/);
  assert.throws(() => parseLlmResponse('{"changes_needed": "yes"}'), /contract/);
  assert.throws(() => parseLlmResponse('{"changes_needed": true}'), /no files array/);
});

test('getApiKey resolves provider-specific env vars; DOCSYNC_API_KEY overrides', () => {
  const anthropic = { ...DEFAULT_CONFIG };
  const openai = { ...DEFAULT_CONFIG, provider: 'openai' };
  assert.equal(getApiKey(anthropic, {}), null);
  assert.equal(getApiKey(anthropic, { ANTHROPIC_API_KEY: 'a-key' }), 'a-key');
  assert.equal(getApiKey(anthropic, { OPENAI_API_KEY: 'o-key' }), null);
  assert.equal(getApiKey(openai, { OPENAI_API_KEY: 'o-key' }), 'o-key');
  assert.equal(getApiKey(openai, { ANTHROPIC_API_KEY: 'a-key' }), null);
  assert.equal(getApiKey(anthropic, { ANTHROPIC_API_KEY: 'a-key', DOCSYNC_API_KEY: 'd-key' }), 'd-key');
});

test('checkDocs calls the Anthropic Messages API with the right shape', async () => {
  let captured;
  const fetchImpl = async (url, options) => {
    captured = { url, options };
    return mockResponse(anthropicText('{"changes_needed": false}'));
  };
  const result = await checkDocs({ diff: DIFF, docs: DOCS, config: { ...DEFAULT_CONFIG }, apiKey: 'test-key', fetchImpl });
  assert.equal(result.changes_needed, false);
  assert.equal(captured.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(captured.options.method, 'POST');
  assert.equal(captured.options.headers['x-api-key'], 'test-key');
  assert.equal(captured.options.headers['anthropic-version'], '2023-06-01');
  const body = JSON.parse(captured.options.body);
  assert.equal(body.model, DEFAULT_CONFIG.model);
  assert.ok(body.max_tokens > 0);
  assert.match(body.messages[0].content, /answer = 42/);
  assert.match(body.messages[0].content, /FILE: README\.md/);
});

test('checkDocs talks to OpenAI-compatible chat/completions when provider is openai', async () => {
  let captured;
  const fetchImpl = async (url, options) => {
    captured = { url, options };
    return mockResponse(openaiText('```json\n{"changes_needed": false}\n```'));
  };
  const config = { ...DEFAULT_CONFIG, provider: 'openai', model: 'gpt-x' };
  const result = await checkDocs({ diff: DIFF, docs: DOCS, config, apiKey: 'sk-test', fetchImpl });
  assert.equal(result.changes_needed, false);
  assert.equal(captured.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(captured.options.headers.authorization, 'Bearer sk-test');
  const body = JSON.parse(captured.options.body);
  assert.equal(body.model, 'gpt-x');
  assert.equal(body.messages[0].role, 'system');
});

test('buildRequest honors a custom baseUrl and strips trailing slashes', () => {
  const config = { ...DEFAULT_CONFIG, provider: 'openai', baseUrl: 'http://localhost:8080/' };
  const { url } = buildRequest(config, 'k', 'prompt');
  assert.equal(url, 'http://localhost:8080/v1/chat/completions');
});

test('checkDocs throws on non-2xx responses', async () => {
  const fetchImpl = async () => ({ ok: false, status: 500, json: async () => ({}) });
  await assert.rejects(
    checkDocs({ diff: DIFF, docs: DOCS, config: { ...DEFAULT_CONFIG }, apiKey: 'k', fetchImpl }),
    /HTTP 500/
  );
});

test('checkDocs throws on responses without text content', async () => {
  const fetchImpl = async () => mockResponse({ content: [] });
  await assert.rejects(
    checkDocs({ diff: DIFF, docs: DOCS, config: { ...DEFAULT_CONFIG }, apiKey: 'k', fetchImpl }),
    /no text content/
  );
});

test('checkDocs aborts hanging requests after timeoutMs', async () => {
  const fetchImpl = (url, options) =>
    new Promise((resolvePromise, reject) => {
      options.signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  const config = { ...DEFAULT_CONFIG, timeoutMs: 50 };
  const started = Date.now();
  await assert.rejects(
    checkDocs({ diff: DIFF, docs: DOCS, config, apiKey: 'k', fetchImpl }),
    /timed out after 50ms/
  );
  assert.ok(Date.now() - started < 5000, 'abort must fire near the configured timeout');
});
