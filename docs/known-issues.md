# Leeboard — Known Issues
<!-- state-files: 1 -->

Every issue found, kept after it is fixed.

## KI-1 — A reply check that failed before its agent started was not counted toward the retry cap
- **Status:** fixed
- **Severity:** low
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-19
- **Summary:** If `lb bosun --apply-replies` failed while building its prompt or starting the runner, the failure was not counted, so the three-attempt cap and its alert never triggered.

No agent started in this case, so each ten-minute tick stayed cheap, but the failure appeared
only in the service's journal. For example, an entry cited by the questions could push the
prompt past the runner's 120,000-byte argument limit.

**Resolution:** Thrown prompt-preparation and runner-startup errors now count against the
confirmed reply batch without consuming it. Invalid runner flags do not count. After three
failures the fourth check skips with `notify: true`, and later checks skip with `notify: false`.
`test/bosun-review.test.ts` covers both startup failures and the one-shot notification.

## KI-2 — A decisions question that cites its own request shows the agent consumed replies
- **Status:** fixed
- **Severity:** low
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-19

The apply prompt includes the full text of every entry the questions name. If a question
names the decisions request itself, the prompt carries that request's whole body, including
replies already applied or marked stale. Questions normally cite the entries being decided,
not the request.

**Resolution:** When a question resolves to the decisions request itself, by id or title, the
prompt shows a fixed note pointing to the request summary instead of the request's body.
Other entries a question names keep their full text. `test/bosun-apply-prompt.test.ts`
covers both.

## KI-3 — A manual reply check past the retry cap uses up the one-time alert
- **Status:** open
- **Severity:** low
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-17

After three failed attempts on a reply, the first capped check marks the failure as reported.
If that check is run by hand rather than by the scheduled job, no desktop alert is sent, and
the scheduled job will not send one later.

## KI-4 — A lost reply pointer makes applied replies look pending
- **Status:** open
- **Severity:** low
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-17

When `state/bosun/owner-review.json` is missing or names another request, the nightly review
recovers the open decisions request but treats all of its owner replies as unapplied. The
request then stays frozen and does not close when no decisions remain, and the rewritten
pointer drops the processed-reply watermark.

## KI-5 — A reply check skipped because the request changed mid-run is retried without limit
- **Status:** open
- **Severity:** low
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-17

If the request or its replies change while the apply agent runs, the finish step skips
delivery cleanly. Clean skips do not count toward the retry cap and do not advance the
watermark, so the same reply is processed again on the next tick.

## KI-6 — Bosun's review and reply passes duplicate their runner scaffolding
- **Status:** open
- **Severity:** low
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-17
- **Summary:** Maintenance only: the review and reply commands repeat the same agent-run code, and the deploy scripts match command output by exact strings.

`src/commands/bosun-review.ts` and `src/commands/bosun-apply.ts` repeat the timeout check,
run directory, runner call, report capture and run record. `deploy/bosun-replies.sh` matches
the JSON `no new reply` and retry-cap results as literal strings, so changing their wording
in TypeScript would silently break the script.

## KI-7 — A nightly review that finds a reply waiting drops its new questions but marks the changes seen
- **Status:** fixed
- **Severity:** medium
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-19
- **Summary:** While an owner reply was waiting to be applied, the nightly review left the decisions request unchanged but still moved the owner's review cursor, so that night's new questions were lost.

`finishOwnerReview` froze the request when an owner reply was pending, then wrote the
pointer and advanced the owner cursor regardless. A reply could stay pending if the review
job was enabled but the reply timer was not, if the reply hit the three-attempt cap, or in
the cases in KI-1 and KI-5. The strict report parser made the cap easy to reach: a report
missing one question's bullet counted as an unclean run, even after the agent had acted.
The workaround was to enable the review job and the reply timer together, or neither.

**Resolution:** When a confirmed pending reply blocks new questions, the finish leaves the
owner digest cursor unchanged so a later review can see the same backlog. It still advances
the pointer cutoff to order overlapping finishes. A frozen review with explicit `none`
still acknowledges the backlog without closing the request.

## KI-8 — Design notes omit some on-demand command routes
- **Status:** open
- **Severity:** low
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-24

`docs/design.md` section 7 does not list `--apply-replies` among Bosun's lazily loaded
routes, nor that `brief` and `review` are now loaded on demand. Apply evidence resolves
full entry IDs first; title and phrasing matches are fallbacks when no full ID is cited.

## KI-9 — Any Bosun pass can use an owner reply to revoke an entry, whatever the reply said
- **Status:** fixed
- **Severity:** medium
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-19
- **Summary:** The revoke exception checks that the cited decisions request names the entry and has a current owner reply, but not that the reply asked for the revoke, nor that the reply pass is the one revoking.

`citesOwnerReply` in `src/policy.ts` accepts any logged, non-stale owner reply on a
Bosun-authored request whose decisions name the entry. It does not check what the reply says,
and it does not limit the exception to the reply-applying run. A daily full pass could cite the
same request. Example: the questions ask "Keep or drop rule-ab12?", the owner replies "keep
everything", and a Bosun pass that misreads the reply can still revoke `rule-ab12`. Likely
fix: allow the exception only for `apply-` run sessions and only while the cited request is
active, so a full or review pass cannot use it.

## KI-10 — Edge cases in reply matching and publishing
- **Status:** open
- **Severity:** low
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-17

Owner replies are matched to lifecycle log events by timestamp, harness and session.
- A reply heading with no matching log event is skipped, and an apply run that processes a
  newer reply moves the watermark past it with no receipt.
- Such a reply also does not stop the nightly review from closing the request with "No
  decisions left".
- A reply body that contains a column-zero `## Reply (…)` line is split into two replies; the
  copied heading counts only if a log event with the same attribution exists.
- When an apply run fails after its agent changed the store, `deploy/bosun-replies.sh` exits
  without committing, so those changes reach the store's remote only with the next daily job.

`lb reply` always logs the event, so the unmatched cases need a hand-edited or damaged store.

## KI-11 — `lb project` silently ignored flags and arguments it does not use
- **Status:** fixed
- **Severity:** medium
- **Discovered:** 2026-12-19
- **Updated:** 2026-12-19
- **Summary:** `lb project remove <name> --remote <url>` ignored `--remote` and removed the whole project; other subcommands also ignored flags and extra arguments.

The CLI accepted `--path` and `--remote` for every `lb project` subcommand, but `remove` and
`rename` ignored `--remote`, `list` ignored both, and `add`, `rename` and `list` ignored extra
positional arguments. With `--remote` dropped and no `--path`, `remove` took the whole-project
path instead of refusing. Found by Helmraiser's idle scout.

**Resolution:** `projectCommand` refuses each of these with exit 1 before resolving identity
or touching the store. `test/project-command.test.ts` covers every case and checks that the
registry is unchanged.

## KI-12 — Citations to entries whose title had no ASCII slug went unrecognized
- **Status:** fixed
- **Severity:** low
- **Discovered:** 2026-12-19
- **Updated:** 2026-12-19
- **Summary:** A title with no ASCII letters or digits (for example `日本語`) got an id with no slug, such as `rule-00ab`, which `entryIdsIn` does not recognize as a citation.

`purgeEntries` would therefore delete an entry an active entry still cited, and Bosun did not
report stale citations to it. `docs/design.md` gives the id format as `<kind>-<slug>-<4 hex>`;
the slugless id came from `makeId` dropping an empty slug. Found by Helmraiser's idle scout. No
such id existed in the store on this machine; ids already written without a slug elsewhere are
still not recognized.

**Resolution:** `makeId` uses the slug `entry` when the title has none, so `日本語` gives
`rule-entry-00ab`. Citation matching is unchanged and stays strict. `test/purge.test.ts`
shows purge refuses such an entry while an active entry cites it.

## KI-13 — One Bosun review test can time out under heavy load
- **Status:** fixed
- **Severity:** low
- **Discovered:** 2026-12-19
- **Updated:** 2026-12-19
- **Summary:** `test/bosun-review.test.ts` "delivers one request, revises it with a cap and preserves the whole report, then closes it" hit the 5 s default test timeout twice on 19 Dec under load.

Both failures were in Helmraiser's full-suite checks, which ran while other runs were going. The
same code passed the full suite on rerun each time. The test drives a fake runner that spawns
the built CLI several times in one case, so it runs close to the default timeout. Likely fix: give that test an
explicit longer timeout, or split it.

**Resolution:** Bosun review and apply cases that spawn the built CLI multiple times now
have explicit 30-second case timeouts. The global default and per-process timeouts are unchanged.

## KI-14 — A hold check passes in a worktree whose Git link is broken
- **Status:** open
- **Severity:** low
- **Discovered:** 2026-12-24
- **Updated:** 2026-12-24
- **Summary:** In a linked worktree whose `.git` file points at a missing folder, `lb check` exits 0 even when the project has a matching hold.

`git()` in `src/git.ts` returns null for every Git failure, so a repository that Git cannot
read looks the same as a folder outside any repository, and only global and machine holds are
checked. Reproduced in a throwaway store: the same worktree exits 3 with a good link and 0 with
a broken one. Git commands fail in such a worktree too, so a push from it cannot happen; a
runner that trusts exit 0 could still dispatch. Likely fix: when a `.git` entry exists in the
folder or a parent but Git fails, refuse as for a missing `--cwd`.
