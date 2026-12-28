---
name: catchup
description: "Answer 'what am I doing next' for the current project from its TASKS.md and CURRENT_STATE.md, cross-checked against git history, plus Leeboard holds and inbox. Use at the start of work or when the user asks what's next, where things stand, or what was going on."
---

# Catchup: what is the next move here?

This skill answers one question: **what should happen next in this project.** Lead with
the answer. Everything else is evidence for it, not a report to recite.

## 1. Read the sources

- `lb brief` (skip if it already ran this session and nothing was cleared since): holds,
  grants and the inbox for this project, plus when `TASKS.md` / `CURRENT_STATE.md` last
  changed and how many commits came after.
- `CURRENT_STATE.md` and `TASKS.md` at the repo root, when present.
- In a Git worktree, run `git status --short` from the repo root, even if neither
  state file has a committed baseline.
- From the repo root, find each present file's baseline: the last commit that changed
  that file. Label each range with its file name.

  ```bash
  if git rev-parse --verify --quiet HEAD >/dev/null; then
    for file in TASKS.md CURRENT_STATE.md; do
      [ -f "$file" ] || continue
      if base=$(git log -1 --format=%H -- "$file") && [ -n "$base" ]; then
        printf '%s:\n' "$file"
        git log --format='%h %cI %s' "${base}..HEAD"
      fi
    done
  fi
  ```

  Each range excludes its baseline and includes later commits even if their timestamps
  match. The range has no path filter: work after the baseline can change any file.
  A present file with no commit has no baseline; use each baseline only for its own file.

## 2. Reconcile

The state files are written by sessions and go stale when later work skips the update.
Compare each file's recorded next step against that file's commit range:

- A valid range with no commits, and a clean tree: that file's recorded next step stands.
  A missing baseline is not an empty range.
- Commits in the range: read their subjects against the next step. Say plainly whether
  they did it, did part of it, or refuted it, and lead with the **revised** next move.
- Uncommitted changes: in-flight work with no record. Surface it first; it usually
  outranks anything written down.
- An inbox handoff or request for this project or session usually **is** the next move.
- An active hold that blocks the next move outranks it: say so and name the release
  condition.

When the recorded state and the repository disagree, the disagreement is the most useful
thing you can report. Name it, and offer to update the state files.

## 3. Report, answer first

In this order, stopping once the user has what they need:

1. **The next move**, corrected by step 2.
2. **What is in flight**: uncommitted work, open branches, inbox items.
3. **Holds and grants that bear on the next move**, and only those.

## No committed baseline

If neither file has a usable baseline, answer from the Leeboard inbox and recent Git
history where available, using any readable state files as context. Treat that history
as background, not as work after a recorded plan. Distinguish absent files from files
that have never been committed, and offer to create absent files. Outside Git or before
its first commit, there is no Git history to consult.
