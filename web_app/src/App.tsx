import { useEffect, useMemo, useState } from 'react';
import { CategoryBreakdownPanel } from './components/CategoryBreakdownPanel';
import { FileLoaderBar } from './components/FileLoaderBar';
import { InvestmentPanel } from './components/InvestmentPanel';
import { KpiCards } from './components/KpiCards';
import { MonthlyTrendChart } from './components/MonthlyTrendChart';
import type { MonthlyChartDatum } from './components/MonthlyTrendChart';
import { MsiPlansPanel } from './components/MsiPlansPanel';
import { SubcategoryTrendChart } from './components/SubcategoryTrendChart';
import { TransactionsTable } from './components/TransactionsTable';
import type { RawTransaction } from './parsers/types';
import type {
  AccountId,
  ConsolidatedFinanceDataset,
  CurrencyCode,
  InvestmentMonthlySummary,
  MsiActivePlanSummary,
  NormalizedTransaction,
} from './types/finanzas';
import {
  computeFilteredMetrics,
  formatMonthLabel,
  pickCurrencyValue,
} from './utils/format';

type ThemeMode = 'light' | 'dark';

const THEME_STORAGE_KEY = 'finviewer-theme';

function getInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {
    // Ignora restricciones de storage en navegadores privados
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function deriveActiveMsiPlansForTransactions(
  transactions: NormalizedTransaction[],
  referenceFxRate: number,
): MsiActivePlanSummary[] {
  // Solo considera activos los planes presentes en el último corte dentro del rango seleccionado.
  const latestStatementByAccount = new Map<AccountId, string>();
  for (const tx of transactions) {
    const prev = latestStatementByAccount.get(tx.accountId);
    if (!prev || tx.statementMonth > prev) {
      latestStatementByAccount.set(tx.accountId, tx.statementMonth);
    }
  }

  const latestByPlan = new Map<string, NormalizedTransaction>();
  for (const tx of transactions) {
    if (!tx.msi?.isMsi || !tx.msi.planId) {
      continue;
    }
    const existing = latestByPlan.get(tx.msi.planId);
    const txInst = tx.msi.currentInstallment ?? 0;
    const prevInst = existing?.msi?.currentInstallment ?? 0;
    if (
      !existing ||
      tx.statementMonth > existing.statementMonth ||
      (tx.statementMonth === existing.statementMonth && txInst > prevInst)
    ) {
      latestByPlan.set(tx.msi.planId, tx);
    }
  }

  const plans: MsiActivePlanSummary[] = [];
  for (const [planId, tx] of latestByPlan.entries()) {
    const msi = tx.msi;
    if (!msi) {
      continue;
    }
    const latestStmt = latestStatementByAccount.get(tx.accountId);
    if (latestStmt && tx.statementMonth < latestStmt) {
      continue;
    }
    const remainingInstallments = msi.remainingInstallments ?? 0;
    const remainingNative = msi.remainingBalance ?? 0;
    if (remainingInstallments <= 0 || remainingNative <= 0.005) {
      continue;
    }
    const remainingMxn =
      tx.currency === 'USD' ? remainingNative * referenceFxRate : remainingNative;
    const remainingUsd =
      tx.currency === 'USD' ? remainingNative : remainingNative / referenceFxRate;

    plans.push({
      planId,
      accountId: tx.accountId,
      merchantNormalized: tx.merchantNormalized,
      categoryId: tx.categoryId,
      subcategoryId: tx.subcategoryId,
      originalPurchaseDate: msi.originalPurchaseDate,
      currency: tx.currency,
      originalTotalAmount: msi.originalTotalAmount,
      monthlyInstallmentAmount: Math.round(Math.abs(tx.amountNative) * 100) / 100,
      currentInstallment: msi.currentInstallment ?? 1,
      totalInstallments: msi.totalInstallments ?? 1,
      remainingInstallments,
      remainingBalanceNative: Math.round(remainingNative * 100) / 100,
      remainingBalanceMxn: Math.round(remainingMxn * 100) / 100,
      remainingBalanceUsd: Math.round(remainingUsd * 100) / 100,
      lastSeenMonth: tx.calendarMonth,
    });
  }

  return plans;
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [dataset, setDataset] = useState<ConsolidatedFinanceDataset | null>(null);
  const [rawTransactions, setRawTransactions] = useState<RawTransaction[]>([]);
  const [investmentSummaries, setInvestmentSummaries] = useState<InvestmentMonthlySummary[]>([]);
  const [loadedFileNames, setLoadedFileNames] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadWarnings, setLoadWarnings] = useState<string[]>([]);
  const [sessionVersion, setSessionVersion] = useState(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignora restricciones de storage
    }
  }, [theme]);

  const [currency, setCurrency] = useState<CurrencyCode>('MXN');
  const [accountFilter, setAccountFilter] = useState<AccountId | 'ALL'>('ALL');
  const [startMonth, setStartMonth] = useState<string>('');
  const [endMonth, setEndMonth] = useState<string>('');
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [selectedSubcategoryId, setSelectedSubcategoryId] = useState<string | null>(null);

  const availableMonths = useMemo(() => {
    if (!dataset) {
      return [];
    }
    const months = new Set<string>();
    for (const tx of dataset.transactions) {
      months.add(tx.calendarMonth);
    }
    for (const inv of dataset.investmentSummaries ?? []) {
      months.add(inv.calendarMonth);
    }
    return Array.from(months).sort();
  }, [dataset]);

  const firstAvailableMonth = availableMonths[0] ?? '';
  const lastAvailableMonth = availableMonths[availableMonths.length - 1] ?? '';
  const effectiveStart = startMonth || firstAvailableMonth;
  const effectiveEnd = endMonth || lastAvailableMonth;
  const isFullRange =
    !availableMonths.length ||
    (effectiveStart === firstAvailableMonth && effectiveEnd === lastAvailableMonth);

  const accountTransactions = useMemo(() => {
    if (!dataset) {
      return [];
    }
    if (accountFilter === 'ALL') {
      return dataset.transactions;
    }
    return dataset.transactions.filter((tx) => tx.accountId === accountFilter);
  }, [dataset, accountFilter]);

  const periodTransactions = useMemo(() => {
    if (!effectiveStart || !effectiveEnd) {
      return accountTransactions;
    }
    return accountTransactions.filter(
      (tx) => tx.calendarMonth >= effectiveStart && tx.calendarMonth <= effectiveEnd,
    );
  }, [accountTransactions, effectiveStart, effectiveEnd]);

  const periodMetrics = useMemo(
    () => computeFilteredMetrics(periodTransactions),
    [periodTransactions],
  );

  const monthlyChartData = useMemo<MonthlyChartDatum[]>(() => {
    const byMonth = new Map<string, NormalizedTransaction[]>();
    for (const tx of periodTransactions) {
      const list = byMonth.get(tx.calendarMonth) ?? [];
      list.push(tx);
      byMonth.set(tx.calendarMonth, list);
    }

    return Array.from(byMonth.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, txs]) => {
        const m = computeFilteredMetrics(txs);
        return {
          calendarMonth: month,
          newCharges: pickCurrencyValue(m.newChargesMxn, m.newChargesUsd, currency),
          msiInstallments: pickCurrencyValue(m.msiInstallmentsMxn, m.msiInstallmentsUsd, currency),
          gross: pickCurrencyValue(m.grossMxn, m.grossUsd, currency),
          refunds: pickCurrencyValue(m.refundsMxn, m.refundsUsd, currency),
          net: pickCurrencyValue(m.netMxn, m.netUsd, currency),
          transactionCount: m.spendTransactionCount,
        };
      });
  }, [periodTransactions, currency]);

  const filteredInvestments = useMemo(() => {
    const all = dataset?.investmentSummaries ?? [];
    if (all.length === 0) {
      return [];
    }
    if (accountFilter !== 'ALL' && accountFilter !== 'nafin_inversion') {
      return [];
    }
    if (!effectiveStart || !effectiveEnd) {
      return all;
    }
    return all.filter(
      (item) => item.calendarMonth >= effectiveStart && item.calendarMonth <= effectiveEnd,
    );
  }, [dataset, accountFilter, effectiveStart, effectiveEnd]);

  const filteredMsiPlans = useMemo(() => {
    if (!dataset) {
      return [];
    }
    if (!isFullRange) {
      return deriveActiveMsiPlansForTransactions(
        periodTransactions,
        dataset.referenceFxRateMxnPerUsd,
      );
    }
    if (accountFilter === 'ALL') {
      return dataset.activeMsiPlans;
    }
    return dataset.activeMsiPlans.filter((plan) => plan.accountId === accountFilter);
  }, [dataset, accountFilter, isFullRange, periodTransactions]);

  const clearCategorySelection = () => {
    setSelectedCategoryId(null);
    setSelectedSubcategoryId(null);
  };

  const handleStartMonthChange = (nextStart: string) => {
    setStartMonth(nextStart);
    if (effectiveEnd && nextStart > effectiveEnd) {
      setEndMonth(nextStart);
    }
    clearCategorySelection();
  };

  const handleEndMonthChange = (nextEnd: string) => {
    setEndMonth(nextEnd);
    if (effectiveStart && nextEnd < effectiveStart) {
      setStartMonth(nextEnd);
    }
    clearCategorySelection();
  };

  const handleResetFullRange = () => {
    setStartMonth(firstAvailableMonth);
    setEndMonth(lastAvailableMonth);
    clearCategorySelection();
  };

  const handleChartMonthClick = (month: string) => {
    if (effectiveStart === month && effectiveEnd === month) {
      handleResetFullRange();
    } else {
      setStartMonth(month);
      setEndMonth(month);
      clearCategorySelection();
    }
  };

  const handleSelectAccount = (account: AccountId | 'ALL') => {
    setAccountFilter(account);
    clearCategorySelection();
  };

  const handleCleanup = () => {
    setDataset(null);
    setRawTransactions([]);
    setInvestmentSummaries([]);
    setLoadedFileNames([]);
    setLoadError(null);
    setLoadWarnings([]);
    setCurrency('MXN');
    setAccountFilter('ALL');
    setStartMonth('');
    setEndMonth('');
    clearCategorySelection();
    setSessionVersion((v) => v + 1);
  };

  const handleFilesMerged = (
    nextDataset: ConsolidatedFinanceDataset,
    mergedRaw: RawTransaction[],
    mergedInvestments: InvestmentMonthlySummary[],
    addedFileNames: string[],
    warnings: string[],
  ) => {
    const monthSet = new Set<string>(nextDataset.transactions.map((t) => t.calendarMonth));
    for (const inv of nextDataset.investmentSummaries ?? []) {
      monthSet.add(inv.calendarMonth);
    }
    const months = Array.from(monthSet).sort();
    const hadPreviousData = dataset !== null;

    setDataset(nextDataset);
    setRawTransactions(mergedRaw);
    setInvestmentSummaries(mergedInvestments);
    setLoadedFileNames((prev) => Array.from(new Set([...prev, ...addedFileNames])));
    setLoadError(null);
    setLoadWarnings(warnings);

    if (!hadPreviousData) {
      setCurrency(nextDataset.baseCurrency ?? 'MXN');
      setAccountFilter('ALL');
      setStartMonth(months[0] ?? '');
      setEndMonth(months[months.length - 1] ?? '');
      clearCategorySelection();
    } else if (isFullRange) {
      // Si el usuario estaba viendo el periodo completo, expandimos automáticamente el rango
      // para incluir los meses recién agregados.
      setStartMonth(months[0] ?? '');
      setEndMonth(months[months.length - 1] ?? '');
    }

    setSessionVersion((v) => v + 1);
  };

  const periodLabel = (() => {
    if (!effectiveStart || !effectiveEnd) {
      return 'Sin periodo';
    }
    if (effectiveStart === effectiveEnd) {
      return formatMonthLabel(effectiveStart, true);
    }
    if (isFullRange) {
      return `${formatMonthLabel(effectiveStart)} – ${formatMonthLabel(effectiveEnd)} (${availableMonths.length} meses)`;
    }
    return `${formatMonthLabel(effectiveStart)} – ${formatMonthLabel(effectiveEnd)}`;
  })();

  const rangeKey = `${effectiveStart}_${effectiveEnd}`;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar__brand">
          <div className="brand-mark" aria-hidden="true">
            FV
          </div>
          <div>
            <h1>Finviewer</h1>
            <p>Consolidador financiero personal · Chase + BBVA Oro/Débito + Inversión NAFIN</p>
          </div>
        </div>

        <div className="topbar__controls">
          <div className="segmented" role="group" aria-label="Tema de color">
            <button
              type="button"
              className={`segmented__btn ${theme === 'light' ? 'segmented__btn--active' : ''}`}
              onClick={() => setTheme('light')}
              aria-pressed={theme === 'light'}
            >
              Claro
            </button>
            <button
              type="button"
              className={`segmented__btn ${theme === 'dark' ? 'segmented__btn--active' : ''}`}
              onClick={() => setTheme('dark')}
              aria-pressed={theme === 'dark'}
            >
              Oscuro
            </button>
          </div>

          <div className="segmented" role="group" aria-label="Moneda de visualización">
            <button
              type="button"
              className={`segmented__btn ${currency === 'MXN' ? 'segmented__btn--active' : ''}`}
              onClick={() => setCurrency('MXN')}
              disabled={!dataset}
            >
              MXN
            </button>
            <button
              type="button"
              className={`segmented__btn ${currency === 'USD' ? 'segmented__btn--active' : ''}`}
              onClick={() => setCurrency('USD')}
              disabled={!dataset}
            >
              USD
            </button>
          </div>

          <select
            className="input-control"
            aria-label="Filtrar por cuenta"
            value={accountFilter}
            onChange={(e) => handleSelectAccount(e.target.value as AccountId | 'ALL')}
            disabled={!dataset}
          >
            <option value="ALL">Todas las cuentas</option>
            <option value="amazon_chase">Amazon Chase (USD)</option>
            <option value="bbva_oro">Tarjeta Oro BBVA (MXN)</option>
            <option value="bbva_debito">Cuenta Débito BBVA (MXN)</option>
            <option value="nafin_inversion">Inversión NAFIN (MXN)</option>
          </select>

          <div className="month-range" role="group" aria-label="Rango de meses a desplegar">
            <span className="month-range__label">De</span>
            <select
              className="input-control month-range__select"
              aria-label="Mes inicial"
              value={effectiveStart}
              onChange={(e) => handleStartMonthChange(e.target.value)}
              disabled={!dataset || availableMonths.length === 0}
            >
              {availableMonths.length === 0 ? (
                <option value="">Inicio</option>
              ) : (
                availableMonths.map((month) => (
                  <option key={month} value={month}>
                    {formatMonthLabel(month)}
                  </option>
                ))
              )}
            </select>

            <span className="month-range__label">a</span>
            <select
              className="input-control month-range__select"
              aria-label="Mes final"
              value={effectiveEnd}
              onChange={(e) => handleEndMonthChange(e.target.value)}
              disabled={!dataset || availableMonths.length === 0}
            >
              {availableMonths.length === 0 ? (
                <option value="">Fin</option>
              ) : (
                availableMonths.map((month) => (
                  <option key={month} value={month}>
                    {formatMonthLabel(month)}
                  </option>
                ))
              )}
            </select>

            {dataset && !isFullRange && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={handleResetFullRange}
                title="Mostrar todos los meses disponibles"
              >
                Todo
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="main-content">
        <FileLoaderBar
          dataset={dataset}
          existingRawTransactions={rawTransactions}
          existingInvestmentSummaries={investmentSummaries}
          loadedFileNames={loadedFileNames}
          errorMessage={loadError}
          warnings={loadWarnings}
          onFilesMerged={handleFilesMerged}
          onError={(message) => setLoadError(message)}
          onCleanup={handleCleanup}
        />

        {dataset ? (
          <>
            <KpiCards
              currency={currency}
              periodLabel={periodLabel}
              accountFilter={accountFilter}
              grossMxn={periodMetrics.grossMxn}
              refundsMxn={periodMetrics.refundsMxn}
              netMxn={periodMetrics.netMxn}
              grossUsd={periodMetrics.grossUsd}
              refundsUsd={periodMetrics.refundsUsd}
              netUsd={periodMetrics.netUsd}
              newChargesMxn={periodMetrics.newChargesMxn}
              msiInstallmentsMxn={periodMetrics.msiInstallmentsMxn}
              newChargesUsd={periodMetrics.newChargesUsd}
              msiInstallmentsUsd={periodMetrics.msiInstallmentsUsd}
              spendTransactionCount={periodMetrics.spendTransactionCount}
              byAccount={periodMetrics.byAccount}
              accounts={dataset.accounts}
              activeMsiPlans={filteredMsiPlans}
              referenceFxRate={dataset.referenceFxRateMxnPerUsd}
            />

            {filteredInvestments.length > 0 && (
              <InvestmentPanel
                summaries={filteredInvestments}
                currency={currency}
                referenceFxRate={dataset.referenceFxRateMxnPerUsd}
                rangeLabel={periodLabel}
                isFullRange={isFullRange}
                onSelectMonth={handleChartMonthClick}
              />
            )}

            <MonthlyTrendChart
              data={monthlyChartData}
              currency={currency}
              isFullRange={isFullRange}
              rangeLabel={periodLabel}
              onSelectMonth={handleChartMonthClick}
              onResetRange={handleResetFullRange}
            />

            <div className="dashboard-grid dashboard-grid--subcategories">
              <CategoryBreakdownPanel
                key={`cat-${sessionVersion}-${rangeKey}-${accountFilter}`}
                categories={periodMetrics.categories}
                currency={currency}
                selectedCategoryId={selectedCategoryId}
                selectedSubcategoryId={selectedSubcategoryId}
                onSelectFilter={(categoryId, subcategoryId) => {
                  setSelectedCategoryId(categoryId);
                  setSelectedSubcategoryId(subcategoryId);
                }}
              />

              <SubcategoryTrendChart
                key={`subtrend-${sessionVersion}-${rangeKey}-${accountFilter}`}
                transactions={periodTransactions}
                currency={currency}
                rangeLabel={periodLabel}
                selectedCategoryId={selectedCategoryId}
                selectedSubcategoryId={selectedSubcategoryId}
                onSelectSubcategory={(categoryId, subcategoryId) => {
                  setSelectedCategoryId(categoryId);
                  setSelectedSubcategoryId(subcategoryId);
                }}
              />
            </div>

            <MsiPlansPanel
              plans={filteredMsiPlans}
              currency={currency}
              periodLabel={isFullRange ? null : periodLabel}
            />

            <TransactionsTable
              key={`tx-${sessionVersion}-${rangeKey}-${accountFilter}`}
              transactions={periodTransactions}
              currency={currency}
              selectedCategoryId={selectedCategoryId}
              selectedSubcategoryId={selectedSubcategoryId}
              onClearCategoryFilter={clearCategorySelection}
            />
          </>
        ) : (
          <section className="card empty-dashboard">
            <h2>Listo para cargar tus estados de cuenta</h2>
            <p>
              No hay gastos de ejemplo precargados. Sube directamente uno o varios archivos{' '}
              <code>.pdf</code> de <strong>Amazon Chase</strong>,{' '}
              <strong>Tarjeta Oro BBVA</strong>, <strong>Cuenta Débito BBVA</strong> y/o{' '}
              <strong>Inversión NAFIN (CETESDirecto)</strong>, o un <code>consolidado.json</code>{' '}
              usando el botón superior o arrastrándolos a la zona de carga.
            </p>
            <div className="empty-dashboard__steps">
              <div>
                <strong>1. Selecciona PDFs o JSON</strong>
                <span>
                  Puedes elegir varios meses y ambas tarjetas al mismo tiempo (también desde Android
                  o Google Drive).
                </span>
              </div>
              <div>
                <strong>2. Procesamiento 100% local</strong>
                <span>
                  Los PDFs se leen y consolidan directamente en tu navegador sin enviar archivos a
                  ningún servidor.
                </span>
              </div>
              <div>
                <strong>3. Exporta si quieres</strong>
                <span>
                  Usa <strong>Descargar JSON</strong> para guardar el consolidado y{' '}
                  <strong>Limpiar datos</strong> cuando termines.
                </span>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

export default App;
