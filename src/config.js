import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CONFIG_FILE = '.docsync.json';
export const DISABLE_FILE = '.docsync-disabled';

export const DEFAULT_CONFIG = Object.freeze({
  provider: 'anthropic',
  model: 'claude-haiku-4-5',
  baseUrl: 'https://api.anthropic.com',
  docGlobs: Object.freeze(['README.md', 'docs/**/*.md']),
  ignoreGlobs: Object.freeze([]),
  maxDiffKb: 60,
  timeoutMs: 30000
});

/**
 * Load .docsync.json from cwd and merge it over the defaults.
 * Never throws: a missing or broken config file falls back to defaults
 * and reports a one-line warning instead (fail-open).
 */
export function loadConfig(cwd = process.cwd()) {
  let fileConfig = {};
  let warning = null;
  try {
    const raw = readFileSync(join(cwd, CONFIG_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fileConfig = parsed;
    } else {
      warning = `${CONFIG_FILE} must contain a JSON object; using defaults`;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      warning = `could not read ${CONFIG_FILE} (${String(err.message).split('\n')[0]}); using defaults`;
    }
  }
  const config = { ...DEFAULT_CONFIG, ...fileConfig };
  if (!Array.isArray(config.docGlobs)) config.docGlobs = [...DEFAULT_CONFIG.docGlobs];
  if (!Array.isArray(config.ignoreGlobs)) config.ignoreGlobs = [...DEFAULT_CONFIG.ignoreGlobs];
  if (typeof config.provider !== 'string') config.provider = DEFAULT_CONFIG.provider;
  if (typeof config.model !== 'string') config.model = DEFAULT_CONFIG.model;
  if (typeof config.baseUrl !== 'string') config.baseUrl = DEFAULT_CONFIG.baseUrl;
  if (typeof config.maxDiffKb !== 'number' || !(config.maxDiffKb > 0)) config.maxDiffKb = DEFAULT_CONFIG.maxDiffKb;
  if (typeof config.timeoutMs !== 'number' || !(config.timeoutMs > 0)) config.timeoutMs = DEFAULT_CONFIG.timeoutMs;
  return { config, warning };
}

/* ------------------------------------------------------------------ *
 * Minimal glob matcher — supports `*` (within one path segment) and
 * `**` (any number of segments, including none). No dependency needed.
 * ------------------------------------------------------------------ */

const RE_SPECIAL = /[.+^${}()|[\]\\]/g;

export function globToRegExp(glob) {
  const segments = String(glob)
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s !== '' && s !== '.');
  let source = '^';
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const isLast = i === segments.length - 1;
    if (segment === '**') {
      // trailing `**` matches everything below; otherwise zero or more whole segments
      source += isLast ? '.*' : '(?:[^/]+/)*';
      continue;
    }
    source += segment.replace(RE_SPECIAL, '\\$&').replace(/\*/g, '[^/]*');
    if (!isLast) source += '/';
  }
  return new RegExp(source + '$');
}

/** Normalize a relative path to forward slashes without a leading "./". */
export function normalizePath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

export function matchesAnyGlob(filePath, globs) {
  const normalized = normalizePath(filePath);
  return globs.some((glob) => globToRegExp(glob).test(normalized));
}
