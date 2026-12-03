import Ionicons from '@expo/vector-icons/Ionicons';
import { Link, useFocusEffect, useRouter, useScrollToTop } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { PieChart } from 'react-native-gifted-charts';
import { Card, Button, Field, Muted, Sheet, Title, WheelPicker } from '@/components/ui';
import { monthKeyOf, resolveBudget } from '@/lib/budget';
import { fitFontSize } from '@/lib/fitText';
import {
  bruneiDayKey,
  bruneiMonthKey,
  formatMonthName,
} from '@/lib/format';
import { kvGet } from '@/lib/kvStore';
import {
  useBudgets,
  useCategories,
  useDashboardSnapshot,
  useDeleteMonthBudget,
  useFxRates,
  useMonthBudgets,
  useProfile,
  useSaveMonthBudget,
  useSubscriptions,
  usePullToRefresh,
} from '@/lib/queries';
import { maybeOverspendAlert, syncScheduledNotifications } from '@/lib/notifications';
import {
  dismissSetupCard,
  getCompletedSteps,
  isSetupCardDismissed,
  nextIncompleteStep,
  onboardedKey,
  SETUP_STEP_COUNT,
} from '@/lib/onboarding';
import { usePrivacy } from '@/lib/privacy';
import { usePrimaryCurrency } from '@/lib/primaryCurrency';
import { useSession } from '@/lib/session';
import {
  cycleLabel,
  dueLabel,
  mergeSubscriptions,
  monthlyTotal,
} from '@/lib/subscriptions';
import { themedStyles, useTheme } from '@/lib/theme';

const REMAINING_KEY = '__remaining__';

/** Stable empty list, so `useMemo` below is not invalidated every render when
 *  conversion is off (a fresh `[]` literal would be a new dependency each time). */
const EMPTY_CURRENCIES: string[] = [];

// Month wheel: index 0 = full year, indices 1–12 = specific month
const MONTH_ITEMS = [
  'All year',
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const YEAR_COUNT = 6;

/**
 * Fits the amount string on one line inside the donut's inner circle.
 * innerRadius=78 → usable text width ≈ 130px. SF Pro / Roboto Bold
 * tabular-nums chars are ~0.61× the font size wide.
 */
function donutFontSize(str: string): number {
  const usableWidth = 130;
  const charWidthRatio = 0.61;
  return Math.max(11, Math.min(22, Math.floor(usableWidth / (str.length * charWidthRatio))));
}

interface Slice {
  key: string;
  name: string;
  value: number;
  color: string;
  isRemaining: boolean;
}

export default function Dashboard() {
  const styles = useStyles();
  const { colors } = useTheme();
  const router = useRouter();
  const { session } = useSession();
  const scrollRef = useRef<ScrollViewInstance>(null);
  // Re-tapping the active Dashboard tab returns to the top, like the big apps.
  useScrollToTop(scrollRef as unknown as Parameters<typeof useScrollToTop>[0]);
  // Optimistic: assume set up, so the card never flashes for existing users.
  const [onboarded, setOnboarded] = useState(true);
  const [cardDismissed, setCardDismissed] = useState(true);
  const [setupSteps, setSetupSteps] = useState<number[]>([]);

  // On focus, not just on mount: the flag and the step ticks are written on
  // the setup screen, so a card read once at mount would still be advertising
  // "step 3 of 5" after the user came back having finished all five.
  useFocusEffect(
    useCallback(() => {
      const uid = session?.user.id;
      if (!uid) return;
      let live = true;
      void (async () => {
        const [flag, dismissed, steps] = await Promise.all([
          kvGet(onboardedKey(uid)),
          isSetupCardDismissed(uid),
          getCompletedSteps(uid),
        ]);
        if (!live) return;
        setOnboarded(flag === '1');
        setCardDismissed(dismissed);
        setSetupSteps(steps);
      })();
      return () => {
        live = false;
      };
    }, [session?.user.id]),
  );

  // Capture setup is the reason to use this app, so the prompt stays — but as
  // a card the user can dismiss for good, not a gate.
  const showSetupCard = !onboarded && !cardDismissed;
  const setupResumeAt = nextIncompleteStep(setupSteps);

  async function dismissSetup() {
    setCardDismissed(true);
    if (session?.user.id) await dismissSetupCard(session.user.id);
  }

  const { currency: primaryCurrency, convertOthers } = usePrimaryCurrency();
  const profile = useProfile();
  const categories = useCategories();
  const budgets = useBudgets();
  const subscriptions = useSubscriptions();
  const { refreshing, onRefresh } = usePullToRefresh();
  const { hidden, toggle, money, pair } = usePrivacy();

  // ---- Period filter -------------------------------------------------------
  const thisMonthKey = bruneiMonthKey(Date.now());
  const nowYear = Number(thisMonthKey.slice(0, 4));
  const nowMonth = Number(thisMonthKey.slice(5, 7));

  // Year wheel: YEAR_COUNT years ending at nowYear
  const yearItems = useMemo(
    () => Array.from({ length: YEAR_COUNT }, (_, i) => String(nowYear - (YEAR_COUNT - 1) + i)),
    [nowYear],
  );
  const [periodYearIdx, setPeriodYearIdx] = useState(YEAR_COUNT - 1); // current year
  const [periodMonthIdx, setPeriodMonthIdx] = useState(nowMonth);     // 1–12, or 0 = all year

  const isYearMode = periodMonthIdx === 0;
  const selectedYear = Number(yearItems[periodYearIdx]);

  // One request for the whole numeric surface of this screen: the selected
  // period's category totals and currency list, plus the current month's
  // category totals for budget progress. Before migration 27 this was a paged
  // download of a year of rows, a second download for this month, and a
  // group-by over the account's entire history. `month = 0` is "all year",
  // matching the wheel's position.
  const snapshot = useDashboardSnapshot(
    selectedYear,
    isYearMode ? 0 : periodMonthIdx,
    primaryCurrency,
    convertOthers,
  );

  const periodTitle = isYearMode
    ? yearItems[periodYearIdx]
    : formatMonthName(`${selectedYear}-${String(periodMonthIdx).padStart(2, '0')}-01`);

  // ---- Data queries -------------------------------------------------------
  const [pickerOpen, setPickerOpen] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [budgetDraft, setBudgetDraft] = useState('');
  // Measured card widths, so the amounts are sized to the space they actually
  // have rather than assuming a screen width.
  const [budgetCardW, setBudgetCardW] = useState(0);
  const [spentCardW, setSpentCardW] = useState(0);
  const [remainingCardW, setRemainingCardW] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  // The multi-currency note below the donut. Collapsed by default: it is
  // standing context, not news, and three lines of it under the chart pulled
  // the eye away from the donut and legend every single time the tab opened.
  const [currencyNoteOpen, setCurrencyNoteOpen] = useState(false);

  const userId = session?.user.id;

  const thisMonthData = snapshot.data?.this_month;
  const income = profile.data?.monthly_income == null ? null : Number(profile.data.monthly_income);
  const incomeCurrency = profile.data?.monthly_income_currency ?? 'BND';
  // Money actually recorded this period. Refunds are deliberately not included
  // — they already reduce spending, and counting them here would improve the
  // figure twice.
  const recordedMoneyIn = Number(snapshot.data?.period.money_in ?? 0);
  const monthRecordedMoneyIn = Number(thisMonthData?.money_in ?? 0);

  // ---- Budget for the selected month --------------------------------------
  // The wheel selects the month, so the budget follows it. A year view has no
  // annual budget. Recorded In is deliberately not consulted: a salary is not a
  // spending cap, and showing one in a card labelled "Budget" was the confusing
  // part of the old fallback.
  const budgetMonth = monthKeyOf(selectedYear, isYearMode ? 1 : periodMonthIdx);
  const monthBudgets = useMonthBudgets();
  const monthOverride = isYearMode
    ? null
    : (monthBudgets.data ?? []).find((row) => row.month.slice(0, 10) === budgetMonth) ?? null;
  // Rates are only needed when a budget was entered in another currency; the
  // table is small but there is no reason to fetch it for the common case.
  const budgetNeedsFx = [...(monthBudgets.data ?? []).map((r) => r.currency), incomeCurrency].some(
    (c) => c.toUpperCase() !== primaryCurrency.toUpperCase(),
  );
  const budgetFx = useFxRates(budgetNeedsFx);
  const budget = useMemo(
    () =>
      isYearMode
        ? { source: 'none' as const, amount: null, currency: primaryCurrency, unconverted: null, approximate: false }
        : resolveBudget({
            month: budgetMonth,
            override: monthOverride,
            defaultAmount: income,
            defaultCurrency: incomeCurrency,
            primaryCurrency,
            fx: budgetFx.data ?? new Map(),
          }),
    [isYearMode, budgetMonth, monthOverride, income, incomeCurrency, primaryCurrency, budgetFx.data],
  );
  const incomeBase = budget.amount;

  // One short line saying where the Budget card's figure came from. Without it
  // the card said "Budget" whether the number was a figure set for the month or
  // a default set three screens away.
  const budgetHint = isYearMode
    ? null
    : budget.unconverted !== null
      ? 'Not converted'
      : budget.source === 'month'
        ? 'Set by you'
        : budget.source === 'default'
          ? 'From Settings'
          : 'Tap to set one';

  const saveMonthBudget = useSaveMonthBudget();
  const deleteMonthBudget = useDeleteMonthBudget();
  function openBudgetSheet() {
    setBudgetDraft(monthOverride === null ? '' : String(Number(monthOverride.amount)));
    saveMonthBudget.reset();
    deleteMonthBudget.reset();
    setBudgetOpen(true);
  }
  const budgetDraftValue = Number(budgetDraft);
  const budgetDraftValid =
    budgetDraft.trim() !== '' && Number.isFinite(budgetDraftValue) && budgetDraftValue > 0;

  // Currencies recorded in the period that the donut leaves out because they
  // are not the primary one. The RPC reports their presence without totalling
  // them, so this is still one query. With conversion on, a currency is only
  // "left out" if it could not be priced — the rest are inside the total.
  const fx = snapshot.data?.fx;
  const convertedCurrencies = fx?.enabled ? fx.converted_currencies : EMPTY_CURRENCIES;
  const excludedCurrencies = useMemo(
    () =>
      (snapshot.data?.period.currencies ?? [])
        .filter((c) => c !== primaryCurrency && !convertedCurrencies.includes(c))
        .sort(),
    [snapshot.data, primaryCurrency, convertedCurrencies],
  );

  // ---- Hero donut: category spend vs income / period ----------------------
  const donut = useMemo(() => {
    const named = (snapshot.data?.period.by_category ?? [])
      .map((c) => {
        const catIndex = c.category_id === null ? -1 : (categories.data?.findIndex((x) => x.id === c.category_id) ?? -1);
        const cat = catIndex >= 0 ? categories.data![catIndex] : undefined;
        return {
          key: c.category_id ?? 'uncategorized',
          name: c.category_id === null ? 'Uncategorized' : (cat?.name ?? 'Unknown'),
          dbColor: c.category_id === null ? null : (cat?.color ?? null),
          catIndex,
          value: Number(c.total),
        };
      })
      .sort((a, b) => b.value - a.value);
    const spent = Number(snapshot.data?.period.total ?? 0);
    const slices: Slice[] = named.slice(0, 5).map((c) => ({
      key: c.key,
      name: c.name,
      value: c.value,
      color: c.dbColor ?? colors.chartCategories[Math.max(c.catIndex, 0) % colors.chartCategories.length]!,
      isRemaining: false,
    }));
    const rest = named.slice(5);
    if (rest.length > 0) {
      slices.push({
        key: '__other__',
        name: 'Other',
        value: rest.reduce((s, c) => s + c.value, 0),
        color: colors.chartOther,
        isRemaining: false,
      });
    }
    const remaining = incomeBase !== null ? incomeBase - spent : null;
    if (remaining !== null && remaining > 0) {
      slices.push({
        key: REMAINING_KEY,
        name: 'Remaining',
        value: remaining,
        color: colors.border,
        isRemaining: true,
      });
    }
    return { slices, spent, remaining };
  }, [snapshot.data, categories.data, colors, incomeBase, isYearMode]);

  // Once spending passes the budget the grey Remaining slice disappears, so the
  // ring totals spending rather than the budget. The centre has to agree with
  // that: show the month's total spent, with the overage as context, instead of
  // leading with a residual that starts again from zero.
  const overBudget = donut.remaining !== null && donut.remaining < 0;

  const selectedSlice = donut.slices.find((s) => s.key === selected) ?? null;
  const pctBase = incomeBase !== null ? incomeBase : donut.spent;

  function toggleSelect(key: string) {
    setSelected((cur) => (cur === key ? null : key));
  }

  // ---- Budget progress (the month the wheel is on) -------------------------
  // This used to read `this_month`, which the snapshot always resolves to the
  // current month — and only when the current month is inside the selected
  // period. Park the wheel on an older month and every bar read zero while the
  // transactions were plainly listed below. A monthly category budget only
  // means something for a single month, so "All year" has none.
  const budgetProgress = useMemo(() => {
    if (isYearMode || !budgets.data?.length) {
      return { items: [], hiddenCurrencies: new Set<string>() };
    }
    const spentByCategory = new Map<string, number>();
    // Budget progress honours its own switch: a row can leave the donut and
    // still count against the category budget, or the other way round.
    for (const c of snapshot.data?.period.by_category_budgets ?? []) {
      if (c.category_id === null) continue;
      spentByCategory.set(c.category_id, Number(c.total));
    }
    const hiddenCurrencies = new Set<string>();
    const items = budgets.data
      .filter((b) => {
        if (b.currency !== primaryCurrency) { hiddenCurrencies.add(b.currency); return false; }
        return true;
      })
      .map((b) => {
        const cat = categories.data?.find((c) => c.id === b.category_id);
        return {
          id: b.id,
          name: cat?.name ?? 'Unknown',
          color: cat?.color ?? colors.chartOther,
          spent: spentByCategory.get(b.category_id) ?? 0,
          limit: Number(b.amount),
        };
      })
      .sort((a, b) => b.spent / b.limit - a.spent / a.limit);
    return { items, hiddenCurrencies };
  }, [isYearMode, budgets.data, snapshot.data, categories.data, colors, primaryCurrency]);

  // Declared subscriptions only. Detected clusters are not subscriptions — see
  // the Subscriptions screen for the same decision.
  // Cancelled rows are dropped here rather than at the total: they are excluded
  // from the figure either way, and listing what you no longer pay for under a
  // monthly cost reads as a contradiction. They stay on the full screen.
  const subscriptionItems = useMemo(
    () =>
      mergeSubscriptions(subscriptions.data ?? [], [], bruneiDayKey(Date.now())).filter(
        (i) => i.status !== 'cancelled',
      ),
    [subscriptions.data],
  );
  const subsMonthlyTotal = monthlyTotal(subscriptionItems, primaryCurrency);

  useEffect(() => {
    if (!userId || snapshot.isLoading) return;
    void syncScheduledNotifications({
      userId,
      spentThisMonth: Number(thisMonthData?.total ?? 0),
      income: monthRecordedMoneyIn > 0 ? monthRecordedMoneyIn : income,
    });
  }, [userId, thisMonthData, income, monthRecordedMoneyIn, snapshot.isLoading]);

  useEffect(() => {
    if (!userId || budgetProgress.items.length === 0) return;
    void maybeOverspendAlert(userId, budgetProgress.items);
  }, [userId, budgetProgress]);

  // The cards carry the period on its own line, so they name the month rather
  // than saying "this month": the wheel can be parked on an older month, and a
  // card that says "this month" while showing August is simply wrong.
  const saved = incomeBase !== null ? incomeBase - donut.spent : null;
  // Nothing left means nothing left, including when the overage is large, so
  // the percentage is clamped rather than allowed to go negative.
  const budgetLeftPct =
    saved !== null && incomeBase !== null && incomeBase > 0
      ? Math.max(0, Math.round((saved / incomeBase) * 100))
      : null;

  // ---- Stat strip text and sizes ------------------------------------------
  // The amount has to read in full: "BND 99,999.99", five figures plus cents.
  // Sizing is computed from the measured card width (see lib/fitText.ts), not
  // from adjustsFontSizeToFit, which react-native-web ignores.
  const budgetValueText = isYearMode
    ? money(recordedMoneyIn, primaryCurrency)
    : budget.amount !== null
      ? money(budget.amount, primaryCurrency)
      : budget.unconverted !== null
        ? money(budget.unconverted.amount, budget.unconverted.currency)
        : 'Not set';
  const spentValueText = money(donut.spent, primaryCurrency);
  const remainingValueText =
    !isYearMode && saved !== null
      ? saved < 0
        ? `${money(Math.abs(saved), primaryCurrency)} over`
        : money(saved, primaryCurrency)
      : '—';
  const valueFit = (text: string, width: number) => fitFontSize(text, width, { base: 16, min: 12 });

  return (
    <>
    <ScrollView
      ref={scrollRef}
      style={styles.screen}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
    >
      {/* ---- Capture setup: prominent, resumable, dismissible ---- */}
      {showSetupCard ? (
        <View
          style={[styles.captureBanner, { backgroundColor: colors.primary + '18', borderColor: colors.primary + '40' }]}
        >
          <Pressable
            style={styles.captureBannerMain}
            onPress={() => router.push('/(tabs)/settings/shortcut-setup')}
          >
            <Ionicons name="flash-outline" size={15} color={colors.primary} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.captureBannerText, { color: colors.primary }]}>
                {setupResumeAt && setupSteps.length > 0
                  ? `Finish automatic capture, step ${setupResumeAt} of ${SETUP_STEP_COUNT}`
                  : 'Set up automatic capture. Every bank SMS logs itself'}
              </Text>
              <Text style={[styles.captureBannerSub, { color: colors.primary }]}>
                {setupSteps.length > 0 ? 'Your progress is saved' : 'About 5 minutes, one time'}
              </Text>
            </View>
            <Ionicons name="chevron-forward" size={14} color={colors.primary} />
          </Pressable>
          <Pressable
            onPress={dismissSetup}
            hitSlop={10}
            accessibilityLabel="Dismiss capture setup prompt"
          >
            <Ionicons name="close" size={16} color={colors.primary} />
          </Pressable>
        </View>
      ) : null}

      {/* ---- Hero: interactive donut + period wheels ---- */}
      <Card>
        <View style={styles.heroHeader}>
          <Pressable onPress={() => setPickerOpen(true)} style={styles.periodPill} hitSlop={8}>
            <Text style={styles.periodPillText}>{periodTitle}</Text>
            <Ionicons name="chevron-down" size={14} color={colors.muted} />
          </Pressable>
          <View style={styles.heroActions}>
            <Pressable onPress={toggle} hitSlop={8} accessibilityLabel={hidden ? 'Show amounts' : 'Hide amounts'}>
              <Ionicons name={hidden ? 'eye-off' : 'eye'} size={22} color={colors.muted} />
            </Pressable>
          </View>
        </View>

        {donut.slices.length > 0 ? (
          <View style={styles.heroWrap}>
            <PieChart
              data={donut.slices.map((s) => ({
                value: s.value,
                color: s.color,
                focused: s.key === selected,
                onPress: () => toggleSelect(s.key),
              }))}
              donut
              sectionAutoFocus
              radius={110}
              innerRadius={78}
              focusedPieIndex={selected === null ? -1 : donut.slices.findIndex((s) => s.key === selected)}
              strokeWidth={3}
              strokeColor={colors.card}
              innerCircleColor={colors.card}
              centerLabelComponent={() => (
                <Pressable style={styles.center} onPress={() => setSelected(null)}>
                  {selectedSlice ? (
                    <>
                      <Text style={styles.centerLabel} numberOfLines={1}>
                        {selectedSlice.name}
                      </Text>
                      {(() => { const s = money(selectedSlice.value, primaryCurrency); return <Text style={[styles.centerValue, { fontSize: donutFontSize(s) }]} numberOfLines={1} adjustsFontSizeToFit>{s}</Text>; })()}
                      <Muted>
                        {pctBase > 0
                          ? `${Math.round((selectedSlice.value / pctBase) * 100)}% of ${incomeBase !== null ? 'budget' : 'spending'}`
                          : ''}
                      </Muted>
                    </>
                  ) : incomeBase !== null ? (
                    <>
                      <Text style={styles.centerLabel}>{overBudget ? 'Spent' : 'Remaining'}</Text>
                      {(() => {
                        const amount = overBudget ? donut.spent : Math.abs(donut.remaining ?? 0);
                        const s = money(amount, primaryCurrency);
                        return <Text style={[styles.centerValue, { fontSize: donutFontSize(s) }]} numberOfLines={1} adjustsFontSizeToFit>{s}</Text>;
                      })()}
                      {/* The overage is not repeated here: the Remaining card
                          carries it, and two places saying "over" made the
                          centre read as a warning instead of a total. */}
                      <Muted>{`of ${money(incomeBase, primaryCurrency)}`}</Muted>
                    </>
                  ) : (
                    <>
                      <Text style={styles.centerLabel}>Spent</Text>
                      {(() => { const s = money(donut.spent, primaryCurrency); return <Text style={[styles.centerValue, { fontSize: donutFontSize(s) }]} numberOfLines={1} adjustsFontSizeToFit>{s}</Text>; })()}
                      <Muted>{periodTitle}</Muted>
                    </>
                  )}
                </Pressable>
              )}
            />
            <View style={styles.legend}>
              {donut.slices.map((s) => (
                <Pressable
                  key={s.key}
                  onPress={() => toggleSelect(s.key)}
                  style={[styles.legendRow, selected === s.key && styles.legendRowActive]}
                >
                  <View style={[styles.legendDot, { backgroundColor: s.color }]} />
                  <Text
                    style={[styles.legendName, s.isRemaining && { color: colors.muted }]}
                    numberOfLines={1}
                  >
                    {s.name}
                  </Text>
                  <Text style={styles.legendValue}>{money(s.value, primaryCurrency)}</Text>
                </Pressable>
              ))}
            </View>
            {income === null && recordedMoneyIn === 0 && !isYearMode && primaryCurrency === 'BND' ? (
              <Link href="/(tabs)/settings" asChild>
                <Pressable>
                  <Muted>Record In, or set your monthly budget in Settings, to see what's remaining →</Muted>
                </Pressable>
              </Link>
            ) : null}
          </View>
        ) : (
          <View style={styles.emptyState}>
            <Muted>No spending this {isYearMode ? 'year' : 'month'} yet.</Muted>
            <Muted>Capture a bank message or add one manually.</Muted>
          </View>
        )}
        {fx?.unavailable ? (
          <View style={styles.currencyNote}>
            <View style={styles.currencyNoteHead}>
              <Ionicons name="alert-circle-outline" size={14} color={colors.muted} />
              <Muted>Currency conversion is not available yet</Muted>
            </View>
            <View style={styles.currencyNoteBody}>
              <Muted>
                {`The database update that supplies exchange rates has not been applied, so these totals show ${primaryCurrency} only.`}
              </Muted>
            </View>
          </View>
        ) : fx && convertedCurrencies.length > 0 ? (
          <View style={styles.currencyNote}>
            {/* Same collapsed-by-default shape as the old "only BND" note: the
                headline is the fact, the workings are one tap away. */}
            <Pressable
              onPress={() => setCurrencyNoteOpen((o) => !o)}
              style={styles.currencyNoteHead}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityState={{ expanded: currencyNoteOpen }}
              accessibilityLabel={`${convertedCurrencies.join(' and ')} converted to ${primaryCurrency}. ${currencyNoteOpen ? 'Collapse' : 'Expand'} for details.`}
            >
              <Ionicons name="information-circle-outline" size={14} color={colors.muted} />
              <Muted>{`${convertedCurrencies.join(' and ')} converted`}</Muted>
              <Ionicons
                name={currencyNoteOpen ? 'chevron-up' : 'chevron-down'}
                size={14}
                color={colors.muted}
              />
            </Pressable>
            {currencyNoteOpen ? (
              <View style={styles.currencyNoteBody}>
                <Muted>
                  {`Totals include ${convertedCurrencies.join(' and ')} at monthly reference rates, so they are an estimate rather than the exact amount your card was charged.`}
                </Muted>
                {fx.approximate ? (
                  <Muted>
                    A rate from an earlier month was used where this month&apos;s rate is not
                    published yet.
                  </Muted>
                ) : null}
                {fx.unconverted.length > 0 ? (
                  <Muted>
                    {`${fx.unconverted.map((u) => u.currency).join(' and ')} could not be converted, so ${
                      fx.unconverted.length === 1 ? 'it is' : 'they are'
                    } not included in these totals.`}
                  </Muted>
                ) : null}
                <Link href="/(tabs)/settings/appearance" asChild>
                  <Pressable hitSlop={6}>
                    <Text style={styles.currencyNoteLink}>
                      Change this in Settings &gt; Appearance →
                    </Text>
                  </Pressable>
                </Link>
              </View>
            ) : null}
          </View>
        ) : excludedCurrencies.length > 0 ? (
          <View style={styles.currencyNote}>
            {/* Header carries the one fact worth reading at a glance; the
                explanation and the way to change it sit behind the chevron. */}
            <Pressable
              onPress={() => setCurrencyNoteOpen((o) => !o)}
              style={styles.currencyNoteHead}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityState={{ expanded: currencyNoteOpen }}
              accessibilityLabel={`Only ${primaryCurrency} shown. ${currencyNoteOpen ? 'Collapse' : 'Expand'} for details.`}
            >
              <Ionicons name="information-circle-outline" size={14} color={colors.muted} />
              <Muted>{`Only ${primaryCurrency} shown`}</Muted>
              <Ionicons
                name={currencyNoteOpen ? 'chevron-up' : 'chevron-down'}
                size={14}
                color={colors.muted}
              />
            </Pressable>
            {currencyNoteOpen ? (
              <View style={styles.currencyNoteBody}>
                <Muted>{`You also have ${excludedCurrencies.join(' and ')} transactions recorded, which the donut above leaves out.`}</Muted>
                <Muted>
                  Turn on &ldquo;Convert other currencies&rdquo; in Settings to include them.
                </Muted>
                {/* Its own Link, not the whole block: with the block tappable,
                    a tap meant to collapse the note navigated to Settings. */}
                <Link href="/(tabs)/settings/appearance" asChild>
                  <Pressable hitSlop={6}>
                    <Text style={styles.currencyNoteLink}>
                      Change your primary currency in Settings &gt; Appearance →
                    </Text>
                  </Pressable>
                </Link>
              </View>
            ) : null}
          </View>
        ) : null}
      </Card>

      {/* ---- Stat strip: Budget and Spent side by side, Remaining full width.
              Remaining needs the extra room for "% of budget left", and the
              half-width cards give the amounts enough space to stay at 16px
              even for BND 99,999.99. ---- */}
      <View style={styles.statRow}>
        <Card style={styles.statCard}>
          <Pressable
            onPress={isYearMode ? undefined : openBudgetSheet}
            disabled={isYearMode}
            accessibilityRole={isYearMode ? undefined : 'button'}
            accessibilityLabel={isYearMode ? undefined : `Set the budget for ${periodTitle}`}
          >
            <View onLayout={(e) => setBudgetCardW(Math.round(e.nativeEvent.layout.width))}>
              <Muted>{isYearMode ? 'In' : 'Budget'}</Muted>
              <Text style={styles.statPeriod}>{periodTitle}</Text>
              <Text
                style={[styles.statValue, { fontSize: valueFit(budgetValueText, budgetCardW) }]}
                numberOfLines={1}
              >
                {budgetValueText}
              </Text>
              {budgetHint !== null ? (
                <Text style={styles.statNote} numberOfLines={1}>
                  {budgetHint}
                </Text>
              ) : null}
            </View>
          </Pressable>
        </Card>
        <Card style={styles.statCard}>
          <View onLayout={(e) => setSpentCardW(Math.round(e.nativeEvent.layout.width))}>
            <Muted>{isYearMode ? 'Out' : 'Spent'}</Muted>
            <Text style={styles.statPeriod}>{periodTitle}</Text>
            <Text
              style={[styles.statValue, { fontSize: valueFit(spentValueText, spentCardW) }]}
              numberOfLines={1}
            >
              {spentValueText}
            </Text>
          </View>
        </Card>
      </View>

      <Card style={styles.statCard}>
        <View onLayout={(e) => setRemainingCardW(Math.round(e.nativeEvent.layout.width))}>
          <Muted>Remaining</Muted>
          <Text style={styles.statPeriod}>{periodTitle}</Text>
          <Text
            style={[
              styles.statValue,
              saved !== null && saved < 0 && { color: colors.danger },
              { fontSize: valueFit(remainingValueText, remainingCardW) },
            ]}
            numberOfLines={1}
          >
            {remainingValueText}
          </Text>
          {!isYearMode && saved !== null && budgetLeftPct !== null ? (
            <Text style={styles.statNote} numberOfLines={1}>
              {`${budgetLeftPct}% of budget left`}
            </Text>
          ) : null}
        </View>
      </Card>

      {/* ---- Budgets for the month the wheel is on ---- */}
      {budgetProgress.items.length > 0 || budgetProgress.hiddenCurrencies.size > 0 ? (
        <Card>
          <View style={styles.budgetTitleRow}>
            <Title>Budgets</Title>
            <Muted>{periodTitle}</Muted>
          </View>
          {budgetProgress.items.map((b) => {
            const ratio = b.limit > 0 ? b.spent / b.limit : 0;
            const over = ratio > 1;
            return (
              <View key={b.id} style={styles.budgetRow}>
                <View style={styles.budgetHeader}>
                  <View style={[styles.legendDot, { backgroundColor: b.color }]} />
                  <Text style={styles.legendName} numberOfLines={1}>
                    {b.name}
                  </Text>
                  <Text style={[styles.budgetAmounts, over && { color: colors.danger }]}>
                    {pair(b.spent, b.limit, primaryCurrency)}
                  </Text>
                </View>
                <View style={styles.budgetTrack}>
                  <View
                    style={[
                      styles.budgetFill,
                      {
                        width: `${Math.min(ratio, 1) * 100}%`,
                        backgroundColor: over ? colors.danger : ratio > 0.85 ? colors.warning : colors.primary,
                      },
                    ]}
                  />
                </View>
                {over ? <Muted>{`Over by ${money(b.spent - b.limit, primaryCurrency)}`}</Muted> : null}
              </View>
            );
          })}
          {budgetProgress.hiddenCurrencies.size > 0 ? (
            <Link href="/(tabs)/settings/appearance" asChild>
              <Pressable style={{ marginTop: 8 }}>
                <Muted>{`You have budgets in ${[...budgetProgress.hiddenCurrencies].join(' and ')} that are not shown here.`}</Muted>
                <Muted>Switch your primary currency in Settings &gt; Appearance to view them.</Muted>
              </Pressable>
            </Link>
          ) : null}
        </Card>
      ) : null}

      {/* ---- Subscriptions: what the user declared ---- */}
      <Card>
        <Pressable onPress={() => router.push('/subscriptions')} style={styles.subsHeader}>
          <View style={{ flex: 1 }}>
            <Title>Subscriptions</Title>
          </View>
          <Text style={styles.subsTotal}>{`${money(subsMonthlyTotal, primaryCurrency)}/mo`}</Text>
          <Ionicons name="chevron-forward" size={18} color={colors.muted} style={{ marginLeft: 4 }} />
        </Pressable>
        {subscriptionItems.length === 0 ? (
          <Muted>
            Nothing recorded yet. Add what you subscribe to and it will be here whenever you forget
            what you are paying for.
          </Muted>
        ) : (
          <View style={{ marginTop: 4 }}>
            {subscriptionItems.slice(0, 5).map((item) => (
              <View key={item.key} style={styles.recurringRow}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={styles.legendName} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Muted>
                    {/* No due date is the common case for something you
                        recorded without knowing its billing day — saying so
                        adds nothing, so the cycle stands alone. */}
                    {[
                      cycleLabel(item.cycle, item.cycleDays),
                      ...(item.nextDueOn ? [`due ${dueLabel(item.daysUntilDue)}`] : []),
                    ].join(' · ')}
                  </Muted>
                </View>
                <Text style={styles.legendValue}>{money(item.amount, item.currency)}</Text>
              </View>
            ))}
          </View>
        )}
        <Pressable onPress={() => router.push('/subscriptions')} hitSlop={8}>
          <Text style={styles.subsLink}>
            {subscriptionItems.length > 5
              ? `View all ${subscriptionItems.length} →`
              : 'Manage subscriptions →'}
          </Text>
        </Pressable>
      </Card>
    </ScrollView>

    {/* Period picker sheet */}
    <Sheet visible={pickerOpen} onClose={() => setPickerOpen(false)} title="Select period">
      <View key={pickerOpen ? 'open' : 'closed'} style={styles.wheelsRow}>
        <View style={styles.wheelCol}>
          <WheelPicker
            items={MONTH_ITEMS}
            selectedIndex={periodMonthIdx}
            onSelect={setPeriodMonthIdx}
          />
        </View>
        <View style={styles.wheelDivider} />
        <View style={styles.wheelColNarrow}>
          <WheelPicker
            items={yearItems}
            selectedIndex={periodYearIdx}
            onSelect={setPeriodYearIdx}
          />
        </View>
      </View>
    </Sheet>

    {/* Budget for the month the wheel is showing */}
    <Sheet visible={budgetOpen} onClose={() => setBudgetOpen(false)} title={`Budget · ${periodTitle}`}>
      <Muted>
        {monthOverride !== null
          ? `${periodTitle} has its own budget. Remove it to go back to your monthly budget.`
          : budget.unconverted !== null
            ? `Your monthly budget of ${money(budget.unconverted.amount, budget.unconverted.currency)} from Settings can't be converted to ${primaryCurrency} yet.`
            : budget.amount !== null
              ? `${periodTitle} uses your monthly budget of ${money(budget.amount, primaryCurrency)} from Settings.`
              : `No budget for ${periodTitle} yet. Set one here, or add a monthly budget in Settings.`}
      </Muted>
      <View style={{ marginTop: 12 }}>
        <Field
          label={`Amount (${primaryCurrency})`}
          value={budgetDraft}
          onChangeText={setBudgetDraft}
          placeholder={income !== null ? `e.g. ${Number(income)}` : 'e.g. 500'}
          keyboardType="decimal-pad"
        />
        <Button
          label="Save for this month"
          onPress={() =>
            saveMonthBudget.mutate(
              { month: budgetMonth, amount: budgetDraftValue, currency: primaryCurrency },
              { onSuccess: () => setBudgetOpen(false) },
            )
          }
          disabled={!budgetDraftValid}
          busy={saveMonthBudget.isPending}
        />
        {monthOverride !== null ? (
          <Button
            label="Use the monthly budget instead"
            variant="secondary"
            onPress={() =>
              deleteMonthBudget.mutate(budgetMonth, { onSuccess: () => setBudgetOpen(false) })
            }
            busy={deleteMonthBudget.isPending}
            style={{ marginTop: 8 }}
          />
        ) : null}
        {saveMonthBudget.error ? <Muted>{saveMonthBudget.error.message}</Muted> : null}
        {deleteMonthBudget.error ? <Muted>{deleteMonthBudget.error.message}</Muted> : null}
      </View>
    </Sheet>
    </>
  );
}

const useStyles = themedStyles((colors) => ({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, maxWidth: 720, width: '100%', alignSelf: 'center' },
  captureBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginBottom: 12,
  },
  captureBannerMain: { flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 },
  captureBannerSub: { fontSize: 11, opacity: 0.8, marginTop: 1 },
  captureBannerText: { flex: 1, fontSize: 13, fontWeight: '600' },
  heroHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 },
  heroActions: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  periodPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 2,
  },
  periodPillText: { fontSize: 18, fontWeight: '700', color: colors.text },
  wheelsRow: { flexDirection: 'row', alignItems: 'stretch', marginVertical: 8 },
  wheelCol: { flex: 3 },
  wheelColNarrow: { flex: 2 },
  wheelDivider: { width: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginVertical: 8 },
  emptyState: { alignItems: 'center', gap: 6, paddingVertical: 16 },
  heroWrap: { alignItems: 'center', gap: 16 },
  center: { alignItems: 'center', width: 148 },
  centerLabel: { color: colors.muted, fontSize: 13, fontWeight: '600', textAlign: 'center' },
  centerValue: { fontSize: 15, fontWeight: '800', color: colors.text, marginVertical: 2, textAlign: 'center', width: 140, fontVariant: ['tabular-nums'] as const },
  legend: { alignSelf: 'stretch', gap: 2 },
  legendRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  legendRowActive: { backgroundColor: colors.primary + '28' },
  currencyNote: { marginTop: 10 },
  currencyNoteHead: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 2 },
  currencyNoteBody: { gap: 6, marginTop: 6, paddingLeft: 20 },
  currencyNoteLink: { color: colors.primary, fontSize: 13, lineHeight: 18 },
  legendDot: { width: 10, height: 10, borderRadius: 5 },
  legendName: { flex: 1, color: colors.text, fontSize: 13 },
  legendValue: { color: colors.muted, fontSize: 13, fontVariant: ['tabular-nums'] },
  statRow: { flexDirection: 'row', gap: 10 },
  statCard: { flex: 1, paddingVertical: 12, paddingHorizontal: 12 },
  statPeriod: { fontSize: 11, color: colors.muted, marginTop: 1 },
  statValue: { fontSize: 16, fontWeight: '800', color: colors.text, marginTop: 2 },
  statNote: { fontSize: 11, color: colors.muted, marginTop: 2 },
  budgetTitleRow: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 },
  budgetRow: { marginBottom: 12 },
  budgetHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 },
  budgetAmounts: { color: colors.text, fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] },
  budgetTrack: { height: 8, borderRadius: 4, backgroundColor: colors.border, overflow: 'hidden' },
  budgetFill: { height: '100%', borderRadius: 4 },
  recurringRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    // Matches the 8 that `legendRow` reserves on its right, so a subscription
    // amount and a donut-category amount end at the same x. The left stays
    // flush: the legend's extra inset there is its colour dot, which these
    // rows have no equivalent of.
    paddingRight: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  subsHeader: { flexDirection: 'row', alignItems: 'center' },
  subsTotal: {
    fontSize: 15,
    fontWeight: '800',
    color: colors.text,
    marginBottom: 8,
    fontVariant: ['tabular-nums'] as const,
  },
  subsLink: { color: colors.primary, fontWeight: '600', fontSize: 13, marginTop: 10 },
}));
