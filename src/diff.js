import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { matchesAnyGlob, normalizePath } from './config.js';

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'deno.lock',
  'composer.lock',
  'Gemfile.lock',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'go.sum',
  'flake.lock'
]);

const GENERATED_DIRS = new Set(['node_modules', 'dist', 'build']);

// keep each git invocation safely below OS command-line limits
const PATH_CHUNK_SIZE = 25;

/** Run git and capture stdout; stderr stays out of the terminal (fail-open callers report it). */
export function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  });
}

/** Staged entries as { path, binary } via `git diff --cached --numstat`. */
export function getStagedEntries(cwd) {
  const out = git(['diff', '--cached', '--numstat', '--no-renames', '-z'], cwd);
  const entries = [];
  for (const record of out.split('\0')) {
    if (!record) continue;
    const first = record.indexOf('\t');
    const second = record.indexOf('\t', first + 1);
    if (first === -1 || second === -1) continue;
    entries.push({
      path: normalizePath(record.slice(second + 1)),
      binary: record.slice(0, first) === '-'
    });
  }
  return entries;
}

/**
 * Drop everything that should never be sent to the LLM:
 * binary files, lockfiles, generated directories, the doc files
 * themselves, and user-configured ignoreGlobs.
 */
export function filterEntries(entries, config) {
  return entries
    .filter((entry) => !entry.binary)
    .map((entry) => entry.path)
    .filter((path) => !LOCKFILE_NAMES.has(basename(path)))
    .filter((path) => !path.split('/').some((segment) => GENERATED_DIRS.has(segment)))
    .filter((path) => !matchesAnyGlob(path, config.docGlobs))
    .filter((path) => !matchesAnyGlob(path, config.ignoreGlobs));
}

/** Collect the filtered staged diff. Returns { files, diff }; diff is '' when nothing relevant is staged. */
export function collectStagedDiff(cwd, config) {
  const files = filterEntries(getStagedEntries(cwd), config);
  if (files.length === 0) return { files, diff: '' };
  let diff = '';
  for (let i = 0; i < files.length; i += PATH_CHUNK_SIZE) {
    diff += git(
      ['diff', '--cached', '--no-renames', '--', ...files.slice(i, i + PATH_CHUNK_SIZE)],
      cwd
    );
  }
  return { files, diff };
}
