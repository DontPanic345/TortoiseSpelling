# Every Jogging session

## The runner

- An API 34 emulator is running and `ANDROID_SERIAL` points at it: use it as it is.
  Connected tests and e2e run at emulator speed.
- Every e2e failure is real: find its cause.
- `JAVA_HOME`, `ANDROID_HOME` and a throwaway release signing key (the `RELEASE_*`
  variables) are set, so `./gradlew assembleRelease` works as it is.
- The crew stops a session after 90 minutes. Commit work that passes its checks as you go.
- Anyone signed in to GitHub can read your transcript for seven days. Never print secrets
  or the environment.

## The branch

Work on the branch that is checked out, and push it with `git push origin HEAD`. Never
push to `main`, and never open, comment on, label or merge issues and PRs: the crew does
every GitHub write.

## Open questions and blockers

Settle open questions yourself with the issue, the conversation and the goals, and say
what you chose in your summary.

A **blocker** makes progress impossible: an account, secret or physical action only the owner
can supply, a contradiction between the issue and the goals, or a check that can't pass for
reasons outside the issue. Push what you have and finish with a `blocked` result. That is
how you reach the owner: the crew asks the owner on the issue, and their reply comes to the next
session.

## Finishing

1. Commit everything and push. Each commit message names the issue (`#<n>`).
2. Write `jogging/runs/result.json` (not committed). Your step's rules say which results
   it can give; every session can also give:
   - `{"status": "pending", "note": "<where the next session picks up>"}`: you ran out of
     room. Push what passes its checks first. Two unfinished sessions block the issue.
   - `{"status": "blocked", "blocker": "<what the owner must supply, in one or two sentences>"}`.
3. Stop as soon as the push lands. The crew runs the issue's Acceptance block and waits for
   `ci.yml`; a failure comes back to the next session.
