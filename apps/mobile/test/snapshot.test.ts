import { describe, expect, it } from 'vitest';
import {
  insightsFromRows,
  insightsFromSnapshot,
  monthSnapshotFromRows,
  normalizeDashboardSnapshot,
  periodSnapshotFromRows,
  type AggregateRow,
  type RawYearInsights,
} from '@/lib/snapshot';

/**
 * Migration 27 answers the dashboard and Insights from a summary table, and the
 * app keeps a row-shaped fallback for the window between installing the build
 * and pasting the SQL. The two paths must produce *identical* numbers — that is
 * the whole point of these tests, especially `insightsFromSnapshot` vs
 * `insightsFromRows` below, which is the client-side statement of what
 * `insights_year` has to compute.
 */

const rows: AggregateRow[] = [
  { occurred_at: '2026-10-05T04:00:00+08:00', amount: 10, currency: 'BND', category_id: 'A', merchant_normalized: 'KOPI', direction: null },
  { occurred_at: '2026-10-06T04:00:00+08:00', amount: '5.50', currency: 'BND', category_id: 'A', merchant_normalized: 'KOPI', direction: null },
  { occurred_at: '2026-10-07T04:00:00+08:00', amount: 7, currency: 'BND', category_id: null, merchant_normalized: 'SHELL', direction: null },
  { occurred_at: '2026-10-08T04:00:00+08:00', amount: 3, currency: 'USD', category_id: 'A', merchant_normalized: 'SHOP', direction: null },
  // 2026-10-31T16:30Z is 1 Nov 00:30 in Brunei.
  { occurred_at: '2026-10-31T16:30:00Z', amount: 2, currency: 'BND', category_id: 'B', merchant_normalized: 'LATE', direction: null },
  // 2026-09-30T15:59Z is 30 Sep 23:59 in Brunei — still September.
  { occurred_at: '2026-09-30T15:59:00Z', amount: 1, currency: 'BND', category_id: 'A', merchant_normalized: 'EARLY', direction: null },
  { occurred_at: null, amount: 4, currency: 'BND', category_id: 'A', merchant_normalized: 'NODATE', direction: null },
  { occurred_at: '2026-10-09T04:00:00+08:00', amount: null, currency: 'BND', category_id: 'A', merchant_normalized: 'FREE', direction: null },
];

/** What `insights_year(2026, 'BND')` returns for the same rows. */
const rawYear: RawYearInsights = {
  months: [
    { month: 9, total: 1, by_category: [{ category_id: 'A', total: 1 }] },
    {
      month: 10,
      total: 22.5,
      by_category: [
        { category_id: 'A', total: 15.5 },
        { category_id: null, total: 7 },
      ],
    },
    { month: 11, total: 2, by_category: [{ category_id: 'B', total: 2 }] },
  ],
  category_totals: [
    { category_id: 'A', total: 16.5 },
    { category_id: null, total: 7 },
    { category_id: 'B', total: 2 },
  ],
  merchant_totals: [
    { merchant_normalized: 'KOPI', total: 15.5 },
    { merchant_normalized: 'SHELL', total: 7 },
    { merchant_normalized: 'LATE', total: 2 },
    { merchant_normalized: 'EARLY', total: 1 },
  ],
  tx_count: 6,
};

describe('insightsFromRows', () => {
  it('buckets months in Brunei time, not UTC', () => {
    const insights = insightsFromRows(rows, 'BND');
    expect(insights.months[8]!.total).toBe(1); // Sep
    expect(insights.months[9]!.total).toBe(22.5); // Oct
    expect(insights.months[10]!.total).toBe(2); // Nov
  });

  it('leaves other currencies out of a BND series entirely', () => {
    const insights = insightsFromRows(rows, 'BND');
    expect(insights.merchantTotals.map((m) => m.name)).not.toContain('SHOP');
  });

  it('skips undated and unpriced rows instead of inventing a bucket', () => {
    const insights = insightsFromRows(rows, 'BND');
    const total = insights.months.reduce((sum, m) => sum + m.total, 0);
    expect(total).toBe(25.5); // 22.5 + 2 + 1, no NODATE, no FREE
  });

  it('ranks categories across the year so stack colours stay stable', () => {
    const insights = insightsFromRows(rows, 'BND');
    expect(insights.topCategoryIds).toEqual(['A', null, 'B']);
    expect(insights.categoryTotals).toEqual([
      { id: 'A', total: 16.5 },
      { id: null, total: 7 },
      { id: 'B', total: 2 },
    ]);
  });
});

describe('insightsFromSnapshot', () => {
  it('produces exactly what the row path produces for the same data', () => {
    expect(insightsFromSnapshot(rawYear, 'BND')).toEqual(insightsFromRows(rows, 'BND'));
  });

  it('fills the months the RPC omits, so the chart always has twelve bars', () => {
    const insights = insightsFromSnapshot(rawYear);
    expect(insights.months).toHaveLength(12);
    expect(insights.months[0]).toEqual({ total: 0, moneyIn: 0, byCategory: new Map() });
    expect(insights.months[11]!.total).toBe(0);
  });

  it('treats an empty or absent payload as no spending, not as an error', () => {
    for (const empty of [null, undefined, {}, { months: [] }]) {
      const insights = insightsFromSnapshot(empty);
      expect(insights.months).toHaveLength(12);
      expect(insights.categoryTotals).toEqual([]);
      expect(insights.merchantTotals).toEqual([]);
    }
  });

  it('coerces numeric strings, which a numeric column may serialise to', () => {
    const insights = insightsFromSnapshot({
      months: [{ month: 3, total: '12.50', by_category: [{ category_id: 'A', total: '12.50' }] }],
      category_totals: [{ category_id: 'A', total: '12.50' }],
      merchant_totals: [],
    });
    expect(insights.months[2]!.total).toBe(12.5);
    expect(insights.categoryTotals).toEqual([{ id: 'A', total: 12.5 }]);
  });
});

describe('periodSnapshotFromRows', () => {
  it('totals one currency and still reports the others as present', () => {
    const period = periodSnapshotFromRows(rows, 'BND');
    expect(period.total).toBe(25.5);
    expect(period.tx_count).toBe(5);
    expect(period.currencies).toEqual(['BND', 'USD']);
  });

  it('groups by category, uncategorised included, largest first', () => {
    const period = periodSnapshotFromRows(rows, 'BND');
    expect(period.by_category).toEqual([
      { category_id: 'A', total: 16.5 },
      { category_id: null, total: 7 },
      { category_id: 'B', total: 2 },
    ]);
  });

  it('sums to zero rather than returning null for a currency with no rows', () => {
    const period = periodSnapshotFromRows(rows, 'EUR');
    expect(period.total).toBe(0);
    expect(period.by_category).toEqual([]);
    expect(period.currencies).toEqual(['BND', 'USD']);
  });

  it('drops undated rows, matching the summary table', () => {
    const period = periodSnapshotFromRows(rows, 'BND');
    expect(period.total).not.toBe(29.5); // would include NODATE's 4.00
  });
});

describe('monthSnapshotFromRows', () => {
  it('is the period shape without a currencies list', () => {
    const month = monthSnapshotFromRows(rows, 'BND');
    expect(month).toEqual({
      total: 25.5,
      tx_count: 5,
      money_in: 0,
      money_in_tx_count: 0,
      by_category: periodSnapshotFromRows(rows, 'BND').by_category,
      by_category_budgets: periodSnapshotFromRows(rows, 'BND').by_category_budgets,
    });
    expect('currencies' in month).toBe(false);
  });
});

describe('direction-aware totals', () => {
  const directed: AggregateRow[] = [
    { occurred_at: '2026-10-01T04:00:00+08:00', amount: 100, currency: 'BND', category_id: 'A', merchant_normalized: 'SHOP', direction: 'out' },
    { occurred_at: '2026-10-02T04:00:00+08:00', amount: 20, currency: 'BND', category_id: 'A', merchant_normalized: 'SHOP', direction: 'refund' },
    { occurred_at: '2026-10-03T04:00:00+08:00', amount: 500, currency: 'BND', category_id: null, merchant_normalized: 'EMPLOYER', direction: 'in' },
    { occurred_at: '2026-10-04T04:00:00+08:00', amount: 50, currency: 'BND', category_id: null, merchant_normalized: 'BANK', direction: 'transfer' },
    { occurred_at: '2026-10-05T04:00:00+08:00', amount: 10, currency: 'BND', category_id: null, merchant_normalized: 'MARKET', direction: null },
    // A refund larger than its category's spending must not draw a negative slice.
    { occurred_at: '2026-10-06T04:00:00+08:00', amount: 30, currency: 'BND', category_id: 'B', merchant_normalized: 'RETURN', direction: 'refund' },
  ];

  it('treats Not set as money out, nets refunds, and keeps transfers out', () => {
    const period = periodSnapshotFromRows(directed, 'BND');
    expect(period.total).toBe(90); // 100 out + 10 not set − 20 refund
    expect(period.tx_count).toBe(4); // out, two refunds, not set
    expect(period.money_in).toBe(500);
    expect(period.money_in_tx_count).toBe(1);
    expect(period.by_category).toEqual([
      { category_id: 'A', total: 80 },
      // The Not-set row counts as money out but has no category.
      { category_id: null, total: 10 },
    ]);
  });

  it('floors a category whose refunds exceed its spending', () => {
    const period = periodSnapshotFromRows(directed, 'BND');
    expect(period.by_category.some((c) => c.category_id === 'B')).toBe(false);
  });

  it('nets refunds and skips transfers in the year series', () => {
    const insights = insightsFromRows(directed, 'BND');
    expect(insights.months[9]!.total).toBe(60); // 100 out + 10 not set − 20 − 30 refunds
    expect(insights.months[9]!.moneyIn).toBe(500);
    expect(insights.moneyInTotal).toBe(500);
    expect(insights.categoryTotals).toEqual([
      { id: 'A', total: 80 },
      { id: null, total: 10 },
    ]);
    // Refunds and transfers never enter the merchant ranking, but an untagged
    // spend does — it is money out like any other.
    expect(insights.merchantTotals.map((m) => m.name)).toEqual(['SHOP', 'MARKET']);
  });
});

describe('visibility switches (migration 34)', () => {
  const flagged: AggregateRow[] = [
    { occurred_at: '2026-10-01T04:00:00+08:00', amount: 10, currency: 'BND', category_id: 'A', merchant_normalized: 'SHOP', direction: 'out' },
    { occurred_at: '2026-10-02T04:00:00+08:00', amount: 20, currency: 'BND', category_id: 'A', merchant_normalized: 'SHOP', direction: 'out', include_in_dashboard: false },
    { occurred_at: '2026-10-03T04:00:00+08:00', amount: 40, currency: 'BND', category_id: 'A', merchant_normalized: 'SHOP', direction: 'out', include_in_budgets: false },
    { occurred_at: '2026-10-04T04:00:00+08:00', amount: 80, currency: 'BND', category_id: 'B', merchant_normalized: 'SHOP', direction: 'out', include_in_dashboard: false, include_in_budgets: false },
    { occurred_at: '2026-10-05T04:00:00+08:00', amount: 500, currency: 'BND', category_id: null, merchant_normalized: 'EMPLOYER', direction: 'in', include_in_dashboard: false },
  ];

  it('keeps the two totals independent', () => {
    const period = periodSnapshotFromRows(flagged, 'BND');
    // Dashboard: 10 + 40; the 20 and 80 are hidden, the 500 income is hidden.
    expect(period.total).toBe(50);
    expect(period.money_in).toBe(0);
    expect(period.by_category).toEqual([{ category_id: 'A', total: 50 }]);
    // Budgets: 10 + 20; the 40 and 80 are hidden.
    expect(period.by_category_budgets).toEqual([{ category_id: 'A', total: 30 }]);
  });

  it('hides a dashboard-excluded row from Insights', () => {
    const insights = insightsFromRows(flagged, 'BND');
    expect(insights.months[9]!.total).toBe(50);
    expect(insights.moneyInTotal).toBe(0);
  });

  it('falls back to the dashboard categories when an old payload has no budget array', () => {
    const snapshot = normalizeDashboardSnapshot({
      period: { by_category: [{ category_id: 'A', total: '10.00' }], currencies: [] },
    });
    expect(snapshot.period.by_category_budgets).toEqual([{ category_id: 'A', total: 10 }]);
  });
});

describe('normalizeDashboardSnapshot', () => {
  it('survives a payload with missing keys', () => {
    expect(normalizeDashboardSnapshot({})).toEqual({
      period: {
        total: 0,
        tx_count: 0,
        money_in: 0,
        money_in_tx_count: 0,
        by_category: [],
        by_category_budgets: [],
        currencies: [],
      },
      this_month: {
        total: 0,
        tx_count: 0,
        money_in: 0,
        money_in_tx_count: 0,
        by_category: [],
        by_category_budgets: [],
      },
      // Conversion off, nothing converted, nothing reported as unconvertible.
      fx: {
        enabled: false,
        primary_currency: '',
        converted_currencies: [],
        approximate: false,
        unconverted: [],
      },
    });
  });

  it('reads the fx block and defaults it when absent', () => {
    const off = normalizeDashboardSnapshot({ period: { currencies: ['BND'] } }, 'BND');
    expect(off.fx.enabled).toBe(false);
    expect(off.fx.primary_currency).toBe('BND');

    const on = normalizeDashboardSnapshot(
      {
        fx: {
          enabled: true,
          primary_currency: 'BND',
          converted_currencies: ['USD'],
          approximate: true,
          unconverted: [{ currency: 'EUR', total: '25.00', tx_count: '1' }],
        },
      },
      'BND',
    );
    expect(on.fx.enabled).toBe(true);
    expect(on.fx.converted_currencies).toEqual(['USD']);
    expect(on.fx.approximate).toBe(true);
    expect(on.fx.unconverted).toEqual([{ currency: 'EUR', total: 25, tx_count: 1 }]);
  });

  it('coerces strings and keeps an explicit null category', () => {
    const snapshot = normalizeDashboardSnapshot({
      period: {
        total: '10.00',
        tx_count: '2',
        by_category: [{ category_id: null, total: '10.00' }],
        currencies: ['BND'],
      },
      this_month: { total: '4.00', tx_count: 1, by_category: [{ category_id: 'A', total: '4.00' }] },
    });
    expect(snapshot.period.total).toBe(10);
    expect(snapshot.period.tx_count).toBe(2);
    expect(snapshot.period.by_category).toEqual([{ category_id: null, total: 10 }]);
    expect(snapshot.this_month.by_category).toEqual([{ category_id: 'A', total: 4 }]);
  });
});
