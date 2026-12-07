// The Jogging support crew: works through GitHub issues labelled `jog`, one cold
// `claude -p` session at a time, on GitHub Actions (.github/workflows/jogging.yml), beside
// an emulator.
//
//   node jogging/jog.mjs run       # run sessions until the budget, the deadline or the queue runs out
//   node jogging/jog.mjs status    # print the next issue and the pacing verdict, run nothing
//   node jogging/jog.mjs report <message>   # comment on the issue the last run was working on
//
// An issue's work happens on the branch `jog/<issue>`. A build session does it, the crew
// opens a PR that closes the issue, and a review session gives the merge verdict; the crew
// merges once CI is green. The crew keeps no state file: each outcome is a comment with a
// marker (see `marker`), and the markers on an issue and its PR say where its work stands.
// Sessions only commit and push; the crew does every GitHub write. jogging/README.md
// explains the whole loop.
//
// Environment: GH_TOKEN (the owner's token: pushes, PRs and merges, so they trigger ci.yml and
// release.yml; also the sessions' `gh`), BOT_TOKEN (the workflow's own token: comments and
// labels come from github-actions[bot], so GitHub notifies the owner), CLAUDE_CODE_OAUTH_TOKEN,
// ANDROID_SERIAL.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const RUNS = path.join(HERE, "runs");
const RESULT = path.join(RUNS, "result.json");
const CURRENT = path.join(RUNS, "current.json");
const GH_USER = "DontPanic345";
const GH_REPO = `${GH_USER}/TortoiseSpelling`;
const BOT = "github-actions[bot]";
export const LABEL = "jog";
export const BLOCKED = "jog:blocked";
const IDEAS_LABEL = "ideas";
const MAX_FAILS = 2;
const MAX_REWORKS = 2;
const BUILD_DEFAULT = { model: "sonnet", effort: "medium" };
export const REVIEW_MODEL = { model: "opus", effort: "medium" };
const MODELS = ["opus", "sonnet", "haiku"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const RELEASES = ["patch", "minor"];
const STARTED = Date.now();
// The job is killed at 345 minutes. No session starts after the deadline, and none runs
// past its timeout, so the crew always gets to record the last one.
const DEADLINE_MS = Number(process.env.JOGGING_DEADLINE_MIN ?? 250) * 60_000;
const SESSION_TIMEOUT_MS = Number(process.env.JOGGING_SESSION_MIN ?? 90) * 60_000;
// Written into transcripts, which become a workflow artifact anyone signed in can read.
export const SECRETS = ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "BOT_TOKEN", "RECRAFT_API_TOKEN"];
// The crew waits this long for `ci.yml` on a branch's head, polling every 30 s. A run that
// hasn't appeared after five minutes isn't coming.
const CI_TIMEOUT_MS = 75 * 60_000;
const CI_POLL_MS = 30_000;
const CI_GRACE_MS = 5 * 60_000;
// A red run gets its failed jobs re-run once before it counts: emulator jobs flake on the
// runner (a system image download, an emulator that never boots).
const CI_RUNS = 2;
// An Acceptance block gets this long, and never runs past the job's time limit.
const CHECK_TIMEOUT_MS = 45 * 60_000;
// The job's own limit (jogging.yml), less a margin to record the outcome.
const JOB_END_MS = 335 * 60_000;

// ---- Pure logic (covered by jog.test.mjs) ----

// Continue while the 5-hour window is under 50% and the weekly window is under
// day-of-cycle / 7 × 95%.
export const pace = ({ session, weekly, weeklyResetsAt }, now) => {
    const cycleStart = weeklyResetsAt.getTime() - 7 * 86400_000;
    const day = Math.min(7, Math.max(1, Math.floor((now.getTime() - cycleStart) / 86400_000) + 1));
    const weeklyLimit = (day / 7) * 95;
    if (session >= 50) return { ok: false, reason: `5-hour usage ${session}% ≥ 50%` };
    if (weekly >= weeklyLimit) {
        return { ok: false, reason: `weekly usage ${weekly}% ≥ ${weeklyLimit.toFixed(1)}% (day ${day})` };
    }
    return { ok: true, reason: `5-hour ${session}%, weekly ${weekly}% < ${weeklyLimit.toFixed(1)}% (day ${day})` };
};

export const parseUsage = (raw) => {
    const limits = raw.limits ?? [];
    const session = limits.find((l) => l.kind === "session");
    const weekly = limits.find((l) => l.kind === "weekly_all");
    if (session && weekly) {
        return { session: session.percent, weekly: weekly.percent, weeklyResetsAt: new Date(weekly.resets_at) };
    }
    if (raw.five_hour && raw.seven_day) {
        return {
            session: raw.five_hour.utilization,
            weekly: raw.seven_day.utilization,
            weeklyResetsAt: new Date(raw.seven_day.resets_at),
        };
    }
    const uw = raw.unifiedWindows;
    if (uw?.five_hour && uw?.seven_day) {
        return {
            session: uw.five_hour.utilization * 100,
            weekly: uw.seven_day.utilization * 100,
            weeklyResetsAt: new Date(uw.seven_day.resetsAt * 1000),
        };
    }
    throw new Error("no session/weekly windows in the usage payload");
};

// A rejected GH_TOKEN can't push, so nothing a session does would land.
export const tokenProblem = async (token, get = fetch) => {
    if (!token) return "GH_TOKEN is not set";
    const res = await get("https://api.github.com/user", {
        headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
    });
    return res.ok ? null : `GitHub rejected GH_TOKEN (HTTP ${res.status})`;
};

// Markdown headings outside code fences, each with the lines it spans (up to the next
// heading at its level or above).
const headings = (md) => {
    const lines = md.split("\n");
    const found = [];
    let fenced = false;
    lines.forEach((line, i) => {
        if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
        const m = !fenced && /^(#{1,6})\s+(.+?)\s*$/.exec(line);
        if (m) found.push({ level: m[1].length, title: m[2], start: i });
    });
    for (const [k, h] of found.entries()) {
        const next = found.slice(k + 1).find((n) => n.level <= h.level);
        h.end = next ? next.start : lines.length;
    }
    return { lines, found };
};

// Moves every heading outside code fences so the first one sits at `level`, so quoted
// material nests under the prompt's own top-level sections.
const atLevel = (md, level = 2) => {
    const first = /^(#{1,6})\s/m.exec(md);
    const by = first ? level - first[1].length : 0;
    let fenced = false;
    return md
        .split("\n")
        .map((line) => {
            if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
            const m = !fenced && /^(#{1,6})(\s.*)$/.exec(line);
            return m ? "#".repeat(Math.min(6, Math.max(1, m[1].length + by))) + m[2] : line;
        })
        .join("\n");
};

// The text under a heading path, e.g. ["Goals, in priority order"], or null. A name
// matches a heading that equals it or starts with it.
export const section = (md, path) => {
    const { lines, found } = headings(md);
    let range = { start: -1, end: lines.length };
    let hit = null;
    for (const name of path) {
        const n = name.toLowerCase();
        hit = found.find((h) => h.start > range.start && h.start < range.end && h.title.toLowerCase().startsWith(n));
        if (!hit) return null;
        range = hit;
    }
    return lines.slice(hit.start, hit.end).join("\n").trim();
};

// The commands in an issue's `## Acceptance` bash block, or null when it has none.
export const acceptanceOf = (body) => {
    const text = section(body ?? "", ["Acceptance"]);
    const m = text && /^```(?:bash|sh)\n([\s\S]*?)^```/m.exec(text);
    return m && m[1].trim() ? m[1].trim() : null;
};

export const branchOf = (issue) => `jog/${issue}`;

const labelNames = (issue) => issue.labels.map((l) => (typeof l === "string" ? l : l.name));

// The build session's model and effort, from `model:*` and `effort:*` labels.
export const buildModel = (issue) => {
    const names = labelNames(issue);
    const pick = (prefix, allowed, fallback) =>
        names.map((n) => n.startsWith(prefix) && n.slice(prefix.length)).find((v) => allowed.includes(v)) ?? fallback;
    return {
        model: pick("model:", MODELS, BUILD_DEFAULT.model),
        effort: pick("effort:", EFFORTS, BUILD_DEFAULT.effort),
    };
};

// The issue's release level from a `release:*` label, or null.
export const releaseOf = (issue) => labelNames(issue).map((n) => /^release:(\w+)$/.exec(n)?.[1]).find((r) => RELEASES.includes(r)) ?? null;

// The larger of the levels, or null when there are none.
export const largestRelease = (levels) =>
    levels.filter(Boolean).reduce((a, b) => (RELEASES.indexOf(b) > RELEASES.indexOf(a ?? "") ? b : a), null);

// Every outcome the crew records is a comment that ends with a marker. Only the crew's own
// comments (github-actions[bot]) are read for them, so no one else can move an issue on.
export const marker = (data) => `\n\n<!-- jog ${JSON.stringify(data)} -->`;

const MARKER = /<!-- jog (\{.*?\}) -->/;

// The markers in the crew's comments on an issue and its PR, oldest first.
export const markersOf = (comments) =>
    comments
        .filter((c) => c.user?.login === BOT)
        .map((c) => {
            const m = MARKER.exec(c.body ?? "");
            if (!m) return null;
            try {
                return { ...JSON.parse(m[1]), at: c.created_at };
            } catch {
                return null;
            }
        })
        .filter(Boolean)
        .sort((a, b) => new Date(a.at) - new Date(b.at));

// Where an issue's work stands, from its markers: the step that runs next, and the
// failures and reworks since it was last blocked. A block resets the counts, because the
// work goes on only after the owner has answered.
export const progress = (markers) => {
    const p = { step: "build", fails: 0, reworks: 0 };
    for (const m of markers) {
        if (m.outcome === "blocked") {
            p.fails = 0;
            p.reworks = 0;
        } else if (m.step === "build" && m.outcome === "done") {
            p.step = "review";
            p.fails = 0;
        } else if (m.step === "review" && m.outcome === "rework") {
            p.step = "build";
            p.fails = 0;
            p.reworks++;
        } else if (m.outcome === "failed") {
            p.fails++;
        }
    }
    return p;
};

// Why the work must wait for the owner, or null while it can go on.
export const limitReached = (p) => {
    if (p.fails >= MAX_FAILS) return `The ${p.step} step ended ${p.fails} times without finishing.`;
    if (p.reworks >= MAX_REWORKS) return `The review sent the work back ${p.reworks} times.`;
    return null;
};

// Whether the `jog` label was last put on by the owner. Anyone can open an issue on a public
// repo; only the owner's label makes it work for a session.
export const queuedByOwner = (events) => {
    const last = events.filter((e) => e.event === "labeled" && e.label?.name === LABEL).at(-1);
    return last?.actor?.login === GH_USER;
};

// The comments a session sees: the owner's and the crew's, on the issue and its PR, oldest
// first, markers stripped. Anyone else's are dropped, because the repo is public.
export const conversation = (comments) =>
    comments
        .filter((c) => c.user?.login === GH_USER || c.user?.login === BOT)
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
        .map((c) => {
            const who = c.user.login === GH_USER ? "The owner" : "The crew";
            return `**${who}**, ${c.created_at.slice(0, 16).replace("T", " ")}:\n\n${c.body.replace(MARKER, "").trim()}`;
        })
        .join("\n\n---\n\n");

// The owner's comments since the last block, which answer it.
export const repliesSince = (comments, since) =>
    comments.filter((c) => c.user?.login === GH_USER && new Date(c.created_at) > new Date(since));

// The next issue to work on: the oldest open one labelled `jog`, not blocked, not a PR,
// and not waiting on an open issue that blocks it. `blockers` maps an issue number to the
// issues GitHub lists as blocking it.
export const nextIssue = (issues, blockers = {}) =>
    issues
        .filter((i) => !i.pull_request && i.state === "open")
        .filter((i) => labelNames(i).includes(LABEL) && !labelNames(i).includes(BLOCKED))
        .filter((i) => !(blockers[i.number] ?? []).some((b) => b.state === "open"))
        .sort((a, b) => a.number - b.number)[0] ?? null;

// How a session ended: what it wrote to result.json, or null when it wrote nothing usable.
// A build is `done`, `pending` or `blocked`; a review is `merge`, `rework`, `pending` or
// `blocked`.
export const readResult = (text, step) => {
    if (text == null) return null;
    try {
        const r = JSON.parse(text);
        const allowed = step === "review" ? ["merge", "rework", "pending", "blocked"] : ["done", "pending", "blocked"];
        if (!allowed.includes(r.status)) return null;
        if (r.status === "blocked" && !r.blocker) return null;
        if (r.status === "rework" && !r.reasons) return null;
        if (r.ideas != null && !Array.isArray(r.ideas)) return null;
        return r;
    } catch {
        return null;
    }
};

// The comment the Ideas issue gets for one of the review's ideas.
export const ideaComment = (idea, pr) =>
    `### ${String(idea.title ?? "An idea").trim()}\n\nFrom the review of #${pr}.\n\n${String(idea.body ?? "").trim()}`;

// The `jogging/prompts/` files each step follows, besides `session.md`.
export const PROMPTS_FOR = { build: ["build"], review: ["review"] };

// A session's whole prompt: the issue first, then the conversation, then only the material
// its step needs, then its rules. `files` holds `goals`, `standards` and `prompts` (name →
// text); `ctx` holds `step`, `issue`, `conversation`, `pr` (number or null), `conflict`
// (true when origin/main wouldn't merge into the branch) and `diffStat` (review only).
export const sessionPrompt = (ctx, files) => {
    const { step, issue } = ctx;
    const branch = branchOf(issue.number);
    const parts = [
        `You are a Jogging ${step} session for Tortoise Spelling, in GitHub Actions with no other context: one ` +
            `cold session on issue #${issue.number}. The branch \`${branch}\` is checked out` +
            (ctx.pr ? `; its PR is #${ctx.pr}` : "") +
            `. \`CLAUDE.md\` is loaded; this prompt holds Jogging's rules, and the code holds the rest.`,
        `# Issue #${issue.number}: ${issue.title}\n\n${atLevel((issue.body ?? "").trim() || "(No description.)")}`,
    ];
    if (ctx.conversation) parts.push(`# The conversation so far\n\nThe owner's and the crew's comments on the issue and its PR. Act on the owner's.\n\n${atLevel(ctx.conversation, 3)}`);
    if (ctx.conflict) {
        parts.push(
            "# The branch conflicts with main\n\n`origin/main` doesn't merge cleanly into the branch. Merge it first " +
                "(`git merge origin/main`), resolve the conflicts, and check the result.",
        );
    }
    if (step === "build") {
        parts.push(`# The goals\n\n${atLevel(section(files.goals, ["Goals, in priority order"]) ?? files.goals.trim())}`);
    } else {
        parts.push(`# GOALS.md\n\n${atLevel(files.goals.trim())}`);
    }
    parts.push(`# CODING_STANDARDS.md\n\n${atLevel(files.standards.trim())}`);
    if (step === "review") {
        parts.push(
            `# The PR to review\n\nPR #${ctx.pr}: \`git diff origin/main...HEAD\`. \`ci.yml\` was green on the build's last push. ` +
                `Its changes:\n\n\`\`\`\n${(ctx.diffStat ?? "").trim()}\n\`\`\``,
        );
    }
    for (const name of [...PROMPTS_FOR[step], "session"]) parts.push(atLevel(files.prompts[name].trim(), 1));
    parts.push(`Do this one ${step}, then finish as "Finishing" says.`);
    return parts.join("\n\n") + "\n";
};

// Where CI is for one commit, from its `ci.yml` runs (newest attempt wins).
export const ciVerdict = (runs) => {
    if (runs.length === 0) return { state: "none" };
    if (runs.some((r) => r.status !== "completed")) return { state: "running" };
    const last = [...runs].sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))[0];
    return { state: last.conclusion === "success" ? "green" : "red", run: last };
};

// Whether a red run gets its failed jobs re-run before it counts.
export const ciRerun = (run) => (run.run_attempt ?? 1) < CI_RUNS;

// The part of a job's log that says why it failed: the lines before its first `##[error]`.
// The log's last lines are always the post-job cleanup, which says nothing.
export const failedStepLog = (text, lines = 80) => {
    const all = text.split("\n").map((l) => l.replace(/^\S+Z /, ""));
    let end = all.findIndex((l) => l.startsWith("##[error]"));
    if (end >= 0) {
        while (all[end + 1]?.startsWith("##[error]")) end++;
    } else {
        end = all.findIndex((l) => l.startsWith("Post job cleanup."));
        end = (end >= 0 ? end : all.length) - 1;
    }
    return all.slice(Math.max(0, end + 1 - lines), end + 1).join("\n");
};

// What the next session is told about a red run: which jobs and steps failed, the failing
// step's log, and the artifacts that hold the rest.
export const ciFailureText = (run, jobs, tails = {}, artifacts = []) => {
    const failed = jobs.filter((j) => j.conclusion && !["success", "skipped"].includes(j.conclusion));
    const lines = [`\`ci.yml\` run ${run.html_url ?? run.id} ended ${run.conclusion}.`];
    if ((run.run_attempt ?? 1) > 1) lines.push("It failed again when its failed jobs were re-run, so it isn't a runner flake.");
    for (const job of failed) {
        const steps = (job.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name);
        lines.push(`\n**${job.name}** failed${steps.length ? ` at: ${steps.join(", ")}` : ""}.`);
        if (tails[job.id]) lines.push("```\n" + tails[job.id].trim() + "\n```");
    }
    if (artifacts.length) {
        lines.push(`\nThe run's artifacts (reports, e2e screenshots and page source): \`gh run download ${run.id} -n <name> -D /tmp/ci\`, one of ${artifacts.map((a) => `\`${a.name}\``).join(", ")}.`);
    }
    return lines.join("\n");
};

// The note on a run that went green only when its failed jobs were re-run.
export const ciFlakeNote = (run, firstJobs) => {
    const failed = firstJobs.filter((j) => j.conclusion === "failure").map((j) => `**${j.name}**`);
    return `🔁 \`ci.yml\` on ${run.head_sha.slice(0, 7)} passed on a rerun; ${failed.join(", ") || "a job"} failed the first time. ${run.html_url}`;
};

// The session's init frame says what it really got. A model the user's default
// overrode, or a session without auto mode, can't do the work. A model with no auto mode
// (Haiku 4.5, which older CLIs pick for `haiku`) silently falls back to default, which
// refuses every command and edit in `claude -p`.
export const initProblem = (frame, want) => {
    if (!frame.model?.includes(want.model)) return `model mismatch: wanted ${want.model}, got ${frame.model}`;
    if (frame.permissionMode !== "auto") return `permission mode is ${frame.permissionMode}, not auto`;
    return null;
};

export const redact = (text, secrets) => secrets.filter((s) => s && s.length >= 8).reduce((t, s) => t.split(s).join("***"), text);

// ---- Side effects ----

const log = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
    fs.mkdirSync(RUNS, { recursive: true });
    fs.appendFileSync(path.join(RUNS, "crew.log"), line + "\n");
};

const sh = (cmd, args, opts = {}) =>
    execFileSync(cmd, args, { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();

const git = (...args) => sh("git", args);

const secretValues = () => SECRETS.map((k) => process.env[k]);
const logTail = (text, lines = 40) => redact(text.split("\n").slice(-lines).join("\n"), secretValues());

const readUsage = () => {
    const out = sh("python3", [path.join(HERE, "usage.py"), "--json"], { timeout: 240_000 });
    return parseUsage(JSON.parse(out).raw);
};

// The bot token for comments and labels; the owner's token (`as: "owner"`) for PRs and merges,
// whose pushes and PRs must trigger workflows.
const github = async (method, route, body, { as = "bot" } = {}) => {
    const token = as === "owner" ? process.env.GH_TOKEN : process.env.BOT_TOKEN;
    const res = await fetch(`https://api.github.com/repos/${GH_REPO}${route}`, {
        method,
        headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${route}: HTTP ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json();
};

const githubPages = async (route) => {
    const all = [];
    for (let page = 1; ; page++) {
        const sep = route.includes("?") ? "&" : "?";
        const batch = await github("GET", `${route}${sep}per_page=100&page=${page}`);
        all.push(...batch);
        if (batch.length < 100) return all;
    }
};

// Fetches text (a job's log) the GitHub API redirects to.
const githubText = async (route) => {
    const res = await fetch(`https://api.github.com/repos/${GH_REPO}${route}`, {
        headers: { Authorization: `Bearer ${process.env.BOT_TOKEN}` },
    });
    return res.ok ? res.text() : "";
};

const comment = (n, body) => github("POST", `/issues/${n}/comments`, { body });
const addLabel = (n, label) => github("POST", `/issues/${n}/labels`, { labels: [label] });
const removeLabel = (n, label) =>
    github("DELETE", `/issues/${n}/labels/${encodeURIComponent(label)}`).catch((e) => log(`could not remove ${label} from #${n}: ${e.message}`));

const queuedIssues = () => githubPages(`/issues?state=open&labels=${LABEL}`);

// The issues GitHub lists as blocking each one; an API that isn't there means none.
const blockersOf = async (issues) => {
    const out = {};
    for (const i of issues) {
        out[i.number] = await github("GET", `/issues/${i.number}/dependencies/blocked_by`).catch(() => []);
    }
    return out;
};

// The open PR from the issue's branch, or null.
const prFor = async (issue) => {
    const prs = await github("GET", `/pulls?state=open&head=${GH_USER}:${branchOf(issue)}`);
    return prs[0] ?? null;
};

// The issue's and its PR's comments, together.
const threadOf = async (issue, pr) => [
    ...(await githubPages(`/issues/${issue}/comments`)),
    ...(pr ? await githubPages(`/issues/${pr}/comments`) : []),
];

// Records an outcome on the PR, or on the issue before there is one.
const record = (where, text, data) => comment(where, text + marker(data));

// Blocks an issue: a comment that asks the owner, and the label that keeps the queue off it.
const block = async (issue, step, why) => {
    await record(issue, `⛔ Waiting on the owner.\n\n${why}\n\nReply here to carry on, or close the issue to drop it.`, {
        step,
        outcome: "blocked",
    });
    await addLabel(issue, BLOCKED);
    log(`#${issue} blocked: ${why}`);
};

// Blocked issues go back in the queue once the owner has replied. Removing the label by hand
// does the same.
const checkReplies = async () => {
    const blocked = (await queuedIssues()).filter((i) => !i.pull_request && labelNames(i).includes(BLOCKED));
    for (const issue of blocked) {
        const pr = await prFor(issue.number);
        const thread = await threadOf(issue.number, pr?.number);
        const last = markersOf(thread).findLast((m) => m.outcome === "blocked");
        if (!last || repliesSince(thread, last.at).length === 0) continue;
        await removeLabel(issue.number, BLOCKED);
        await comment(issue.number, "Picked up. The next Jogging session carries on from here.");
        log(`#${issue.number} unblocked`);
    }
};

// Pushes the branch. The owner may push to it too, so a rejected push merges their work first.
const pushBranch = (branch) => {
    for (let i = 1; ; i++) {
        try {
            git("push", "-u", "origin", `HEAD:refs/heads/${branch}`);
            return;
        } catch (e) {
            if (i >= 3) throw e;
            try {
                git("fetch", "origin", branch);
                git("merge", "--no-edit", "FETCH_HEAD");
            } catch {
                git("merge", "--abort");
                throw e;
            }
        }
    }
};

const clean = () => {
    if (git("status", "--porcelain")) {
        git("reset", "--hard");
        git("clean", "-fdq", "-e", "jogging/runs/");
    }
};

// Checks out the issue's branch, new from main or as last pushed, with main merged in.
// Returns true when main conflicts with it; the session merges it then.
const checkoutBranch = (issue) => {
    const branch = branchOf(issue);
    clean();
    git("fetch", "origin", "main");
    const exists = git("ls-remote", "--heads", "origin", branch) !== "";
    if (exists) {
        git("fetch", "origin", branch);
        git("checkout", "-B", branch, "FETCH_HEAD");
    } else {
        git("checkout", "-B", branch, "origin/main");
    }
    try {
        git("merge", "--no-edit", "origin/main");
        if (exists && git("rev-list", `origin/${branch}..HEAD`)) pushBranch(branch);
        return false;
    } catch {
        try {
            git("merge", "--abort");
        } catch {
            // nothing to abort
        }
        return true;
    }
};

// Whatever the session left behind: unpushed commits are pushed, anything uncommitted is
// dropped. Returns the branch's head.
const tidyUp = (branch) => {
    if (git("status", "--porcelain")) log("session left uncommitted changes; dropping them");
    clean();
    // A session may have switched branches; its work is what's on HEAD.
    const remote = git("ls-remote", "--heads", "origin", branch).split(/\s/)[0];
    if (git("rev-parse", "HEAD") !== remote) {
        try {
            pushBranch(branch);
        } catch (e) {
            log(`could not push the session's commits: ${e.message}`);
        }
    }
    return git("ls-remote", "--heads", "origin", branch).split(/\s/)[0] || null;
};

const readRepo = (f) => (fs.existsSync(path.join(REPO, f)) ? fs.readFileSync(path.join(REPO, f), "utf8") : null);

const promptFiles = (step) => ({
    goals: readRepo("jogging/GOALS.md"),
    standards: readRepo("CODING_STANDARDS.md"),
    prompts: Object.fromEntries([...PROMPTS_FOR[step], "session"].map((n) => [n, readRepo(`jogging/prompts/${n}.md`)])),
});

// The prompt goes on stdin and is saved beside the transcript.
const runSession = (name, want, prompt) =>
    new Promise((resolve) => {
        fs.mkdirSync(RUNS, { recursive: true });
        fs.rmSync(RESULT, { force: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const file = `${stamp}-${name}`;
        fs.writeFileSync(path.join(RUNS, `${file}.prompt.md`), prompt);
        const out = fs.createWriteStream(path.join(RUNS, `${file}.jsonl`));
        const secrets = secretValues();
        const child = spawn(
            "claude",
            [
                "-p",
                "--model", want.model,
                "--effort", want.effort,
                "--permission-mode", "auto",
                "--output-format", "stream-json",
                "--verbose",
            ],
            { cwd: REPO, shell: false, stdio: ["pipe", "pipe", "pipe"] },
        );
        child.stdin.end(prompt);
        let model = null;
        let refused = null;
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            log(`${name} ran past ${SESSION_TIMEOUT_MS / 60_000} minutes; stopping it`);
            child.kill();
        }, SESSION_TIMEOUT_MS);
        let buf = "";
        child.stdout.on("data", (chunk) => {
            buf += chunk;
            let nl;
            while ((nl = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                out.write(redact(line, secrets) + "\n");
                try {
                    const frame = JSON.parse(line);
                    if (frame.type === "system" && frame.subtype === "init" && !model) {
                        model = frame.model;
                        refused = initProblem(frame, want);
                        if (refused) {
                            log(`${refused}; stopping the session`);
                            child.kill();
                        }
                    }
                } catch {
                    // non-JSON line
                }
            }
        });
        child.stderr.on("data", (chunk) => out.write(redact(String(chunk), secrets)));
        child.on("close", (code) => {
            clearTimeout(timer);
            out.end(redact(buf, secrets));
            resolve({ code, model, refused, timedOut });
        });
    });

// Runs the issue's Acceptance block on the branch as the session left it. Returns null
// when it passes, or the end of its output when it fails or runs out of time.
const runAcceptance = (issue) => {
    const script = acceptanceOf(issue.body);
    if (!script) return null;
    const timeout = Math.max(60_000, Math.min(CHECK_TIMEOUT_MS, STARTED + JOB_END_MS - Date.now() - 5 * 60_000));
    log(`running #${issue.number}'s Acceptance block`);
    const r = spawnSync("bash", ["-eo", "pipefail", "-c", `exec 2>&1\n${script}`], {
        cwd: REPO,
        encoding: "utf8",
        timeout,
        maxBuffer: 64 * 1024 * 1024,
    });
    clean();
    if (r.status === 0) return null;
    const why = r.error ? `stopped after ${Math.round(timeout / 60_000)} minutes` : `exit ${r.status}`;
    return `The crew ran the issue's Acceptance block, and it failed:\n\n\`\`\`\n${logTail(r.stdout ?? "", 60)}\n(${why})\n\`\`\``;
};

// Waits for `ci.yml` on `sha`, until the timeout or the job's end. Returns the verdict
// ("green", "red", "none", or "running" when time ran out), for red what failed, and for
// a green that took a rerun, a note on it. A red run's failed jobs are re-run once (see
// CI_RUNS) before it counts.
const waitForCi = async (sha) => {
    const started = Date.now();
    const until = Math.min(started + CI_TIMEOUT_MS, STARTED + JOB_END_MS);
    const rerunAsked = new Set();
    for (;;) {
        let runs;
        try {
            ({ workflow_runs: runs } = await github("GET", `/actions/workflows/ci.yml/runs?head_sha=${sha}`));
        } catch (e) {
            log(`reading CI for ${sha.slice(0, 7)} failed, trying again: ${e.message}`);
            runs = [{ status: "unknown" }];
        }
        const verdict = ciVerdict(runs);
        if (verdict.state === "none" && Date.now() - started < CI_GRACE_MS) verdict.state = "running";
        if (verdict.state === "red" && ciRerun(verdict.run)) {
            // Until the rerun starts, the run still reads as the finished first attempt.
            if (rerunAsked.has(verdict.run.id)) verdict.state = "running";
            else {
                try {
                    await github("POST", `/actions/runs/${verdict.run.id}/rerun-failed-jobs`);
                    rerunAsked.add(verdict.run.id);
                    verdict.state = "running";
                    log(`ci.yml on ${sha.slice(0, 7)} is red; re-running its failed jobs once`);
                } catch (e) {
                    log(`could not re-run ci.yml on ${sha.slice(0, 7)}: ${e.message}`);
                }
            }
        }
        if (verdict.state === "red") {
            const { run } = verdict;
            const { jobs } = await github("GET", `/actions/runs/${run.id}/jobs?per_page=100`).catch(() => ({ jobs: [] }));
            const { artifacts } = await github("GET", `/actions/runs/${run.id}/artifacts`).catch(() => ({ artifacts: [] }));
            const failed = jobs.filter((j) => j.conclusion === "failure").slice(0, 3);
            const tails = {};
            for (const job of failed) {
                tails[job.id] = redact(failedStepLog(await githubText(`/actions/jobs/${job.id}/logs`)), secretValues());
            }
            return { state: "red", failure: ciFailureText(run, jobs, tails, artifacts) };
        }
        if (verdict.state === "green" && verdict.run.run_attempt > 1) {
            const { jobs } = await github("GET", `/actions/runs/${verdict.run.id}/attempts/1/jobs?per_page=100`).catch(() => ({ jobs: [] }));
            return { ...verdict, flake: ciFlakeNote(verdict.run, jobs) };
        }
        if (verdict.state !== "running") return verdict;
        if (Date.now() + CI_POLL_MS > until) return { state: "running" };
        await new Promise((r) => setTimeout(r, CI_POLL_MS));
    }
};

// The Acceptance block, then CI, on the branch's head. Returns null when both pass, the
// failure text when one fails, or "running" when time ran out waiting for CI.
const check = async (issue, head, where) => {
    const failure = runAcceptance(issue);
    if (failure) return failure;
    log(`waiting for ci.yml on ${head.slice(0, 7)} (#${issue.number})`);
    const ci = await waitForCi(head);
    if (ci.flake) await comment(where, ci.flake).catch((e) => log(`could not note the flake: ${e.message}`));
    if (ci.state === "running") return "running";
    return ci.state === "red" ? ci.failure : null;
};

// Opens the issue's PR, as the owner, so its CI runs.
const openPr = async (issue, summary) => {
    const pr = await github(
        "POST",
        "/pulls",
        {
            title: issue.title,
            head: branchOf(issue.number),
            base: "main",
            body: `Closes #${issue.number}\n\n${summary ?? ""}`.trim() + "\n\nBuilt by Jogging; the review session gives the merge verdict.",
        },
        { as: "owner" },
    );
    log(`opened PR #${pr.number} for #${issue.number}`);
    return pr.number;
};

const postIdeas = async (ideas, pr) => {
    if (!ideas?.length) return;
    const [ideasIssue] = await github("GET", `/issues?state=open&labels=${IDEAS_LABEL}`);
    if (!ideasIssue) return log(`no open issue labelled ${IDEAS_LABEL}; dropping ${ideas.length} ideas`);
    for (const idea of ideas) await comment(ideasIssue.number, ideaComment(idea, pr));
};

const failOrBlock = async (issue, step, where, text, p) => {
    await record(where, `↩️ The ${step} didn't finish.\n\n${text}`, { step, outcome: "failed" });
    const after = { ...p, fails: p.fails + 1 };
    const why = limitReached(after);
    if (why) await block(issue.number, step, why);
    return `${step} failed${why ? ", blocked" : ""}`;
};

// One session on one issue, and its outcome. Returns what happened, for the log, or an
// object with `stop` when the run must stop.
const work = async (issue) => {
    const n = issue.number;
    let pr = (await prFor(n))?.number ?? null;
    const thread = await threadOf(n, pr);
    const p = progress(markersOf(thread));
    const why = limitReached(p);
    if (why) {
        await block(n, p.step, why);
        return "blocked before starting";
    }
    // A review needs a PR; a lost one sends the work back to build.
    const step = p.step === "review" && !pr ? "build" : p.step;
    const want = step === "review" ? REVIEW_MODEL : buildModel(issue);
    const branch = branchOf(n);
    const conflict = checkoutBranch(n);
    const before = git("rev-parse", "HEAD");
    const diffStat = step === "review" ? git("diff", "--stat=120", "origin/main...HEAD") : "";
    const prompt = sessionPrompt({ step, issue, conversation: conversation(thread), pr, conflict, diffStat }, promptFiles(step));
    fs.writeFileSync(CURRENT, JSON.stringify({ issue: n }));
    log(`start #${n} ${step} on ${want.model}/${want.effort}`);
    const { code, model, refused, timedOut } = await runSession(`${n}-${step}`, want, prompt);
    if (refused) {
        clean();
        return { stop: `stopped #${n} ${step} before it began: ${refused}` };
    }
    const exitOk = code === 0 && !timedOut && model !== null;
    const result = exitOk ? readResult(fs.existsSync(RESULT) ? fs.readFileSync(RESULT, "utf8") : null, step) : null;
    log(`end #${n} ${step}: exit ${code}, model ${model}, result ${JSON.stringify(result)}`);
    const head = tidyUp(branch);
    const where = pr ?? n;

    if (!result || result.status === "pending") {
        const text = !exitOk
            ? `The session ${timedOut ? "ran out of time" : "crashed"}. See the run's transcripts.`
            : result
              ? `Where it got to: ${result.note ?? "(no note)"}`
              : "The session left no usable result.";
        return failOrBlock(issue, step, where, text, p);
    }
    if (result.status === "blocked") {
        await block(n, step, result.blocker);
        return `${step} blocked`;
    }
    if (step === "review") await postIdeas(result.ideas, pr);
    if (result.status === "rework") {
        await record(pr, `🔁 The review sent this back to build.\n\n${result.reasons}`, { step, outcome: "rework" });
        const after = { ...p, reworks: p.reworks + 1 };
        if (limitReached(after)) await block(n, step, limitReached(after));
        return "rework";
    }
    // `done` from a build, `merge` from a review.
    if (!head || (step === "build" && head === before)) {
        return failOrBlock(issue, step, where, "The session said it was done but pushed nothing.", p);
    }
    if (!pr) pr = await openPr(issue, result.summary);
    const failure = await check(issue, head, pr);
    if (failure === "running") return { stop: `deadline: still waiting on CI for #${n}` };
    if (failure) return failOrBlock(issue, step, pr, failure, p);
    if (step === "build") {
        await record(pr, `🔨 Built; CI is green.\n\n${result.summary ?? ""}`.trim(), { step, outcome: "done" });
        return "built";
    }
    try {
        await github("PUT", `/pulls/${pr}/merge`, { merge_method: "squash", sha: head }, { as: "owner" });
    } catch (e) {
        return failOrBlock(issue, step, pr, `The merge failed: ${e.message}`, p);
    }
    await record(pr, `✅ Reviewed and merged.\n\n${result.summary ?? ""}`.trim(), { step, outcome: "merged" });
    try {
        git("push", "origin", "--delete", branch);
    } catch {
        // GitHub may have deleted it already
    }
    return "merged";
};

// Once no `jog` issue is left, one version bump for every `release:*` issue closed since
// the last bump, at the largest level. release.yml publishes it.
const release = async () => {
    clean();
    git("fetch", "origin", "main");
    git("checkout", "-B", "main", "origin/main");
    const since = git("log", "-1", "--format=%cI", "--grep=^release:", "origin/main") || "1970-01-01T00:00:00Z";
    const levels = [];
    for (const label of RELEASES.map((r) => `release:${r}`)) {
        const closed = await githubPages(`/issues?state=closed&labels=${encodeURIComponent(label)}&since=${since}`);
        if (closed.some((i) => i.state_reason === "completed" && new Date(i.closed_at) > new Date(since))) levels.push(label.slice(8));
    }
    const level = largestRelease(levels);
    if (!level) return null;
    try {
        sh("node", ["scripts/bump-version.mjs", level]);
        git("add", "-A");
        git("commit", "-m", `release: ${level} bump at the end of the Jogging queue`);
        git("push", "origin", "HEAD:main");
        log(`bumped the ${level} version`);
        return `bumped the ${level} version`;
    } catch (e) {
        log(`could not bump the version: ${e.message}`);
        clean();
        return `could not bump the ${level} version: ${e.message}`;
    }
};

const run = async () => {
    const badToken = await tokenProblem(process.env.GH_TOKEN);
    if (badToken) throw new Error(badToken);
    await checkReplies();
    for (;;) {
        if (Date.now() - STARTED > DEADLINE_MS) return log("deadline: no time for another session in this job");
        const queued = (await queuedIssues()).filter((i) => !i.pull_request);
        if (queued.length === 0) {
            const bumped = await release();
            return log(`queue empty${bumped ? `; ${bumped}` : ""}`);
        }
        const open = queued.filter((i) => !labelNames(i).includes(BLOCKED));
        const candidates = [];
        for (const i of open) {
            const events = await githubPages(`/issues/${i.number}/events`);
            if (queuedByOwner(events)) candidates.push(i);
            else log(`#${i.number} skipped: its ${LABEL} label wasn't put on by ${GH_USER}`);
        }
        const issue = nextIssue(candidates, await blockersOf(candidates));
        if (!issue) return log("everything left is blocked or waiting on another issue");
        const verdict = pace(readUsage(), new Date());
        if (!verdict.ok) return log(`budget stop: ${verdict.reason}`);
        const outcome = await work(issue);
        if (outcome?.stop) return log(outcome.stop);
        log(`#${issue.number}: ${outcome}`);
    }
};

const status = async () => {
    const queued = (await queuedIssues()).filter((i) => !i.pull_request);
    const issue = nextIssue(queued, await blockersOf(queued));
    console.log(`queued: ${queued.map((i) => `#${i.number}${labelNames(i).includes(BLOCKED) ? " (blocked)" : ""}`).join(", ") || "none"}`);
    if (issue) {
        const pr = (await prFor(issue.number))?.number ?? null;
        const p = progress(markersOf(await threadOf(issue.number, pr)));
        const want = p.step === "review" ? REVIEW_MODEL : buildModel(issue);
        console.log(`next: #${issue.number} ${p.step} on ${want.model}/${want.effort}`);
    }
    console.log(`pacing: ${JSON.stringify(pace(readUsage(), new Date()))}`);
};

// For the workflow to report a failure the crew couldn't, e.g. the job timing out.
const report = async () => {
    if (!fs.existsSync(CURRENT)) return;
    const { issue } = JSON.parse(fs.readFileSync(CURRENT, "utf8"));
    await comment(issue, `⚠️ ${process.argv.slice(3).join(" ")}`);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const cmd = process.argv[2];
    const main = { run, status, report }[cmd];
    if (!main) {
        console.error("Usage: node jogging/jog.mjs <run|status|report <message>>");
        process.exit(2);
    }
    Promise.resolve(main()).catch((e) => {
        log(`crash: ${e.stack ?? e}`);
        process.exit(1);
    });
}
