import { useState } from 'react';
import { getCategoryLabel, getSubcategoryLabel } from '../data/categories';
import type { CurrencyCode, MsiActivePlanSummary } from '../types/finanzas';
import {
  formatIsoDate,
  formatMoney,
  formatMonthLabel,
  getAccountShortName,
  pickCurrencyValue,
} from '../utils/format';

interface MsiPlansPanelProps {
  plans: MsiActivePlanSummary[];
  currency: CurrencyCode;
  periodLabel?: string | null;
}

export function MsiPlansPanel({ plans, currency, periodLabel }: MsiPlansPanelProps) {
  const [isExpanded, setIsExpanded] = useState(true);

  const sortedPlans = [...plans].sort((a, b) => {
    const dateA = a.originalPurchaseDate ?? '9999-99-99';
    const dateB = b.originalPurchaseDate ?? '9999-99-99';
    if (dateA !== dateB) {
      return dateA.localeCompare(dateB);
    }
    if (b.remainingBalanceMxn !== a.remainingBalanceMxn) {
      return b.remainingBalanceMxn - a.remainingBalanceMxn;
    }
    return a.merchantNormalized.localeCompare(b.merchantNormalized);
  });

  const totalRemainingDisplay = sortedPlans.reduce(
    (sum, plan) =>
      sum + pickCurrencyValue(plan.remainingBalanceMxn, plan.remainingBalanceUsd, currency),
    0,
  );

  const totalMonthlyNativeMxn = sortedPlans.reduce((sum, plan) => {
    if (plan.currency === currency) {
      return sum + plan.monthlyInstallmentAmount;
    }
    const impliedRate =
      plan.remainingBalanceUsd > 0 ? plan.remainingBalanceMxn / plan.remainingBalanceUsd : 17.7;
    return (
      sum +
      (currency === 'MXN'
        ? plan.monthlyInstallmentAmount * impliedRate
        : plan.monthlyInstallmentAmount / impliedRate)
    );
  }, 0);

  return (
    <section className="card panel">
      <div className={`panel__header ${!isExpanded ? 'panel__header--collapsed' : ''}`}>
        <div>
          <h2>
            Planes activos a Meses Sin Intereses (MSI)
            {periodLabel ? ` · ${periodLabel}` : ''}
          </h2>
          <p className="panel__subtitle">
            {isExpanded
              ? periodLabel
                ? `Planes con saldo pendiente registrados en ${periodLabel}, ordenados por antigüedad.`
                : 'Planes vigentes al último corte, ordenados por antigüedad (compras originales más antiguas primero).'
              : `Mensualidad: ${formatMoney(totalMonthlyNativeMxn, currency)} · Saldo pendiente: ${formatMoney(totalRemainingDisplay, currency)}`}
          </p>
        </div>
        <div className="msi-panel__actions">
          <span className="pill pill--warning">{sortedPlans.length} activos</span>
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
        sortedPlans.length === 0 ? (
          <p className="empty-state">No hay planes MSI activos para la cuenta seleccionada.</p>
        ) : (
          <div className="table-wrap">
            <table className="tx-table msi-list-table">
              <thead>
                <tr>
                  <th>Compra original</th>
                  <th>Comercio y categoría</th>
                  <th>Avance</th>
                  <th className="num">Mensualidad</th>
                  <th className="num">Total original</th>
                  <th className="num">Saldo pendiente ({currency})</th>
                  <th>Último corte</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {sortedPlans.map((plan) => {
                  const pct = Math.min(
                    100,
                    Math.round(
                      (plan.currentInstallment / Math.max(plan.totalInstallments, 1)) * 100,
                    ),
                  );
                  const remainingDisplay = pickCurrencyValue(
                    plan.remainingBalanceMxn,
                    plan.remainingBalanceUsd,
                    currency,
                  );

                  return (
                    <tr key={plan.planId}>
                      <td className="msi-date-cell">
                        <strong>
                          {plan.originalPurchaseDate ? formatIsoDate(plan.originalPurchaseDate) : '—'}
                        </strong>
                        <span
                          className={`pill ${
                            plan.accountId === 'amazon_chase' ? 'pill--chase' : 'pill--bbva'
                          }`}
                        >
                          {getAccountShortName(plan.accountId)}
                        </span>
                      </td>

                      <td>
                        <div className="tx-merchant">{plan.merchantNormalized}</div>
                        <div className="tx-category-line">
                          {getCategoryLabel(plan.categoryId)} ·{' '}
                          <span className="muted">
                            {getSubcategoryLabel(plan.categoryId, plan.subcategoryId)}
                          </span>
                        </div>
                      </td>

                      <td className="msi-progress-cell">
                        <div className="msi-progress-cell__top">
                          <span className="pill pill--msi">
                            Pago {plan.currentInstallment} / {plan.totalInstallments}
                          </span>
                          <span className="muted">{plan.remainingInstallments} rest.</span>
                        </div>
                        <div className="progress-track progress-track--msi-inline">
                          <div
                            className="progress-fill progress-fill--msi"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </td>

                      <td className="num">
                        <strong>{formatMoney(plan.monthlyInstallmentAmount, plan.currency)}</strong>
                      </td>

                      <td className="num muted">
                        {plan.originalTotalAmount !== undefined
                          ? formatMoney(plan.originalTotalAmount, plan.currency)
                          : '—'}
                      </td>

                      <td className="num">
                        <strong>{formatMoney(remainingDisplay, currency)}</strong>
                      </td>

                      <td className="muted msi-last-seen">{formatMonthLabel(plan.lastSeenMonth)}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot className="tabular-nums">
                <tr>
                  <td colSpan={3}>
                    <strong>Totales de {sortedPlans.length} planes activos</strong>
                  </td>
                  <td className="num">
                    <strong>{formatMoney(totalMonthlyNativeMxn, currency)}</strong>
                  </td>
                  <td className="num muted">—</td>
                  <td className="num">
                    <strong>{formatMoney(totalRemainingDisplay, currency)}</strong>
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        )
      )}
    </section>
  );
}
