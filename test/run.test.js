import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cmdInstall, cmdRun, cmdStatus, cmdToggle } from '../bin/docsync.js';

const BIN = fileURLToPath(new URL('../bin/docsync.js', import.meta.url));
const KEY_VARS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DOCSYNC_API_KEY'];

function cleanEnv() {
  const env = { ...process.env };
  for (const name of KEY_VARS) delete env[name];
  return env;
}

function gitIn(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Temp repo with a committed README (doc) and a staged src change. */
function makeTempRepo({ stageChange = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'docsync-run-'));
  gitIn(dir, 'init', '-q');
  gitIn(dir, 'config', 'user.email', 'test@example.com');
  gitIn(dir, 'config', 'user.name', 'docsync tests');
  gitIn(dir, 'config', 'core.autocrlf', 'false');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'README.md'), '# Demo\n\nRun `app --old-flag` to start.\n');
  writeFileSync(join(dir, 'src', 'app.js'), 'export const flag = "--old-flag";\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-q', '-m', 'initial');
  if (stageChange) {
    writeFileSync(join(dir, 'src', 'app.js'), 'export const flag = "--new-flag";\n');
    gitIn(dir, 'add', 'src/app.js');
  }
  return dir;
}

function runBin(cwd, args, env = cleanEnv()) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' });
}

/** Run cmdRun in-process with a controlled key environment; restores env afterwards. */
async function runInProcess(cwd, fetchImpl, { apiKey = 'test-key' } = {}) {
  const saved = {};
  for (const name of KEY_VARS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  if (apiKey !== null) process.env.DOCSYNC_API_KEY = apiKey;
  try {
    return await cmdRun({ cwd, fetchImpl });
  } finally {
    for (const name of KEY_VARS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

function anthropicResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] })
  };
}

test('--help prints usage for all subcommands and exits 0', () => {
  const result = runBin(process.cwd(), ['--help']);
  assert.equal(result.status, 0);
  for (const command of ['install', 'run', 'toggle', 'status']) {
    assert.match(result.stdout, new RegExp(`\\b${command}\\b`));
  }
});

test('unknown commands print usage and exit non-zero', () => {
  const result = runBin(process.cwd(), ['frobnicate']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unknown command/);
});

test('install writes hook, config and gitignore entry; append + idempotency work', () => {
  const dir = makeTempRepo({ stageChange: false });
  try {
    const first = runBin(dir, ['install']);
    assert.equal(first.status, 0);

    const hookPath = join(dir, '.git', 'hooks', 'pre-commit');
    const hook = readFileSync(hookPath, 'utf8');
    assert.match(hook, /^#!\/bin\/sh\n/);
    assert.match(hook, /npx --no-install docsync-hook run \|\| exit 0/);
    assert.equal(existsSync(join(dir, '.docsync.json')), true);
    const gitignore = readFileSync(join(dir, '.gitignore'), 'utf8');
    assert.match(gitignore, /^\.docsync-disabled$/m);

    // second install must not duplicate the hook line
    const second = runBin(dir, ['install']);
    assert.equal(second.status, 0);
    const hookAfter = readFileSync(hookPath, 'utf8');
    assert.equal(hookAfter.split('docsync-hook run').length - 1, 1);

    // a pre-existing foreign hook is appended to, not overwritten
    writeFileSync(hookPath, '#!/bin/sh\necho existing-hook\n');
    const third = runBin(dir, ['install']);
    assert.equal(third.status, 0);
    const appended = readFileSync(hookPath, 'utf8');
    assert.match(appended, /echo existing-hook/);
    assert.match(appended, /npx --no-install docsync-hook run \|\| exit 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('install inside a git worktree writes the hook where git actually reads it', () => {
  const base = mkdtempSync(join(tmpdir(), 'docsync-wt-'));
  try {
    const repo = join(base, 'repo');
    const worktree = join(base, 'wt');
    mkdirSync(repo);
    gitIn(repo, 'init', '-q');
    gitIn(repo, 'config', 'user.email', 'test@example.com');
    gitIn(repo, 'config', 'user.name', 'docsync tests');
    writeFileSync(join(repo, 'README.md'), '# Demo\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'initial');
    gitIn(repo, 'worktree', 'add', '-q', worktree, '-b', 'feature');

    assert.equal(runBin(worktree, ['install']).status, 0);

    // git reads pre-commit hooks from the COMMON hooks dir, not the worktree gitdir
    const commonHook = join(repo, '.git', 'hooks', 'pre-commit');
    assert.equal(existsSync(commonHook), true, 'hook must land in the shared .git/hooks');
    assert.match(readFileSync(commonHook, 'utf8'), /docsync-hook run/);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('install outside a git repository fails with a clear message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docsync-nogit-'));
  try {
    const result = runBin(dir, ['install'], { ...cleanEnv(), GIT_CEILING_DIRECTORIES: dir });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not a git repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('run without any API key fails open: exit 0 and exactly one warning line', () => {
  const dir = makeTempRepo();
  try {
    const result = runBin(dir, ['run']);
    assert.equal(result.status, 0);
    const lines = result.stderr.trim().split('\n');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^docsync: doc check skipped \(no API key/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('run with .docsync-disabled exits 0 silently, before any other check', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(join(dir, '.docsync-disabled'), '');
    const result = runBin(dir, ['run']);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('with .docsync-disabled present the mocked LLM client is never invoked', async () => {
  const dir = makeTempRepo();
  try {
    let calls = 0;
    const fetchSpy = async () => {
      calls += 1;
      return anthropicResponse({ changes_needed: false });
    };

    writeFileSync(join(dir, '.docsync-disabled'), '');
    assert.equal(await runInProcess(dir, fetchSpy), 0);
    assert.equal(calls, 0, 'LLM client must not be invoked while disabled');

    // control: the same setup without the disable file does reach the LLM
    rmSync(join(dir, '.docsync-disabled'));
    assert.equal(await runInProcess(dir, fetchSpy), 0);
    assert.equal(calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('changes_needed=false leaves the working tree and index untouched', async () => {
  const dir = makeTempRepo();
  try {
    const before = readFileSync(join(dir, 'README.md'), 'utf8');
    assert.equal(await runInProcess(dir, async () => anthropicResponse({ changes_needed: false })), 0);
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), before);
    const staged = gitIn(dir, 'diff', '--cached', '--name-only').trim().split('\n').filter(Boolean);
    assert.deepEqual(staged, ['src/app.js']);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('changes_needed=true updates whitelisted docs, stages them and rejects foreign paths', async () => {
  const dir = makeTempRepo();
  try {
    const response = anthropicResponse({
      changes_needed: true,
      files: [
        { path: 'README.md', new_content: '# Demo\n\nRun `app --new-flag` to start.\n' },
        { path: 'src/app.js', new_content: 'compromised\n' },
        { path: '../evil.md', new_content: 'escaped\n' }
      ],
      summary: 'documented the renamed flag'
    });
    assert.equal(await runInProcess(dir, async () => response), 0);

    assert.match(readFileSync(join(dir, 'README.md'), 'utf8'), /--new-flag/);
    assert.equal(readFileSync(join(dir, 'src', 'app.js'), 'utf8'), 'export const flag = "--new-flag";\n');
    assert.equal(existsSync(join(dir, '..', 'evil.md')), false);

    const staged = gitIn(dir, 'diff', '--cached', '--name-only').trim().split('\n').filter(Boolean);
    assert.deepEqual(staged.sort(), ['README.md', 'src/app.js']);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('diffs above maxDiffKb are skipped without calling the LLM', async () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(join(dir, '.docsync.json'), JSON.stringify({ maxDiffKb: 1 }));
    writeFileSync(join(dir, 'src', 'big.js'), `// ${'x'.repeat(4096)}\n`);
    gitIn(dir, 'add', 'src/big.js');
    let calls = 0;
    const exitCode = await runInProcess(dir, async () => {
      calls += 1;
      return anthropicResponse({ changes_needed: false });
    });
    assert.equal(exitCode, 0);
    assert.equal(calls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('LLM/network errors fail open with exit code 0', async () => {
  const dir = makeTempRepo();
  try {
    assert.equal(await runInProcess(dir, async () => { throw new Error('socket hang up'); }), 0);
    assert.equal(await runInProcess(dir, async () => ({ ok: false, status: 429, json: async () => ({}) })), 0);
    assert.equal(
      await runInProcess(dir, async () => ({
        ok: true,
        status: 200,
        json: async () => ({ content: [{ type: 'text', text: 'sorry, plain prose' }] })
      })),
      0
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('sandbox: git commit succeeds without an API key and prints exactly one warning line', () => {
  const dir = makeTempRepo();
  try {
    assert.equal(runBin(dir, ['install']).status, 0);
    // simulate the locally installed package the README recommends:
    // call this checkout's bin directly instead of npx resolution
    const hookPath = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(hookPath, `#!/bin/sh\nnode "${BIN.replace(/\\/g, '/')}" run || exit 0\n`);

    const commit = spawnSync('git', ['commit', '-m', 'change the flag'], {
      cwd: dir,
      env: cleanEnv(),
      encoding: 'utf8'
    });
    assert.equal(commit.status, 0, `commit must succeed, stderr was: ${commit.stderr}`);
    const lines = commit.stderr.trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `expected exactly one warning line, got: ${JSON.stringify(lines)}`);
    assert.match(lines[0], /^docsync: doc check skipped \(no API key/);
    const log = gitIn(dir, 'log', '--oneline');
    assert.match(log, /change the flag/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('toggle flips the disable file and reports the resulting state', () => {
  const dir = makeTempRepo({ stageChange: false });
  try {
    const off = runBin(dir, ['toggle']);
    assert.equal(off.status, 0);
    assert.match(off.stdout, /docsync: disabled/);
    assert.equal(existsSync(join(dir, '.docsync-disabled')), true);

    const on = runBin(dir, ['toggle']);
    assert.equal(on.status, 0);
    assert.match(on.stdout, /docsync: enabled/);
    assert.equal(existsSync(join(dir, '.docsync-disabled')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('status reports state, hook installation and config summary', () => {
  const dir = makeTempRepo({ stageChange: false });
  try {
    let result = runBin(dir, ['status']);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /state: {5}enabled/);
    assert.match(result.stdout, /hook: {6}not installed/);

    runBin(dir, ['install']);
    writeFileSync(join(dir, '.docsync-disabled'), '');
    result = runBin(dir, ['status']);
    assert.match(result.stdout, /state: {5}disabled/);
    assert.match(result.stdout, /hook: {6}installed/);
    assert.match(result.stdout, /provider: {2}anthropic/);
    assert.match(result.stdout, /docGlobs: {2}README\.md, docs\/\*\*\/\*\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
