# 0036: Crash review is a weekly note, not an in-repo poller

- **Status:** Accepted
- **Date:** 2026-12-11
- **Supersedes:** the delivery mechanism in `HANDOFF.md` §53.2 item 6 (the
  `crash-alert.yml` Sentry → Discord poller). The intent — "a crash loop is the
  one signal that must not wait for a weekly batch" — is not reversed; the
  definition of "must not wait" is.

## Context

`crash-alert.yml` polled the Sentry issue list every 15 minutes
(`*/15 * * * *`), deduped on an `automation-state` orphan branch, and posted new
unresolved issues to a Discord webhook. On paper that is a 15-minute alert.
Measured over six weeks (2026-11-04 → 2026-12-11):

- 117 scheduled runs, every one green, 8–20 seconds each;
- **zero** notifications, because the Sentry project has never had an issue;
- 1–4 runs per day instead of the intended 96.

GitHub treats `schedule` as best-effort: runs are delayed under load and queued
jobs may be dropped, and a public repo's schedules are disabled entirely after
60 days without activity. Delivered cadence was therefore ~2–3% of the nominal
one, which puts the realistic worst-case notification delay at ~16 hours. The
guarantee written down in §53.2 was never true in production.

The scale story is worse than the latency story. Once there are real users, a
crash loop burns the Sentry free tier (5,000 errors/month) in a day, after which
Sentry drops events and the poller reports "0 unresolved" while users are
crashing. The poller's failure mode is silence, and silence is indistinguishable
from a quiet week.

The owner's requirement is narrower than what was built: one thing to read once
a week, one weekly ping, no per-crash pings.

## Decision

There is no in-repo crash alerting.

- `crash-alert.yml` and `.github/scripts/crash-alert.mjs` are deleted. The
  `automation-state` branch was never created, so nothing else is removed.
- The Sentry dashboard stays the source of truth for the details.
- A weekly job on the owner's local Hermes agent reads the open Sentry issues,
  writes a short dated note into the owner's Obsidian vault, and sends exactly
  one Discord line — including `0 new` on a quiet week, because the weekly
  message is the heartbeat that proves the pipeline is alive.
- The note is the durable record. Sentry's free tier retains events for 30 days;
  the vault does not.

Why not Sentry's native Discord integration, which is event-driven and free of
all of the above? Because the owner does not want per-crash pings. It remains
the correct answer for anyone who later does: one alert rule on `first_seen`,
configured in Sentry, with no workflow and no state to maintain.

Why not a weekly GitHub Action? A weekly schedule would be reliable enough and
would need no local machine, but the record has to land in the owner's vault,
which no GitHub-hosted runner can write to. The GitHub-hosted intake keeps
running regardless; only the crash review is local.

## Consequences

- `DISCORD_WEBHOOK_URL` in the public repo is unused and removed.
  `SENTRY_AUTH_TOKEN` stays: `ios-unsigned-ipa.yml` uses it for releases and
  source-map upload.
- The Hermes job needs its own `SENTRY_AUTH_TOKEN` with `event:read`. It is a
  second copy of the same token and therefore a second place to rotate it.
- Crash pings now depend on the owner's PC being on. `--catch-up` means a missed
  Sunday runs when the machine returns, so the digest can be late but not lost.
- A failing Sentry read must surface as a failure, never as `0 crashes`; the
  quiet-week heartbeat is only meaningful if it can also be absent.
- `HANDOFF.md` §53.2 and §55.7 remain the historical record of the poller and are
  not edited (§14+ is a frozen archive). This ADR is the forward pointer.
