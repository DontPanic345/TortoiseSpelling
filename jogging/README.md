# Jogging

Jogging works through GitHub issues one session at a time, in cold `claude -p` sessions
with no one watching. An issue the owner labels `jog` is the work. A build session does it on a
branch, and the crew opens a PR that closes the issue. An independent review session then
fixes what it finds and gives the merge verdict, and the crew merges once CI is green.

The support crew, `jogging/jog.mjs`, runs in GitHub Actions beside an emulator: every six
hours, when the owner labels an issue `jog`, and when they reply to a blocked one. It is built
for a budget-conscious user: one session at a time, checks run by the crew rather than by
sessions, and a budget check before each session. The runner, its secrets and the design
decisions behind them are in
[`docs/jogging-on-github-actions.md`](../docs/jogging-on-github-actions.md).

## Writing an issue

The issue is the whole brief. A session sees its title and body, the conversation on it
and on its PR, the goals and `CODING_STANDARDS.md`, and nothing else. Larger work is
planned before it's queued, as several issues.

- Say what to build and why, with whatever design it needs.
- An optional `## Acceptance` section holds a `bash` block the crew runs on the branch
  after the session: only what `ci.yml` can't run, such as a release build, the release
  smoke or a grep.
- GitHub's **blocked by** links order the work: an issue waits while one that blocks it is
  still open.

| Label | Meaning |
|---|---|
| `jog` | Queued. The crew only takes an issue whose `jog` label the owner put on. |
| `jog:blocked` | Waiting on the owner. Put on by the crew. |
| `model:opus` / `model:sonnet` / `model:haiku` | The build session's model. Sonnet by default. |
| `effort:low` … `effort:max` | The build session's effort. Medium by default. |
| `release:minor` / `release:patch` | The change should be released. |
| `ideas` | The one Ideas issue, where reviews post what they didn't fix. |

The review always runs on Opus at medium effort.

## How an issue goes

The crew takes the oldest open `jog` issue that isn't blocked or waiting on another one.

1. **Build.** The session works on the branch `jog/<issue>`, with `main` merged in, then
   commits and pushes and writes `runs/result.json`. The crew opens the PR (`Closes
   #<issue>`) if there isn't one, runs the Acceptance block and waits for `ci.yml`. Green
   moves the issue on to review; a failure goes back to the next build.
2. **Review.** A second cold session that hasn't seen the build reads the issue, the
   conversation and the PR's diff. It checks:
   - **Intent:** what the issue is for, which may have moved on since it was written, and
     what the PR actually does. Do the two agree, and is the change a benefit to the
     people who use the app?
   - **Quality:** the code against `CODING_STANDARDS.md` and the existing code's idiom.
   - **Quick fixes:** patches where a larger, better solution is the real fix.

   It fixes what it finds and pushes. A significant problem it doesn't fix becomes an idea,
   which the crew posts on the Ideas issue. Its verdict:
   - **merge:** the crew runs the Acceptance block, waits for `ci.yml` on the review's last
     push and squash-merges, which closes the issue.
   - **rework:** the crew posts the reasons on the PR and the issue goes back to build.
     A PR that misses the intent, or doesn't benefit the app's users, gets this.
3. **Limits.** Two sessions in a row that don't finish (a crash, a timeout, `pending`, a
   failed Acceptance block or red CI), or two reworks, block the issue.

A session that needs the owner reports `blocked`. Either way the crew asks the owner on the issue and
puts on `jog:blocked`. Their reply on the issue or the PR, or removing the label, puts the
work back in the queue where it stopped; closing the issue drops it.

## How the crew keeps track

There is no state file. Each outcome the crew records is a comment on the PR (or on the
issue before there is one) ending in a hidden marker, such as
`<!-- jog {"step":"build","outcome":"done"} -->`. The crew reads only its own comments
(github-actions[bot]) for markers, and works out the next step and the counts from them.
Sessions only commit and push; the crew does every GitHub write.

## Releases

Once no `jog` issue is left, the crew looks at the issues closed since the last `release:`
commit on `main`. If any had a `release:*` label, it runs `scripts/bump-version.mjs` once
at the largest level and pushes to `main`, and `release.yml` publishes the build.

## What a session gets

The crew writes each session's whole prompt, passes it on stdin and saves it beside the
transcript as `runs/*.prompt.md`:

| Step | Material | Rules |
|---|---|---|
| build | the issue, the conversation, the goals (without the decisions), `CODING_STANDARDS.md` | `prompts/build.md` |
| review | the issue, the conversation, `GOALS.md`, `CODING_STANDARDS.md`, the PR's diff stat | `prompts/review.md` |

Both also get `prompts/session.md`, the rules every session shares. Each rule lives in
exactly one of the files in `prompts/`. The conversation is the owner's and the crew's comments
on the issue and its PR, so it carries the owner's answers, CI failures and the review's reasons
for a rework. Anyone else's comments are left out, because the repository is public.

## Files

| File | Written by |
|---|---|
| `GOALS.md` | The owner. Sessions read it. |
| `prompts/*.md` | The owner. The rules sessions follow. |
| `jog.mjs`, `jog.test.mjs` | The crew and its tests. |
| `usage.py` | Reads the subscription's usage for the budget check. |
| `runs/` | The crew and sessions: prompts, transcripts, `result.json`. Not committed. |

## Considered and declined

- **Splitting the review into a finding session and a fixing session.** The reviewer
  already holds the context and is best placed to make the fixes. Handing a list over to
  another session would cost a cold start for no gain.
- **Planning sessions that write issues.** Larger work is planned before it's queued, so
  every session is one issue's build or review.
