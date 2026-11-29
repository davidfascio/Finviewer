import { useMemo, useState } from 'react';
import { getCategoryLabel, getSubcategoryLabel } from '../data/categories';
import type { CurrencyCode, NormalizedTransaction } from '../types/finanzas';
import { formatMoney, formatMonthLabel, pickCurrencyValue } from '../utils/format';

interface SubcategoryTrendChartProps {
  transactions: NormalizedTransaction[];
  currency: CurrencyCode;
  rangeLabel: string;
  selectedCategoryId: string | null;
  selectedSubcategoryId: string | null;
  onSelectSubcategory: (categoryId: string | null, subcategoryId: string | null) => void;
}

interface SubcategorySeries {
  key: string;
  categoryId: string;
  subcategoryId: string;
  label: string;
  categoryLabel: string;
  color: string;
  totalAmount: number;
  monthlyValues: Record<string, number>;
}

const EXPENSE_LINE_PALETTE = [
  '#2563eb',
  '#0f766e',
  '#d97706',
  '#7c3aed',
  '#e11d48',
  '#0284c7',
  '#16a34a',
  '#ea580c',
  '#4f46e5',
  '#0d9488',
  '#ca8a04',
  '#9333ea',
  '#dc2626',
  '#059669',
  '#0369a1',
  '#64748b',
];

const INCOME_LINE_PALETTE = [
  '#059669',
  '#0d9488',
  '#16a34a',
  '#0284c7',
  '#10b981',
  '#0891b2',
  '#22c55e',
  '#65a30d',
  '#14b8a6',
  '#047857',
];

function formatCompactTick(value: number, currency: CurrencyCode): string {
  const abs = Math.abs(value);
  const symbol = currency === 'MXN' ? '$' : 'US$';
  if (abs >= 1000000) {
    return `${symbol}${(value / 1000000).toFixed(1)}M`;
  }
  if (abs >= 1000) {
    return `${symbol}${(value / 1000).toFixed(abs >= 10000 ? 0 : 1)}k`;
  }
  return `${symbol}${Math.round(value)}`;
}

interface SubcategoryLinePanelProps {
  title: string;
  subtitle: string;
  badgeText?: string;
  badgeTone?: 'positive' | 'neutral';
  ariaLabel: string;
  months: string[];
  series: SubcategorySeries[];
  currency: CurrencyCode;
  svgHeight: number;
  isIncome?: boolean;
  selectedCategoryId: string | null;
  selectedSubcategoryId: string | null;
  onSelectSubcategory: (categoryId: string | null, subcategoryId: string | null) => void;
}

function SubcategoryLinePanel({
  title,
  subtitle,
  badgeText,
  badgeTone = 'neutral',
  ariaLabel,
  months,
  series,
  currency,
  svgHeight,
  isIncome = false,
  selectedCategoryId,
  selectedSubcategoryId,
  onSelectSubcategory,
}: SubcategoryLinePanelProps) {
  const defaultTopKeys = useMemo(
    () => series.slice(0, 5).map((item) => item.key),
    [series],
  );

  // `null` indica usar el Top 5 por defecto; un array explícito guarda la selección manual del usuario.
  const [manualKeys, setManualKeys] = useState<string[] | null>(null);
  const [hoveredMonth, setHoveredMonth] = useState<string | null>(null);

  const visibleKeys = useMemo(() => {
    const validSet = new Set(series.map((s) => s.key));
    const base = manualKeys !== null ? manualKeys.filter((k) => validSet.has(k)) : defaultTopKeys;
    if (selectedCategoryId && selectedSubcategoryId) {
      const selectedPair = `${selectedCategoryId}::${selectedSubcategoryId}`;
      if (validSet.has(selectedPair) && !base.includes(selectedPair)) {
        return [selectedPair, ...base];
      }
    }
    return base;
  }, [manualKeys, defaultTopKeys, series, selectedCategoryId, selectedSubcategoryId]);

  const visibleSeries = useMemo(() => {
    const set = new Set(visibleKeys);
    return series.filter((s) => set.has(s.key));
  }, [series, visibleKeys]);

  const toggleSeriesKey = (key: string) => {
    setManualKeys((prev) => {
      const current = prev ?? defaultTopKeys;
      if (current.includes(key)) {
        return current.filter((item) => item !== key);
      }
      return [...current, key];
    });
  };

  if (months.length === 0 || series.length === 0) {
    return (
      <section className="card panel">
        <div className="panel__header">
          <div>
            <h2>{title}</h2>
            <p className="panel__subtitle">Sin movimientos para el rango actual.</p>
          </div>
        </div>
      </section>
    );
  }

  const svgWidth = Math.max(680, months.length * 76 + 96);
  const leftPad = 64;
  const rightPad = 24;
  const topPad = 18;
  const bottomPad = 34;
  const plotWidth = svgWidth - leftPad - rightPad;
  const plotHeight = svgHeight - topPad - bottomPad;

  const maxY = Math.max(
    ...visibleSeries.flatMap((s) => months.map((m) => Math.max(s.monthlyValues[m] ?? 0, 0))),
    1,
  );

  const getX = (monthIdx: number) => {
    if (months.length === 1) {
      return leftPad + plotWidth / 2;
    }
    return leftPad + (monthIdx / (months.length - 1)) * plotWidth;
  };

  const getY = (value: number) => {
    const clamped = Math.max(value, 0);
    return topPad + plotHeight - (clamped / maxY) * plotHeight;
  };

  const activeMonth =
    hoveredMonth && months.includes(hoveredMonth)
      ? hoveredMonth
      : months[months.length - 1];

  const activeMonthRows = visibleSeries
    .map((s) => ({
      series: s,
      value: s.monthlyValues[activeMonth] ?? 0,
    }))
    .sort((a, b) => b.value - a.value);

  const selectedPairKey =
    selectedCategoryId && selectedSubcategoryId
      ? `${selectedCategoryId}::${selectedSubcategoryId}`
      : null;

  return (
    <section className="card panel">
      <div className="panel__header">
        <div>
          <div className="subtrend-title-row">
            <h2>{title}</h2>
            {badgeText && (
              <span className={`pill pill--${badgeTone}`}>{badgeText}</span>
            )}
          </div>
          <p className="panel__subtitle">{subtitle}</p>
        </div>

        <div className="subtrend-actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setManualKeys(null)}
          >
            Top 5
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setManualKeys(series.map((s) => s.key))}
          >
            Todas ({series.length})
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setManualKeys([])}
          >
            Limpiar
          </button>
        </div>
      </div>

      <div className="subtrend-chips" role="group" aria-label={`Seleccionar subcategorías en ${title}`}>
        {series.map((item) => {
          const isVisible = visibleKeys.includes(item.key);
          const isPinned = selectedPairKey === item.key;

          return (
            <button
              key={item.key}
              type="button"
              className={`subtrend-chip ${isVisible ? 'subtrend-chip--active' : ''} ${
                isPinned ? 'subtrend-chip--pinned' : ''
              }`}
              onClick={() => toggleSeriesKey(item.key)}
              onDoubleClick={() =>
                onSelectSubcategory(
                  isPinned ? null : item.categoryId,
                  isPinned ? null : item.subcategoryId,
                )
              }
              title={`${item.label} (${item.categoryLabel}) · Total: ${formatMoney(item.totalAmount, currency)}. Clic para mostrar/ocultar; doble clic para filtrar la tabla.`}
            >
              <span
                className="dot"
                style={{
                  backgroundColor: isVisible ? item.color : 'var(--border-strong)',
                }}
              />
              <span>{item.label}</span>
              <span className="subtrend-chip__total tabular-nums">
                {formatCompactTick(item.totalAmount, currency)}
              </span>
            </button>
          );
        })}
      </div>

      {visibleSeries.length === 0 ? (
        <p className="empty-state">
          Activa al menos una subcategoría arriba para visualizar su evolución en el tiempo.
        </p>
      ) : (
        <>
          <div className="chart-scroll">
            <svg
              className="subtrend-svg"
              viewBox={`0 0 ${svgWidth} ${svgHeight}`}
              role="img"
              aria-label={ariaLabel}
              onMouseLeave={() => setHoveredMonth(null)}
            >
              {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
                const y = topPad + plotHeight * (1 - ratio);
                const tickValue = maxY * ratio;
                return (
                  <g key={ratio}>
                    <line
                      x1={leftPad}
                      x2={svgWidth - rightPad}
                      y1={y}
                      y2={y}
                      className="trend-svg__grid"
                    />
                    <text
                      x={leftPad - 8}
                      y={y + 4}
                      textAnchor="end"
                      className="subtrend-svg__ytick tabular-nums"
                    >
                      {formatCompactTick(tickValue, currency)}
                    </text>
                  </g>
                );
              })}

              {months.map((month, idx) => {
                const x = getX(idx);
                const colWidth =
                  months.length === 1 ? plotWidth : plotWidth / Math.max(months.length - 1, 1);
                const isHovered = activeMonth === month;

                return (
                  <g key={month}>
                    {isHovered && (
                      <line
                        x1={x}
                        x2={x}
                        y1={topPad}
                        y2={topPad + plotHeight}
                        className="subtrend-svg__crosshair"
                      />
                    )}
                    <rect
                      x={x - colWidth / 2}
                      y={topPad}
                      width={colWidth}
                      height={plotHeight + bottomPad}
                      fill="transparent"
                      className="subtrend-svg__hit"
                      onMouseEnter={() => setHoveredMonth(month)}
                      onClick={() => setHoveredMonth(month)}
                    />
                    <text
                      x={x}
                      y={topPad + plotHeight + 22}
                      textAnchor="middle"
                      className={`trend-svg__label ${
                        isHovered ? 'subtrend-svg__xlabel--active' : ''
                      }`}
                    >
                      {formatMonthLabel(month)}
                    </text>
                  </g>
                );
              })}

              {visibleSeries.map((s) => {
                const points = months.map((m, idx) => ({
                  month: m,
                  value: s.monthlyValues[m] ?? 0,
                  x: getX(idx),
                  y: getY(s.monthlyValues[m] ?? 0),
                }));

                const polylinePoints = points
                  .map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
                  .join(' ');

                const isDimmed =
                  selectedPairKey !== null &&
                  visibleSeries.some((vs) => vs.key === selectedPairKey) &&
                  selectedPairKey !== s.key;

                return (
                  <g
                    key={s.key}
                    className={isDimmed ? 'subtrend-series--dimmed' : undefined}
                  >
                    {points.length > 1 && (
                      <polyline
                        fill="none"
                        stroke={s.color}
                        strokeWidth={selectedPairKey === s.key ? 3.2 : 2.3}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        points={polylinePoints}
                      />
                    )}
                    {points.map((pt) => {
                      const isActivePt = pt.month === activeMonth;
                      return (
                        <circle
                          key={`${s.key}-${pt.month}`}
                          cx={pt.x}
                          cy={pt.y}
                          r={isActivePt ? 5 : 3.4}
                          fill={s.color}
                          className="subtrend-svg__dot"
                          onMouseEnter={() => setHoveredMonth(pt.month)}
                          onClick={() =>
                            onSelectSubcategory(
                              selectedPairKey === s.key ? null : s.categoryId,
                              selectedPairKey === s.key ? null : s.subcategoryId,
                            )
                          }
                        >
                          <title>
                            {`${s.label} (${formatMonthLabel(pt.month, true)}): ${isIncome ? '+' : ''}${formatMoney(pt.value, currency)}`}
                          </title>
                        </circle>
                      );
                    })}
                  </g>
                );
              })}
            </svg>
          </div>

          <div className="subtrend-readout tabular-nums">
            <span className="subtrend-readout__month">
              {formatMonthLabel(activeMonth, true)}
            </span>
            <div className="subtrend-readout__items">
              {activeMonthRows.map(({ series: s, value }) => (
                <span key={s.key} className="subtrend-readout__item">
                  <span className="dot" style={{ backgroundColor: s.color }} />
                  <span className="muted">{s.label}:</span>
                  <strong className={isIncome ? 'text-positive' : undefined}>
                    {formatMoney(value, currency)}
                  </strong>
                </span>
              ))}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

export function SubcategoryTrendChart({
  transactions,
  currency,
  rangeLabel,
  selectedCategoryId,
  selectedSubcategoryId,
  onSelectSubcategory,
}: SubcategoryTrendChartProps) {
  const { months, incomeSeries, expenseSeries } = useMemo(() => {
    const monthSet = new Set<string>();
    const incomeMap = new Map<
      string,
      {
        categoryId: string;
        subcategoryId: string;
        monthlyValues: Record<string, number>;
        totalAmount: number;
      }
    >();
    const expenseMap = new Map<
      string,
      {
        categoryId: string;
        subcategoryId: string;
        monthlyValues: Record<string, number>;
        totalAmount: number;
      }
    >();

    for (const tx of transactions) {
      if (tx.isExcludedFromSpend) {
        continue;
      }
      monthSet.add(tx.calendarMonth);
      const key = `${tx.categoryId}::${tx.subcategoryId}`;
      const amount = pickCurrencyValue(tx.amountMxn, tx.amountUsd, currency);

      if (tx.amountNative < 0) {
        const mag = Math.abs(amount);
        let entry = incomeMap.get(key);
        if (!entry) {
          entry = {
            categoryId: tx.categoryId,
            subcategoryId: tx.subcategoryId,
            monthlyValues: {},
            totalAmount: 0,
          };
          incomeMap.set(key, entry);
        }
        entry.monthlyValues[tx.calendarMonth] =
          (entry.monthlyValues[tx.calendarMonth] ?? 0) + mag;
        entry.totalAmount += mag;
      } else if (tx.amountNative > 0) {
        let entry = expenseMap.get(key);
        if (!entry) {
          entry = {
            categoryId: tx.categoryId,
            subcategoryId: tx.subcategoryId,
            monthlyValues: {},
            totalAmount: 0,
          };
          expenseMap.set(key, entry);
        }
        entry.monthlyValues[tx.calendarMonth] =
          (entry.monthlyValues[tx.calendarMonth] ?? 0) + amount;
        entry.totalAmount += amount;
      }
    }

    const sortedMonths = Array.from(monthSet).sort();

    const sortedIncome: SubcategorySeries[] = Array.from(incomeMap.entries())
      .map(([key, item]) => ({
        key,
        categoryId: item.categoryId,
        subcategoryId: item.subcategoryId,
        label: getSubcategoryLabel(item.categoryId, item.subcategoryId),
        categoryLabel: getCategoryLabel(item.categoryId),
        color: '#059669',
        totalAmount: item.totalAmount,
        monthlyValues: item.monthlyValues,
      }))
      .filter((item) => item.totalAmount > 0)
      .sort((a, b) => b.totalAmount - a.totalAmount)
      .map((item, idx) => ({
        ...item,
        color: INCOME_LINE_PALETTE[idx % INCOME_LINE_PALETTE.length],
      }));

    const sortedExpenses: SubcategorySeries[] = Array.from(expenseMap.entries())
      .map(([key, item]) => ({
        key,
        categoryId: item.categoryId,
        subcategoryId: item.subcategoryId,
        label: getSubcategoryLabel(item.categoryId, item.subcategoryId),
        categoryLabel: getCategoryLabel(item.categoryId),
        color: '#2563eb',
        totalAmount: item.totalAmount,
        monthlyValues: item.monthlyValues,
      }))
      .filter((item) => item.totalAmount > 0)
      .sort((a, b) => b.totalAmount - a.totalAmount)
      .map((item, idx) => ({
        ...item,
        color: EXPENSE_LINE_PALETTE[idx % EXPENSE_LINE_PALETTE.length],
      }));

    return {
      months: sortedMonths,
      incomeSeries: sortedIncome,
      expenseSeries: sortedExpenses,
    };
  }, [transactions, currency]);

  const hasIncome = incomeSeries.length > 0;
  const hasExpenses = expenseSeries.length > 0;
  const svgHeight = hasIncome && hasExpenses ? 225 : 270;

  if (!hasIncome && !hasExpenses) {
    return (
      <section className="card panel">
        <div className="panel__header">
          <div>
            <h2>Evolución por subcategoría vs. Tiempo</h2>
            <p className="panel__subtitle">Sin movimientos para el rango actual.</p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <div className="subtrend-stack">
      {hasIncome && (
        <SubcategoryLinePanel
          title="Ingresos y abonos vs. Tiempo"
          subtitle={`Evolución mensual de ingresos, depósitos y reembolsos por subcategoría (${rangeLabel}).`}
          badgeText="Ingresos / Abonos"
          badgeTone="positive"
          ariaLabel="Gráfica de líneas de ingresos y abonos por subcategoría a través del tiempo"
          months={months}
          series={incomeSeries}
          currency={currency}
          svgHeight={svgHeight}
          isIncome
          selectedCategoryId={selectedCategoryId}
          selectedSubcategoryId={selectedSubcategoryId}
          onSelectSubcategory={onSelectSubcategory}
        />
      )}

      {hasExpenses && (
        <SubcategoryLinePanel
          title="Gasto por subcategoría vs. Tiempo"
          subtitle={`Evolución mensual de cargos y gastos por subcategoría (${rangeLabel}). Selecciona o combina rubros para comparar.`}
          badgeText={hasIncome ? 'Cargos / Gastos' : undefined}
          badgeTone="neutral"
          ariaLabel="Gráfica de líneas de gasto por subcategoría a través del tiempo"
          months={months}
          series={expenseSeries}
          currency={currency}
          svgHeight={svgHeight}
          selectedCategoryId={selectedCategoryId}
          selectedSubcategoryId={selectedSubcategoryId}
          onSelectSubcategory={onSelectSubcategory}
        />
      )}
    </div>
  );
}
