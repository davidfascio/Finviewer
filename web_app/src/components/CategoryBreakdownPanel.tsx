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
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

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

  const creditOnlySlices = useMemo(
    () => allSlices.filter((slice) => slice.net <= 0),
    [allSlices],
  );

  const totalPositiveNet = useMemo(
    () => positiveSlices.reduce((sum, slice) => sum + slice.net, 0),
    [positiveSlices],
  );

  const pieGeometry = useMemo(() => {
    let cursorAngle = 0;
    return positiveSlices.map((slice) => {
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
  }, [positiveSlices, totalPositiveNet]);

  const activeKey =
    hoveredKey ??
    (selectedCategoryId && selectedSubcategoryId
      ? `${selectedCategoryId}::${selectedSubcategoryId}`
      : null);

  const activeSlice = useMemo(
    () => allSlices.find((item) => item.key === activeKey) ?? null,
    [allSlices, activeKey],
  );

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
            Distribución porcentual del gasto neto por subcategoría. Haz clic en una rebanada o
            rubro para filtrar movimientos.
          </p>
        </div>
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

      {allSlices.length === 0 ? (
        <p className="empty-state">No hay transacciones de gasto para el filtro seleccionado.</p>
      ) : (
        <div className="pie-layout">
          <div className="pie-chart-box">
            {positiveSlices.length > 0 ? (
              <svg
                className="pie-svg"
                viewBox="0 0 240 240"
                role="img"
                aria-label="Gráfica de pastel por subcategoría"
              >
                {pieGeometry.map(({ slice, share, startAngle, endAngle }) => {
                  const isSelected =
                    selectedCategoryId === slice.categoryId &&
                    selectedSubcategoryId === slice.subcategoryId;
                  const isHovered = hoveredKey === slice.key;
                  const outerR = isSelected || isHovered ? 104 : 98;
                  const innerR = 58;
                  const pathD = buildDonutArcPath(120, 120, outerR, innerR, startAngle, endAngle);

                  return (
                    <path
                      key={slice.key}
                      d={pathD}
                      fill={slice.color}
                      className={`pie-slice ${
                        activeKey && activeKey !== slice.key ? 'pie-slice--dimmed' : ''
                      }`}
                      onMouseEnter={() => setHoveredKey(slice.key)}
                      onMouseLeave={() => setHoveredKey(null)}
                      onClick={() => handleToggleSlice(slice)}
                    >
                      <title>
                        {`${slice.label} (${slice.categoryLabel})\nNeto: ${formatMoney(slice.net, currency)} (${(share * 100).toFixed(1)}%)\n${slice.transactionCount} mov.`}
                      </title>
                    </path>
                  );
                })}

                <text x="120" y="109" textAnchor="middle" className="pie-center-label">
                  {activeSlice
                    ? activeSlice.label.length > 18
                      ? `${activeSlice.label.slice(0, 17)}…`
                      : activeSlice.label
                    : 'Gasto neto'}
                </text>
                <text x="120" y="128" textAnchor="middle" className="pie-center-value">
                  {formatMoney(activeSlice ? activeSlice.net : totalPositiveNet, currency)}
                </text>
                <text x="120" y="144" textAnchor="middle" className="pie-center-sub">
                  {activeSlice && totalPositiveNet > 0 && activeSlice.net > 0
                    ? `${((activeSlice.net / totalPositiveNet) * 100).toFixed(1)}% · ${activeSlice.transactionCount} mov.`
                    : `${positiveSlices.length} subcategorías`}
                </text>
              </svg>
            ) : (
              <p className="empty-state">Solo existen bonificaciones o créditos en este periodo.</p>
            )}
          </div>

          <div className="pie-legend-wrap">
            <ul className="pie-legend">
              {positiveSlices.map((slice) => {
                const pct = totalPositiveNet > 0 ? (slice.net / totalPositiveNet) * 100 : 0;
                const isSelected =
                  selectedCategoryId === slice.categoryId &&
                  selectedSubcategoryId === slice.subcategoryId;

                return (
                  <li key={slice.key}>
                    <button
                      type="button"
                      className={`pie-legend__row ${isSelected ? 'pie-legend__row--selected' : ''}`}
                      onMouseEnter={() => setHoveredKey(slice.key)}
                      onMouseLeave={() => setHoveredKey(null)}
                      onClick={() => handleToggleSlice(slice)}
                    >
                      <span className="pie-legend__left">
                        <span className="dot" style={{ backgroundColor: slice.color }} />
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
                        <span className="muted">{pct.toFixed(1)}%</span>
                      </span>
                    </button>
                  </li>
                );
              })}

              {creditOnlySlices.map((slice) => {
                const isSelected =
                  selectedCategoryId === slice.categoryId &&
                  selectedSubcategoryId === slice.subcategoryId;

                return (
                  <li key={slice.key}>
                    <button
                      type="button"
                      className={`pie-legend__row ${isSelected ? 'pie-legend__row--selected' : ''}`}
                      onClick={() => handleToggleSlice(slice)}
                    >
                      <span className="pie-legend__left">
                        <span className="dot" style={{ backgroundColor: '#059669' }} />
                        <span className="pie-legend__titles">
                          <strong>{slice.label}</strong>
                          <span className="pie-legend__meta">
                            {slice.categoryLabel}
                            <span className="pill pill--positive">Abono / Bonificación</span>
                          </span>
                        </span>
                      </span>

                      <span className="pie-legend__right tabular-nums text-positive">
                        <strong>{formatMoney(slice.net, currency)}</strong>
                        <span className="muted">{slice.transactionCount} mov.</span>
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
