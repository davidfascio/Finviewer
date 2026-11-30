/**
 * Normalizador y consolidador TypeScript 100% client-side.
 * Portado 1-a-1 de `parser_python/normalize.py`, consumiendo directamente
 * `config/categories.json` y `config/fx_config.json`.
 */

import rawFxConfig from '../../../config/fx_config.json';
import { categoriesConfig } from '../data/categories';
import type {
  AccountId,
  CalendarMonth,
  CategoryBreakdown,
  ConsolidatedFinanceDataset,
  CurrencyCode,
  FxInfo,
  GrossNetBreakdown,
  InvestmentMonthlySummary,
  IsoDateString,
  MonthlySummary,
  MsiActivePlanSummary,
  MsiPlanInfo,
  NormalizedTransaction,
  PurchaseChannel,
  SubcategoryBreakdown,
  TransactionType,
} from '../types/finanzas';
import type { RawTransaction } from './types';

const SCHEMA_VERSION = '1.0.0';
const DEFAULT_FX_RATE =
  typeof (rawFxConfig as { referenceFxRateMxnPerUsd?: unknown }).referenceFxRateMxnPerUsd ===
  'number'
    ? (rawFxConfig as { referenceFxRateMxnPerUsd: number }).referenceFxRateMxnPerUsd
    : 17.7;

const MSI_PREFIX_OR_TAG_RE =
  /(?:^\s*(?:PARC\.?\s*)?\d{1,2}\s*(?:DE|\/)\s*\d{1,2}\s+|\s+(?:PARC\.?\s*)?\d{1,2}\s*(?:DE|\/)\s*\d{1,2}(?:\s*MSI)?\b)/gi;
const CARD_DIGITAL_SUFFIX_RE = /\s*;\s*Tarjeta\s+.*$/i;

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function round6(val: number): number {
  return Math.round(val * 1_000_000) / 1_000_000;
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toUpperCase();
}

function cleanMerchantDisplay(descriptionRaw: string): string {
  const cleaned = descriptionRaw
    .trim()
    .replace(MSI_PREFIX_OR_TAG_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || descriptionRaw.trim();
}

function cleanMsiPlanMerchantKey(merchant: string): string {
  return normalizeText(
    merchant.replace(CARD_DIGITAL_SUFFIX_RE, '').replace(MSI_PREFIX_OR_TAG_RE, ' '),
  );
}

/** Hash determinístico síncrono (doble FNV-1a 64-bit hex) para IDs estables en navegador. */
function deterministicHex(input: string, length: number): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x01000193);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${part1}${part2}`.slice(0, length);
}

function matchesAnyPattern(textUpper: string, patterns: string[]): boolean {
  return patterns.some((pat) => textUpper.includes(pat.toUpperCase()));
}

function categorizeTransaction(
  descriptionRaw: string,
  accountId: AccountId,
  amountNative?: number,
): {
  merchantNormalized: string;
  categoryId: string;
  subcategoryId: string;
  channel: PurchaseChannel;
  txTypeOverride?: TransactionType;
} {
  const descUpper = normalizeText(descriptionRaw);

  // En débito BBVA, un abono `PAGO CUENTA DE TERCERO` (monto < 0) es ingreso/depósito,
  // mientras que el cargo con el mismo título (monto > 0) es transferencia enviada.
  if (
    accountId === 'bbva_debito' &&
    amountNative !== undefined &&
    amountNative < 0 &&
    descUpper.includes('PAGO CUENTA DE TERCERO')
  ) {
    return {
      merchantNormalized: cleanMerchantDisplay(descriptionRaw),
      categoryId: 'ingresos_y_depositos',
      subcategoryId: 'depositos_y_abonos',
      channel: 'other',
      txTypeOverride: 'deposit',
    };
  }

  const merchantRules = [...categoriesConfig.merchantRules].sort(
    (a, b) => (a.priority ?? 999) - (b.priority ?? 999),
  );
  for (const rule of merchantRules) {
    if (rule.accountId && rule.accountId !== accountId) {
      continue;
    }
    const matched =
      rule.matchType === 'regex'
        ? new RegExp(rule.pattern, 'i').test(descUpper)
        : descUpper.includes(rule.pattern.toUpperCase());
    if (matched) {
      return {
        merchantNormalized: rule.merchantNormalized,
        categoryId: rule.categoryId,
        subcategoryId: rule.subcategoryId,
        channel: rule.channel ?? 'other',
        txTypeOverride: rule.transactionTypeOverride,
      };
    }
  }

  for (const category of categoriesConfig.categories) {
    for (const subcategory of category.subcategories) {
      if (matchesAnyPattern(descUpper, subcategory.keywords)) {
        const channel: PurchaseChannel =
          category.id === 'suscripciones_y_digital' ? 'subscription' : 'other';
        return {
          merchantNormalized: cleanMerchantDisplay(descriptionRaw),
          categoryId: category.id,
          subcategoryId: subcategory.id,
          channel,
        };
      }
    }
  }

  return {
    merchantNormalized: cleanMerchantDisplay(descriptionRaw),
    categoryId: categoriesConfig.defaultCategory ?? 'sin_clasificar',
    subcategoryId: categoriesConfig.defaultSubcategory ?? 'por_revisar',
    channel: 'other',
  };
}

function classifyTransactionType(
  raw: RawTransaction,
  txTypeOverride?: TransactionType,
): { transactionType: TransactionType; isExcludedFromSpend: boolean } {
  const descUpper = normalizeText(raw.description_raw);
  const rules = categoriesConfig.transactionTypeRules;

  if (raw.account_id === 'nafin_inversion') {
    if (
      raw.amount_native > 0 &&
      (descUpper.includes('RETENCION ISR') ||
        descUpper.includes('RETENCIÓN ISR') ||
        descUpper.includes('ISR RETENIDO'))
    ) {
      return { transactionType: 'tax_withholding', isExcludedFromSpend: false };
    }
    if (raw.amount_native < 0) {
      if (descUpper.includes('INTERESES')) {
        return { transactionType: 'investment_interest', isExcludedFromSpend: false };
      }
      return { transactionType: 'yield', isExcludedFromSpend: false };
    }
  }

  if (matchesAnyPattern(descUpper, rules.paymentPatterns)) {
    return { transactionType: 'payment', isExcludedFromSpend: true };
  }
  if (
    raw.amount_native > 0 &&
    rules.investmentPatterns &&
    matchesAnyPattern(descUpper, rules.investmentPatterns)
  ) {
    return { transactionType: 'investment', isExcludedFromSpend: true };
  }
  if (txTypeOverride) {
    return {
      transactionType: txTypeOverride,
      isExcludedFromSpend: txTypeOverride === 'payment' || txTypeOverride === 'investment',
    };
  }
  if (raw.amount_native < 0) {
    if (matchesAnyPattern(descUpper, rules.bonusPatterns)) {
      return { transactionType: 'bonus', isExcludedFromSpend: false };
    }
    if (matchesAnyPattern(descUpper, rules.refundPatterns)) {
      return { transactionType: 'refund', isExcludedFromSpend: false };
    }
    if (raw.account_id === 'bbva_debito') {
      return { transactionType: 'deposit', isExcludedFromSpend: false };
    }
    return { transactionType: 'credit', isExcludedFromSpend: false };
  }
  if (matchesAnyPattern(descUpper, rules.interestPatterns)) {
    return { transactionType: 'interest', isExcludedFromSpend: false };
  }
  if (matchesAnyPattern(descUpper, rules.feePatterns)) {
    return { transactionType: 'fee', isExcludedFromSpend: false };
  }
  if (raw.account_id === 'bbva_debito') {
    return { transactionType: 'withdrawal', isExcludedFromSpend: false };
  }
  return { transactionType: 'charge', isExcludedFromSpend: false };
}

function convertAmounts(
  raw: RawTransaction,
  referenceFxRate: number,
): { amountMxn: number; amountUsd: number; fx: FxInfo } {
  if (raw.currency === 'USD') {
    if (
      raw.original_currency === 'MXN' &&
      raw.original_amount != null &&
      raw.amount_native !== 0
    ) {
      const implied = Math.abs(raw.original_amount / raw.amount_native);
      const effectiveRate = raw.statement_exchg_rate || implied;
      const amountMxn =
        raw.amount_native < 0 ? -Math.abs(raw.original_amount) : Math.abs(raw.original_amount);
      return {
        amountMxn: round2(amountMxn),
        amountUsd: round2(raw.amount_native),
        fx: {
          rateMxnPerUsd: round6(effectiveRate),
          source: 'statement_exchg_rate',
          originalCurrency: raw.original_currency,
          originalAmount: round2(raw.original_amount),
          ...(raw.statement_exchg_rate != null
            ? { statementExchgRate: round6(raw.statement_exchg_rate) }
            : {}),
        },
      };
    }

    if (raw.statement_exchg_rate != null && raw.statement_exchg_rate > 0) {
      return {
        amountMxn: round2(raw.amount_native * raw.statement_exchg_rate),
        amountUsd: round2(raw.amount_native),
        fx: {
          rateMxnPerUsd: round6(raw.statement_exchg_rate),
          source: 'statement_exchg_rate',
          ...(raw.original_currency ? { originalCurrency: raw.original_currency } : {}),
          ...(raw.original_amount != null
            ? { originalAmount: round2(raw.original_amount) }
            : {}),
          statementExchgRate: round6(raw.statement_exchg_rate),
        },
      };
    }

    return {
      amountMxn: round2(raw.amount_native * referenceFxRate),
      amountUsd: round2(raw.amount_native),
      fx: {
        rateMxnPerUsd: round6(referenceFxRate),
        source: 'reference_config',
        ...(raw.original_currency ? { originalCurrency: raw.original_currency } : {}),
        ...(raw.original_amount != null ? { originalAmount: round2(raw.original_amount) } : {}),
      },
    };
  }

  return {
    amountMxn: round2(raw.amount_native),
    amountUsd: round2(raw.amount_native / referenceFxRate),
    fx: {
      rateMxnPerUsd: round6(referenceFxRate),
      source: 'reference_config',
      ...(raw.original_currency ? { originalCurrency: raw.original_currency } : {}),
      ...(raw.original_amount != null ? { originalAmount: round2(raw.original_amount) } : {}),
      ...(raw.statement_exchg_rate != null
        ? { statementExchgRate: round6(raw.statement_exchg_rate) }
        : {}),
    },
  };
}

function buildMsiInfo(raw: RawTransaction, merchantNormalized: string): MsiPlanInfo | undefined {
  if (raw.msi_total_installments == null || raw.msi_total_installments <= 1) {
    return undefined;
  }

  const current = raw.msi_current_installment ?? 1;
  const total = raw.msi_total_installments;
  let remainingInstallments = Math.max(total - current, 0);

  const planSeed = [
    raw.account_id,
    cleanMsiPlanMerchantKey(merchantNormalized),
    raw.msi_original_purchase_date ?? '',
    String(total),
    raw.msi_original_total_amount != null
      ? raw.msi_original_total_amount.toFixed(2)
      : Math.abs(raw.amount_native).toFixed(2),
  ].join('|');
  const planId = `msi_${deterministicHex(planSeed, 12)}`;

  let remainingBalance = raw.msi_remaining_balance ?? null;
  if (remainingBalance !== null && remainingBalance <= 0.005) {
    remainingBalance = 0.0;
    remainingInstallments = 0;
  } else if (remainingBalance === null) {
    remainingBalance = round2(Math.abs(raw.amount_native) * remainingInstallments);
  }

  return {
    isMsi: true,
    planId,
    currentInstallment: current,
    totalInstallments: total,
    ...(raw.msi_original_purchase_date
      ? { originalPurchaseDate: raw.msi_original_purchase_date as IsoDateString }
      : {}),
    ...(raw.msi_original_total_amount != null
      ? { originalTotalAmount: round2(raw.msi_original_total_amount) }
      : {}),
    remainingBalance: round2(remainingBalance),
    remainingInstallments,
    isNewPurchaseThisMonth: current === 1,
  };
}

function buildTransactionId(raw: RawTransaction): string {
  const parts = [
    raw.account_id,
    raw.transaction_date,
    normalizeText(raw.description_raw),
    raw.amount_native.toFixed(2),
    raw.currency,
    String(raw.msi_current_installment ?? ''),
    String(raw.msi_total_installments ?? ''),
    raw.msi_original_purchase_date ?? '',
    raw.msi_original_total_amount != null ? raw.msi_original_total_amount.toFixed(2) : '',
  ];
  if ((raw.occurrence_index ?? 1) > 1) {
    parts.push(`occ=${raw.occurrence_index}`);
  }
  return `tx_${deterministicHex(parts.join('|'), 16)}`;
}

interface Accumulator {
  grossMxn: number;
  refundsMxn: number;
  grossUsd: number;
  refundsUsd: number;
  count: number;
  channels: Set<PurchaseChannel>;
}

function makeAcc(): Accumulator {
  return {
    grossMxn: 0,
    refundsMxn: 0,
    grossUsd: 0,
    refundsUsd: 0,
    count: 0,
    channels: new Set(),
  };
}

function addToAcc(acc: Accumulator, tx: NormalizedTransaction): void {
  if (tx.isExcludedFromSpend) {
    return;
  }
  acc.count += 1;
  acc.channels.add(tx.channel);
  if (tx.amountNative >= 0) {
    acc.grossMxn += tx.amountMxn;
    acc.grossUsd += tx.amountUsd;
  } else {
    acc.refundsMxn += Math.abs(tx.amountMxn);
    acc.refundsUsd += Math.abs(tx.amountUsd);
  }
}

function accToBreakdown(acc: Accumulator): GrossNetBreakdown {
  return {
    grossSpendMxn: round2(acc.grossMxn),
    refundsAndBonusesMxn: round2(acc.refundsMxn),
    netSpendMxn: round2(acc.grossMxn - acc.refundsMxn),
    grossSpendUsd: round2(acc.grossUsd),
    refundsAndBonusesUsd: round2(acc.refundsUsd),
    netSpendUsd: round2(acc.grossUsd - acc.refundsUsd),
    transactionCount: acc.count,
  };
}

function buildMonthlySummaries(transactions: NormalizedTransaction[]): MonthlySummary[] {
  const byMonth = new Map<string, NormalizedTransaction[]>();
  for (const tx of transactions) {
    const list = byMonth.get(tx.calendarMonth) ?? [];
    list.push(tx);
    byMonth.set(tx.calendarMonth, list);
  }

  return Array.from(byMonth.keys())
    .sort()
    .map((month) => {
      const monthTxs = byMonth.get(month) ?? [];
      const totals = makeAcc();
      const byAccount: Record<AccountId, Accumulator> = {
        amazon_chase: makeAcc(),
        bbva_oro: makeAcc(),
        bbva_debito: makeAcc(),
        nafin_inversion: makeAcc(),
      };
      const byCategory = new Map<string, Accumulator>();
      const bySubcategory = new Map<string, Accumulator>();

      let newChargesMxn = 0;
      let msiInstallmentsMxn = 0;
      let newChargesUsd = 0;
      let msiInstallmentsUsd = 0;

      for (const tx of monthTxs) {
        addToAcc(totals, tx);
        addToAcc(byAccount[tx.accountId], tx);

        const catAcc = byCategory.get(tx.categoryId) ?? makeAcc();
        addToAcc(catAcc, tx);
        byCategory.set(tx.categoryId, catAcc);

        const subKey = `${tx.categoryId}::${tx.subcategoryId}`;
        const subAcc = bySubcategory.get(subKey) ?? makeAcc();
        addToAcc(subAcc, tx);
        bySubcategory.set(subKey, subAcc);

        if (!tx.isExcludedFromSpend && tx.amountNative > 0) {
          const isCarriedMsi = Boolean(tx.msi?.isMsi && !tx.msi.isNewPurchaseThisMonth);
          if (isCarriedMsi) {
            msiInstallmentsMxn += tx.amountMxn;
            msiInstallmentsUsd += tx.amountUsd;
          } else {
            newChargesMxn += tx.amountMxn;
            newChargesUsd += tx.amountUsd;
          }
        }
      }

      const categoryBreakdowns: CategoryBreakdown[] = Array.from(byCategory.keys())
        .sort()
        .map((catId) => {
          const subcategories: SubcategoryBreakdown[] = Array.from(bySubcategory.entries())
            .filter(([key]) => key.startsWith(`${catId}::`))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, acc]) => {
              const subId = key.slice(catId.length + 2);
              return {
                categoryId: catId,
                subcategoryId: subId,
                ...accToBreakdown(acc),
                ...(acc.channels.size === 1 ? { channel: Array.from(acc.channels)[0] } : {}),
              };
            });

          return {
            categoryId: catId,
            ...accToBreakdown(byCategory.get(catId)!),
            subcategories,
          };
        });

      return {
        calendarMonth: month as CalendarMonth,
        totals: accToBreakdown(totals),
        newChargesMxn: round2(newChargesMxn),
        msiInstallmentsMxn: round2(msiInstallmentsMxn),
        newChargesUsd: round2(newChargesUsd),
        msiInstallmentsUsd: round2(msiInstallmentsUsd),
        byAccount: {
          amazon_chase: accToBreakdown(byAccount.amazon_chase),
          bbva_oro: accToBreakdown(byAccount.bbva_oro),
          bbva_debito: accToBreakdown(byAccount.bbva_debito),
          nafin_inversion: accToBreakdown(byAccount.nafin_inversion),
        },
        byCategory: categoryBreakdowns,
      };
    });
}

function buildActiveMsiPlans(
  transactions: NormalizedTransaction[],
  referenceFxRate: number,
): MsiActivePlanSummary[] {
  const latestStmtByAccount = new Map<AccountId, string>();
  for (const tx of transactions) {
    const prev = latestStmtByAccount.get(tx.accountId);
    if (!prev || tx.statementMonth > prev) {
      latestStmtByAccount.set(tx.accountId, tx.statementMonth);
    }
  }

  const latestByPlan = new Map<string, NormalizedTransaction>();
  for (const tx of transactions) {
    if (!tx.msi?.isMsi || !tx.msi.planId) {
      continue;
    }
    const existing = latestByPlan.get(tx.msi.planId);
    const txTuple = `${tx.statementMonth}|${tx.calendarMonth}|${String(tx.msi.currentInstallment ?? 0).padStart(3, '0')}`;
    const prevTuple = existing
      ? `${existing.statementMonth}|${existing.calendarMonth}|${String(existing.msi?.currentInstallment ?? 0).padStart(3, '0')}`
      : '';
    if (!existing || txTuple > prevTuple) {
      latestByPlan.set(tx.msi.planId, tx);
    }
  }

  const activePlans: MsiActivePlanSummary[] = [];
  for (const [planId, tx] of latestByPlan.entries()) {
    const msi = tx.msi;
    if (!msi) {
      continue;
    }
    const latestStmt = latestStmtByAccount.get(tx.accountId);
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

    activePlans.push({
      planId,
      accountId: tx.accountId,
      merchantNormalized: tx.merchantNormalized,
      categoryId: tx.categoryId,
      subcategoryId: tx.subcategoryId,
      ...(msi.originalPurchaseDate ? { originalPurchaseDate: msi.originalPurchaseDate } : {}),
      currency: tx.currency,
      ...(msi.originalTotalAmount != null
        ? { originalTotalAmount: round2(msi.originalTotalAmount) }
        : {}),
      monthlyInstallmentAmount: round2(Math.abs(tx.amountNative)),
      currentInstallment: msi.currentInstallment ?? 1,
      totalInstallments: msi.totalInstallments ?? 1,
      remainingInstallments,
      remainingBalanceNative: round2(remainingNative),
      remainingBalanceMxn: round2(remainingMxn),
      remainingBalanceUsd: round2(remainingUsd),
      lastSeenMonth: tx.calendarMonth,
    });
  }

  activePlans.sort((a, b) => {
    const da = a.originalPurchaseDate ?? '9999-99-99';
    const db = b.originalPurchaseDate ?? '9999-99-99';
    if (da !== db) {
      return da.localeCompare(db);
    }
    if (b.remainingBalanceMxn !== a.remainingBalanceMxn) {
      return b.remainingBalanceMxn - a.remainingBalanceMxn;
    }
    return a.merchantNormalized.localeCompare(b.merchantNormalized);
  });

  return activePlans;
}

function parseIsoToUtcMs(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  return Date.UTC(y, (m || 1) - 1, d || 1);
}

/**
 * Concilia pagos a TDC hechos desde `bbva_debito` contra movimientos de tarjetas de crédito
 * cargadas por la misma cantidad (dentro de `maxDayDiff` días). Si no existe un movimiento
 * de crédito relacionado, se reclasifica como `interbank_charge` ("Cargo interbancario")
 * y se acumula en el total de cargos (`isExcludedFromSpend: false`).
 */
function reconcileDebitCardPayments(
  transactions: NormalizedTransaction[],
  maxDayDiff = 7,
): NormalizedTransaction[] {
  const MS_PER_DAY = 86_400_000;
  const creditCandidates: Array<{
    idx: number;
    tx: NormalizedTransaction;
    ms: number;
  }> = [];

  for (let i = 0; i < transactions.length; i += 1) {
    const tx = transactions[i];
    if (tx.accountId !== 'bbva_debito' && tx.amountNative < 0) {
      creditCandidates.push({
        idx: i,
        tx,
        ms: parseIsoToUtcMs(tx.transactionDate),
      });
    }
  }

  const matchedCreditIndices = new Set<number>();

  return transactions.map((tx) => {
    if (
      tx.accountId !== 'bbva_debito' ||
      tx.transactionType !== 'payment' ||
      tx.amountNative <= 0
    ) {
      return tx;
    }

    const debMs = parseIsoToUtcMs(tx.transactionDate);
    const debAmt = round2(Math.abs(tx.amountMxn));

    let bestMatch: { priority: number; dayDiff: number; credIdx: number } | null = null;

    for (const cand of creditCandidates) {
      if (matchedCreditIndices.has(cand.idx)) {
        continue;
      }
      const dayDiff = Math.round(Math.abs(debMs - cand.ms) / MS_PER_DAY);
      if (dayDiff > maxDayDiff) {
        continue;
      }
      const credAmtMxn = round2(Math.abs(cand.tx.amountMxn));
      const credAmtNat =
        cand.tx.currency === 'MXN' ? round2(Math.abs(cand.tx.amountNative)) : null;
      const sameAmount =
        Math.abs(debAmt - credAmtMxn) <= 0.01 ||
        (credAmtNat !== null && Math.abs(debAmt - credAmtNat) <= 0.01);
      if (!sameAmount) {
        continue;
      }
      const priority = cand.tx.transactionType === 'payment' ? 0 : 1;
      if (
        !bestMatch ||
        priority < bestMatch.priority ||
        (priority === bestMatch.priority && dayDiff < bestMatch.dayDiff)
      ) {
        bestMatch = { priority, dayDiff, credIdx: cand.idx };
      }
    }

    if (bestMatch) {
      matchedCreditIndices.add(bestMatch.credIdx);
      return tx;
    }

    return {
      ...tx,
      transactionType: 'interbank_charge',
      isExcludedFromSpend: false,
      categoryId: 'efectivo_y_transferencias',
      subcategoryId: 'cargos_interbancarios',
    };
  });
}

function deduplicateInvestmentSummaries(
  summaries: InvestmentMonthlySummary[],
): InvestmentMonthlySummary[] {
  const map = new Map<string, InvestmentMonthlySummary>();
  for (const item of summaries) {
    if (!item.calendarMonth) {
      continue;
    }
    const key = `${item.accountId ?? 'nafin_inversion'}::${item.calendarMonth}`;
    map.set(key, item);
  }
  return Array.from(map.values()).sort((a, b) => a.calendarMonth.localeCompare(b.calendarMonth));
}

export function consolidateRawTransactions(
  rawTransactions: RawTransaction[],
  referenceFxRate: number = DEFAULT_FX_RATE,
  baseCurrency: CurrencyCode = 'MXN',
  investmentSummaries: InvestmentMonthlySummary[] = [],
): ConsolidatedFinanceDataset {
  const seen = new Map<string, NormalizedTransaction>();

  for (const raw of rawTransactions) {
    const calendarMonth = raw.transaction_date.slice(0, 7) as CalendarMonth;
    const cat = categorizeTransaction(raw.description_raw, raw.account_id, raw.amount_native);
    const { transactionType, isExcludedFromSpend } = classifyTransactionType(
      raw,
      cat.txTypeOverride,
    );
    const { amountMxn, amountUsd, fx } = convertAmounts(raw, referenceFxRate);
    const msi = buildMsiInfo(raw, cat.merchantNormalized);
    const id = buildTransactionId(raw);

    if (!seen.has(id)) {
      seen.set(id, {
        id,
        accountId: raw.account_id,
        statementMonth: raw.statement_month as CalendarMonth,
        transactionDate: raw.transaction_date as IsoDateString,
        ...(raw.posting_date ? { postingDate: raw.posting_date as IsoDateString } : {}),
        calendarMonth,
        descriptionRaw: raw.description_raw.trim(),
        merchantNormalized: cat.merchantNormalized,
        categoryId: cat.categoryId,
        subcategoryId: cat.subcategoryId,
        channel: cat.channel,
        transactionType,
        currency: raw.currency,
        amountNative: round2(raw.amount_native),
        amountMxn,
        amountUsd,
        fx,
        ...(msi ? { msi } : {}),
        isExcludedFromSpend,
        ...(raw.source_file ? { sourceFile: raw.source_file } : {}),
        ...(raw.notes ? { notes: raw.notes } : {}),
      });
    }
  }

  const deduped = reconcileDebitCardPayments(
    Array.from(seen.values()).sort((a, b) => {
      if (a.transactionDate !== b.transactionDate) {
        return a.transactionDate.localeCompare(b.transactionDate);
      }
      if (a.accountId !== b.accountId) {
        return a.accountId.localeCompare(b.accountId);
      }
      return a.id.localeCompare(b.id);
    }),
  );

  const dedupedInvestments = deduplicateInvestmentSummaries(investmentSummaries);

  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    referenceFxRateMxnPerUsd: Number(referenceFxRate.toFixed(4)),
    baseCurrency,
    accounts: categoriesConfig.accounts,
    transactions: deduped,
    monthlySummaries: buildMonthlySummaries(deduped),
    activeMsiPlans: buildActiveMsiPlans(deduped, referenceFxRate),
    ...(dedupedInvestments.length > 0 ? { investmentSummaries: dedupedInvestments } : {}),
  };
}
