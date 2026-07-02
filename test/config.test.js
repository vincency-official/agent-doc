import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, globToRegExp, loadConfig, matchesAnyGlob, normalizePath } from '../src/config.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'docsync-config-'));
}

test('loadConfig returns defaults when no config file exists', () => {
  const dir = makeTempDir();
  try {
    const { config, warning } = loadConfig(dir);
    assert.deepEqual(config, { ...DEFAULT_CONFIG, docGlobs: [...DEFAULT_CONFIG.docGlobs], ignoreGlobs: [] });
    assert.equal(warning, null);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('loadConfig merges .docsync.json over defaults', () => {
  const dir = makeTempDir();
  try {
    writeFileSync(join(dir, '.docsync.json'), JSON.stringify({ model: 'my-model', maxDiffKb: 10, ignoreGlobs: ['*.gen.js'] }));
    const { config, warning } = loadConfig(dir);
    assert.equal(config.model, 'my-model');
    assert.equal(config.maxDiffKb, 10);
    assert.deepEqual(config.ignoreGlobs, ['*.gen.js']);
    assert.equal(config.provider, 'anthropic');
    assert.equal(warning, null);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('loadConfig falls back to defaults on broken JSON and reports a warning', () => {
  const dir = makeTempDir();
  try {
    writeFileSync(join(dir, '.docsync.json'), '{ not json');
    const { config, warning } = loadConfig(dir);
    assert.equal(config.model, DEFAULT_CONFIG.model);
    assert.match(warning, /could not read \.docsync\.json/);
    assert.doesNotMatch(warning, /\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('loadConfig sanitizes invalid field types', () => {
  const dir = makeTempDir();
  try {
    writeFileSync(
      join(dir, '.docsync.json'),
      JSON.stringify({ docGlobs: 'README.md', maxDiffKb: 'sixty', timeoutMs: -1 })
    );
    const { config } = loadConfig(dir);
    assert.deepEqual(config.docGlobs, [...DEFAULT_CONFIG.docGlobs]);
    assert.equal(config.maxDiffKb, DEFAULT_CONFIG.maxDiffKb);
    assert.equal(config.timeoutMs, DEFAULT_CONFIG.timeoutMs);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('glob: literal pattern matches only that path', () => {
  assert.equal(matchesAnyGlob('README.md', ['README.md']), true);
  assert.equal(matchesAnyGlob('docs/README.md', ['README.md']), false);
  assert.equal(matchesAnyGlob('READMExmd', ['README.md']), false, 'dot must not act as regex wildcard');
});

test('glob: * stays within one path segment', () => {
  assert.equal(matchesAnyGlob('src/app.js', ['src/*.js']), true);
  assert.equal(matchesAnyGlob('src/deep/app.js', ['src/*.js']), false);
  assert.equal(matchesAnyGlob('notes.md', ['*.md']), true);
  assert.equal(matchesAnyGlob('docs/notes.md', ['*.md']), false);
});

test('glob: ** spans any number of segments including none', () => {
  assert.equal(matchesAnyGlob('docs/a.md', ['docs/**/*.md']), true);
  assert.equal(matchesAnyGlob('docs/x/y/z.md', ['docs/**/*.md']), true);
  assert.equal(matchesAnyGlob('docs/a.txt', ['docs/**/*.md']), false);
  assert.equal(matchesAnyGlob('mydocs/a.md', ['docs/**/*.md']), false);
  assert.equal(matchesAnyGlob('README.md', ['docs/**/*.md']), false);
});

test('glob: trailing ** matches an entire subtree', () => {
  assert.equal(matchesAnyGlob('generated/x/y.bin', ['generated/**']), true);
  assert.equal(matchesAnyGlob('generated', ['generated/**']), false);
});

test('glob: backslash paths are normalized before matching', () => {
  assert.equal(matchesAnyGlob('docs\\sub\\file.md', ['docs/**/*.md']), true);
  assert.equal(normalizePath('.\\docs\\a.md'), 'docs/a.md');
});

test('globToRegExp anchors the pattern', () => {
  const re = globToRegExp('docs/*.md');
  assert.equal(re.test('docs/a.md'), true);
  assert.equal(re.test('xdocs/a.md'), false);
  assert.equal(re.test('docs/a.mdx'), false);
});
