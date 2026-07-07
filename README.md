# docsync-hook

[![CI](https://github.com/mixxan05/agent-doc/actions/workflows/ci.yml/badge.svg)](https://github.com/mixxan05/agent-doc/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/docsync-hook)](https://www.npmjs.com/package/docsync-hook)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Your code changes. Your docs don't. docsync-hook fixes that — inside the same commit.**

docsync-hook is a zero-dependency git pre-commit hook that sends your staged code changes plus your project documentation to an LLM and asks one question: *did this commit just make the docs factually wrong?* If yes, it rewrites the affected doc files and stages them so they land in the very same commit. If no — the most common answer — it does nothing at all.

It is built for developers who ship with Claude Code, Cursor, Aider or plain git and keep forgetting the README. And it is strictly **fail-open**: no API key, no network, a slow provider or a confused model can never block your commit.

## How it works

On every `git commit`:

1. If `.docsync-disabled` exists → exit silently. Your escape hatch.
2. Collect the staged diff, minus lockfiles, binary files, generated dirs (`dist/`, `build/`, `node_modules/`), the doc files themselves, and your `ignoreGlobs`.
3. Nothing relevant staged, or diff larger than `maxDiffKb`? → exit without an API call.
4. Load docs matching `docGlobs`, send docs + diff to the LLM in a single request.
5. The model answers with strict JSON: either *no changes needed* (exit silently) or a set of full replacement file contents.
6. Every returned path is validated against a **strict whitelist** — only files that were loaded as documentation in this exact run can be written. Path traversal, absolute paths and any other file are rejected.
7. Accepted files are written, staged with `git add`, and a one-line summary is printed to stderr. Exit 0. Always exit 0.

## Install

```bash
npm i -D docsync-hook
npx docsync-hook install
```

Installing as a dev dependency is the recommended setup — the hook calls `npx --no-install docsync-hook`, which resolves the locally installed package without hitting the network.

`docsync-hook install` does three things:

- writes `.git/hooks/pre-commit` (if a pre-commit hook already exists, the docsync line is **appended**, never overwritten)
- creates a default `.docsync.json` if missing
- adds `.docsync-disabled` to your `.gitignore`

Then export an API key (environment variables only — keys are **never** read from or written to config files, and never logged):

```bash
export ANTHROPIC_API_KEY=sk-ant-...   # provider "anthropic" (default)
# or
export OPENAI_API_KEY=sk-...          # provider "openai"
# or
export DOCSYNC_API_KEY=...            # overrides both
```

That's it. Commit as usual.

## Commands

| Command | What it does |
| --- | --- |
| `docsync-hook install` | Install the pre-commit hook, create default config, update `.gitignore` |
| `docsync-hook run` | Run one doc-sync check against the staged diff (what the hook calls) |
| `docsync-hook toggle` | Switch docsync on/off for this repo (`.docsync-disabled` file) |
| `docsync-hook status` | Show enabled/disabled, hook installation and config summary |
| `docsync-hook --help` | Usage |

## Configuration (`.docsync.json`)

| Key | Default | Description |
| --- | --- | --- |
| `provider` | `"anthropic"` | `"anthropic"` (Messages API) or `"openai"` (any OpenAI-compatible `chat/completions` endpoint) |
| `model` | `"claude-haiku-4-5"` | Model name sent to the provider |
| `baseUrl` | `"https://api.anthropic.com"` | API origin **without** a path — `/v1/messages` or `/v1/chat/completions` is appended. With `provider: "openai"` and the default `baseUrl` untouched, requests go to `https://api.openai.com`. Point it at any OpenAI-compatible server (proxies, local runtimes) to use those instead. |
| `docGlobs` | `["README.md", "docs/**/*.md"]` | Which files count as documentation (supports `*` and `**`) |
| `ignoreGlobs` | `[]` | Paths excluded from both the diff and the doc set |
| `maxDiffKb` | `60` | Staged diffs larger than this are skipped (one stderr note) |
| `timeoutMs` | `30000` | Hard timeout for the LLM request |

## Fail-open, spelled out

A doc-sync helper that blocks commits would be worse than no helper. Therefore **every** failure mode prints one warning line to stderr and exits `0`:

- no API key set
- network error or DNS failure
- request timeout (`timeoutMs`)
- non-2xx API response (rate limits, auth errors, outages)
- unparseable or contract-violating model output

On top of that, the installed hook line is `npx --no-install docsync-hook run || exit 0` — even if the binary itself is missing, your commit goes through.

## Toggling from VS Code

One-click on/off without touching the terminal — add this to `.vscode/tasks.json`:

```json
{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "docsync: toggle on/off",
      "type": "shell",
      "command": "npx docsync-hook toggle",
      "presentation": { "reveal": "always", "panel": "shared" },
      "problemMatcher": []
    }
  ]
}
```

Run it via `Terminal → Run Task… → docsync: toggle on/off` (or bind a keyboard shortcut to the task).

## Limitations — honest ones

- **It's an LLM.** It can miss a doc update it should have made, or propose one it shouldn't. Doc changes land in your commit — review them like any other diff (`git show`), and revert freely.
- **The diff is the only code context.** The model sees your docs and the staged diff, not the whole codebase. Sweeping refactors may need manual doc passes.
- **Large commits are skipped.** Anything above `maxDiffKb` (default 60 KB) is not checked at all, by design.
- **The doc set is capped at 256 KB.** Files beyond the cap are reported on stderr and not checked. Very large doc trees need narrower `docGlobs`.
- **Replies are capped too.** A doc file whose rewritten content exceeds the response budget will fail JSON parsing and fall back to a warning — huge single files don't work well.
- **One API call per commit** costs money and adds latency (up to `timeoutMs` in the worst case). Use `toggle` during rapid-fire WIP commits.
- **Partial commits (`git commit <path>`) work, with a quirk.** The doc update lands in the commit, but git's main index may afterwards still hold the pre-update doc state (`git status` shows `MM`). Run `git add` on the doc file (or commit with `-a`) next time to resync — don't blind-commit a stale index.
- **`--no-verify` skips everything.** As with any git hook, `git commit --no-verify` bypasses docsync entirely.

## License

[MIT](LICENSE)

[Vincency Digital Agency](https://vincency.com)
