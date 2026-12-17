# Leeboard — Known Issues
<!-- state-files: 1 -->

Every issue found, kept after it is fixed.

## KI-1 — A reply check that fails before its agent starts is not counted toward the retry cap
- **Status:** open
- **Severity:** low
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-17
- **Summary:** If `lb bosun --apply-replies` fails while building its prompt or starting the runner, the failure is not counted, so the three-attempt cap and its alert never trigger.

No agent starts in this case, so each ten-minute tick stays cheap, but the failure shows only
in the service's journal. Example: an entry the questions cite is large enough to push the
prompt past the runner's 120,000-byte argument limit.

## KI-2 — A decisions question that cites its own request shows the agent consumed replies
- **Status:** open
- **Severity:** low
- **Discovered:** 2026-12-17
- **Updated:** 2026-12-17

The apply prompt includes the full text of every entry the questions name. If a question
names the decisions request itself, the prompt carries that request's whole body, including
replies already applied or marked stale. Questions normally cite the entries being decided,
not the request.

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
