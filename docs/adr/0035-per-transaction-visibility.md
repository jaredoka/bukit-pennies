# 0035: Per-transaction visibility, as two independent switches

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

By late 2026 a transaction could be recorded but not kept out of a total except
by deleting it, re-categorising it, or marking it a transfer. None of those fits
the common cases: a large one-off purchase that would flatten the donut for the
month, rent that should count against a housing budget but not against everyday
spending, or a gift whose amount is real but whose category is noise.

The feature request asked for "an option to include or exclude a transaction
from the dashboard". The open question was whether that is one switch or more,
because the dashboard is several figures with different meanings. Excluding
rent from the donut is reasonable; excluding it from the housing budget is not.

## Decision

Two independent per-transaction booleans, both defaulting to true:

- **`include_in_dashboard`** governs the spending donut, the In figure,
  Insights and overspend alerts.
- **`include_in_budgets`** governs per-category budget progress.

Neither implies the other: a row may be in both, either, or neither. A row that
is in neither is still stored, still appears in the transaction list and review
queue, and is still exported to CSV, which gains `in_dashboard` and
`in_budgets` columns.

Supporting choices:

- The switches live on the transaction detail screen, not in the capture flow.
  The decision is usually made after seeing the effect, and capture should stay
  a single tap.
- They are editable only through `update_transaction`, whose allowlist is the
  guard; direct table updates remain closed.
- `transaction_month_summary` carries both flags as bucket dimensions so the
  aggregate RPCs can filter without a second table or a join.
- `dashboard_snapshot` returns `by_category_budgets` beside `by_category`, so
  the client never has to guess which rows fed which figure.
- **Transfers remain excluded from every total regardless of the switches.**
  The flags cannot reintroduce a transfer into spending.
- CSV always contains every row. An export that silently dropped rows would be
  the one place the user could not see what the app did.

The visible rules are mirrored in `apps/mobile/src/lib/counting.ts` and
explained on the detail screen by the "Where it counts" card, so the switches
and the explanation cannot disagree.

## Consequences

- A user can shape the dashboard without losing data, and can explain a number
  by opening the row.
- The summary trigger and every aggregate path must carry two extra dimensions;
  forgetting one would make a switch appear to do nothing. Migration 34 updates
  all of them and the rebuild hatch.
- Clients built before migration 34 keep working: the columns are additive and
  default true, and old clients never select or send them.
- The app has three filters that look similar (direction, counting flags, and
  the list filters). The copy must keep saying which figure each one affects.
