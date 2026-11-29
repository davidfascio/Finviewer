import type { CurrencyCode } from '../types/finanzas';
import { formatMoney, formatMonthLabel } from '../utils/format';

export interface MonthlyChartDatum {
  calendarMonth: string;
  newCharges: number;
  msiInstallments: number;
  gross: number;
  refunds: number;
  net: number;
  transactionCount: number;
}

interface MonthlyTrendChartProps {
  data: MonthlyChartDatum[];
  currency: CurrencyCode;
  isFullRange: boolean;
  rangeLabel: string;
  onSelectMonth: (month: string) => void;
  onResetRange: () => void;
}

function formatCompactBarValue(value: number, currency: CurrencyCode): string {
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

export function MonthlyTrendChart({
  data,
  currency,
  isFullRange,
  rangeLabel,
  onSelectMonth,
  onResetRange,
}: MonthlyTrendChartProps) {
  if (data.length === 0) {
    return (
      <section className="card panel">
        <div className="panel__header">
          <div>
            <h2>Tendencia por mes calendario real (Cash Flow)</h2>
            <p className="panel__subtitle">Sin movimientos para el rango seleccionado.</p>
          </div>
          {!isFullRange && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={onResetRange}>
              Ver todo el periodo
            </button>
          )}
        </div>
      </section>
    );
  }

  const maxValue = Math.max(
    ...data.map((d) => Math.max(d.refunds, d.gross, 0)),
    1,
  );

  const chartHeight = 252;
  const topPad = 28;
  const bottomPad = 36;
  const usableHeight = chartHeight - topPad - bottomPad;
  const baseLineY = topPad + usableHeight;

  const leftPad = 16;
  const groupWidth = Math.max(116, Math.floor(1140 / Math.max(data.length, 1)));
  const svgWidth = Math.max(680, data.length * groupWidth + leftPad + 24);
  const isSingleMonth = data.length === 1 && !isFullRange;

  return (
    <section className="card panel">
      <div className="panel__header">
        <div>
          <h2>Tendencia por mes calendario real (Cash Flow)</h2>
          <p className="panel__subtitle">
            {isFullRange ? (
              <>
                Comparativo mensual de <strong>Reemb. / Abonos</strong> (izquierda) vs.{' '}
                <strong>Bruto</strong> (derecha) por fecha real (<code>YYYY-MM</code>). Haz clic en
                un mes para enfocarlo.
              </>
            ) : (
              <>
                Mostrando rango: <strong>{rangeLabel}</strong> (Reemb./Abonos vs. Bruto).
              </>
            )}
          </p>
        </div>
        <div className="chart-legend">
          {!isFullRange && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={onResetRange}>
              Ver todo el periodo
            </button>
          )}
          <span className="chart-legend__item">
            <span className="swatch swatch--net" /> Reemb. / Abonos
          </span>
          <span className="chart-legend__item">
            <span className="swatch swatch--new" /> Bruto (Compras / Cargos)
          </span>
          <span className="chart-legend__item">
            <span className="swatch swatch--msi" /> MSI arrastrados
          </span>
        </div>
      </div>

      <div className="chart-scroll">
        <svg
          className="trend-svg"
          viewBox={`0 0 ${svgWidth} ${chartHeight}`}
          role="img"
          aria-label="Gráfica mensual de flujo de efectivo: Reembolsos y Abonos frente a Gasto Bruto"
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

          {data.map((item, idx) => {
            const xCenter = leftPad + idx * groupWidth + groupWidth / 2;
            const barWidth = Math.min(28, Math.floor(groupWidth * 0.26));
            const gap = 6;

            const inflowHeight = (Math.max(item.refunds, 0) / maxValue) * usableHeight;
            const newHeight = (Math.max(item.newCharges, 0) / maxValue) * usableHeight;
            const msiHeight = (Math.max(item.msiInstallments, 0) / maxValue) * usableHeight;

            const leftBarX = xCenter - barWidth - gap / 2;
            const rightBarX = xCenter + gap / 2;

            const inflowY = baseLineY - inflowHeight;
            const newY = baseLineY - newHeight;
            const msiY = newY - msiHeight;
            const grossTopY = item.msiInstallments > 0 ? msiY : newY;

            return (
              <g
                key={item.calendarMonth}
                className={`trend-svg__group ${isSingleMonth ? 'trend-svg__group--selected' : ''}`}
                onClick={() => onSelectMonth(item.calendarMonth)}
              >
                <title>
                  {`${formatMonthLabel(item.calendarMonth, true)}\nReemb./Abonos: ${formatMoney(item.refunds, currency)}\nBruto: ${formatMoney(item.gross, currency)} (Nuevas: ${formatMoney(item.newCharges, currency)} | MSI: ${formatMoney(item.msiInstallments, currency)})\nDiferencia neta: ${formatMoney(item.net, currency)}`}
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

                {/* Barra izquierda: Reembolsos / Abonos */}
                {item.refunds > 0 && (
                  <rect
                    x={leftBarX}
                    y={inflowY}
                    width={barWidth}
                    height={Math.max(inflowHeight, 2)}
                    rx={4}
                    className="trend-svg__bar-net"
                  />
                )}

                {/* Barra derecha: Bruto (Compras nuevas + MSI arrastrados) */}
                {item.newCharges > 0 && (
                  <rect
                    x={rightBarX}
                    y={newY}
                    width={barWidth}
                    height={Math.max(newHeight, 2)}
                    rx={4}
                    className="trend-svg__bar-new"
                  />
                )}
                {item.msiInstallments > 0 && (
                  <rect
                    x={rightBarX}
                    y={msiY}
                    width={barWidth}
                    height={Math.max(msiHeight, 2)}
                    rx={4}
                    className="trend-svg__bar-msi"
                  />
                )}

                {/* Etiqueta izquierda: Reemb. / Abonos */}
                {item.refunds > 0 && (
                  <text
                    x={xCenter - gap / 2}
                    y={inflowY - 6}
                    textAnchor="end"
                    className="trend-svg__value trend-svg__value--negative"
                  >
                    {formatCompactBarValue(item.refunds, currency)}
                  </text>
                )}

                {/* Etiqueta derecha: Bruto */}
                {item.gross > 0 && (
                  <text
                    x={xCenter + gap / 2}
                    y={grossTopY - 6}
                    textAnchor="start"
                    className="trend-svg__value"
                  >
                    {formatCompactBarValue(item.gross, currency)}
                  </text>
                )}

                <text
                  x={xCenter}
                  y={baseLineY + 20}
                  textAnchor="middle"
                  className="trend-svg__label"
                >
                  {formatMonthLabel(item.calendarMonth)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      <div className="monthly-mini-table-wrap">
        <table className="mini-table">
          <thead>
            <tr>
              <th>Mes</th>
              <th className="num">Reemb./Abonos</th>
              <th className="num">Nuevas</th>
              <th className="num">MSI</th>
              <th className="num">Bruto</th>
              <th className="num">Neto</th>
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {data.map((row) => (
              <tr
                key={row.calendarMonth}
                className={isSingleMonth ? 'row--selected' : ''}
                onClick={() => onSelectMonth(row.calendarMonth)}
              >
                <td>
                  <strong>{formatMonthLabel(row.calendarMonth)}</strong>
                </td>
                <td className="num text-positive">
                  {row.refunds > 0 ? `-${formatMoney(row.refunds, currency)}` : '—'}
                </td>
                <td className="num">{formatMoney(row.newCharges, currency)}</td>
                <td className="num">{formatMoney(row.msiInstallments, currency)}</td>
                <td className="num">
                  <strong>{formatMoney(row.gross, currency)}</strong>
                </td>
                <td className={`num ${row.net < 0 ? 'text-positive' : ''}`}>
                  {formatMoney(row.net, currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
