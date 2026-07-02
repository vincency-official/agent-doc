#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONFIG_FILE, DEFAULT_CONFIG, DISABLE_FILE, loadConfig } from '../src/config.js';
import { collectStagedDiff, git } from '../src/diff.js';
import { applyDocChanges, discoverDocs } from '../src/docs.js';
import { checkDocs, getApiKey } from '../src/llm.js';

const HOOK_MARKER = 'docsync-hook run';
const HOOK_LINE = 'npx --no-install docsync-hook run || exit 0';

const USAGE = `docsync-hook — keeps your docs in sync with your code, one commit at a time.

Usage:
  docsync-hook <command>

Commands:
  install   Install the pre-commit hook into .git/hooks, create a default
            ${CONFIG_FILE} if missing, and gitignore ${DISABLE_FILE}.
  run       Check the staged diff against your docs and stage doc updates
            if needed. Used by the hook; always exits 0 (fail-open).
  toggle    Switch docsync on/off for this repo (creates/removes ${DISABLE_FILE}).
  status    Show enabled/disabled state, config summary and hook status.
  --help    Show this help.

API keys (environment variables only, never config files):
  ANTHROPIC_API_KEY   used when provider is "anthropic" (default)
  OPENAI_API_KEY      used when provider is "openai"
  DOCSYNC_API_KEY     overrides both
`;

function warn(message) {
  process.stderr.write(`docsync: ${message}\n`);
}

function info(message) {
  process.stdout.write(`${message}\n`);
}

function firstLine(err) {
  return String((err && err.message) || err).split('\n')[0];
}

function hooksDir(cwd) {
  // --git-path resolves core.hooksPath (husky etc.) and the common dir in worktrees
  return resolve(cwd, git(['rev-parse', '--git-path', 'hooks'], cwd).trim());
}

/**
 * The pre-commit entry point. MUST always return 0: a doc-sync problem
 * is never a reason to block a commit (fail-open).
 */
export async function cmdRun({ cwd = process.cwd(), fetchImpl = fetch } = {}) {
  if (existsSync(join(cwd, DISABLE_FILE))) return 0;
  try {
    const { config, warning } = loadConfig(cwd);
    if (warning) warn(warning);

    const { diff } = collectStagedDiff(cwd, config);
    if (diff.trim() === '') return 0;

    const diffKb = Buffer.byteLength(diff, 'utf8') / 1024;
    if (diffKb > config.maxDiffKb) {
      warn(`doc check skipped (staged diff is ${Math.ceil(diffKb)} KB, maxDiffKb is ${config.maxDiffKb})`);
      return 0;
    }

    const { docs, skipped } = discoverDocs(cwd, config);
    if (skipped.length > 0) {
      warn(`doc size cap reached; not checked: ${skipped.join(', ')}`);
    }
    if (docs.length === 0) return 0;

    const apiKey = getApiKey(config);
    if (!apiKey) {
      warn('doc check skipped (no API key; set ANTHROPIC_API_KEY, OPENAI_API_KEY or DOCSYNC_API_KEY)');
      return 0;
    }

    const result = await checkDocs({ diff, docs, config, apiKey, fetchImpl });
    if (!result.changes_needed) return 0;

    const { applied, rejected } = applyDocChanges(cwd, result.files, docs.map((doc) => doc.path));
    if (rejected.length > 0) {
      warn(`rejected paths outside the loaded doc set: ${rejected.join(', ')}`);
    }
    if (applied.length > 0) {
      const summary = typeof result.summary === 'string' && result.summary ? ` — ${result.summary}` : '';
      warn(`docs updated and staged: ${applied.join(', ')}${summary}`);
    }
    return 0;
  } catch (err) {
    warn(`doc check skipped (${firstLine(err)}) — commit not blocked`);
    return 0;
  }
}

export function cmdInstall({ cwd = process.cwd() } = {}) {
  let hooks;
  try {
    hooks = hooksDir(cwd);
  } catch {
    process.stderr.write('docsync: not a git repository — run this inside a repo (or git init first)\n');
    return 1;
  }
  mkdirSync(hooks, { recursive: true });

  const hookPath = join(hooks, 'pre-commit');
  if (!existsSync(hookPath)) {
    writeFileSync(hookPath, `#!/bin/sh\n${HOOK_LINE}\n`);
    try { chmodSync(hookPath, 0o755); } catch { /* not applicable on Windows */ }
    info('installed pre-commit hook (.git/hooks/pre-commit)');
  } else {
    const current = readFileSync(hookPath, 'utf8');
    if (current.includes(HOOK_MARKER)) {
      info('pre-commit hook already contains docsync-hook — left unchanged');
    } else {
      writeFileSync(hookPath, `${current.replace(/\n*$/, '\n')}\n${HOOK_LINE}\n`);
      try { chmodSync(hookPath, 0o755); } catch { /* not applicable on Windows */ }
      info('appended docsync-hook to your existing pre-commit hook');
    }
  }

  const configPath = join(cwd, CONFIG_FILE);
  if (!existsSync(configPath)) {
    writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
    info(`created ${CONFIG_FILE} with defaults`);
  } else {
    info(`${CONFIG_FILE} already exists — left unchanged`);
  }

  const gitignorePath = join(cwd, '.gitignore');
  const gitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
  const hasEntry = gitignore.split(/\r?\n/).some((line) => line.trim() === DISABLE_FILE);
  if (!hasEntry) {
    const prefix = gitignore === '' ? '' : gitignore.replace(/\n*$/, '\n');
    writeFileSync(gitignorePath, `${prefix}${DISABLE_FILE}\n`);
    info(`added ${DISABLE_FILE} to .gitignore`);
  }

  info('done — docs are checked on every commit now (fail-open: commits are never blocked)');
  return 0;
}

export function cmdToggle({ cwd = process.cwd() } = {}) {
  const disablePath = join(cwd, DISABLE_FILE);
  if (existsSync(disablePath)) {
    unlinkSync(disablePath);
    info('docsync: enabled');
  } else {
    writeFileSync(disablePath, '');
    info('docsync: disabled');
  }
  return 0;
}

export function cmdStatus({ cwd = process.cwd() } = {}) {
  const disabled = existsSync(join(cwd, DISABLE_FILE));
  const { config } = loadConfig(cwd);
  let hookInstalled = false;
  try {
    const hookPath = join(hooksDir(cwd), 'pre-commit');
    hookInstalled = existsSync(hookPath) && readFileSync(hookPath, 'utf8').includes(HOOK_MARKER);
  } catch {
    // not a git repo — reported via "hook: not installed"
  }
  info(`state:     ${disabled ? `disabled (${DISABLE_FILE} present)` : 'enabled'}`);
  info(`hook:      ${hookInstalled ? 'installed (pre-commit)' : 'not installed — run: docsync-hook install'}`);
  info(`config:    ${existsSync(join(cwd, CONFIG_FILE)) ? CONFIG_FILE : `defaults (no ${CONFIG_FILE})`}`);
  info(`provider:  ${config.provider} (${config.model})`);
  info(`docGlobs:  ${config.docGlobs.join(', ')}`);
  info(`limits:    maxDiffKb=${config.maxDiffKb}, timeoutMs=${config.timeoutMs}`);
  return 0;
}

async function main() {
  const command = process.argv[2];
  switch (command) {
    case 'install':
      process.exit(cmdInstall());
      break;
    case 'run':
      process.exit(await cmdRun());
      break;
    case 'toggle':
      process.exit(cmdToggle());
      break;
    case 'status':
      process.exit(cmdStatus());
      break;
    case undefined:
    case '--help':
    case '-h':
    case 'help':
      info(USAGE);
      process.exit(0);
      break;
    default:
      process.stderr.write(`docsync: unknown command "${command}"\n\n${USAGE}`);
      process.exit(1);
  }
}

const isMain = (() => {
  try {
    const invoked = pathToFileURL(realpathSync(process.argv[1])).href;
    return process.platform === 'win32'
      ? invoked.toLowerCase() === import.meta.url.toLowerCase()
      : invoked === import.meta.url;
  } catch {
    return false;
  }
})();

if (isMain) main();
