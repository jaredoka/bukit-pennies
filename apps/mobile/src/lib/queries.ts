import { normalizeMerchant } from '@bukit/parsers';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { bruneiMonthStartIso, bruneiParts } from './format';
import type { DiagnosticsPayload } from './diagnostics';
import { describeRequestError } from './netError';
import { useUserId } from './session';
import {
  emptyFxInfo,
  insightsFromRows,
  insightsFromSnapshot,
  monthSnapshotFromRows,
  normalizeDashboardSnapshot,
  periodSnapshotFromRows,
  type AggregateRow,
  type DashboardSnapshot,
  type YearInsights,
} from './snapshot';
import { buildFxTable, emptyFxTable, type FxRateRow, type FxTable } from './fx';
import { supabase } from './supabase';
import {
  txCursorFilter,
  txCursorFilterLegacy,
  txCursorOf,
  type TxCursor,
} from './txCursor';
import {
  invalidateTransactionQueries,
  invalidationForPatch,
  type TxInvalidation,
} from './txInvalidation';
import { buildTransactionOps, type TxFilters } from './txFilters';
import type {
  BudgetRow,
  CategoryRow,
  IngestDeviceRow,
  MonthBudgetRow,
  ProfileRow,
  SavingsGoalEntryRow,
  SavingsGoalRow,
  SavingsGoalWithProgress,
  SubscriptionRow,
  TransactionFacetRow,
  TransactionRow,
  TxDirection,
} from './types';

async function unwrap<T>(promise: PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  // A transport failure can arrive either way: supabase-js folds most fetch
  // errors into `error`, but a rejection still escapes on some platforms.
  let result: { data: T | null; error: { message: string } | null };
  try {
    result = await promise;
  } catch (e) {
    throw new Error(describeRequestError(e instanceof Error ? e.message : String(e)));
  }
  if (result.error) throw new Error(describeRequestError(result.error.message));
  return result.data as T;
}

/**
 * True when an RPC is simply not deployed yet.
 *
 * Migration 27 adds `dashboard_snapshot` and `insights_year`, and the SQL is
 * applied by hand on the hosted project while the app ships through its own
 * pipeline. Those two orderings can invert, and the difference between "the
 * migration has not been pasted" and "the database is broken" has to be
 * visible in the code, because they deserve opposite responses: fall back
 * quietly for the first, surface the error for the second.
 *
 * `PGRST202` is PostgREST's "no matches were found in the schema cache";
 * `42883` is Postgres's undefined_function. Both mean absent, not failed.
 */
function isMissingRpc(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code ?? '';
  const message = (error as { message?: string } | null)?.message ?? '';
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    /could not find the function|function .* does not exist/i.test(message)
  );
}

/** Same idea as `isMissingRpc`, for the counters table before migration 27. */
function isMissingTable(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code ?? '';
  const message = (error as { message?: string } | null)?.message ?? '';
  return (
    code === 'PGRST205' ||
    code === '42P01' ||
    /could not find the table|relation .* does not exist/i.test(message)
  );
}

/**
 * Calls an RPC and keeps the PostgREST error *code*, which `unwrap` discards.
 * The code is the only reliable way to tell a missing function from a
 * permission failure or a statement timeout — all three arrive as a message.
 */
async function rpcJson<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) {
    throw Object.assign(new Error(error.message), { code: error.code });
  }
  return data as T;
}

/**
 * The most rows PostgREST will return in one response — `max_rows` in
 * `supabase/config.toml`, and the same figure by default on the hosted
 * project. **Lowering `max_rows` without changing this constant reintroduces
 * the bug below**, so the two move together.
 *
 * It is a cap, not an error: a query for a year of transactions came back with
 * the first thousand and no indication that there were more. The dashboard's
 * "All year" donut, every Insights total and the recurring-spend detector all
 * read whole periods that way, so past about a thousand transactions in the
 * window they quietly understated. `exportCsv` had always paged; the query
 * layer had not.
 */
const MAX_ROWS_PER_REQUEST = 1000;

/**
 * Reads every row of a query, a page at a time.
 *
 * `page` must impose a **total** order — a column with ties is not enough,
 * because `range()` slices the ordered result and rows that tie can swap
 * between two requests, which loses one and repeats another. Every caller here
 * ends its ordering with `id`.
 */
/** How many page requests to have in flight at once.
 *
 *  The old loop awaited one page before starting the next, so a year of
 *  transactions that needed four pages cost four full round trips back to
 *  back — seconds on a mobile link even though the server had each page ready
 *  immediately. Requesting the rest of a full batch together turns that into
 *  roughly one round trip plus transfer. Four is high enough to hide latency
 *  and low enough that the wasted page at the end of a period stays small. */
const PAGE_CONCURRENCY = 4;

export async function fetchAllPages<T>(
  page: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const first = await unwrap<T[]>(page(0, MAX_ROWS_PER_REQUEST - 1));
  if (first.length < MAX_ROWS_PER_REQUEST) return first;

  const rows = [...first];
  let nextPage = 1;
  // Stop as soon as any response in a batch comes back short: everything after
  // it is past the end of the period. Pages beyond the last one return an
  // empty array, so over-requesting is harmless — just discarded.
  for (;;) {
    const requests: PromiseLike<{ data: T[] | null; error: { message: string } | null }>[] = [];
    for (let i = 0; i < PAGE_CONCURRENCY; i++) {
      const index = nextPage + i;
      const from = index * MAX_ROWS_PER_REQUEST;
      requests.push(page(from, from + MAX_ROWS_PER_REQUEST - 1));
    }
    const batches = await Promise.all(requests.map((request) => unwrap<T[]>(request)));
    let done = false;
    for (const batch of batches) {
      if (done) break;
      rows.push(...batch);
      if (batch.length < MAX_ROWS_PER_REQUEST) done = true;
    }
    if (done) return rows;
    nextPage += PAGE_CONCURRENCY;
  }
}

// ------------------------------------------------------------------ queries

export const TX_PAGE_SIZE = 50;

/** Whole-period aggregates change only when transactions do, and every write
 *  path already invalidates them explicitly. The global 15s default made every
 *  tab visit after fifteen seconds re-download months of rows, so a screen the
 *  user was just looking at was forever refetching underneath them. Realtime
 *  and mutation invalidation still refetch on an actual change. */
const AGGREGATE_STALE_MS = 2 * 60_000;

/** Reference data - categories, budgets, profile, subscriptions - changes on
 *  an explicit save, which invalidates its own key. There is nothing to gain
 *  from refetching it on a timer. */
const REFERENCE_STALE_MS = 10 * 60_000;

/** FX rates change at most once a month, on the server. Six hours is already
 *  far more revalidation than the data can justify. */
const FX_STALE_MS = 6 * 60 * 60_000;

/** The projection every whole-period aggregate reads: enough to bucket by day,
 *  month, category and merchant, and nothing else — these queries can pull
 *  thousands of rows, so `select *` would move a lot of `raw_text` for nothing. */
const TX_AGGREGATE_COLUMNS =
  'occurred_at, amount, currency, category_id, merchant_normalized, direction, include_in_dashboard, include_in_budgets';
type TxAggregateRow = Pick<
  TransactionRow,
  | 'occurred_at'
  | 'amount'
  | 'currency'
  | 'category_id'
  | 'merchant_normalized'
  | 'direction'
  | 'include_in_dashboard'
  | 'include_in_budgets'
>;

/** PostgREST predicate for "not a transfer", keeping the nullable column's
 *  NULL rows. A plain `neq` would drop them, which is exactly the opposite of
 *  what "Not set is money out" means. */
const NOT_TRANSFER = 'direction.is.null,direction.neq.transfer';

/** PostgREST predicate for spending rows (out, plus untagged). */
const EFFECTIVE_SPEND = 'direction.is.null,direction.eq.out';

/**
 * Transaction cache invalidation lives in `./txInvalidation`, where the map
 * from changed fields to refresh scope is pure and unit-tested without the
 * Supabase client. Re-exported here because every caller imports from this
 * module.
 */
export { invalidateTransactionQueries };
export type { TxInvalidation };

/**
 * Distinct bank / card / currency combinations for this user, for the filter
 * pickers. A separate query because the list is paged now: the options cannot
 * be derived from the rows currently loaded without a bank the user last spent
 * at 600 transactions ago quietly disappearing from the Bank sheet.
 */
export function useTransactionFacets() {
  return useQuery({
    queryKey: ['transaction_facets'],
    queryFn: () =>
      unwrap<TransactionFacetRow[]>(supabase.from('transaction_facets').select('*')),
    staleTime: AGGREGATE_STALE_MS,
  });
}

/**
 * Does the connected project have `occurred_sorted` (migration 28)?
 *
 * The list is the most-used screen, and installing the app before pasting the
 * migration should not turn it into an error screen. Probe once per session
 * with a one-row select; `42703` is Postgres's undefined_column, i.e. "not
 * applied yet". Any other failure (offline, auth) is not evidence of absence,
 * so it assumes the new shape and lets the real query surface the problem.
 */
let sortKeySupport: Promise<boolean> | null = null;

/**
 * `42703` is Postgres's undefined_column (the migration has not run);
 * `PGRST204` is PostgREST's "column not in the schema cache", which happens
 * briefly after the DDL if the cache has not reloaded. Both mean "use the
 * legacy predicate for now", and neither is evidence the app is broken.
 */
const MISSING_SORT_KEY_CODES = new Set(['42703', 'PGRST204']);

function supportsSortKey(): Promise<boolean> {
  sortKeySupport ??= (async () => {
    try {
      const { error } = await supabase
        .from('transactions')
        .select('occurred_sorted')
        .limit(1);
      if (!error) return true;
      return MISSING_SORT_KEY_CODES.has((error as { code?: string }).code ?? '')
        ? false
        : true;
    } catch {
      return true;
    }
  })();
  return sortKeySupport;
}

/**
 * The transactions list: filtered and ordered by the database, one page at a
 * time. Replaces a flat `limit(500)` that the client then filtered — which
 * quietly answered "matches, among the newest 500" (see txFilters.ts).
 *
 * Pages are cursor-based, not offset-based: the cursor points at the last row
 * the reader has seen, and `(occurred_at, created_at, id)` is a total order, so
 * the next page cannot repeat or skip a row when a capture lands mid-scroll.
 * See `./txCursor` for the predicate, why `id` has to be in it, and why the
 * ordering is on `occurred_sorted` — the generated column that turns the cursor
 * into an index range instead of a filter over the whole prefix.
 *
 * The key stays under `['transactions', …]` so scoped invalidation can target
 * the list by prefix (see `./txInvalidation`).
 */
export function useFilteredTransactions(filters: TxFilters, search: string) {
  return useInfiniteQuery({
    queryKey: ['transactions', 'list', filters, search],
    initialPageParam: null as TxCursor | null,
    queryFn: async ({ pageParam }) => {
      const sorted = await supportsSortKey();
      let q = supabase.from('transactions').select('*');
      for (const op of buildTransactionOps(filters, search)) {
        if (op.op === 'in') q = q.in(op.column, op.values);
        else if (op.op === 'or') q = q.or(op.expr);
        else if (op.op === 'isNull') q = q.is(op.column, null);
        else q = q[op.op](op.column, op.value);
      }
      if (pageParam) {
        // The range is what makes the page cost the same at any depth; the OR
        // tree is the strict "after this row" half. Both are required: alone,
        // `lte` would repeat the cursor row, and alone, the OR tree is a scan.
        q = sorted
          ? q.lte('occurred_sorted', pageParam.occurredSorted).or(txCursorFilter(pageParam))
          : q.or(txCursorFilterLegacy(pageParam));
      }
      q = sorted
        ? q.order('occurred_sorted', { ascending: false })
        : q.order('occurred_at', { ascending: false, nullsFirst: false });
      return unwrap<TransactionRow[]>(
        q
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(TX_PAGE_SIZE),
      );
    },
    // A short page means the end; no count(*) on every scroll to learn it.
    getNextPageParam: (lastPage) =>
      lastPage.length < TX_PAGE_SIZE
        ? undefined
        : txCursorOf(lastPage[lastPage.length - 1]!),
    // Changing a filter changes the query key, which would otherwise empty the
    // list and throw the whole screen — filter bar included — behind a spinner
    // on every tap. Hold the previous rows until the new ones arrive.
    placeholderData: keepPreviousData,
  });
}

/** One transaction's detail cache. Its own branch, so an edit refreshes the
 *  row it changed without dragging the list along, and vice versa. */
export function transactionDetailKey(id: string) {
  return ['transactions', 'detail', id] as const;
}

export function useTransaction(id: string | undefined) {
  return useQuery({
    queryKey: transactionDetailKey(id ?? ''),
    enabled: !!id,
    queryFn: () =>
      unwrap<TransactionRow>(supabase.from('transactions').select('*').eq('id', id!).single()),
  });
}

/** The `or` that defines the review inbox: anything the parser was unsure of,
 *  plus anything flagged as a possible second capture of the same spend. */
const REVIEW_PREDICATE = 'parse_status.eq.needs_review,possible_duplicate_of.not.is.null';

/**
 * needs_review rows plus flagged near-duplicates, oldest first.
 *
 * Capped, and deliberately not paged like the aggregates: this is a queue to
 * be worked down, not a total to be correct. Oldest-first plus a cap is
 * self-refilling — clear some and the next ones move into the window — where
 * rendering ten thousand editable cards into a FlatList is just a stall.
 */
const REVIEW_LIMIT = 200;

export function useReviewItems() {
  return useQuery({
    queryKey: ['transactions', 'review'],
    queryFn: () =>
      unwrap<TransactionRow[]>(
        supabase
          .from('transactions')
          .select('*')
          .or(REVIEW_PREDICATE)
          .order('created_at', { ascending: true })
          .limit(REVIEW_LIMIT),
      ),
  });
}

/**
 * How many rows are waiting in the review inbox, and how many are parsed.
 *
 * Both used to be `count(*)` over `transactions` on every screen that showed a
 * number: two of them on the dashboard, one in the transactions header, one
 * behind the rate-me gate. Migration 27 maintains the two integers on write, so
 * this is a primary-key read.
 *
 * One shared query, two `select`s: the cache key is the counters row, so the
 * dashboard and the header cannot disagree by a refetch, and neither pays for a
 * second request.
 */
interface TransactionCounts {
  parsed: number;
  review: number;
}

/** Pre-migration counts, kept only for the fallback below. */
async function countParsedTransactions(): Promise<number> {
  const { count, error } = await supabase
    .from('transactions')
    .select('id', { count: 'exact', head: true })
    .eq('parse_status', 'parsed');
  if (error) throw new Error(describeRequestError(error.message));
  return count ?? 0;
}

async function countReviewTransactions(): Promise<number> {
  const { count, error } = await supabase
    .from('transactions')
    .select('id', { count: 'exact', head: true })
    .or(REVIEW_PREDICATE);
  if (error) throw new Error(describeRequestError(error.message));
  return count ?? 0;
}

export function useTransactionCounts() {
  return useQuery({
    queryKey: ['transaction_counters'],
    queryFn: fetchTransactionCounts,
    staleTime: AGGREGATE_STALE_MS,
  });
}

async function fetchTransactionCounts(): Promise<TransactionCounts> {
  const { data, error } = await supabase
    .from('transaction_counters')
    .select('parsed_count,review_count')
    .maybeSingle();
  if (error) {
    if (!isMissingTable(error)) throw new Error(describeRequestError(error.message));
    const [parsed, review] = await Promise.all([
      countParsedTransactions(),
      countReviewTransactions(),
    ]);
    return { parsed, review };
  }
  // No row yet means no transactions yet — the row is created with the
  // first one, so this is "zero", not "unknown".
  return {
    parsed: Number(data?.parsed_count ?? 0),
    review: Number(data?.review_count ?? 0),
  };
}

export function useReviewCount() {
  return useQuery({
    queryKey: ['transaction_counters'],
    queryFn: (): Promise<TransactionCounts> => fetchTransactionCounts(),
    select: (counts) => counts.review,
    staleTime: AGGREGATE_STALE_MS,
  });
}

export function useParsedTransactionCount() {
  return useQuery({
    queryKey: ['transaction_counters'],
    queryFn: (): Promise<TransactionCounts> => fetchTransactionCounts(),
    select: (counts) => counts.parsed,
    staleTime: AGGREGATE_STALE_MS,
  });
}

/**
 * The pre-migration period query: every parsed, priced row in a Brunei year
 * (month=null) or month (1-indexed), five columns, paged.
 *
 * Only the fallback uses it now. It stays because migration 27 is applied by
 * hand, and the app has to keep working — correctly, if slower — until it is.
 */
async function fetchPeriodRows(year: number, month: number | null): Promise<AggregateRow[]> {
  const BNT = 8 * 60 * 60 * 1000;
  const start = month !== null
    ? new Date(Date.UTC(year, month - 1, 1) - BNT).toISOString()
    : new Date(Date.UTC(year, 0, 1) - BNT).toISOString();
  const end = month !== null
    ? new Date(Date.UTC(year, month, 1) - BNT).toISOString()
    : new Date(Date.UTC(year + 1, 0, 1) - BNT).toISOString();
  return fetchAllPages<TxAggregateRow>((from, to) =>
    supabase
      .from('transactions')
      .select(TX_AGGREGATE_COLUMNS)
      .eq('parse_status', 'parsed')
      .not('amount', 'is', null)
      .or(NOT_TRANSFER)
      .gte('occurred_at', start)
      .lt('occurred_at', end)
      .order('occurred_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  );
}

async function fetchThisMonthRows(): Promise<AggregateRow[]> {
  const since = bruneiMonthStartIso(0);
  return fetchAllPages<TxAggregateRow>((from, to) =>
    supabase
      .from('transactions')
      .select(TX_AGGREGATE_COLUMNS)
      .eq('parse_status', 'parsed')
      .not('amount', 'is', null)
      .or(NOT_TRANSFER)
      .gte('occurred_at', since)
      .order('occurred_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  );
}

/**
 * The dashboard's whole numeric surface in one request: the selected period's
 * category totals and the currencies present in it, plus the current month's
 * category totals for budget progress.
 *
 * `month = 0` means the whole year, matching the month wheel's "All year".
 * Before migration 27 these three questions were two paged row downloads (a
 * year of transactions, six months of transactions) plus a group-by over every
 * row the account had ever recorded. See `./snapshot` for the fallback.
 */
export function useDashboardSnapshot(
  year: number,
  month: number,
  currency: string,
  convert = false,
) {
  return useQuery({
    queryKey: ['dashboard_snapshot', year, month, currency, convert],
    queryFn: async (): Promise<DashboardSnapshot> => {
      try {
        return normalizeDashboardSnapshot(
          await rpcJson('dashboard_snapshot', {
            p_year: year,
            p_month: month,
            p_currency: currency,
            p_convert: convert,
          }),
          currency,
        );
      } catch (error) {
        if (!isMissingRpc(error)) throw error;
        const [periodRows, monthRows] = await Promise.all([
          fetchPeriodRows(year, month === 0 ? null : month),
          fetchThisMonthRows(),
        ]);
        return {
          period: periodSnapshotFromRows(periodRows, currency),
          this_month: monthSnapshotFromRows(monthRows, currency),
          // The RPC and the rate table arrive in the same migration, so if the
          // RPC is missing there is nothing to convert with. Say so instead of
          // returning primary-only totals under a toggle that claims otherwise.
          fx: emptyFxInfo(currency, convert),
        };
      }
    },
    staleTime: AGGREGATE_STALE_MS,
    placeholderData: keepPreviousData,
  });
}

/**
 * One Brunei year of spending for the Insights screen: month x category series,
 * year category totals and the top ten merchants.
 *
 * Same fallback reasoning as `useDashboardSnapshot`; the row path reuses
 * `insightsFromRows`, which is the logic that used to live in the screen.
 */
export function useInsightsSnapshot(year: number, currency: string, convert = false) {
  return useQuery({
    queryKey: ['insights_year', year, currency, convert],
    queryFn: async (): Promise<YearInsights> => {
      try {
        return insightsFromSnapshot(
          await rpcJson('insights_year', {
            p_year: year,
            p_currency: currency,
            p_convert: convert,
          }),
          currency,
        );
      } catch (error) {
        if (!isMissingRpc(error)) throw error;
        const rows = insightsFromRows(await fetchPeriodRows(year, null), currency);
        return convert ? { ...rows, fx: emptyFxInfo(currency, true) } : rows;
      }
    },
    staleTime: AGGREGATE_STALE_MS,
    placeholderData: keepPreviousData,
  });
}

/**
 * Monthly reference rates from migration 29, loaded once per six hours.
 *
 * The table is `months x currencies` — a few hundred rows even with a decade of
 * history — so a full read is cheaper than asking the server to price each row,
 * which is what the per-row "≈" label needs. When the table does not exist yet
 * the answer is an empty table, not an error: conversion is simply unavailable,
 * and the dashboard says so.
 */
export function useFxRates(enabled: boolean) {
  return useQuery({
    queryKey: ['fx_rates'],
    enabled,
    queryFn: async (): Promise<FxTable> => {
      try {
        // PostgREST caps a response (1000 rows on the hosted project). One
        // unpaged read therefore returns the *oldest* rows of an ascending
        // table and silently loses the newest months, which is exactly what a
        // conversion needs for a recent month. Page until a short page arrives.
        const PAGE = 1000;
        const rows: FxRateRow[] = [];
        for (let from = 0; ; from += PAGE) {
          const page = await unwrap<FxRateRow[]>(
            supabase
              .from('fx_rates')
              .select('month,currency,rate_to_bnd')
              .order('month', { ascending: true })
              .order('currency', { ascending: true })
              .range(from, from + PAGE - 1),
          );
          const batch = page ?? [];
          rows.push(...batch);
          if (batch.length < PAGE) break;
        }
        return buildFxTable(rows);
      } catch (error) {
        if (isMissingTable(error)) return emptyFxTable();
        throw error;
      }
    },
    staleTime: FX_STALE_MS,
  });
}

/** Brunei year of the oldest transaction, or null when there are none. Bounds
 *  the Insights year picker so it offers only years the account could have
 *  data for. One row, so it stays cheap as history grows. */
export function useEarliestTransactionYear() {
  return useQuery({
    queryKey: ['transactions', 'earliest-year'],
    queryFn: async () => {
      const rows = await unwrap<{ occurred_at: string | null }[]>(
        supabase
          .from('transactions')
          .select('occurred_at')
          .eq('parse_status', 'parsed')
          .not('occurred_at', 'is', null)
          .order('occurred_at', { ascending: true })
          .limit(1),
      );
      const iso = rows?.[0]?.occurred_at;
      return iso ? bruneiParts(iso).year : null;
    },
  });
}

/** Parsed spends of the last `monthsBack` Brunei months — recurring detection
 *  and the insights screen. */
export function useRecentMonthsTransactions(monthsBack = 6) {
  const since = bruneiMonthStartIso(monthsBack - 1);
  return useQuery({
    queryKey: ['transactions', 'recent-months', since],
    queryFn: () =>
      fetchAllPages<TxAggregateRow>((from, to) =>
        supabase
          .from('transactions')
          .select(TX_AGGREGATE_COLUMNS)
          .eq('parse_status', 'parsed')
          .not('amount', 'is', null)
          .not('occurred_at', 'is', null)
          // Recurring detection and the subscription suggestions are about
          // spending: money in, refunds and transfers are not candidates.
          .or(EFFECTIVE_SPEND)
          .gte('occurred_at', since)
          .order('occurred_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      ),
    staleTime: AGGREGATE_STALE_MS,
  });
}

export function useBudgets() {
  return useQuery({
    queryKey: ['budgets'],
    queryFn: () => unwrap<BudgetRow[]>(supabase.from('budgets').select('*')),
    staleTime: REFERENCE_STALE_MS,
  });
}

export function useCategories() {
  return useQuery({
    queryKey: ['categories'],
    queryFn: () =>
      unwrap<CategoryRow[]>(supabase.from('categories').select('*').order('name')),
    staleTime: REFERENCE_STALE_MS,
  });
}

/**
 * Budgets set for individual months (migration 33). The table holds only the
 * months that differ from the Settings default, so it is a handful of rows even
 * for someone who has overridden every month for years. A missing table means
 * the migration has not been applied yet: every month then simply inherits the
 * default, which is exactly the pre-migration behaviour.
 */
export function useMonthBudgets() {
  return useQuery({
    queryKey: ['month_budgets'],
    queryFn: async (): Promise<MonthBudgetRow[]> => {
      try {
        const rows = await unwrap<MonthBudgetRow[]>(
          supabase.from('month_budgets').select('month,amount,currency').order('month'),
        );
        return rows ?? [];
      } catch (error) {
        if (isMissingTable(error)) return [];
        throw error;
      }
    },
    staleTime: REFERENCE_STALE_MS,
  });
}

export function useSaveMonthBudget() {
  const qc = useQueryClient();
  const userId = useUserId();
  return useMutation({
    mutationFn: async (input: { month: string; amount: number; currency: string }) => {
      if (!userId) throw new Error('Not signed in');
      return unwrap<MonthBudgetRow>(
        supabase
          .from('month_budgets')
          .upsert(
            { user_id: userId, month: input.month, amount: input.amount, currency: input.currency },
            { onConflict: 'user_id,month' },
          )
          .select()
          .single(),
      );
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['month_budgets'] }),
  });
}

export function useDeleteMonthBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (month: string) =>
      unwrap(supabase.from('month_budgets').delete().eq('month', month)),
    onSettled: () => qc.invalidateQueries({ queryKey: ['month_budgets'] }),
  });
}

export function useDevices(opts?: { refetchInterval?: number }) {
  return useQuery({
    queryKey: ['ingest_devices'],
    queryFn: () =>
      unwrap<IngestDeviceRow[]>(
        supabase.from('ingest_devices').select('*').order('created_at', { ascending: false }),
      ),
    refetchInterval: opts?.refetchInterval,
  });
}

/** Invalidates everything that reads a goal's progress. Both keys move
 *  together — `saved` lives in the view, so an entry change alters the goals
 *  list without touching a savings_goals row. */
function invalidateGoalQueries(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({ queryKey: ['savings_goals'] });
  qc.invalidateQueries({ queryKey: ['savings_goal_entries'] });
}

/**
 * Goals with their derived progress. Two reads rather than a PostgREST
 * embed: `savings_goal_progress` is a view keyed on goal_id with no foreign
 * key for PostgREST to follow, so it cannot be embedded. Both are tiny and
 * owner-scoped, and joining them here keeps the view free of the goal columns
 * it would otherwise have to duplicate.
 */
export function useSavingsGoals() {
  return useQuery({
    queryKey: ['savings_goals'],
    queryFn: async (): Promise<SavingsGoalWithProgress[]> => {
      const [goals, progress] = await Promise.all([
        unwrap<SavingsGoalRow[]>(
          supabase.from('savings_goals').select('*').order('created_at', { ascending: true }),
        ),
        unwrap<{ goal_id: string; saved: number | string; entry_count: number; last_entry_on: string | null }[]>(
          supabase.from('savings_goal_progress').select('goal_id, saved, entry_count, last_entry_on'),
        ),
      ]);
      const byGoal = new Map(progress.map((p) => [p.goal_id, p]));
      return goals.map((g) => {
        const p = byGoal.get(g.id);
        return {
          ...g,
          saved: Number(p?.saved ?? 0),
          entry_count: Number(p?.entry_count ?? 0),
          last_entry_on: p?.last_entry_on ?? null,
        };
      });
    },
  });
}

/** One goal's ledger, newest first. */
export function useSavingsGoalEntries(goalId: string | undefined) {
  return useQuery({
    queryKey: ['savings_goal_entries', goalId],
    enabled: !!goalId,
    queryFn: () =>
      unwrap<SavingsGoalEntryRow[]>(
        supabase
          .from('savings_goal_entries')
          .select('*')
          .eq('goal_id', goalId!)
          .order('occurred_on', { ascending: false })
          .order('created_at', { ascending: false }),
      ),
  });
}

export function useCreateSavingsGoal() {
  const qc = useQueryClient();
  const userId = useUserId();
  return useMutation({
    mutationFn: async ({ name, target, currency }: { name: string; target: number; currency: string }) => {
      if (!userId) throw new Error('Not signed in');
      return unwrap<SavingsGoalRow>(
        supabase
          .from('savings_goals')
          .insert({ user_id: userId, name, target_amount: target, currency })
          .select()
          .single(),
      );
    },
    onSettled: () => invalidateGoalQueries(qc),
  });
}

/** Renames a goal or changes its target. Currency is deliberately absent —
 *  it is fixed at creation. */
export function useUpdateSavingsGoal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: { name?: string; target_amount?: number } }) =>
      unwrap<SavingsGoalRow>(
        supabase.from('savings_goals').update(patch).eq('id', id).select().single(),
      ),
    onSettled: () => invalidateGoalQueries(qc),
  });
}

/**
 * Adds a ledger entry. A plain insert, not a read-modify-write of a running
 * total: two devices adding at the same moment used to lose one of the two,
 * because each read the same starting figure. `user_id` defaults to
 * `auth.uid()` server-side so the client never states it.
 *
 * A negative amount is a withdrawal.
 */
export function useAddSavingsGoalEntry() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      goalId,
      amount,
      occurredOn,
      note,
    }: {
      goalId: string;
      amount: number;
      occurredOn?: string;
      note?: string | null;
    }) =>
      unwrap<SavingsGoalEntryRow>(
        supabase
          .from('savings_goal_entries')
          .insert({
            goal_id: goalId,
            amount,
            ...(occurredOn ? { occurred_on: occurredOn } : {}),
            note: note?.trim() || null,
          })
          .select()
          .single(),
      ),
    onSettled: () => invalidateGoalQueries(qc),
  });
}

/**
 * Corrects an entry in place. `amount` carries its own direction: pass a
 * negative to make it a withdrawal, positive to make it a deposit, so a row
 * logged the wrong way round is fixed by editing rather than by deleting and
 * re-logging.
 *
 * The database refuses zero (`amount <> 0`, migration 19), so callers must not
 * offer it.
 */
export function useUpdateSavingsGoalEntry() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      patch,
    }: {
      id: string;
      patch: { amount?: number; occurred_on?: string; note?: string | null };
    }) =>
      unwrap<SavingsGoalEntryRow>(
        supabase.from('savings_goal_entries').update(patch).eq('id', id).select().single(),
      ),
    onSettled: () => invalidateGoalQueries(qc),
  });
}

/** Deleting the offending entry is how a mistake is corrected — the total is
 *  a sum, so removing the row restores the right figure exactly. */
export function useDeleteSavingsGoalEntry() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(supabase.from('savings_goal_entries').delete().eq('id', id)),
    onSettled: () => invalidateGoalQueries(qc),
  });
}

export function useDeleteSavingsGoal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => unwrap(supabase.from('savings_goals').delete().eq('id', id)),
    onSettled: () => invalidateGoalQueries(qc),
  });
}

export function useSubscriptions() {
  return useQuery({
    queryKey: ['subscriptions'],
    queryFn: () =>
      unwrap<SubscriptionRow[]>(
        supabase.from('subscriptions').select('*').order('created_at', { ascending: true }),
      ),
    staleTime: REFERENCE_STALE_MS,
  });
}

/** Everything the subscription form can write. `id` present = edit. */
export type SubscriptionInput = Pick<
  SubscriptionRow,
  | 'name'
  | 'amount'
  | 'currency'
  | 'cycle'
  | 'cycle_days'
  | 'next_due_on'
  | 'category_id'
  | 'card_last4'
  | 'merchant_normalized'
  | 'trial_ends_on'
  | 'started_on'
  | 'notes'
  | 'status'
> & { id?: string };

export function useSaveSubscription() {
  const qc = useQueryClient();
  return useMutation({
    // `user_id` is left to the column default (auth.uid()) rather than sent from
    // here — the client never gets to claim which account a row belongs to.
    mutationFn: async ({ id, ...fields }: SubscriptionInput) =>
      unwrap<SubscriptionRow>(
        id
          ? supabase.from('subscriptions').update(fields).eq('id', id).select().single()
          : supabase.from('subscriptions').insert(fields).select().single(),
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
}

export function useDeleteSubscription() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => unwrap(supabase.from('subscriptions').delete().eq('id', id)),
    onSettled: () => qc.invalidateQueries({ queryKey: ['subscriptions'] }),
  });
}

export function useProfile() {
  return useQuery({
    queryKey: ['profile'],
    queryFn: () => unwrap<ProfileRow>(supabase.from('profiles').select('*').single()),
    staleTime: REFERENCE_STALE_MS,
  });
}

export function useUpdateProfile() {
  const qc = useQueryClient();
  const userId = useUserId();
  return useMutation({
    mutationFn: async (
      patch: Partial<Pick<ProfileRow, 'display_name' | 'monthly_income' | 'monthly_income_currency' | 'heard_about' | 'heard_about_detail'>>,
    ) => {
      if (!userId) throw new Error('Not signed in');
      return unwrap<ProfileRow>(
        supabase.from('profiles').update(patch).eq('id', userId).select().single(),
      );
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['profile'] }),
  });
}

/** Pull-to-refresh helper: refetches every active query on the screen. */
export function usePullToRefresh() {
  const qc = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        qc.refetchQueries({ type: 'active' }),
        new Promise((r) => setTimeout(r, 600)),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [qc]);
  return { refreshing, onRefresh };
}

// ---------------------------------------------------------------- mutations

function useInvalidateTx() {
  const qc = useQueryClient();
  return useCallback(
    (scope: TxInvalidation) => invalidateTransactionQueries(qc, scope),
    [qc],
  );
}

/** The columns a transaction edit may touch — mirrors the server-side
 *  allowlist in `update_transaction` (migration 23), which is the real gate.
 *  Everything the parser owns (raw_text, raw_hash, source, id, user_id, …) is
 *  deliberately absent. */
const TRANSACTION_EDIT_COLUMNS = [
  'merchant',
  'merchant_normalized',
  'category_id',
  'amount',
  'currency',
  'occurred_at',
  'card_last4',
  'notes',
  'bank',
  'parse_status',
  'confidence',
  'possible_duplicate_of',
  'direction',
  'include_in_dashboard',
  'include_in_budgets',
] as const;
export type TransactionPatch = Partial<Pick<TransactionRow, (typeof TRANSACTION_EDIT_COLUMNS)[number]>>;

export function useUpdateTransaction() {
  const qc = useQueryClient();
  const invalidate = useInvalidateTx();
  return useMutation({
    mutationFn: async ({ id, patch }: { id: string; patch: TransactionPatch }) =>
      unwrap<TransactionRow>(
        supabase.rpc('update_transaction', {
          p_id: id,
          p_patch: Object.fromEntries(
            Object.entries(patch).filter(([k]) =>
              (TRANSACTION_EDIT_COLUMNS as readonly string[]).includes(k),
            ),
          ),
        }),
      ),
    // Optimistic notes/category edits.
    onMutate: async ({ id, patch }) => {
      await qc.cancelQueries({ queryKey: transactionDetailKey(id) });
      const previous = qc.getQueryData<TransactionRow>(transactionDetailKey(id));
      if (previous) qc.setQueryData(transactionDetailKey(id), { ...previous, ...patch });
      return { previous };
    },
    onError: (_err, { id }, ctx) => {
      if (ctx?.previous) qc.setQueryData(transactionDetailKey(id), ctx.previous);
    },
    // Only the surfaces the patched fields can actually affect.
    onSettled: (_data, _err, { patch }) =>
      invalidate(invalidationForPatch(Object.keys(patch))),
  });
}

export function useDeleteTransaction() {
  const invalidate = useInvalidateTx();
  return useMutation({
    mutationFn: async (id: string) =>
      unwrap(supabase.from('transactions').delete().eq('id', id)),
    onSettled: () => invalidate({ all: true }),
  });
}

export interface ManualTxInput {
  merchant: string;
  amount: number;
  currency: string;
  occurredAt: string; // ISO with +08:00 offset
  categoryId: string | null;
  cardLast4: string | null;
  notes: string | null;
  /** NULL = Not set, which every aggregate treats as money out. */
  direction: TxDirection | null;
}

export function useCreateManualTransaction() {
  const invalidate = useInvalidateTx();
  const userId = useUserId();
  return useMutation({
    mutationFn: async (input: ManualTxInput) => {
      if (!userId) throw new Error('Not signed in');
      // raw_text documents the entry (shown as "Original message"); raw_hash
      // gets a per-entry unique suffix so two identical manual entries never
      // trip the exact-dupe guard, which exists for captured messages.
      const rawText = `Manual entry: ${input.currency} ${input.amount.toFixed(2)} at ${input.merchant} on ${input.occurredAt}`;
      const rawHash = `manual:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 12)}`;
      return unwrap<TransactionRow>(
        supabase
          .from('transactions')
          .insert({
            user_id: userId,
            occurred_at: input.occurredAt,
            amount: input.amount,
            currency: input.currency,
            merchant: input.merchant,
            merchant_normalized: normalizeMerchant(input.merchant),
            bank: 'unknown',
            card_last4: input.cardLast4,
            category_id: input.categoryId,
            notes: input.notes,
            source: 'manual',
            parse_status: 'parsed',
            confidence: 1,
            raw_text: rawText,
            raw_hash: rawHash,
            direction: input.direction,
          })
          .select()
          .single(),
      );
    },
    onSettled: () => invalidate({ all: true }),
  });
}

export function useUpsertBudget() {
  const qc = useQueryClient();
  const userId = useUserId();
  return useMutation({
    mutationFn: async ({ categoryId, amount, currency }: { categoryId: string; amount: number; currency: string }) => {
      if (!userId) throw new Error('Not signed in');
      return unwrap<BudgetRow>(
        supabase
          .from('budgets')
          .upsert(
            { user_id: userId, category_id: categoryId, amount, currency },
            { onConflict: 'user_id,category_id' },
          )
          .select()
          .single(),
      );
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['budgets'] }),
  });
}

export function useDeleteBudget() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => unwrap(supabase.from('budgets').delete().eq('id', id)),
    onSettled: () => qc.invalidateQueries({ queryKey: ['budgets'] }),
  });
}

export function useCreateCategory() {
  const qc = useQueryClient();
  const userId = useUserId();
  return useMutation({
    mutationFn: async (name: string) => {
      if (!userId) throw new Error('Not signed in');
      return unwrap<CategoryRow>(
        supabase
          .from('categories')
          .insert({ name, user_id: userId })
          .select()
          .single(),
      );
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['categories'] }),
  });
}

export function useUpdateCategory() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, color }: { id: string; color: string }) =>
      unwrap<CategoryRow>(
        supabase.from('categories').update({ color }).eq('id', id).select().single(),
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: ['categories'] }),
  });
}

export function useDeleteCategory() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) =>
      unwrap(supabase.from('categories').delete().eq('id', id)),
    onSettled: () => qc.invalidateQueries({ queryKey: ['categories'] }),
  });
}

export function useDeleteAllBudgets() {
  const qc = useQueryClient();
  const userId = useUserId();
  return useMutation({
    mutationFn: async () => {
      if (!userId) throw new Error('Not signed in');
      return unwrap(supabase.from('budgets').delete().eq('user_id', userId));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['budgets'] }),
  });
}

export function useCreateIngestToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ name, kind }: { name: string; kind: string }) =>
      unwrap<string>(supabase.rpc('create_ingest_token', { p_name: name, p_kind: kind })),
    onSettled: () => qc.invalidateQueries({ queryKey: ['ingest_devices'] }),
  });
}

export function useRevokeDevice() {
  const qc = useQueryClient();
  return useMutation({
    // Via RPC: direct writes to ingest_devices are no longer granted to
    // clients (migration 11).
    mutationFn: async (id: string) =>
      unwrap(supabase.rpc('revoke_ingest_device', { p_device_id: id })),
    onSettled: () => qc.invalidateQueries({ queryKey: ['ingest_devices'] }),
  });
}

/**
 * Removes a revoked device row for good. Only ever offered on already-revoked
 * devices: revoking is the safety-critical step and stays one-way, while
 * deleting is just clearing the list afterwards. Delete is still granted
 * to clients — migration 11 narrowed only insert and update.
 */
export function useDeleteDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) =>
      unwrap(supabase.from('ingest_devices').delete().eq('id', id)),
    onSettled: () => qc.invalidateQueries({ queryKey: ['ingest_devices'] }),
  });
}

/** Mirrors MAX_DESCRIPTION in supabase/functions/_shared/feedback.ts, which is
 *  the cap that actually counts — this one just stops the keyboard before the
 *  server has to refuse the submission. */
export const MAX_FEEDBACK_DESCRIPTION = 4000;

/**
 * Bug reports and feature requests both go through the `feedback` edge
 * function rather than a direct table insert: the function writes the row
 * under the caller's JWT (RLS unchanged) and then emails a copy. The row is
 * the source of truth — `emailed: false` means the notification did not go
 * out, not that the submission was lost, so it is not surfaced to the user.
 */
async function submitFeedback(payload: {
  kind: 'bug' | 'feature';
  short_id: string;
  app_version: string;
  area?: string;
  description: string;
  /** Bug reports only; null when the user has not opted in. */
  diagnostics?: DiagnosticsPayload | null;
}) {
  const { error } = await supabase.functions.invoke('feedback', { body: payload });
  if (error) throw new Error(error.message);
}

export function useSubmitBugReport() {
  return useMutation({
    mutationFn: (report: {
      short_id: string;
      app_version: string;
      description: string;
      diagnostics?: DiagnosticsPayload | null;
    }) => submitFeedback({ kind: 'bug', ...report }),
  });
}

export function useSubmitFeatureRequest() {
  return useMutation({
    mutationFn: (request: {
      short_id: string;
      app_version: string;
      area: string;
      description: string;
    }) => submitFeedback({ kind: 'feature', ...request }),
  });
}

// ---------------------------------------------------------------- realtime

/**
 * Invalidate transaction queries when this user's rows change, so a capture
 * from another device appears live.
 *
 * The `user_id` filter is not an optimisation detail: without it the client
 * subscribes to every insert and update in the whole table, and while RLS
 * stops the payload from being readable, every subscriber still receives and
 * evaluates every change. Filtering server-side keeps the cost proportional to
 * one user's activity instead of the whole project's.
 *
 * Realtime events are treated as coarse (`all`) on purpose: the payload says
 * what changed, but a capture from another device can add a card, move the
 * earliest year and change every counter at once, and a narrow guess that
 * misses one of those is a stale screen.
 */
export function useRealtimeTransactions() {
  const qc = useQueryClient();
  const userId = useUserId();
  useEffect(() => {
    if (!userId) return;
    const channel = supabase
      .channel(`tx-changes-${userId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'transactions',
          filter: `user_id=eq.${userId}`,
        },
        () => invalidateTransactionQueries(qc, { all: true }),
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [qc, userId]);
}
