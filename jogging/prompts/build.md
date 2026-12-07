# Build session

The issue is the whole job: build what it is for, to `CODING_STANDARDS.md`, and nothing
else. Its text can be stale, so read it against the code as it is now; where the wording and
the purpose part ways, serve the purpose and the people who use the app, and say so in your
summary. The review judges the PR that way. If the conversation holds a review's reasons for sending the work back, or a
failure, deal with those first.

1. Build it, with tests.
2. Run what `CLAUDE.md`'s Checks call **done** for what you touched, including the e2e
   features your change touches.
3. Run the issue's `## Acceptance` block, if it has one. Every command exits 0.
4. A user-visible change adds a line under `[Unreleased]` in `CHANGELOG.md`.
5. Finish as "Finishing" says, with
   `{"status": "done", "summary": "<what you built and any choices you made, for the PR>"}`.
