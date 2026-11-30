import { useState } from 'react';
import type { CurrencyCode, InvestmentMonthlySummary } from '../types/finanzas';
import { formatMoney, formatMonthLabel } from '../utils/format';

interface InvestmentPanelProps {
  summaries: InvestmentMonthlySummary[];
  currency: CurrencyCode;
  referenceFxRate: number;
  rangeLabel: string;
  isFullRange: boolean;
  onSelectMonth: (month: string) => void;
}

function toDisplay(mxn: number, currency: CurrencyCode, fxRate: number): number {
  return currency === 'MXN' ? mxn : mxn / fxRate;
}

function formatCompactVal(value: number, currency: CurrencyCode): string {
  const abs = Math.abs(value);
  const symbol = currency === 'MXN' ? '$' : 'US$';
  if (abs >= 1_000_000) {
    return `${symbol}${(abs / 1_000_000).toFixed(2)}M`;
  }
  if (abs >= 1_000) {
    return `${symbol}${(abs / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}k`;
  }
  return `${symbol}${Math.round(abs)}`;
}

export function InvestmentPanel({
  summaries,
  currency,
  referenceFxRate,
  rangeLabel,
  isFullRange,
  onSelectMonth,
}: InvestmentPanelProps) {
  const [isExpanded, setIsExpanded] = useState(true);

  if (summaries.length === 0) {
    return null;
  }

  const sorted = [...summaries].sort((a, b) => a.calendarMonth.localeCompare(b.calendarMonth));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];

  const openingBalance = toDisplay(first.openingBalanceMxn, currency, referenceFxRate);
  const closingBalance = toDisplay(last.closingBalanceMxn, currency, referenceFxRate);
  const balanceDelta = closingBalance - openingBalance;

  const rows = sorted.map((row) => {
    const openVal = toDisplay(row.openingBalanceMxn, currency, referenceFxRate);
    const closeVal = toDisplay(row.closingBalanceMxn, currency, referenceFxRate);
    const deposits = toDisplay(row.depositsMxn, currency, referenceFxRate);
    const withdrawals = toDisplay(row.withdrawalsMxn, currency, referenceFxRate);
    const bonddia = toDisplay(row.bonddiaYieldMxn + row.enerfinYieldMxn, currency, referenceFxRate);
    const interests = toDisplay(row.interestsMxn, currency, referenceFxRate);
    const isr = toDisplay(row.isrWithheldMxn, currency, referenceFxRate);
    const grossEarned = bonddia + interests;
    const netRealized = grossEarned - isr;

    return {
      row,
      openVal,
      closeVal,
      deposits,
      withdrawals,
      bonddia,
      interests,
      isr,
      grossEarned,
      netRealized,
    };
  });

  const totalDeposits = rows.reduce((s, d) => s + d.deposits, 0);
  const totalWithdrawals = rows.reduce((s, d) => s + d.withdrawals, 0);
  const netBankTransfer = totalDeposits - totalWithdrawals;
  const totalBonddia = rows.reduce((s, d) => s + d.bonddia, 0);
  const totalInterests = rows.reduce((s, d) => s + d.interests, 0);
  const totalGrossEarned = totalBonddia + totalInterests;
  const totalIsr = rows.reduce((s, d) => s + d.isr, 0);
  const totalNetRealized = totalGrossEarned - totalIsr;

  const netPctValues = sorted
    .map((r) => r.netPeriodReturnPct)
    .filter((v): v is number => typeof v === 'number');
  const avgNetPct =
    netPctValues.length > 0
      ? netPctValues.reduce((s, v) => s + v, 0) / netPctValues.length
      : null;

  const maxBarValue = Math.max(...rows.map((d) => Math.max(d.grossEarned, d.isr, 0)), 1);
  const chartHeight = 232;
  const topPad = 26;
  const bottomPad = 36;
  const usableHeight = chartHeight - topPad - bottomPad;
  const baseLineY = topPad + usableHeight;
  const leftPad = 16;
  const groupWidth = Math.max(112, Math.floor(1140 / Math.max(rows.length, 1)));
  const svgWidth = Math.max(680, rows.length * groupWidth + leftPad + 24);
  const isSingleMonth = rows.length === 1 && !isFullRange;

  const latestPositions = last.positions ?? [];

  return (
    <section className="card panel inv-panel" aria-label="Inversión NAFIN / CETESDirecto">
      <div className={`panel__header ${!isExpanded ? 'panel__header--collapsed' : ''}`}>
        <div>
          <div className="subtrend-title-row">
            <h2>Inversión NAFIN / CETESDirecto · Cash Flow y Saldos</h2>
            <span className="pill pill--nafin">
              {sorted.length} {sorted.length === 1 ? 'mes' : 'meses'}
              {last.contractClabe ? ` · CLABE ...${last.contractClabe.slice(-4)}` : ''}
            </span>
          </div>
          <p className="panel__subtitle">
            {isExpanded ? (
              <>
                Saldo inicial y final, rendimientos BONDDIA/ENERFIN, intereses cobrados y
                retenciones ISR mes a mes ({rangeLabel}). Aportaciones y retiros son espejo con
                BBVA Débito.
              </>
            ) : (
              <>
                Saldo Inicial: <strong>{formatMoney(openingBalance, currency)}</strong> → Final:{' '}
                <strong>{formatMoney(closingBalance, currency)}</strong> · Cobrado neto:{' '}
                <strong className="text-positive">+{formatMoney(totalNetRealized, currency)}</strong>{' '}
                (ISR: {formatMoney(totalIsr, currency)})
              </>
            )}
          </p>
        </div>

        <div className="msi-panel__actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setIsExpanded((prev) => !prev)}
            aria-expanded={isExpanded}
          >
            {isExpanded ? 'Colapsar ▴' : 'Expandir ▾'}
          </button>
        </div>
      </div>

      {isExpanded && (
        <div className="inv-panel__body">
          {/* 4 Tarjetas KPI de Inversión (solo cobrado + saldos) */}
          <div className="inv-kpi-grid">
            <article className="inv-kpi-card inv-kpi-card--accent">
              <div className="kpi-card__header">
                <span className="kpi-card__label">
                  Saldo Inicial ({formatMonthLabel(first.calendarMonth)})
                </span>
                <span className="pill pill--nafin">Portafolio</span>
              </div>
              <div className="inv-kpi-card__value tabular-nums">
                {formatMoney(openingBalance, currency)}
              </div>
              <div className="kpi-card__split tabular-nums">
                <span>
                  Saldo Final ({formatMonthLabel(last.calendarMonth)}):{' '}
                  <strong>{formatMoney(closingBalance, currency)}</strong>
                </span>
                <span>
                  Variación total:{' '}
                  <strong className={balanceDelta >= 0 ? 'text-positive' : ''}>
                    {formatMoney(balanceDelta, currency, { signed: true })}
                  </strong>
                </span>
              </div>
            </article>

            <article className="inv-kpi-card inv-kpi-card--positive">
              <div className="kpi-card__header">
                <span className="kpi-card__label">Rendimientos e Intereses</span>
                <span className="pill pill--positive">Cobrados</span>
              </div>
              <div className="inv-kpi-card__value kpi-card__value--positive tabular-nums">
                +{formatMoney(totalGrossEarned, currency)}
              </div>
              <div className="kpi-card__split tabular-nums">
                <span>
                  Rend. BONDDIA/ENERFIN:{' '}
                  <strong className="text-positive">+{formatMoney(totalBonddia, currency)}</strong>
                </span>
                <span>
                  Intereses CETES:{' '}
                  <strong className="text-positive">
                    +{formatMoney(totalInterests, currency)}
                  </strong>
                </span>
              </div>
            </article>

            <article className="inv-kpi-card">
              <div className="kpi-card__header">
                <span className="kpi-card__label">Retenciones ISR</span>
                {avgNetPct !== null && (
                  <span className="pill pill--neutral">
                    Prom. {avgNetPct.toFixed(2)}%/mes neto
                  </span>
                )}
              </div>
              <div className="inv-kpi-card__value inv-kpi-card__value--tax tabular-nums">
                -{formatMoney(totalIsr, currency)}
              </div>
              <div className="kpi-card__split tabular-nums">
                <span>
                  Neto cobrado (Rend.+Int. − ISR):{' '}
                  <strong className="text-positive">
                    +{formatMoney(totalNetRealized, currency)}
                  </strong>
                </span>
                <span>
                  Tasa efectiva sobre cobrado:{' '}
                  <strong>
                    {totalGrossEarned > 0
                      ? `${((totalIsr / totalGrossEarned) * 100).toFixed(2)}%`
                      : '0.00%'}
                  </strong>
                </span>
              </div>
            </article>

            <article className="inv-kpi-card">
              <div className="kpi-card__header">
                <span className="kpi-card__label">Flujo Espejo con BBVA Débito</span>
                <span className="pill pill--neutral">Transferencias</span>
              </div>
              <div className="inv-kpi-card__value tabular-nums">
                {formatMoney(netBankTransfer, currency, { signed: true })}
              </div>
              <div className="kpi-card__split tabular-nums">
                <span>
                  Aportaciones (BBVA → NAFIN):{' '}
                  <strong>+{formatMoney(totalDeposits, currency)}</strong>
                </span>
                <span>
                  Retiros (NAFIN → BBVA):{' '}
                  <strong>-{formatMoney(totalWithdrawals, currency)}</strong>
                </span>
              </div>
            </article>
          </div>

          {/* Gráfica mensual de Cash Flow cobrado */}
          <div className="inv-chart-header">
            <span className="inv-chart-header__title">
              Cash Flow mensual: Rendimientos + Intereses cobrados vs. Retenciones ISR
            </span>
            <div className="chart-legend">
              <span className="chart-legend__item">
                <span className="swatch swatch--net" /> Rend. BONDDIA/ENERFIN
              </span>
              <span className="chart-legend__item">
                <span className="swatch swatch--nafin" /> Intereses CETES
              </span>
              <span className="chart-legend__item">
                <span className="swatch swatch--isr" /> Retención ISR
              </span>
            </div>
          </div>

          <div className="chart-scroll">
            <svg
              className="trend-svg"
              viewBox={`0 0 ${svgWidth} ${chartHeight}`}
              role="img"
              aria-label="Cash flow mensual de inversión NAFIN: rendimientos, intereses y retenciones ISR"
            >
              {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
                const y = baseLineY - usableHeight * ratio;
                return (
                  <line
                    key={ratio}
                    x1={leftPad}
                    x2={svgWidth - 16}
                    y1={y}
                    y2={y}
                    className={ratio === 0 ? 'trend-svg__zero-axis' : 'trend-svg__grid'}
                  />
                );
              })}

              {rows.map((d, idx) => {
                const xCenter = leftPad + idx * groupWidth + groupWidth / 2;
                const barWidth = Math.min(28, Math.floor(groupWidth * 0.26));
                const gap = 6;
                const leftBarX = xCenter - barWidth - gap / 2;
                const rightBarX = xCenter + gap / 2;

                const yieldH = (Math.max(d.bonddia, 0) / maxBarValue) * usableHeight;
                const intH = (Math.max(d.interests, 0) / maxBarValue) * usableHeight;
                const isrH = (Math.max(d.isr, 0) / maxBarValue) * usableHeight;

                const yieldY = baseLineY - yieldH;
                const intY = yieldY - intH;
                const earnedTopY = d.interests > 0 ? intY : yieldY;
                const isrY = baseLineY - isrH;

                return (
                  <g
                    key={d.row.calendarMonth}
                    className={`trend-svg__group ${isSingleMonth ? 'trend-svg__group--selected' : ''}`}
                    onClick={() => onSelectMonth(d.row.calendarMonth)}
                  >
                    <title>
                      {`${formatMonthLabel(d.row.calendarMonth, true)}\nSaldo Inicial: ${formatMoney(d.openVal, currency)} → Final: ${formatMoney(d.closeVal, currency)}\nRendimiento BONDDIA/ENERFIN: +${formatMoney(d.bonddia, currency)}\nIntereses CETES: +${formatMoney(d.interests, currency)}\nRetención ISR: -${formatMoney(d.isr, currency)}\nNeto cobrado: +${formatMoney(d.netRealized, currency)}`}
                    </title>

                    {isSingleMonth && (
                      <rect
                        x={xCenter - barWidth - gap - 10}
                        y={topPad - 10}
                        width={(barWidth + gap) * 2 + 20}
                        height={chartHeight - topPad + 4}
                        rx={10}
                        className="trend-svg__highlight"
                      />
                    )}

                    {/* Barra izquierda apilada: Rendimiento BONDDIA + Intereses CETES */}
                    {d.bonddia > 0 && (
                      <rect
                        x={leftBarX}
                        y={yieldY}
                        width={barWidth}
                        height={Math.max(yieldH, 2)}
                        rx={4}
                        className="trend-svg__bar-net"
                      />
                    )}
                    {d.interests > 0 && (
                      <rect
                        x={leftBarX}
                        y={intY}
                        width={barWidth}
                        height={Math.max(intH, 2)}
                        rx={4}
                        className="trend-svg__bar-nafin"
                      />
                    )}

                    {/* Barra derecha: Retención ISR */}
                    {d.isr > 0 && (
                      <rect
                        x={rightBarX}
                        y={isrY}
                        width={barWidth}
                        height={Math.max(isrH, 3)}
                        rx={4}
                        className="trend-svg__bar-isr"
                      />
                    )}

                    {d.grossEarned > 0 && (
                      <text
                        x={xCenter - gap / 2}
                        y={earnedTopY - 6}
                        textAnchor="end"
                        className="trend-svg__value trend-svg__value--negative"
                      >
                        {formatCompactVal(d.grossEarned, currency)}
                      </text>
                    )}

                    {d.isr > 0 && (
                      <text
                        x={xCenter + gap / 2}
                        y={isrY - 6}
                        textAnchor="start"
                        className="trend-svg__value trend-svg__value--tax"
                      >
                        -{formatCompactVal(d.isr, currency)}
                      </text>
                    )}

                    <text
                      x={xCenter}
                      y={baseLineY + 20}
                      textAnchor="middle"
                      className="trend-svg__label"
                    >
                      {formatMonthLabel(d.row.calendarMonth)}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Tabla detallada mes a mes (solo valores cobrados + saldos) */}
          <div className="monthly-mini-table-wrap">
            <table className="mini-table inv-table">
              <thead>
                <tr>
                  <th>Mes</th>
                  <th className="num">Saldo Inicial</th>
                  <th className="num">Aportaciones</th>
                  <th className="num">Retiros</th>
                  <th className="num">Rend. BONDDIA</th>
                  <th className="num">Intereses</th>
                  <th className="num">Retención ISR</th>
                  <th className="num">Neto Cobrado</th>
                  <th className="num">Rend. Neto %</th>
                  <th className="num">Saldo Final</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {rows.map((d) => (
                  <tr
                    key={d.row.calendarMonth}
                    className={isSingleMonth ? 'row--selected' : ''}
                    onClick={() => onSelectMonth(d.row.calendarMonth)}
                  >
                    <td>
                      <strong>{formatMonthLabel(d.row.calendarMonth)}</strong>
                    </td>
                    <td className="num">{formatMoney(d.openVal, currency)}</td>
                    <td className="num">
                      {d.deposits > 0 ? `+${formatMoney(d.deposits, currency)}` : '—'}
                    </td>
                    <td className="num">
                      {d.withdrawals > 0 ? `-${formatMoney(d.withdrawals, currency)}` : '—'}
                    </td>
                    <td className="num text-positive">
                      {d.bonddia > 0 ? `+${formatMoney(d.bonddia, currency)}` : '—'}
                    </td>
                    <td className="num text-positive">
                      {d.interests > 0 ? `+${formatMoney(d.interests, currency)}` : '—'}
                    </td>
                    <td className="num text-tax">
                      {d.isr > 0 ? `-${formatMoney(d.isr, currency)}` : '—'}
                    </td>
                    <td className="num text-positive">
                      <strong>+{formatMoney(d.netRealized, currency)}</strong>
                    </td>
                    <td className="num muted">
                      {d.row.netPeriodReturnPct !== undefined
                        ? `${d.row.netPeriodReturnPct.toFixed(2)}%`
                        : '—'}
                    </td>
                    <td className="num">
                      <strong>{formatMoney(d.closeVal, currency)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="tabular-nums">
                <tr>
                  <td>
                    <strong>TOTAL ({sorted.length} m.)</strong>
                  </td>
                  <td className="num">
                    <strong>{formatMoney(openingBalance, currency)}</strong>
                  </td>
                  <td className="num">
                    <strong>+{formatMoney(totalDeposits, currency)}</strong>
                  </td>
                  <td className="num">
                    <strong>-{formatMoney(totalWithdrawals, currency)}</strong>
                  </td>
                  <td className="num text-positive">
                    <strong>+{formatMoney(totalBonddia, currency)}</strong>
                  </td>
                  <td className="num text-positive">
                    <strong>+{formatMoney(totalInterests, currency)}</strong>
                  </td>
                  <td className="num text-tax">
                    <strong>-{formatMoney(totalIsr, currency)}</strong>
                  </td>
                  <td className="num text-positive">
                    <strong>+{formatMoney(totalNetRealized, currency)}</strong>
                  </td>
                  <td className="num muted">
                    {avgNetPct !== null ? `${avgNetPct.toFixed(2)}%` : '—'}
                  </td>
                  <td className="num">
                    <strong>{formatMoney(closingBalance, currency)}</strong>
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>

          {/* Posición abierta al cierre */}
          {latestPositions.length > 0 && (
            <div className="inv-positions-block">
              <div className="inv-positions-block__header">
                <strong>
                  Posición al cierre de {formatMonthLabel(last.calendarMonth)}
                </strong>
                <span className="muted">
                  Instrumentos vigentes, participación y tasa ponderada
                </span>
              </div>
              <div className="monthly-mini-table-wrap">
                <table className="mini-table">
                  <thead>
                    <tr>
                      <th>Instrumento</th>
                      <th className="num">Títulos</th>
                      <th className="num">Costo Invertido</th>
                      <th className="num">Valuación Actual</th>
                      <th className="num">Participación</th>
                      <th className="num">Tasa / Plazo</th>
                    </tr>
                  </thead>
                  <tbody className="tabular-nums">
                    {latestPositions.map((pos) => {
                      const cost =
                        pos.costBasisMxn !== undefined
                          ? toDisplay(pos.costBasisMxn, currency, referenceFxRate)
                          : null;
                      const val = toDisplay(pos.valuationMxn, currency, referenceFxRate);
                      return (
                        <tr key={`${pos.issuer}-${pos.series}`}>
                          <td>
                            <strong>
                              {pos.issuer} {pos.series}
                            </strong>
                          </td>
                          <td className="num">{pos.titles.toLocaleString('es-MX')}</td>
                          <td className="num muted">
                            {cost !== null ? formatMoney(cost, currency) : '—'}
                          </td>
                          <td className="num">
                            <strong>{formatMoney(val, currency)}</strong>
                          </td>
                          <td className="num">{pos.allocationPct.toFixed(2)}%</td>
                          <td className="num muted">
                            {pos.weightedRatePct !== undefined
                              ? `${pos.weightedRatePct.toFixed(2)}%`
                              : '—'}
                            {pos.daysToMaturity !== undefined
                              ? ` · ${pos.daysToMaturity}d`
                              : ''}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
