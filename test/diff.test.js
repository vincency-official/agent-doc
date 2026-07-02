import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/config.js';
import { collectStagedDiff, filterEntries } from '../src/diff.js';

const CONFIG = { ...DEFAULT_CONFIG, docGlobs: ['README.md', 'docs/**/*.md'], ignoreGlobs: [] };

function gitIn(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'docsync-diff-'));
  gitIn(dir, 'init', '-q');
  gitIn(dir, 'config', 'user.email', 'test@example.com');
  gitIn(dir, 'config', 'user.name', 'docsync tests');
  return dir;
}

test('filterEntries drops binary files, lockfiles, generated dirs, docs and ignoreGlobs', () => {
  const entries = [
    { path: 'src/app.js', binary: false },
    { path: 'image.png', binary: true },
    { path: 'package-lock.json', binary: false },
    { path: 'yarn.lock', binary: false },
    { path: 'node_modules/lib/index.js', binary: false },
    { path: 'dist/bundle.js', binary: false },
    { path: 'packages/core/build/out.js', binary: false },
    { path: 'README.md', binary: false },
    { path: 'docs/guide/setup.md', binary: false },
    { path: 'src/generated.tmp.js', binary: false }
  ];
  const config = { ...CONFIG, ignoreGlobs: ['**/*.tmp.js'] };
  assert.deepEqual(filterEntries(entries, config), ['src/app.js']);
});

test('filterEntries keeps look-alike paths that only resemble generated dirs', () => {
  const entries = [
    { path: 'builder/tool.js', binary: false },
    { path: 'src/distance.js', binary: false }
  ];
  assert.deepEqual(filterEntries(entries, CONFIG), ['builder/tool.js', 'src/distance.js']);
});

test('collectStagedDiff returns only the filtered staged diff (integration)', () => {
  const dir = makeTempRepo();
  try {
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'dist'));
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'src', 'app.js'), 'export const answer = 42;\n');
    writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion": 3}\n');
    writeFileSync(join(dir, 'dist', 'bundle.js'), 'generated\n');
    writeFileSync(join(dir, 'README.md'), '# Demo\n');
    writeFileSync(join(dir, 'docs', 'guide.md'), '# Guide\n');
    // PNG magic bytes followed by NUL bytes -> git treats it as binary
    writeFileSync(join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x01]));
    gitIn(dir, 'add', '-A');

    const { files, diff } = collectStagedDiff(dir, CONFIG);
    assert.deepEqual(files, ['src/app.js']);
    assert.match(diff, /src\/app\.js/);
    assert.match(diff, /answer = 42/);
    assert.doesNotMatch(diff, /package-lock/);
    assert.doesNotMatch(diff, /logo\.png/);
    assert.doesNotMatch(diff, /README/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('collectStagedDiff returns an empty diff when nothing relevant is staged', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(join(dir, 'README.md'), '# Only docs staged\n');
    gitIn(dir, 'add', '-A');
    const { files, diff } = collectStagedDiff(dir, CONFIG);
    assert.deepEqual(files, []);
    assert.equal(diff, '');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
