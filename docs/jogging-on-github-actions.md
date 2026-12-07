# Jogging on GitHub Actions

Status: **built and running** since 16/10/2026; the issue-driven crew replaced the
piece-and-step one on 06/12/2026. Items marked **(unverified)** haven't run on GitHub yet.
How issues, sessions and prompts work:
[`jogging/README.md`](../jogging/README.md).

Jogging runs from a scheduled workflow, `.github/workflows/jogging.yml`, with an Android
emulator in the same job. The Cloud Routine (which drove the spare Galaxy S23 over
Tailscale) and the Windows scheduled task are gone, and so is their code: `--cloud`, the
cloud lock, `cloud-setup.sh`, `install-task.ps1`, the Maven mirror and the spike notes.

## Why

The cloud container had no emulator, so every Appium call crossed Tailscale to NZ and e2e
ran about 20 times slower; a build step took about an hour, and the review steps learned
to accept "known" link failures. On a GitHub-hosted runner the emulator is local (Ubuntu
runners expose KVM; `release-smoke.yml` already runs Appium there), standard runners are
free for a public repo, a job can run for 6 hours, and `setup-java` keeps Gradle warm.

What's lost: the real Samsung. Keep the S23 for manual checks.

## How a run goes

1. The schedule (every six hours), a manual dispatch, the owner labelling an issue `jog`, or their
   comment on a blocked issue starts the job. The `jogging` concurrency group never runs
   two at once.
2. The job checks out with `JOGGING_GH_TOKEN`, installs Claude Code (pinned), Java, Node
   and the e2e packages, boots an API 34 emulator and runs `node jogging/jog.mjs run`.
3. The crew puts blocked issues the owner has answered back in the queue, then loops: pick the
   next issue, check the deadline and the budget (`usage.py`), run its build or review
   session on its branch, check the result and record it as a comment.
4. It stops on a budget stop, after 250 minutes (no new session), when the queue is empty
   (after bumping the version if a release is due), or when everything left is blocked.
5. Transcripts go up as a workflow artifact for seven days. A run that fails, is cancelled
   or times out comments on the issue it was working on, from a final
   `if: failure() || cancelled()` step.

## Design decisions (and what they fixed)

- **Issues are the work, and PRs carry it** (06/12/2026). The old loop kept pieces, steps,
  specs, briefs, a model check and a log in `state.json`, `jogging/specs/` and `LOG.md`,
  and committed its state to `main`. An issue is now the brief, the owner's `jog` label is the
  go-ahead and the model choice, and the PR is where the work is checked and merged.
- **The review gives the merge verdict.** A cold session that hasn't seen the build checks
  intent, quality and quick fixes. Intent is the issue's purpose and the PR's effect, and
  whether they agree and help the app's users, not the issue's wording, which can go
  stale. It fixes what it finds, and sends what it doesn't fix to the Ideas issue. The crew merges only on its `merge` and green CI.
- **No state file.** Every outcome is a crew comment with a hidden marker, and the crew
  reads only github-actions[bot]'s markers, so a stranger's comment can't move an issue
  on. Nothing is committed to `main` but merges and the release bump.
- **Only the owner's label queues work.** Anyone can open an issue on a public repo. The crew
  checks who last put the `jog` label on, and a session sees only the owner's and the crew's
  comments.
- **The crew does every GitHub write.** Sessions commit and push their branch; the crew
  opens PRs, comments, labels and merges. PRs and merges use `JOGGING_GH_TOKEN`, because
  ones made with the workflow's own token don't trigger `ci.yml` or the `push` workflows on
  `main`. Comments and labels use the workflow's token, so they come from
  github-actions[bot] and notify the owner on GitHub Mobile.
- **Every session that doesn't finish counts,** crashes and timeouts included; two in a
  row block the issue, and so do two reworks. A block resets the counts, because the work
  goes on only after the owner's answer. A cancelled run never gets that far, so cancelling
  doesn't count.
- **Each session has a 90-minute timeout,** and no session starts after 250 minutes, so the
  crew always records the last one before the 345-minute job limit.
- **Secrets are redacted from transcripts** (the artifact is readable by anyone signed in).
- **The crew checks CI, not the sessions.** After a session, the crew runs the issue's
  Acceptance block and waits for `ci.yml` on the branch's head; a red run has its failed
  jobs re-run once, and a failure goes to the next session with the failed jobs' log
  tails. Sessions had been polling CI themselves, with blocked `sleep`s and dozens of
  Monitor timers.
- **The crew writes every prompt** (on stdin, saved as `runs/*.prompt.md`), from the
  issue, the conversation and the `jogging/prompts/` files for its step.
- **The crew bumps the version, once per queue.** A release waits until no `jog` issue is
  left, and a release per issue would ship more often than the owner wants (20/10/2026).
- **Claude Code is pinned** (`@anthropic-ai/claude-code@2.1.301`): the crew reads its
  stream-json output (the `init` frame's model and permission mode), and model aliases
  move between versions: in 2.1.292 `haiku` meant Haiku 4.5, which gets no auto mode.
  An upgrade is a deliberate edit.

## Controls

| To                     | Do                                                                              |
| ---------------------- | ------------------------------------------------------------------------------- |
| Queue work             | Label the issue `jog`; a run starts                                             |
| Take work out          | Remove `jog`, or close the issue                                                |
| Stop now               | Cancel the run in the Actions tab; the session is redone next run               |
| Stop everything        | Disable the Jogging workflow (Actions tab)                                      |
| Check without running  | Dispatch with `command: status`                                                 |
| Unblock an issue       | Comment on it or its PR, or remove `jog:blocked`                                |

## Secrets

- `CLAUDE_CODE_OAUTH_TOKEN`: from `claude setup-token`, approved in the browser as
  falloonalan@gmail.com. A long-lived token for the subscription, so steps draw on the
  same 5-hour and weekly windows. Anyone holding it can use the subscription.
- `JOGGING_GH_TOKEN`: a fine-grained token for `DontPanic345/TortoiseSpelling` with
  Contents read/write, Pull requests read/write (the crew opens and merges PRs) and Actions
  read (so a session can read a failed CI run). Pushes, PRs and merges made with the
  workflow's own `GITHUB_TOKEN` wouldn't trigger `ci.yml` or `release.yml`.
- `RECRAFT_API_TOKEN`: Recraft's API token, for the `icon-redraw` piece's image
  generation ([`icon-redraw.md`](icon-redraw.md)). Paid by API units.

Every secret the workflow passes to sessions is in `SECRETS` in `jog.mjs`, so it is
redacted from transcripts; a test in `jog.test.mjs` holds the two lists together.

## Unverified

- Whether `usage.py`'s direct route accepts a setup token **(unverified)**. If not, it
  falls back to the probe route (a one-word Haiku call that reads the rate-limit frame).
- The issue-driven crew (06/12/2026) **(unverified)** on the runner: the first queued issue
  proves the PR, review, merge and Ideas round trip, and the issue dependencies API.

## Rollout of the issue-driven crew

1. Add Pull requests read/write to `JOGGING_GH_TOKEN`.
2. Dispatch with `command: status`: proves the token, `usage.py` and the queue.
3. Label a small issue `jog` and follow it through build, review and merge.
