/**
 * Parser TypeScript de estados de cuenta PDF para Amazon Chase (USD).
 * Portado 1-a-1 de `parser_python/parse_chase.py`.
 */

import type { RawTransaction } from './types';

const ACCOUNT_ID = 'amazon_chase' as const;
const NATIVE_CURRENCY = 'USD' as const;

const OPENING_CLOSING_RE =
  /Opening\s*\/\s*Closing\s*Date\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s*[-–—]\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i;
const STATEMENT_DATE_RE = /(?:Statement|Closing)\s*Date\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i;
const FILENAME_DATE_RE = /(20\d{2})(\d{2})(\d{2})/;
const ACCOUNT_LAST4_RE = /Account\s+Number\s*:?\s*(?:[X*\d]{4}[\s-]*){3}(\d{4})/i;

const ACTIVITY_START_RE = /^\s*ACCOUNT\s*ACTIVITY/i;
const ACTIVITY_END_RE =
  /^\s*(?:20\d{2}\s+Totals\s+Year-to-Date|INTEREST\s+CHARGES\b|(?:AMAZON|PRIME|ULTIMATE)?\s*REWARDS\s+SUMMARY\b|IMPORTANT\s+INFORMATION\b|YOUR\s+ACCOUNT\s+MESSAGES\b)/i;

const SUBSECTION_PATTERNS = [
  /^\s*PAYMENTS\s+AND\s+OTHER\s+CREDITS\b/i,
  /^\s*PURCHASES?\b/i,
  /^\s*FEES\s+CHARGED\b/i,
  /^\s*INTEREST\s+CHARGED\b/i,
  /^\s*CASH\s+ADVANCES?\b/i,
  /^\s*BALANCE\s+TRANSFERS?\b/i,
];

const SKIP_LINE_RE =
  /^\s*(?:Date\s+of\s+Transaction\b|Merchant\s+Name\s+or\s+Transaction\s+Description\b|TOTAL\s+(?:FEES|INTEREST|PURCHASES|PAYMENTS)\b|Page\s+\d+\s+of\s+\d+\b|Account\s+Number\b|Opening\s*\/\s*Closing\s+Date\b|Previous\s+Balance\b|New\s+Balance\b|Minimum\s+Payment\s+Due\b|Payment\s+Due\s+Date\b|Credit\s+Access\s+Line\b|Available\s+Credit\b|Statement\s+Date\b)/i;

const DECIMAL_NUM = '(?:\\d[\\d,]*)?\\.\\d{2}';
const AMOUNT_TOKEN = `(?:[+-]?\\s*\\$?\\s*${DECIMAL_NUM}-?|\\(\\$?\\s*${DECIMAL_NUM}\\))`;
const TX_LINE_RE = new RegExp(
  `^\\s*(\\d{1,2}\\/\\d{1,2})(?:\\s+(\\d{1,2}\\/\\d{1,2}))?\\s+(.+?)\\s+(${AMOUNT_TOKEN})\\s*$`,
);

const FX_CURRENCY_ONLY_RE = /^\s*(?:\d{1,2}\/\d{1,2}\s+)?([A-Z][A-Z\s]{2,30})\s*$/i;
const FX_RATE_LINE_RE = new RegExp(
  `^\\s*(?:\\d{1,2}\\/\\d{1,2}\\s+)?([+-]?${DECIMAL_NUM})\\s+(?:([A-Z][A-Z\\s]{1,28}?)\\s+)?[xX×]\\s*([\\d.]+)\\s*\\(?\\s*EXCH(?:G|ANGE)?\\s*RATE\\s*\\)?\\s*$`,
  'i',
);
const ORDER_NUMBER_RE = /^\s*(Order\s+Number\s*:?\s*[\w-]+)\s*$/i;

const MXN_ALIASES = new Set([
  'MEXICAN PESO',
  'MEXICAN PESOS',
  'MXN',
  'PESO MEXICANO',
  'PESOS MEXICANOS',
  'NUEVO PESO',
]);
const USD_ALIASES = new Set(['US DOLLAR', 'US DOLLARS', 'USD', 'U.S. DOLLAR', 'U.S. DOLLARS']);

export interface ChaseParseResult {
  sourceFile: string | null;
  statementMonth: string;
  openingDate: string | null;
  closingDate: string | null;
  accountLast4: string | null;
  transactions: RawTransaction[];
  warnings: string[];
}

function makeUtcDate(year: number, month: number, day: number): Date | null {
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt;
}

function formatUtcIso(dt: Date): string {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysUtc(dt: Date, days: number): Date {
  return new Date(dt.getTime() + days * 86_400_000);
}

function diffDaysUtc(a: Date, b: Date): number {
  return Math.round((a.getTime() - b.getTime()) / 86_400_000);
}

function parseUsFullDate(value: string): Date | null {
  const parts = value.trim().split('/');
  if (parts.length !== 3) {
    return null;
  }
  const month = Number(parts[0]);
  const day = Number(parts[1]);
  let year = Number(parts[2]);
  if (year < 100) {
    year += 2000;
  }
  return makeUtcDate(year, month, day);
}

function parseAmount(token: string): number {
  let cleaned = token.trim().replace(/[$,\s]/g, '');
  let negative = false;
  if (cleaned.startsWith('(') && cleaned.endsWith(')')) {
    negative = true;
    cleaned = cleaned.slice(1, -1);
  } else if (cleaned.endsWith('-')) {
    negative = true;
    cleaned = cleaned.slice(0, -1);
  } else if (cleaned.startsWith('-')) {
    negative = true;
    cleaned = cleaned.slice(1);
  } else if (cleaned.startsWith('+')) {
    cleaned = cleaned.slice(1);
  }
  const value = Number.parseFloat(cleaned);
  return negative ? -Math.abs(value) : value;
}

function roundTo(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function resolveMmDdDate(mmdd: string, openingDate: Date | null, closingDate: Date): Date | null {
  const [mStr, dStr] = mmdd.trim().split('/');
  const month = Number(mStr);
  const day = Number(dStr);
  if (Number.isNaN(month) || Number.isNaN(day) || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const closingYear = closingDate.getUTCFullYear();
  const candidates: Date[] = [];
  for (const y of [closingYear - 1, closingYear, closingYear + 1]) {
    const dt = makeUtcDate(y, month, day);
    if (dt) {
      candidates.push(dt);
    }
  }
  if (candidates.length === 0) {
    return null;
  }

  const upperBound = addDaysUtc(closingDate, 3);
  if (openingDate) {
    const lowerBound = addDaysUtc(openingDate, -45);
    const inWindow = candidates.filter((d) => d >= lowerBound && d <= upperBound);
    if (inWindow.length > 0) {
      return inWindow.reduce((best, cur) =>
        Math.abs(diffDaysUtc(closingDate, cur)) < Math.abs(diffDaysUtc(closingDate, best))
          ? cur
          : best,
      );
    }
  }

  const notFuture = candidates.filter((d) => d <= upperBound);
  if (notFuture.length > 0) {
    return notFuture.reduce((best, cur) => (cur > best ? cur : best));
  }

  return candidates.reduce((best, cur) =>
    Math.abs(diffDaysUtc(closingDate, cur)) < Math.abs(diffDaysUtc(closingDate, best))
      ? cur
      : best,
  );
}

function normalizeFxRateToMxnPerUsd(
  rawRate: number,
  originalAmount: number,
  usdAmount: number,
): number | null {
  if (rawRate <= 0) {
    return null;
  }
  if (rawRate < 1.0) {
    return roundTo(1.0 / rawRate, 6);
  }
  if (usdAmount !== 0 && originalAmount > 0) {
    const implied = Math.abs(originalAmount / usdAmount);
    if (Math.abs(rawRate - implied) / Math.max(implied, 1e-6) <= 0.15) {
      return roundTo(rawRate, 6);
    }
  }
  return roundTo(rawRate, 6);
}

export function parseChaseText(text: string, sourceFile: string | null = null): ChaseParseResult {
  let openingDate: Date | null = null;
  let closingDate: Date | null = null;

  const mPeriod = OPENING_CLOSING_RE.exec(text);
  if (mPeriod) {
    openingDate = parseUsFullDate(mPeriod[1]);
    closingDate = parseUsFullDate(mPeriod[2]);
  } else {
    const mStmt = STATEMENT_DATE_RE.exec(text);
    if (mStmt) {
      closingDate = parseUsFullDate(mStmt[1]);
    }
  }

  if (!closingDate && sourceFile) {
    const mFile = FILENAME_DATE_RE.exec(sourceFile);
    if (mFile) {
      closingDate = makeUtcDate(Number(mFile[1]), Number(mFile[2]), Number(mFile[3]));
    }
  }

  if (!closingDate) {
    throw new Error(
      `No se pudo determinar la fecha de corte (Opening/Closing Date) en ${sourceFile ?? 'PDF Chase'}.`,
    );
  }

  const statementMonth = formatUtcIso(closingDate).slice(0, 7);
  const mLast4 = ACCOUNT_LAST4_RE.exec(text);
  const accountLast4 = mLast4 ? mLast4[1] : null;

  const lines = text.split(/\r?\n/);
  const hasActivityHeader = lines.some((l) => ACTIVITY_START_RE.test(l));
  let inActivity = !hasActivityHeader;

  interface PendingRec {
    account_id: typeof ACCOUNT_ID;
    statement_month: string;
    transaction_date: string;
    posting_date: string | null;
    description_raw: string;
    amount_native: number;
    currency: typeof NATIVE_CURRENCY;
    original_currency: 'USD' | 'MXN' | null;
    original_amount: number | null;
    statement_exchg_rate: number | null;
    source_file: string | null;
    notes: string[];
  }

  const pendingRecords: PendingRec[] = [];
  let pendingFxCurrencyLabel: string | null = null;
  const warnings: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const stripped = line.trim();
    if (!stripped) {
      continue;
    }

    if (ACTIVITY_START_RE.test(line)) {
      inActivity = true;
      pendingFxCurrencyLabel = null;
      continue;
    }
    if (!inActivity) {
      continue;
    }
    if (ACTIVITY_END_RE.test(line)) {
      inActivity = false;
      pendingFxCurrencyLabel = null;
      continue;
    }
    if (SUBSECTION_PATTERNS.some((pat) => pat.test(line))) {
      pendingFxCurrencyLabel = null;
      continue;
    }
    if (SKIP_LINE_RE.test(line)) {
      pendingFxCurrencyLabel = null;
      continue;
    }

    const mTx = TX_LINE_RE.exec(line);
    if (mTx) {
      const [, txMmDd, postMmDd, descRaw, amountToken] = mTx;
      const txDate = resolveMmDdDate(txMmDd, openingDate, closingDate);
      if (!txDate) {
        continue;
      }
      const postDate = postMmDd ? resolveMmDdDate(postMmDd, openingDate, closingDate) : null;
      const descClean = descRaw.replace(/\s+/g, ' ').trim();
      if (!descClean || SKIP_LINE_RE.test(descClean)) {
        continue;
      }

      const amountUsd = parseAmount(amountToken);
      if (Number.isNaN(amountUsd)) {
        continue;
      }

      pendingRecords.push({
        account_id: ACCOUNT_ID,
        statement_month: statementMonth,
        transaction_date: formatUtcIso(txDate),
        posting_date: postDate ? formatUtcIso(postDate) : null,
        description_raw: descClean,
        amount_native: roundTo(amountUsd, 2),
        currency: NATIVE_CURRENCY,
        original_currency: null,
        original_amount: null,
        statement_exchg_rate: null,
        source_file: sourceFile,
        notes: [],
      });
      pendingFxCurrencyLabel = null;
      continue;
    }

    if (pendingRecords.length === 0) {
      continue;
    }

    const lastTx = pendingRecords[pendingRecords.length - 1];

    const mFx = FX_RATE_LINE_RE.exec(line);
    if (mFx) {
      const [, origAmtStr, inlineCurrency, rateStr] = mFx;
      const origAmount = Math.abs(parseAmount(origAmtStr));
      const rawRate = Number.parseFloat(rateStr);
      const currencyLabel = (inlineCurrency || pendingFxCurrencyLabel || '')
        .replace(/\s+/g, ' ')
        .trim()
        .toUpperCase();

      if (MXN_ALIASES.has(currencyLabel) || (!currencyLabel && rawRate > 0 && rawRate < 0.2)) {
        const rateMxnPerUsd = normalizeFxRateToMxnPerUsd(
          rawRate,
          origAmount,
          lastTx.amount_native,
        );
        lastTx.original_currency = 'MXN';
        lastTx.original_amount = roundTo(origAmount, 2);
        lastTx.statement_exchg_rate = rateMxnPerUsd;
      } else if (USD_ALIASES.has(currencyLabel)) {
        lastTx.original_currency = 'USD';
        lastTx.original_amount = roundTo(origAmount, 2);
      } else {
        const labelDisplay = currencyLabel || 'FX';
        lastTx.notes.push(
          `Moneda original: ${labelDisplay} ${origAmount.toFixed(2)} @ ${rawRate}`,
        );
      }
      pendingFxCurrencyLabel = null;
      continue;
    }

    const mCurr = FX_CURRENCY_ONLY_RE.exec(line);
    if (mCurr) {
      const candidateLabel = mCurr[1].replace(/\s+/g, ' ').trim().toUpperCase();
      if (
        MXN_ALIASES.has(candidateLabel) ||
        USD_ALIASES.has(candidateLabel) ||
        ['PESO', 'EURO', 'DOLLAR', 'POUND', 'YEN', 'FRANC', 'REAL'].some((w) =>
          candidateLabel.includes(w),
        )
      ) {
        pendingFxCurrencyLabel = candidateLabel;
        continue;
      }
    }

    const mOrder = ORDER_NUMBER_RE.exec(line);
    if (mOrder) {
      lastTx.notes.push(mOrder[1]);
    }
  }

  const seenOccurrences = new Map<string, number>();
  const transactions: RawTransaction[] = pendingRecords.map((rec) => {
    const occKey = `${rec.transaction_date}|${rec.description_raw.replace(/\s+/g, ' ').trim().toUpperCase()}|${rec.amount_native.toFixed(2)}`;
    const occ = (seenOccurrences.get(occKey) ?? 0) + 1;
    seenOccurrences.set(occKey, occ);
    return {
      account_id: rec.account_id,
      statement_month: rec.statement_month,
      transaction_date: rec.transaction_date,
      posting_date: rec.posting_date,
      description_raw: rec.description_raw,
      amount_native: rec.amount_native,
      currency: rec.currency,
      original_currency: rec.original_currency,
      original_amount: rec.original_amount,
      statement_exchg_rate: rec.statement_exchg_rate,
      source_file: rec.source_file,
      notes: rec.notes.length > 0 ? rec.notes.join('; ') : null,
      occurrence_index: occ,
    };
  });

  if (transactions.length === 0) {
    warnings.push(`No se encontraron transacciones en ${sourceFile ?? 'PDF Chase'}.`);
  }

  return {
    sourceFile,
    statementMonth,
    openingDate: openingDate ? formatUtcIso(openingDate) : null,
    closingDate: formatUtcIso(closingDate),
    accountLast4,
    transactions,
    warnings,
  };
}
