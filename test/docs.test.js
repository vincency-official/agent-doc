import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/config.js';
import { applyDocChanges, discoverDocs, MAX_TOTAL_DOC_BYTES } from '../src/docs.js';

const CONFIG = { ...DEFAULT_CONFIG, docGlobs: ['README.md', 'docs/**/*.md'], ignoreGlobs: [] };

function gitIn(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'docsync-docs-'));
  gitIn(dir, 'init', '-q');
  gitIn(dir, 'config', 'user.email', 'test@example.com');
  gitIn(dir, 'config', 'user.name', 'docsync tests');
  return dir;
}

test('discoverDocs finds files matching docGlobs and skips non-matches and skip-dirs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docsync-docs-'));
  try {
    mkdirSync(join(dir, 'docs', 'sub'), { recursive: true });
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'README.md'), '# Readme\n');
    writeFileSync(join(dir, 'docs', 'a.md'), 'A\n');
    writeFileSync(join(dir, 'docs', 'sub', 'b.md'), 'B\n');
    writeFileSync(join(dir, 'src', 'notes.md'), 'not a doc glob match\n');
    writeFileSync(join(dir, 'node_modules', 'pkg', 'README.md'), 'dependency readme\n');

    const { docs, skipped } = discoverDocs(dir, CONFIG);
    assert.deepEqual(docs.map((d) => d.path), ['README.md', 'docs/a.md', 'docs/sub/b.md']);
    assert.equal(docs[0].content, '# Readme\n');
    assert.deepEqual(skipped, []);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('discoverDocs caps the total doc payload and reports skipped files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docsync-docs-'));
  try {
    const big = 'x'.repeat(Math.floor(MAX_TOTAL_DOC_BYTES * 0.7));
    writeFileSync(join(dir, 'a.md'), big);
    writeFileSync(join(dir, 'b.md'), big);
    const { docs, skipped } = discoverDocs(dir, { ...CONFIG, docGlobs: ['*.md'] });
    assert.deepEqual(docs.map((d) => d.path), ['a.md']);
    assert.deepEqual(skipped, ['b.md']);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('applyDocChanges writes whitelisted files and stages exactly those paths', () => {
  const dir = makeTempRepo();
  try {
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'README.md'), 'old readme\n');
    writeFileSync(join(dir, 'docs', 'a.md'), 'old a\n');
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', 'initial');

    const { applied, rejected } = applyDocChanges(
      dir,
      [{ path: 'README.md', new_content: 'new readme\n' }],
      ['README.md', 'docs/a.md']
    );
    assert.deepEqual(applied, ['README.md']);
    assert.deepEqual(rejected, []);
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'new readme\n');
    const staged = gitIn(dir, 'diff', '--cached', '--name-only').trim().split('\n').filter(Boolean);
    assert.deepEqual(staged, ['README.md']);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('applyDocChanges rejects every path outside the whitelist', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(join(dir, 'README.md'), 'readme\n');
    writeFileSync(join(dir, 'secret.txt'), 'do not touch\n');
    const whitelist = ['README.md'];
    const attacks = [
      { path: '../evil.md', new_content: 'x' },
      { path: 'docs/../../evil.md', new_content: 'x' },
      { path: '/etc/evil.md', new_content: 'x' },
      { path: 'C:\\evil.md', new_content: 'x' },
      { path: 'secret.txt', new_content: 'x' },
      { path: 'docs/../README.md', new_content: 'x' },
      { path: 'README.md', new_content: 42 },
      { path: 7, new_content: 'x' },
      null
    ];
    const { applied, rejected } = applyDocChanges(dir, attacks, whitelist);
    assert.deepEqual(applied, []);
    assert.equal(rejected.length, attacks.length);
    assert.equal(readFileSync(join(dir, 'secret.txt'), 'utf8'), 'do not touch\n');
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'readme\n');
    assert.equal(existsSync(join(dir, '..', 'evil.md')), false);
    assert.equal(existsSync(join(dir, 'evil.md')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('applyDocChanges tolerates a non-array files value', () => {
  const dir = makeTempRepo();
  try {
    const { applied, rejected } = applyDocChanges(dir, 'not-an-array', ['README.md']);
    assert.deepEqual(applied, []);
    assert.deepEqual(rejected, []);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
