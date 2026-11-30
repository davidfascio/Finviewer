import { useMemo, useState } from 'react';
import { getCategoryLabel, getSubcategoryLabel } from '../data/categories';
import type { CurrencyCode, PurchaseChannel } from '../types/finanzas';
import { formatMoney, getChannelLabel, pickCurrencyValue } from '../utils/format';
import type { ComputedCategoryRow } from '../utils/format';

interface CategoryBreakdownPanelProps {
  categories: ComputedCategoryRow[];
  currency: CurrencyCode;
  selectedCategoryId: string | null;
  selectedSubcategoryId: string | null;
  onSelectFilter: (categoryId: string | null, subcategoryId: string | null) => void;
}

interface SubcategorySlice {
  key: string;
  categoryId: string;
  subcategoryId: string;
  label: string;
  categoryLabel: string;
  channel?: PurchaseChannel;
  gross: number;
  refunds: number;
  net: number;
  transactionCount: number;
  color: string;
}

const SLICE_PALETTE = [
  '#2563eb',
  '#0f766e',
  '#d97706',
  '#7c3aed',
  '#0284c7',
  '#16a34a',
  '#e11d48',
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

const INFLOW_PALETTE = [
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

type PieKind = 'expense' | 'inflow';

interface HoveredSliceState {
  kind: PieKind;
  key: string;
}

function polarToCartesian(cx: number, cy: number, radius: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + radius * Math.cos(rad),
    y: cy + radius * Math.sin(rad),
  };
}

function buildDonutArcPath(
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  startAngle: number,
  endAngle: number,
): string {
  // Evita arco degenerado cuando una sola subcategoría representa el 100%.
  const clampedEnd = endAngle - startAngle >= 359.99 ? startAngle + 359.99 : endAngle;
  const startOuter = polarToCartesian(cx, cy, outerR, clampedEnd);
  const endOuter = polarToCartesian(cx, cy, outerR, startAngle);
  const startInner = polarToCartesian(cx, cy, innerR, clampedEnd);
  const endInner = polarToCartesian(cx, cy, innerR, startAngle);
  const largeArcFlag = clampedEnd - startAngle <= 180 ? '0' : '1';

  return [
    `M ${startOuter.x.toFixed(2)} ${startOuter.y.toFixed(2)}`,
    `A ${outerR} ${outerR} 0 ${largeArcFlag} 0 ${endOuter.x.toFixed(2)} ${endOuter.y.toFixed(2)}`,
    `L ${endInner.x.toFixed(2)} ${endInner.y.toFixed(2)}`,
    `A ${innerR} ${innerR} 0 ${largeArcFlag} 1 ${startInner.x.toFixed(2)} ${startInner.y.toFixed(2)}`,
    'Z',
  ].join(' ');
}

export function CategoryBreakdownPanel({
  categories,
  currency,
  selectedCategoryId,
  selectedSubcategoryId,
  onSelectFilter,
}: CategoryBreakdownPanelProps) {
  const [hovered, setHovered] = useState<HoveredSliceState | null>(null);
  // Claves `${kind}::${slice.key}` ocultadas manualmente para dimensionar gastos fijos vs. eventuales.
  const [hiddenSet, setHiddenSet] = useState<Set<string>>(() => new Set());

  const makeHideId = (kind: PieKind, key: string) => `${kind}::${key}`;

  const toggleHidden = (kind: PieKind, key: string) => {
    const hideId = makeHideId(kind, key);
    setHiddenSet((prev) => {
      const next = new Set(prev);
      if (next.has(hideId)) {
        next.delete(hideId);
      } else {
        next.add(hideId);
      }
      return next;
    });
  };

  const allSlices = useMemo<SubcategorySlice[]>(() => {
    const flattened = categories.flatMap((cat) =>
      cat.subcategories.map((sub) => ({
        key: `${cat.categoryId}::${sub.subcategoryId}`,
        categoryId: cat.categoryId,
        subcategoryId: sub.subcategoryId,
        label: getSubcategoryLabel(cat.categoryId, sub.subcategoryId),
        categoryLabel: getCategoryLabel(cat.categoryId),
        channel: sub.channel,
        gross: pickCurrencyValue(sub.grossMxn, sub.grossUsd, currency),
        refunds: pickCurrencyValue(sub.refundsMxn, sub.refundsUsd, currency),
        net: pickCurrencyValue(sub.netMxn, sub.netUsd, currency),
        transactionCount: sub.transactionCount,
      })),
    );

    flattened.sort((a, b) => b.net - a.net || b.gross - a.gross);

    return flattened.map((item, idx) => ({
      ...item,
      color: SLICE_PALETTE[idx % SLICE_PALETTE.length],
    }));
  }, [categories, currency]);

  const positiveSlices = useMemo(
    () => allSlices.filter((slice) => slice.net > 0),
    [allSlices],
  );

  const inflowSlices = useMemo<SubcategorySlice[]>(
    () =>
      allSlices
        .filter((slice) => slice.refunds > 0)
        .sort((a, b) => b.refunds - a.refunds)
        .map((slice, idx) => ({
          ...slice,
          color: INFLOW_PALETTE[idx % INFLOW_PALETTE.length],
        })),
    [allSlices],
  );

  const visiblePositiveSlices = useMemo(
    () => positiveSlices.filter((slice) => !hiddenSet.has(makeHideId('expense', slice.key))),
    [positiveSlices, hiddenSet],
  );

  const visibleInflowSlices = useMemo(
    () => inflowSlices.filter((slice) => !hiddenSet.has(makeHideId('inflow', slice.key))),
    [inflowSlices, hiddenSet],
  );

  const hiddenExpenseCount = positiveSlices.length - visiblePositiveSlices.length;
  const hiddenInflowCount = inflowSlices.length - visibleInflowSlices.length;
  const totalHiddenCount = hiddenExpenseCount + hiddenInflowCount;

  const totalPositiveNet = useMemo(
    () => visiblePositiveSlices.reduce((sum, slice) => sum + slice.net, 0),
    [visiblePositiveSlices],
  );

  const totalInflows = useMemo(
    () => visibleInflowSlices.reduce((sum, slice) => sum + slice.refunds, 0),
    [visibleInflowSlices],
  );

  const expensePieGeometry = useMemo(() => {
    let cursorAngle = 0;
    return visiblePositiveSlices.map((slice) => {
      const share = totalPositiveNet > 0 ? slice.net / totalPositiveNet : 0;
      const sweep = share * 360;
      const startAngle = cursorAngle;
      const endAngle = cursorAngle + sweep;
      cursorAngle = endAngle;
      return {
        slice,
        share,
        startAngle,
        endAngle,
      };
    });
  }, [visiblePositiveSlices, totalPositiveNet]);

  const inflowPieGeometry = useMemo(() => {
    let cursorAngle = 0;
    return visibleInflowSlices.map((slice) => {
      const share = totalInflows > 0 ? slice.refunds / totalInflows : 0;
      const sweep = share * 360;
      const startAngle = cursorAngle;
      const endAngle = cursorAngle + sweep;
      cursorAngle = endAngle;
      return {
        slice,
        share,
        startAngle,
        endAngle,
      };
    });
  }, [visibleInflowSlices, totalInflows]);

  const selectedPairKey =
    selectedCategoryId && selectedSubcategoryId
      ? `${selectedCategoryId}::${selectedSubcategoryId}`
      : null;

  const activeExpenseKey =
    hovered?.kind === 'expense' ? hovered.key : selectedPairKey;
  const activeInflowKey =
    hovered?.kind === 'inflow' ? hovered.key : selectedPairKey;

  const activeExpenseSlice = useMemo(
    () => visiblePositiveSlices.find((item) => item.key === activeExpenseKey) ?? null,
    [visiblePositiveSlices, activeExpenseKey],
  );

  const activeInflowSlice = useMemo(
    () => visibleInflowSlices.find((item) => item.key === activeInflowKey) ?? null,
    [visibleInflowSlices, activeInflowKey],
  );

  const hasExpenses = positiveSlices.length > 0;
  const hasInflows = inflowSlices.length > 0;
  const hasTwoPies = hasExpenses && hasInflows;

  const handleToggleSlice = (slice: SubcategorySlice) => {
    const isSame =
      selectedCategoryId === slice.categoryId && selectedSubcategoryId === slice.subcategoryId;
    onSelectFilter(isSame ? null : slice.categoryId, isSame ? null : slice.subcategoryId);
  };

  return (
    <section className="card panel panel--pie">
      <div className="panel__header">
        <div>
          <h2>Desglose por subcategoría</h2>
          <p className="panel__subtitle">
            {hasTwoPies
              ? 'Ingresos/abonos (izquierda) y cargos/gastos (derecha). Desmarca casillas para ocultar rubros y recalcular el 100%.'
              : hasInflows && !hasExpenses
                ? 'Distribución porcentual de abonos, ingresos y reembolsos. Desmarca casillas para recalcular el pastel.'
                : 'Desmarca casillas para ocultar gastos eventuales y dimensionar el % real de tus gastos fijos.'}
          </p>
        </div>
        {(totalHiddenCount > 0 || selectedCategoryId) && (
          <div className="pie-header-actions">
            {totalHiddenCount > 0 && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setHiddenSet(new Set())}
              >
                Mostrar todas ({totalHiddenCount} {totalHiddenCount === 1 ? 'oculta' : 'ocultas'})
              </button>
            )}
            {selectedCategoryId && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => onSelectFilter(null, null)}
              >
                Limpiar filtro
              </button>
            )}
          </div>
        )}
      </div>

      {!hasExpenses && !hasInflows ? (
        <p className="empty-state">No hay transacciones para el filtro seleccionado.</p>
      ) : (
        <div className="pie-layout">
          <div className={`pie-charts-grid ${hasTwoPies ? 'pie-charts-grid--dual' : ''}`}>
            {hasInflows && (
              <div className="pie-chart-card">
                {hasTwoPies && (
                  <div className="pie-chart-card__title">
                    <span className="pill pill--positive">Ingresos / Abonos / Reemb.</span>
                  </div>
                )}
                <svg
                  className={`pie-svg ${hasTwoPies ? 'pie-svg--compact' : ''}`}
                  viewBox="0 0 240 240"
                  role="img"
                  aria-label="Gráfica de pastel de ingresos, abonos y reembolsos por subcategoría"
                >
                  {inflowPieGeometry.length === 0 ? (
                    <circle cx="120" cy="120" r="78" className="pie-empty-ring" />
                  ) : (
                    inflowPieGeometry.map(({ slice, share, startAngle, endAngle }) => {
                      const isSelected = selectedPairKey === slice.key;
                      const isHovered = hovered?.kind === 'inflow' && hovered.key === slice.key;
                      const outerR = isSelected || isHovered ? 104 : 98;
                      const innerR = 58;
                      const pathD = buildDonutArcPath(120, 120, outerR, innerR, startAngle, endAngle);

                      return (
                        <path
                          key={slice.key}
                          d={pathD}
                          fill={slice.color}
                          className={`pie-slice ${
                            activeInflowKey &&
                            activeInflowSlice &&
                            activeInflowKey !== slice.key
                              ? 'pie-slice--dimmed'
                              : ''
                          }`}
                          onMouseEnter={() => setHovered({ kind: 'inflow', key: slice.key })}
                          onMouseLeave={() => setHovered(null)}
                          onClick={() => handleToggleSlice(slice)}
                        >
                          <title>
                            {`${slice.label} (${slice.categoryLabel})\nIngresos/Abonos: -${formatMoney(slice.refunds, currency)} (${(share * 100).toFixed(1)}%)\n${slice.transactionCount} mov.`}
                          </title>
                        </path>
                      );
                    })
                  )}

                  <text x="120" y="109" textAnchor="middle" className="pie-center-label">
                    {activeInflowSlice
                      ? activeInflowSlice.label.length > 18
                        ? `${activeInflowSlice.label.slice(0, 17)}…`
                        : activeInflowSlice.label
                      : 'Ingresos / Abonos'}
                  </text>
                  <text
                    x="120"
                    y="128"
                    textAnchor="middle"
                    className="pie-center-value pie-center-value--positive"
                  >
                    {totalInflows > 0 || activeInflowSlice
                      ? `-${formatMoney(activeInflowSlice ? activeInflowSlice.refunds : totalInflows, currency)}`
                      : formatMoney(0, currency)}
                  </text>
                  <text x="120" y="144" textAnchor="middle" className="pie-center-sub">
                    {activeInflowSlice && totalInflows > 0
                      ? `${((activeInflowSlice.refunds / totalInflows) * 100).toFixed(1)}% · ${activeInflowSlice.transactionCount} mov.`
                      : hiddenInflowCount > 0
                        ? `${visibleInflowSlices.length}/${inflowSlices.length} visibles`
                        : `${inflowSlices.length} ${inflowSlices.length === 1 ? 'subcategoría' : 'subcategorías'}`}
                  </text>
                </svg>
              </div>
            )}

            {hasExpenses && (
              <div className="pie-chart-card">
                {hasTwoPies && (
                  <div className="pie-chart-card__title">
                    <span className="pill pill--neutral">Cargos / Gastos</span>
                  </div>
                )}
                <svg
                  className={`pie-svg ${hasTwoPies ? 'pie-svg--compact' : ''}`}
                  viewBox="0 0 240 240"
                  role="img"
                  aria-label="Gráfica de pastel de cargos y gastos por subcategoría"
                >
                  {expensePieGeometry.length === 0 ? (
                    <circle cx="120" cy="120" r="78" className="pie-empty-ring" />
                  ) : (
                    expensePieGeometry.map(({ slice, share, startAngle, endAngle }) => {
                      const isSelected = selectedPairKey === slice.key;
                      const isHovered = hovered?.kind === 'expense' && hovered.key === slice.key;
                      const outerR = isSelected || isHovered ? 104 : 98;
                      const innerR = 58;
                      const pathD = buildDonutArcPath(120, 120, outerR, innerR, startAngle, endAngle);

                      return (
                        <path
                          key={slice.key}
                          d={pathD}
                          fill={slice.color}
                          className={`pie-slice ${
                            activeExpenseKey &&
                            activeExpenseSlice &&
                            activeExpenseKey !== slice.key
                              ? 'pie-slice--dimmed'
                              : ''
                          }`}
                          onMouseEnter={() => setHovered({ kind: 'expense', key: slice.key })}
                          onMouseLeave={() => setHovered(null)}
                          onClick={() => handleToggleSlice(slice)}
                        >
                          <title>
                            {`${slice.label} (${slice.categoryLabel})\nNeto: ${formatMoney(slice.net, currency)} (${(share * 100).toFixed(1)}%)\n${slice.transactionCount} mov.`}
                          </title>
                        </path>
                      );
                    })
                  )}

                  <text x="120" y="109" textAnchor="middle" className="pie-center-label">
                    {activeExpenseSlice
                      ? activeExpenseSlice.label.length > 18
                        ? `${activeExpenseSlice.label.slice(0, 17)}…`
                        : activeExpenseSlice.label
                      : 'Cargos / Gastos'}
                  </text>
                  <text x="120" y="128" textAnchor="middle" className="pie-center-value">
                    {formatMoney(
                      activeExpenseSlice ? activeExpenseSlice.net : totalPositiveNet,
                      currency,
                    )}
                  </text>
                  <text x="120" y="144" textAnchor="middle" className="pie-center-sub">
                    {activeExpenseSlice && totalPositiveNet > 0
                      ? `${((activeExpenseSlice.net / totalPositiveNet) * 100).toFixed(1)}% · ${activeExpenseSlice.transactionCount} mov.`
                      : hiddenExpenseCount > 0
                        ? `${visiblePositiveSlices.length}/${positiveSlices.length} visibles`
                        : `${positiveSlices.length} subcategorías`}
                  </text>
                </svg>
              </div>
            )}
          </div>

          <div className="pie-legend-wrap">
            <ul className="pie-legend">
              {hasInflows && hasTwoPies && (
                <li className="pie-legend__section-label pie-legend__section-label--positive pie-legend__section-label--first">
                  Ingresos, abonos y reembolsos (
                  {hiddenInflowCount > 0
                    ? `${visibleInflowSlices.length}/${inflowSlices.length}`
                    : inflowSlices.length}
                  )
                </li>
              )}

              {inflowSlices.map((slice) => {
                const isHidden = hiddenSet.has(makeHideId('inflow', slice.key));
                const pct = !isHidden && totalInflows > 0 ? (slice.refunds / totalInflows) * 100 : 0;
                const isSelected = selectedPairKey === slice.key;

                return (
                  <li key={`inf-${slice.key}`} className="pie-legend__item">
                    <label
                      className="pie-legend__toggle"
                      title={
                        isHidden
                          ? `Mostrar ${slice.label} en el pastel`
                          : `Ocultar ${slice.label} del pastel y recalcular porcentajes`
                      }
                    >
                      <input
                        type="checkbox"
                        checked={!isHidden}
                        onChange={() => toggleHidden('inflow', slice.key)}
                        aria-label={`Incluir ${slice.label} en el pastel de ingresos`}
                      />
                    </label>
                    <button
                      type="button"
                      className={`pie-legend__row ${isSelected ? 'pie-legend__row--selected' : ''} ${
                        isHidden ? 'pie-legend__row--hidden' : ''
                      }`}
                      onMouseEnter={() => {
                        if (!isHidden) {
                          setHovered({ kind: 'inflow', key: slice.key });
                        }
                      }}
                      onMouseLeave={() => setHovered(null)}
                      onClick={() => handleToggleSlice(slice)}
                    >
                      <span className="pie-legend__left">
                        <span
                          className="dot"
                          style={{
                            backgroundColor: isHidden ? 'var(--border-strong)' : slice.color,
                          }}
                        />
                        <span className="pie-legend__titles">
                          <strong>{slice.label}</strong>
                          <span className="pie-legend__meta">
                            {slice.categoryLabel}
                            <span className="pill pill--positive">
                              {slice.net <= 0 ? 'Ingreso / Abono' : 'Reembolso'}
                            </span>
                          </span>
                        </span>
                      </span>

                      <span className="pie-legend__right tabular-nums text-positive">
                        <strong>-{formatMoney(slice.refunds, currency)}</strong>
                        <span className="muted">{isHidden ? 'Oculto' : `${pct.toFixed(1)}%`}</span>
                      </span>
                    </button>
                  </li>
                );
              })}

              {hasExpenses && hasTwoPies && (
                <li className="pie-legend__section-label pie-legend__section-label--divider">
                  Cargos y gastos (
                  {hiddenExpenseCount > 0
                    ? `${visiblePositiveSlices.length}/${positiveSlices.length}`
                    : positiveSlices.length}
                  )
                </li>
              )}

              {positiveSlices.map((slice) => {
                const isHidden = hiddenSet.has(makeHideId('expense', slice.key));
                const pct =
                  !isHidden && totalPositiveNet > 0 ? (slice.net / totalPositiveNet) * 100 : 0;
                const isSelected = selectedPairKey === slice.key;

                return (
                  <li key={`exp-${slice.key}`} className="pie-legend__item">
                    <label
                      className="pie-legend__toggle"
                      title={
                        isHidden
                          ? `Mostrar ${slice.label} en el pastel`
                          : `Ocultar ${slice.label} del pastel y recalcular porcentajes`
                      }
                    >
                      <input
                        type="checkbox"
                        checked={!isHidden}
                        onChange={() => toggleHidden('expense', slice.key)}
                        aria-label={`Incluir ${slice.label} en el pastel de gastos`}
                      />
                    </label>
                    <button
                      type="button"
                      className={`pie-legend__row ${isSelected ? 'pie-legend__row--selected' : ''} ${
                        isHidden ? 'pie-legend__row--hidden' : ''
                      }`}
                      onMouseEnter={() => {
                        if (!isHidden) {
                          setHovered({ kind: 'expense', key: slice.key });
                        }
                      }}
                      onMouseLeave={() => setHovered(null)}
                      onClick={() => handleToggleSlice(slice)}
                    >
                      <span className="pie-legend__left">
                        <span
                          className="dot"
                          style={{
                            backgroundColor: isHidden ? 'var(--border-strong)' : slice.color,
                          }}
                        />
                        <span className="pie-legend__titles">
                          <strong>{slice.label}</strong>
                          <span className="pie-legend__meta">
                            {slice.categoryLabel}
                            {slice.channel && (
                              <span className={`pill pill--channel pill--channel-${slice.channel}`}>
                                {getChannelLabel(slice.channel)}
                              </span>
                            )}
                            <span className="muted">({slice.transactionCount})</span>
                          </span>
                        </span>
                      </span>

                      <span className="pie-legend__right tabular-nums">
                        <strong>{formatMoney(slice.net, currency)}</strong>
                        <span className="muted">{isHidden ? 'Oculto' : `${pct.toFixed(1)}%`}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}
