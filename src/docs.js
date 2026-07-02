import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import { matchesAnyGlob, normalizePath } from './config.js';
import { git } from './diff.js';

/** Hard cap on the total documentation payload sent to the LLM. */
export const MAX_TOTAL_DOC_BYTES = 256 * 1024;

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build']);

function walk(dir, relative, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    // never follow symlinks — a link pointing outside the repo must not
    // end up in the whitelist of writable doc paths
    if (entry.isSymbolicLink()) continue;
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

/**
 * Find all doc files matching config.docGlobs (minus ignoreGlobs),
 * sorted alphabetically, capped at MAX_TOTAL_DOC_BYTES in total.
 * Returns { docs: [{ path, content }], skipped: [paths over the cap] }.
 */
export function discoverDocs(cwd, config) {
  const all = [];
  walk(cwd, '', all);
  const matched = all
    .filter((path) => matchesAnyGlob(path, config.docGlobs))
    .filter((path) => !matchesAnyGlob(path, config.ignoreGlobs))
    .sort();
  const docs = [];
  const skipped = [];
  let total = 0;
  for (const path of matched) {
    let content;
    try {
      content = readFileSync(join(cwd, path), 'utf8');
    } catch {
      continue;
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (total + bytes > MAX_TOTAL_DOC_BYTES) {
      skipped.push(path);
      continue;
    }
    total += bytes;
    docs.push({ path, content });
  }
  return { docs, skipped };
}

/**
 * Apply LLM-proposed changes. Every path must exactly match one of the
 * doc paths loaded in this run (strict whitelist) — absolute paths,
 * drive letters, ".." traversal and unknown files are rejected.
 * Written files are staged with `git add -- <paths>` and nothing else.
 * Returns { applied, rejected }.
 */
export function applyDocChanges(cwd, files, allowedPaths) {
  const allowed = new Set(allowedPaths);
  const applied = [];
  const rejected = [];
  for (const file of Array.isArray(files) ? files : []) {
    const rawPath = file && typeof file.path === 'string' ? file.path : '';
    const target = normalizePath(rawPath);
    const valid =
      rawPath !== '' &&
      typeof file.new_content === 'string' &&
      !isAbsolute(rawPath) &&
      !/^[A-Za-z]:/.test(target) &&
      target === posix.normalize(target) &&
      !target.split('/').includes('..') &&
      allowed.has(target);
    if (!valid) {
      rejected.push(rawPath || '(invalid entry)');
      continue;
    }
    writeFileSync(join(cwd, target), file.new_content);
    applied.push(target);
  }
  if (applied.length > 0) git(['add', '--', ...applied], cwd);
  return { applied, rejected };
}
