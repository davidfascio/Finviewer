import type {
  AccountId,
  ConsolidatedFinanceDataset,
  CurrencyCode,
  GrossNetBreakdown,
  NormalizedTransaction,
  PurchaseChannel,
  TransactionType,
} from '../types/finanzas';

const MONTH_NAMES_SHORT = [
  'Ene',
  'Feb',
  'Mar',
  'Abr',
  'May',
  'Jun',
  'Jul',
  'Ago',
  'Sep',
  'Oct',
  'Nov',
  'Dic',
];

const MONTH_NAMES_LONG = [
  'Enero',
  'Febrero',
  'Marzo',
  'Abril',
  'Mayo',
  'Junio',
  'Julio',
  'Agosto',
  'Septiembre',
  'Octubre',
  'Noviembre',
  'Diciembre',
];

export function formatMoney(
  amount: number,
  currency: CurrencyCode,
  options?: { signed?: boolean },
): string {
  const formatted = new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(amount));

  if (amount < 0) {
    return `-${formatted}`;
  }
  if (options?.signed && amount > 0) {
    return `+${formatted}`;
  }
  return formatted;
}

export function formatMonthLabel(calendarMonth: string, long = false): string {
  const [yearStr, monthStr] = calendarMonth.split('-');
  const monthIdx = Number(monthStr) - 1;
  const names = long ? MONTH_NAMES_LONG : MONTH_NAMES_SHORT;
  if (!yearStr || Number.isNaN(monthIdx) || monthIdx < 0 || monthIdx > 11) {
    return calendarMonth;
  }
  return `${names[monthIdx]} ${yearStr}`;
}

export function formatIsoDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-');
  if (!year || !month || !day) {
    return isoDate;
  }
  const monthIdx = Number(month) - 1;
  const shortMonth = MONTH_NAMES_SHORT[monthIdx] ?? month;
  return `${day} ${shortMonth} ${year}`;
}

export function pickCurrencyValue(
  mxn: number,
  usd: number,
  currency: CurrencyCode,
): number {
  return currency === 'MXN' ? mxn : usd;
}

export function getBreakdownValues(
  breakdown: GrossNetBreakdown,
  currency: CurrencyCode,
): { gross: number; refunds: number; net: number } {
  return {
    gross: currency === 'MXN' ? breakdown.grossSpendMxn : breakdown.grossSpendUsd,
    refunds:
      currency === 'MXN'
        ? breakdown.refundsAndBonusesMxn
        : breakdown.refundsAndBonusesUsd,
    net: currency === 'MXN' ? breakdown.netSpendMxn : breakdown.netSpendUsd,
  };
}

export function getChannelLabel(channel: PurchaseChannel): string {
  switch (channel) {
    case 'online':
      return 'En línea';
    case 'physical':
      return 'Sucursal física';
    case 'subscription':
      return 'Suscripción';
    default:
      return 'Otro';
  }
}

export function getTransactionTypeLabel(type: TransactionType): string {
  switch (type) {
    case 'charge':
      return 'Cargo';
    case 'refund':
      return 'Reembolso';
    case 'credit':
      return 'Crédito';
    case 'bonus':
      return 'Bonificación';
    case 'fee':
      return 'Comisión';
    case 'interest':
      return 'Interés';
    case 'payment':
      return 'Pago tarjeta';
    case 'deposit':
      return 'Depósito / Abono';
    case 'withdrawal':
      return 'Retiro / Cargo';
    case 'interbank_charge':
      return 'Cargo interbancario';
    case 'investment':
      return 'Inversión (No gasto)';
    case 'yield':
      return 'Rendimiento';
    case 'investment_interest':
      return 'Intereses ganados';
    case 'tax_withholding':
      return 'Retención ISR';
  }
}

export function getAccountShortName(accountId: AccountId): string {
  if (accountId === 'amazon_chase') {
    return 'Amazon Chase';
  }
  if (accountId === 'bbva_debito') {
    return 'BBVA Débito';
  }
  if (accountId === 'nafin_inversion') {
    return 'NAFIN Inversión';
  }
  return 'BBVA Oro';
}

export interface ComputedCategoryRow {
  categoryId: string;
  grossMxn: number;
  refundsMxn: number;
  netMxn: number;
  grossUsd: number;
  refundsUsd: number;
  netUsd: number;
  transactionCount: number;
  subcategories: Array<{
    categoryId: string;
    subcategoryId: string;
    channel?: PurchaseChannel;
    grossMxn: number;
    refundsMxn: number;
    netMxn: number;
    grossUsd: number;
    refundsUsd: number;
    netUsd: number;
    transactionCount: number;
  }>;
}

/**
 * Recalcula métricas exactas (bruto vs neto, compras nuevas vs MSI) sobre un
 * subconjunto filtrado de transacciones, sin bolsas de cuadre.
 */
export function computeFilteredMetrics(transactions: NormalizedTransaction[]) {
  let grossMxn = 0;
  let refundsMxn = 0;
  let grossUsd = 0;
  let refundsUsd = 0;
  let newChargesMxn = 0;
  let msiInstallmentsMxn = 0;
  let newChargesUsd = 0;
  let msiInstallmentsUsd = 0;
  let spendTransactionCount = 0;

  const byAccount: Record<
    AccountId,
    { grossMxn: number; refundsMxn: number; netMxn: number; grossUsd: number; refundsUsd: number; netUsd: number; count: number }
  > = {
    amazon_chase: { grossMxn: 0, refundsMxn: 0, netMxn: 0, grossUsd: 0, refundsUsd: 0, netUsd: 0, count: 0 },
    bbva_oro: { grossMxn: 0, refundsMxn: 0, netMxn: 0, grossUsd: 0, refundsUsd: 0, netUsd: 0, count: 0 },
    bbva_debito: { grossMxn: 0, refundsMxn: 0, netMxn: 0, grossUsd: 0, refundsUsd: 0, netUsd: 0, count: 0 },
    nafin_inversion: { grossMxn: 0, refundsMxn: 0, netMxn: 0, grossUsd: 0, refundsUsd: 0, netUsd: 0, count: 0 },
  };

  const catMap = new Map<
    string,
    {
      grossMxn: number;
      refundsMxn: number;
      grossUsd: number;
      refundsUsd: number;
      count: number;
      subs: Map<
        string,
        {
          grossMxn: number;
          refundsMxn: number;
          grossUsd: number;
          refundsUsd: number;
          count: number;
          channels: Set<PurchaseChannel>;
        }
      >;
    }
  >();

  for (const tx of transactions) {
    if (tx.isExcludedFromSpend) {
      continue;
    }
    spendTransactionCount += 1;

    const acc = byAccount[tx.accountId];
    acc.count += 1;

    let catEntry = catMap.get(tx.categoryId);
    if (!catEntry) {
      catEntry = { grossMxn: 0, refundsMxn: 0, grossUsd: 0, refundsUsd: 0, count: 0, subs: new Map() };
      catMap.set(tx.categoryId, catEntry);
    }
    catEntry.count += 1;

    let subEntry = catEntry.subs.get(tx.subcategoryId);
    if (!subEntry) {
      subEntry = { grossMxn: 0, refundsMxn: 0, grossUsd: 0, refundsUsd: 0, count: 0, channels: new Set() };
      catEntry.subs.set(tx.subcategoryId, subEntry);
    }
    subEntry.count += 1;
    subEntry.channels.add(tx.channel);

    if (tx.amountNative >= 0) {
      grossMxn += tx.amountMxn;
      grossUsd += tx.amountUsd;
      acc.grossMxn += tx.amountMxn;
      acc.grossUsd += tx.amountUsd;
      catEntry.grossMxn += tx.amountMxn;
      catEntry.grossUsd += tx.amountUsd;
      subEntry.grossMxn += tx.amountMxn;
      subEntry.grossUsd += tx.amountUsd;

      const isCarriedMsi = Boolean(tx.msi?.isMsi && !tx.msi.isNewPurchaseThisMonth);
      if (isCarriedMsi) {
        msiInstallmentsMxn += tx.amountMxn;
        msiInstallmentsUsd += tx.amountUsd;
      } else {
        newChargesMxn += tx.amountMxn;
        newChargesUsd += tx.amountUsd;
      }
    } else {
      const absMxn = Math.abs(tx.amountMxn);
      const absUsd = Math.abs(tx.amountUsd);
      refundsMxn += absMxn;
      refundsUsd += absUsd;
      acc.refundsMxn += absMxn;
      acc.refundsUsd += absUsd;
      catEntry.refundsMxn += absMxn;
      catEntry.refundsUsd += absUsd;
      subEntry.refundsMxn += absMxn;
      subEntry.refundsUsd += absUsd;
    }
  }

  for (const id of ['amazon_chase', 'bbva_oro', 'bbva_debito', 'nafin_inversion'] as AccountId[]) {
    byAccount[id].netMxn = byAccount[id].grossMxn - byAccount[id].refundsMxn;
    byAccount[id].netUsd = byAccount[id].grossUsd - byAccount[id].refundsUsd;
  }

  const categories: ComputedCategoryRow[] = Array.from(catMap.entries())
    .map(([categoryId, data]) => {
      const subcategories = Array.from(data.subs.entries())
        .map(([subcategoryId, sub]) => ({
          categoryId,
          subcategoryId,
          channel: sub.channels.size === 1 ? Array.from(sub.channels)[0] : undefined,
          grossMxn: sub.grossMxn,
          refundsMxn: sub.refundsMxn,
          netMxn: sub.grossMxn - sub.refundsMxn,
          grossUsd: sub.grossUsd,
          refundsUsd: sub.refundsUsd,
          netUsd: sub.grossUsd - sub.refundsUsd,
          transactionCount: sub.count,
        }))
        .sort((a, b) => b.netMxn - a.netMxn);

      return {
        categoryId,
        grossMxn: data.grossMxn,
        refundsMxn: data.refundsMxn,
        netMxn: data.grossMxn - data.refundsMxn,
        grossUsd: data.grossUsd,
        refundsUsd: data.refundsUsd,
        netUsd: data.grossUsd - data.refundsUsd,
        transactionCount: data.count,
        subcategories,
      };
    })
    .sort((a, b) => b.netMxn - a.netMxn);

  return {
    grossMxn,
    refundsMxn,
    netMxn: grossMxn - refundsMxn,
    grossUsd,
    refundsUsd,
    netUsd: grossUsd - refundsUsd,
    newChargesMxn,
    msiInstallmentsMxn,
    newChargesUsd,
    msiInstallmentsUsd,
    spendTransactionCount,
    byAccount,
    categories,
  };
}

export function isValidConsolidatedDataset(value: unknown): value is ConsolidatedFinanceDataset {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.schemaVersion === 'string' &&
    typeof obj.referenceFxRateMxnPerUsd === 'number' &&
    Array.isArray(obj.transactions) &&
    Array.isArray(obj.monthlySummaries) &&
    Array.isArray(obj.activeMsiPlans)
  );
}
