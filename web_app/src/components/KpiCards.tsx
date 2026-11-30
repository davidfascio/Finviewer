import type { AccountId, AccountMetadata, CurrencyCode, MsiActivePlanSummary } from '../types/finanzas';
import { formatMoney, pickCurrencyValue } from '../utils/format';

interface AccountMetric {
  grossMxn: number;
  refundsMxn: number;
  netMxn: number;
  grossUsd: number;
  refundsUsd: number;
  netUsd: number;
  count: number;
}

interface KpiCardsProps {
  currency: CurrencyCode;
  periodLabel: string;
  accountFilter?: AccountId | 'ALL';
  grossMxn: number;
  refundsMxn: number;
  netMxn: number;
  grossUsd: number;
  refundsUsd: number;
  netUsd: number;
  newChargesMxn: number;
  msiInstallmentsMxn: number;
  newChargesUsd: number;
  msiInstallmentsUsd: number;
  spendTransactionCount: number;
  byAccount: Record<AccountId, AccountMetric>;
  accounts: Record<AccountId, AccountMetadata>;
  activeMsiPlans: MsiActivePlanSummary[];
  referenceFxRate: number;
}

export function KpiCards({
  currency,
  periodLabel,
  accountFilter = 'ALL',
  grossMxn,
  refundsMxn,
  netMxn,
  grossUsd,
  refundsUsd,
  netUsd,
  newChargesMxn,
  msiInstallmentsMxn,
  newChargesUsd,
  msiInstallmentsUsd,
  spendTransactionCount,
  byAccount,
  accounts,
  activeMsiPlans,
  referenceFxRate,
}: KpiCardsProps) {
  const net = pickCurrencyValue(netMxn, netUsd, currency);
  const gross = pickCurrencyValue(grossMxn, grossUsd, currency);
  const refunds = pickCurrencyValue(refundsMxn, refundsUsd, currency);
  const newCharges = pickCurrencyValue(newChargesMxn, newChargesUsd, currency);
  const msiCarried = pickCurrencyValue(msiInstallmentsMxn, msiInstallmentsUsd, currency);

  const debitMetric = byAccount.bbva_debito;
  const nafinMetric = byAccount.nafin_inversion;
  const hasDebit = debitMetric.count > 0 || accountFilter === 'bbva_debito';
  const hasNafin = nafinMetric.count > 0 || accountFilter === 'nafin_inversion';
  const hasCredit = byAccount.amazon_chase.count > 0 || byAccount.bbva_oro.count > 0;
  const isDebitOnly = accountFilter === 'bbva_debito' || (hasDebit && !hasCredit && !hasNafin);
  const isNafinOnly = accountFilter === 'nafin_inversion' || (hasNafin && !hasCredit && !hasDebit);

  const debitGross = pickCurrencyValue(debitMetric.grossMxn, debitMetric.grossUsd, currency);
  const debitRefunds = pickCurrencyValue(debitMetric.refundsMxn, debitMetric.refundsUsd, currency);
  const debitNet = pickCurrencyValue(debitMetric.netMxn, debitMetric.netUsd, currency);
  const nafinIsr = pickCurrencyValue(nafinMetric.grossMxn, nafinMetric.grossUsd, currency);
  const nafinEarned = pickCurrencyValue(nafinMetric.refundsMxn, nafinMetric.refundsUsd, currency);
  const nafinNet = nafinEarned - nafinIsr;

  const totalMsiRemaining = activeMsiPlans.reduce(
    (sum, plan) =>
      sum + pickCurrencyValue(plan.remainingBalanceMxn, plan.remainingBalanceUsd, currency),
    0,
  );
  const totalMsiMonthly = activeMsiPlans.reduce((sum, plan) => {
    const monthlyMxn =
      plan.currency === 'USD'
        ? plan.monthlyInstallmentAmount * referenceFxRate
        : plan.monthlyInstallmentAmount;
    const monthlyUsd =
      plan.currency === 'USD'
        ? plan.monthlyInstallmentAmount
        : plan.monthlyInstallmentAmount / referenceFxRate;
    return sum + pickCurrencyValue(monthlyMxn, monthlyUsd, currency);
  }, 0);

  const chaseNet = pickCurrencyValue(
    byAccount.amazon_chase.netMxn,
    byAccount.amazon_chase.netUsd,
    currency,
  );
  const bbvaNet = pickCurrencyValue(
    byAccount.bbva_oro.netMxn,
    byAccount.bbva_oro.netUsd,
    currency,
  );
  const absTotalAccountNet = Math.max(Math.abs(chaseNet) + Math.abs(bbvaNet), 1);
  const chasePct = Math.round((Math.max(chaseNet, 0) / absTotalAccountNet) * 100);
  const bbvaPct = Math.max(0, 100 - chasePct);

  return (
    <section className="kpi-section" aria-label="Resumen financiero">
      <div className="kpi-grid">
        <article className="card kpi-card kpi-card--accent">
          <div className="kpi-card__header">
            <span className="kpi-card__label">
              {isNafinOnly
                ? `Flujo Neto Inversión (${periodLabel})`
                : isDebitOnly
                  ? `Flujo Neto (${periodLabel})`
                  : `Gasto Neto (${periodLabel})`}
            </span>
            <span className="pill pill--neutral">{spendTransactionCount} mov.</span>
          </div>
          <div className="kpi-card__value tabular-nums">{formatMoney(net, currency)}</div>
          <p className="kpi-card__sub">
            {isNafinOnly
              ? 'Retenciones ISR menos rendimientos e intereses cobrados'
              : isDebitOnly
                ? 'Retiros/Cargos menos Depósitos/Abonos (excl. pagos TDC)'
                : 'Bruto menos reembolsos/bonificaciones · sin bolsas de cuadre'}
          </p>
        </article>

        <article className="card kpi-card">
          <div className="kpi-card__header">
            <span className="kpi-card__label">
              {isNafinOnly
                ? 'Retenciones ISR'
                : isDebitOnly
                  ? 'Retiros / Cargos'
                  : 'Gasto Bruto'}
            </span>
            <span className="kpi-card__tag">
              {isNafinOnly
                ? 'Impuestos retenidos'
                : isDebitOnly
                  ? 'Salidas del periodo'
                  : 'Cargos del periodo'}
            </span>
          </div>
          <div className="kpi-card__value tabular-nums">{formatMoney(gross, currency)}</div>
          {isNafinOnly ? (
            <p className="kpi-card__sub">Retenciones de ISR aplicadas en el periodo</p>
          ) : isDebitOnly ? (
            <p className="kpi-card__sub">
              Retiros ATM, SPEI enviados, terceros y comisiones
            </p>
          ) : (
            <div className="kpi-card__split tabular-nums">
              <span>
                Compras nuevas: <strong>{formatMoney(newCharges, currency)}</strong>
              </span>
              <span>
                MSI arrastrados: <strong>{formatMoney(msiCarried, currency)}</strong>
              </span>
            </div>
          )}
        </article>

        <article className="card kpi-card">
          <div className="kpi-card__header">
            <span className="kpi-card__label">
              {isNafinOnly
                ? 'Rendimientos e Intereses'
                : isDebitOnly
                  ? 'Depósitos / Abonos'
                  : 'Reembolsos y Bonificaciones'}
            </span>
            <span className="pill pill--positive">Trazables</span>
          </div>
          <div className="kpi-card__value kpi-card__value--positive tabular-nums">
            {refunds > 0 ? `-${formatMoney(refunds, currency)}` : formatMoney(0, currency)}
          </div>
          <p className="kpi-card__sub">
            {isNafinOnly
              ? 'Rendimiento BONDDIA/ENERFIN e intereses CETES cobrados'
              : isDebitOnly
                ? 'Nómina, SPEI recibidos y otros abonos a cuenta'
                : 'Devoluciones, créditos y promociones (ej. Hot Sale BBVA)'}
          </p>
        </article>

        <article className="card kpi-card">
          <div className="kpi-card__header">
            <span className="kpi-card__label">Saldo MSI Pendiente</span>
            <span className="pill pill--warning">{activeMsiPlans.length} planes activos</span>
          </div>
          <div className="kpi-card__value tabular-nums">
            {formatMoney(totalMsiRemaining, currency)}
          </div>
          <p className="kpi-card__sub tabular-nums">
            Compromiso mensual estimado: <strong>{formatMoney(totalMsiMonthly, currency)}</strong>
          </p>
        </article>
      </div>

      {hasCredit && (
        <div className="card accounts-strip">
          <div className="accounts-strip__item">
            <div className="accounts-strip__title">
              <span className="dot dot--chase" />
              <strong>{accounts.amazon_chase?.name ?? 'Amazon Chase'}</strong>
              <span className="muted">
                {accounts.amazon_chase?.maskedNumber ?? 'XXXX 1289'} · USD
              </span>
            </div>
            <div className="accounts-strip__metrics tabular-nums">
              <span className="accounts-strip__net">{formatMoney(chaseNet, currency)}</span>
              <span className="muted">
                ({formatMoney(byAccount.amazon_chase.netUsd, 'USD')} nativo ·{' '}
                {byAccount.amazon_chase.count} mov.)
              </span>
            </div>
          </div>

          <div className="accounts-strip__bar" aria-label="Proporción entre tarjetas">
            <div
              className="accounts-strip__fill accounts-strip__fill--chase"
              style={{ width: `${chasePct}%` }}
            />
            <div
              className="accounts-strip__fill accounts-strip__fill--bbva"
              style={{ width: `${bbvaPct}%` }}
            />
          </div>

          <div className="accounts-strip__item accounts-strip__item--right">
            <div className="accounts-strip__title">
              <span className="dot dot--bbva" />
              <strong>{accounts.bbva_oro?.name ?? 'Tarjeta Oro BBVA'}</strong>
              <span className="muted">
                {accounts.bbva_oro?.maskedNumber ?? 'XXXXXX2608'} · MXN
              </span>
            </div>
            <div className="accounts-strip__metrics tabular-nums">
              <span className="accounts-strip__net">{formatMoney(bbvaNet, currency)}</span>
              <span className="muted">
                ({formatMoney(byAccount.bbva_oro.netMxn, 'MXN')} nativo · {byAccount.bbva_oro.count}{' '}
                mov.)
              </span>
            </div>
          </div>
        </div>
      )}

      {hasDebit && (
        <div className="card accounts-strip accounts-strip--debit">
          <div className="accounts-strip__item">
            <div className="accounts-strip__title">
              <span className="dot dot--bbva-debit" />
              <strong>{accounts.bbva_debito?.name ?? 'Cuenta Débito BBVA'}</strong>
              <span className="muted">
                {accounts.bbva_debito?.maskedNumber ?? 'XXXXXX6802'} · MXN · {debitMetric.count}{' '}
                mov.
              </span>
            </div>
          </div>
          <div className="accounts-strip__debit-metrics tabular-nums">
            <span>
              Retiros / Cargos: <strong>{formatMoney(debitGross, currency)}</strong>
            </span>
            <span>
              Depósitos / Abonos:{' '}
              <strong className="text-positive">
                {debitRefunds > 0 ? `-${formatMoney(debitRefunds, currency)}` : formatMoney(0, currency)}
              </strong>
            </span>
            <span>
              Flujo neto: <strong>{formatMoney(debitNet, currency)}</strong>
            </span>
          </div>
        </div>
      )}
      {hasNafin && (
        <div className="card accounts-strip accounts-strip--debit">
          <div className="accounts-strip__item">
            <div className="accounts-strip__title">
              <span className="dot dot--nafin" />
              <strong>{accounts.nafin_inversion?.name ?? 'Inversión NAFIN (CETESDirecto)'}</strong>
              <span className="muted">
                {accounts.nafin_inversion?.maskedNumber ?? 'CLABE ...3951'} · MXN ·{' '}
                {nafinMetric.count} mov.
              </span>
            </div>
          </div>
          <div className="accounts-strip__debit-metrics tabular-nums">
            <span>
              Rend. + Intereses:{' '}
              <strong className="text-positive">+{formatMoney(nafinEarned, currency)}</strong>
            </span>
            <span>
              Retenciones ISR: <strong>-{formatMoney(nafinIsr, currency)}</strong>
            </span>
            <span>
              Neto cobrado:{' '}
              <strong className="text-positive">+{formatMoney(nafinNet, currency)}</strong>
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
