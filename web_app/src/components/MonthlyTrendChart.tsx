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
            <h2>Tendencia por mes calendario real</h2>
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
    ...data.map((d) => Math.max(d.gross, Math.max(d.net, 0))),
    1,
  );
  const chartHeight = 240;
  const topPad = 26;
  const bottomPad = 36;
  const usableHeight = chartHeight - topPad - bottomPad;
  const groupWidth = Math.max(96, Math.floor(1140 / Math.max(data.length, 1)));
  const svgWidth = Math.max(680, data.length * groupWidth + 40);
  const isSingleMonth = data.length === 1 && !isFullRange;

  return (
    <section className="card panel">
      <div className="panel__header">
        <div>
          <h2>Tendencia por mes calendario real</h2>
          <p className="panel__subtitle">
            {isFullRange ? (
              <>
                Agrupado por fecha real de operación (<code>YYYY-MM</code>). Haz clic en un mes para
                enfocarlo.
              </>
            ) : (
              <>
                Mostrando rango: <strong>{rangeLabel}</strong>.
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
            <span className="swatch swatch--new" /> Compras nuevas
          </span>
          <span className="chart-legend__item">
            <span className="swatch swatch--msi" /> MSI arrastrados
          </span>
          <span className="chart-legend__item">
            <span className="swatch swatch--net" /> Gasto neto
          </span>
        </div>
      </div>

      <div className="chart-scroll">
        <svg
          className="trend-svg"
          viewBox={`0 0 ${svgWidth} ${chartHeight}`}
          role="img"
          aria-label="Gráfica de gasto mensual bruto, MSI y neto"
        >
          {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
            const y = topPad + usableHeight * (1 - ratio);
            return (
              <line
                key={ratio}
                x1={16}
                x2={svgWidth - 16}
                y1={y}
                y2={y}
                className="trend-svg__grid"
              />
            );
          })}

          {data.map((item, idx) => {
            const xCenter = 16 + idx * groupWidth + groupWidth / 2;
            const barWidth = Math.min(26, Math.floor(groupWidth * 0.28));
            const gap = 4;

            const newHeight = (Math.max(item.newCharges, 0) / maxValue) * usableHeight;
            const msiHeight = (Math.max(item.msiInstallments, 0) / maxValue) * usableHeight;
            const netHeight = (Math.max(item.net, 0) / maxValue) * usableHeight;

            const baseLineY = topPad + usableHeight;
            const newY = baseLineY - newHeight;
            const msiY = newY - msiHeight;
            const netY = baseLineY - netHeight;

            return (
              <g
                key={item.calendarMonth}
                className={`trend-svg__group ${isSingleMonth ? 'trend-svg__group--selected' : ''}`}
                onClick={() => onSelectMonth(item.calendarMonth)}
              >
                <title>
                  {`${formatMonthLabel(item.calendarMonth, true)}\nBruto: ${formatMoney(item.gross, currency)} (Nuevas: ${formatMoney(item.newCharges, currency)} | MSI: ${formatMoney(item.msiInstallments, currency)})\nReembolsos/Bonif.: ${formatMoney(item.refunds, currency)}\nNeto: ${formatMoney(item.net, currency)}`}
                </title>

                {isSingleMonth && (
                  <rect
                    x={xCenter - barWidth - gap - 8}
                    y={topPad - 8}
                    width={(barWidth + gap) * 2 + 16}
                    height={usableHeight + 36}
                    rx={10}
                    className="trend-svg__highlight"
                  />
                )}

                <rect
                  x={xCenter - barWidth - gap / 2}
                  y={newY}
                  width={barWidth}
                  height={Math.max(newHeight, 0)}
                  rx={4}
                  className="trend-svg__bar-new"
                />
                {item.msiInstallments > 0 && (
                  <rect
                    x={xCenter - barWidth - gap / 2}
                    y={msiY}
                    width={barWidth}
                    height={Math.max(msiHeight, 0)}
                    rx={4}
                    className="trend-svg__bar-msi"
                  />
                )}

                <rect
                  x={xCenter + gap / 2}
                  y={netY}
                  width={barWidth}
                  height={Math.max(netHeight, 0)}
                  rx={4}
                  className="trend-svg__bar-net"
                />

                <text
                  x={xCenter}
                  y={Math.min(msiY, netY) - 6}
                  textAnchor="middle"
                  className="trend-svg__value"
                >
                  {formatMoney(item.net, currency)}
                </text>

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
              <th className="num">Nuevas</th>
              <th className="num">MSI</th>
              <th className="num">Bruto</th>
              <th className="num">Reemb./Bonif.</th>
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
                <td className="num">{formatMoney(row.newCharges, currency)}</td>
                <td className="num">{formatMoney(row.msiInstallments, currency)}</td>
                <td className="num">{formatMoney(row.gross, currency)}</td>
                <td className="num text-positive">
                  {row.refunds > 0 ? `-${formatMoney(row.refunds, currency)}` : '—'}
                </td>
                <td className="num">
                  <strong>{formatMoney(row.net, currency)}</strong>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
