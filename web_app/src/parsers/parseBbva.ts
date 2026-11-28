/**
 * Parser TypeScript de estados de cuenta PDF para Tarjeta Oro BBVA México (MXN).
 * Portado 1-a-1 de `parser_python/parse_bbva.py`.
 */

import type { RawTransaction } from './types';

const ACCOUNT_ID = 'bbva_oro' as const;
const NATIVE_CURRENCY = 'MXN' as const;

const SPANISH_MONTHS: Record<string, number> = {
  ene: 1,
  enero: 1,
  feb: 2,
  febrero: 2,
  mar: 3,
  marzo: 3,
  abr: 4,
  abril: 4,
  may: 5,
  mayo: 5,
  jun: 6,
  junio: 6,
  jul: 7,
  julio: 7,
  ago: 8,
  agosto: 8,
  sep: 9,
  sept: 9,
  septiembre: 9,
  oct: 10,
  octubre: 10,
  nov: 11,
  noviembre: 11,
  dic: 12,
  diciembre: 12,
};

const MONTH_PATTERN =
  '(?:ene(?:ro)?|feb(?:rero)?|mar(?:zo)?|abr(?:il)?|may(?:o)?|jun(?:io)?|jul(?:io)?|ago(?:sto)?|sept?(?:iembre)?|oct(?:ubre)?|nov(?:iembre)?|dic(?:iembre)?)\\.?';

const DATE_TOKEN = `(?:\\d{1,2}[-/\\s]${MONTH_PATTERN}(?:[-/\\s]\\d{2,4})?|\\d{1,2}[-/]\\d{1,2}(?:[-/]\\d{2,4})?)`;
const FULL_DATE_TOKEN = `(?:\\d{1,2}[-/\\s]${MONTH_PATTERN}[-/\\s]\\d{2,4}|\\d{1,2}\\s+de\\s+${MONTH_PATTERN}\\s+de\\s+\\d{4}|\\d{1,2}[-/]\\d{1,2}[-/]\\d{2,4})`;

const PERIOD_RE = new RegExp(
  `Per[ií]odo\\s*:?\\s*(?:del\\s+)?(${FULL_DATE_TOKEN})\\s*(?:al|a|-|–|—)\\s*(${FULL_DATE_TOKEN})`,
  'i',
);
const CLOSING_DATE_RE = new RegExp(`Fecha\\s+de\\s+corte\\s*:?\\s*(${FULL_DATE_TOKEN})`, 'i');
const CARD_LAST4_RE = /(?:Tarjeta|Cuenta|N[uú]mero\s+de\s+tarjeta)\s*:?\s*[X*\d\s-]*?(\d{4})\b/i;
const FILENAME_YM_RE = /(20\d{2})[-_]?(\d{2})/;

const SECTION_MSI_RE =
  /^\s*(?:COMPRAS\s+Y\s+CARGOS\s+DIFERIDOS\s+A\s+MESES\s+SIN\s+INTERESES|CARGOS\s+DIFERIDOS\s+A\s+MESES\s+SIN\s+INTERESES|PROMOCIONES\s+(?:CON|A)\s+MESES\s+SIN\s+INTERESES|MESES\s+SIN\s+INTERESES)\b/i;
const SECTION_REGULAR_RE =
  /^\s*(?:CARGOS,\s*COMPRAS\s+Y\s+ABONOS\s+REGULARES|MOVIMIENTOS\s+EFECTUADOS|DETALLE\s+DE\s+MOVIMIENTOS|COMPRAS\s+Y\s+CARGOS\s+REGULARES)\b/i;
const SECTION_PAYMENTS_RE = /^\s*(?:PAGOS\s+Y\s+ABONOS|ABONOS\s+Y\s+BONIFICACIONES)\b/i;
const SECTION_IGNORE_RE =
  /^\s*(?:RESUMEN\s+DE\s+CARGOS\s+Y\s+ABONOS|MENSAJES\s+IMPORTANTES|INFORMACI[OÓ]N\s+DE\s+INTER[EÉ]S|GLOSARIO\s+DE\s+ABREVIATURAS|ESTADO\s+DE\s+CUENTA\s+DE\s+PUNTOS|PUNTOS\s+BBVA|BENEFICIOS\s+DE\s+TU\s+TARJETA|ATENCI[OÓ]N\s+DE\s+QUEJAS|NOTAS\s+ACLARATORIAS)\b/i;
const CARD_SUBHEADER_RE = /^\s*(?:TARJETA\s+(?:TITULAR|ADICIONAL|DIGITAL)\s*[:#-]?\s*[X*\d\s-]+)\s*$/i;

const SKIP_LINE_RE =
  /^\s*(?:Fecha\s+de\s+la\s+operaci[oó]n\b|Fecha\s+de\s+operaci[oó]n\b|Descripci[oó]n\s+del\s+movimiento\b|TOTAL\s+(?:CARGOS|ABONOS|MOVIMIENTOS|PAGO\s+REQUERIDO|SALDO\s+PENDIENTE|DE\s+COMPRAS)\b|SALDO\s+(?:ANTERIOR|AL\s+CORTE|FINAL|INSOLUTO|PENDIENTE\s+TOTAL)\b|PAGO\s+(?:PARA\s+NO\s+GENERAR\s+INTERESES|M[IÍ]NIMO)\b|P[aá]gina\s+\d+\s+de\s+\d+\b|BBVA\s+M[eé]xico,\s+S\.A\.)/i;

const AMOUNT_TOKEN =
  '(?:[+-]\\s*\\$?\\s*[\\d,]+\\.\\d{2}|\\$\\s*[+-]?\\s*[\\d,]+\\.\\d{2}|[\\d,]+\\.\\d{2}\\s*(?:-|CR)?|\\(\\$?\\s*[\\d,]+\\.\\d{2}\\))';

const REGULAR_TX_RE = new RegExp(
  `^\\s*(${DATE_TOKEN})(?:\\s+(${DATE_TOKEN}))?\\s+(.+?)\\s+(${AMOUNT_TOKEN})\\s*$`,
  'i',
);

const MSI_INSTALLMENT_RE = /\b(?:PARC\.?\s*)?(\d{1,2})\s*(?:de|\/)\s*(\d{1,2})(?:\s*MSI)?\b/i;
const MSI_ROW_RE = new RegExp(
  `^\\s*(${DATE_TOKEN})\\s+(.+?)\\s+((?:${AMOUNT_TOKEN}\\s+){1,3})(\\d{1,2}\\s*(?:de|\\/)\\s*\\d{1,2})(?:\\s+[\\d.,]+%?)?\\s*$`,
  'i',
);
const SINGLE_AMOUNT_GLOBAL_RE = new RegExp(AMOUNT_TOKEN, 'gi');

const BBVA_FX_LINE_RE =
  /(?:MONTO\s+ORIGINAL\s*:?\s*)?(?:(USD|MXN)\s*\$?\s*([\d,]+\.\d{2})|\$?\s*([\d,]+\.\d{2})\s*(USD|MXN))(?:.*?(?:TIPO\s+DE\s+CAMBIO|T\.?\s*C\.?)\s*:?\s*\$?\s*([\d.]+))?/i;

const MSI_DEFERRAL_INFO_RE = /\bA\s+(\d{1,2})\s+(?:MSI|MESES\s*S\/I|MESES\s+SIN\s+INTERESES)\b/i;
const CARD_SUFFIX_RE = /;\s*Tarjeta\s+.*$/i;

export interface BbvaParseResult {
  sourceFile: string | null;
  statementMonth: string;
  openingDate: string | null;
  closingDate: string | null;
  accountLast4: string | null;
  regularCount: number;
  msiCount: number;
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

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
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

function roundTo(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function parseBbvaDate(
  token: string,
  openingDate: Date | null = null,
  closingDate: Date | null = null,
): Date | null {
  let cleaned = token.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\./g, '');
  cleaned = cleaned.replace(/\s+de\s+/g, ' ');
  const parts = cleaned.split(/[-/\s]+/).filter(Boolean);
  if (parts.length !== 2 && parts.length !== 3) {
    return null;
  }

  const day = Number(parts[0]);
  const monthToken = parts[1];
  const month = /^\d+$/.test(monthToken) ? Number(monthToken) : SPANISH_MONTHS[monthToken];
  if (!month || Number.isNaN(day) || day < 1 || day > 31) {
    return null;
  }

  if (parts.length === 3) {
    let year = Number(parts[2]);
    if (year < 100) {
      year += 2000;
    }
    return makeUtcDate(year, month, day);
  }

  if (!closingDate) {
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

function parseAmountWithSignFlag(token: string): [number, boolean] {
  let raw = token.trim().toUpperCase();
  let hasExplicitSign = false;
  let negative = false;

  if (raw.startsWith('(') && raw.endsWith(')')) {
    negative = true;
    hasExplicitSign = true;
    raw = raw.slice(1, -1);
  }
  if (raw.endsWith('CR')) {
    negative = true;
    hasExplicitSign = true;
    raw = raw.slice(0, -2).trim();
  }
  if (raw.endsWith('-')) {
    negative = true;
    hasExplicitSign = true;
    raw = raw.slice(0, -1).trim();
  }

  let cleaned = raw.replace(/[$,\s]/g, '');
  if (cleaned.startsWith('-')) {
    negative = true;
    hasExplicitSign = true;
    cleaned = cleaned.slice(1);
  } else if (cleaned.startsWith('+')) {
    hasExplicitSign = true;
    cleaned = cleaned.slice(1);
  }

  const val = Number.parseFloat(cleaned);
  return [negative ? -Math.abs(val) : Math.abs(val), hasExplicitSign];
}

function stripMsiAndCardNoise(description: string): string {
  return description
    .replace(CARD_SUFFIX_RE, '')
    .replace(new RegExp(MSI_INSTALLMENT_RE.source, 'gi'), ' ')
    .replace(new RegExp(MSI_DEFERRAL_INFO_RE.source, 'gi'), ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

function isAdminFeeDesc(description: string): boolean {
  const upper = description.toUpperCase();
  return (upper.includes('ADM') && upper.includes('TAR')) || upper.includes('ANUALIDAD');
}

function resolveMsiInstallmentDate(
  originalPurchaseDate: Date,
  currentInstallment: number,
  closingDate: Date,
): Date {
  if (currentInstallment <= 1 && diffDaysUtc(closingDate, originalPurchaseDate) <= 45) {
    return originalPurchaseDate;
  }
  return closingDate;
}

function parseMsiRow(
  line: string,
  statementMonth: string,
  openingDate: Date | null,
  closingDate: Date,
  sourceName: string | null,
  cardNote: string | null,
): RawTransaction | null {
  const m = MSI_ROW_RE.exec(line);
  if (!m) {
    return null;
  }
  const [, dateToken, descRaw, amountsBlob, installmentToken] = m;
  const originalPurchaseDate = parseBbvaDate(dateToken, openingDate, closingDate);
  if (!originalPurchaseDate) {
    return null;
  }

  const mInst = MSI_INSTALLMENT_RE.exec(installmentToken);
  if (!mInst) {
    return null;
  }
  const currentInst = Number(mInst[1]);
  const totalInst = Number(mInst[2]);
  if (totalInst <= 1 || currentInst < 1 || currentInst > totalInst) {
    return null;
  }

  const matches = amountsBlob.match(SINGLE_AMOUNT_GLOBAL_RE) ?? [];
  const rawAmounts = matches.map((tok) => Math.abs(parseAmountWithSignFlag(tok)[0]));
  if (rawAmounts.length === 0) {
    return null;
  }

  let originalTotal: number | null = null;
  let remainingBalance: number | null = null;
  let monthlyPayment: number;

  if (rawAmounts.length >= 3) {
    originalTotal = rawAmounts[0];
    remainingBalance = rawAmounts[1];
    monthlyPayment = rawAmounts[2];
  } else if (rawAmounts.length === 2) {
    originalTotal = rawAmounts[0];
    monthlyPayment = rawAmounts[1];
  } else {
    monthlyPayment = rawAmounts[0];
  }

  const txDate = resolveMsiInstallmentDate(originalPurchaseDate, currentInst, closingDate);
  const descClean = descRaw.replace(/\s+/g, ' ').trim();

  return {
    account_id: ACCOUNT_ID,
    statement_month: statementMonth,
    transaction_date: formatUtcIso(txDate),
    posting_date: formatUtcIso(closingDate),
    description_raw: descClean,
    amount_native: roundTo(monthlyPayment, 2),
    currency: NATIVE_CURRENCY,
    msi_current_installment: currentInst,
    msi_total_installments: totalInst,
    msi_original_purchase_date: formatUtcIso(originalPurchaseDate),
    msi_original_total_amount: originalTotal !== null ? roundTo(originalTotal, 2) : null,
    msi_remaining_balance: remainingBalance !== null ? roundTo(remainingBalance, 2) : null,
    source_file: sourceName,
    notes: cardNote,
  };
}

interface PendingRegularRecord {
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
  msi_current_installment: number | null;
  msi_total_installments: number | null;
  msi_original_purchase_date: string | null;
  msi_original_total_amount: number | null;
  msi_remaining_balance: number | null;
  source_file: string | null;
  notes: string[];
}

function mergeRegularAndMsi(
  regularTxs: PendingRegularRecord[],
  msiTableTxs: RawTransaction[],
): { transactions: RawTransaction[]; regularCount: number; msiCount: number } {
  const availableMsi: Array<RawTransaction | null> = [...msiTableTxs];
  const availableDeferrals: Array<RawTransaction | null> = msiTableTxs.filter(
    (plan) => plan.msi_current_installment === 1,
  );

  const matchesDeferralInfo = (rec: PendingRegularRecord): boolean => {
    if (rec.amount_native <= 0 || rec.msi_total_installments !== null) {
      return false;
    }
    const mDef = MSI_DEFERRAL_INFO_RE.exec(rec.description_raw);
    const regCore = stripMsiAndCardNoise(rec.description_raw);

    if (mDef) {
      const totalMsi = Number(mDef[1]);
      for (let i = 0; i < availableDeferrals.length; i += 1) {
        const plan = availableDeferrals[i];
        if (!plan) {
          continue;
        }
        if (
          plan.msi_total_installments === totalMsi &&
          plan.msi_original_total_amount != null &&
          Math.abs(plan.msi_original_total_amount - rec.amount_native) <= 0.05 &&
          stripMsiAndCardNoise(plan.description_raw) === regCore
        ) {
          availableDeferrals[i] = null;
          return true;
        }
      }
      return false;
    }

    if (isAdminFeeDesc(rec.description_raw)) {
      for (let i = 0; i < availableDeferrals.length; i += 1) {
        const plan = availableDeferrals[i];
        if (!plan) {
          continue;
        }
        if (
          isAdminFeeDesc(plan.description_raw) &&
          plan.msi_original_total_amount != null &&
          Math.abs(plan.msi_original_total_amount - rec.amount_native) <= 0.05
        ) {
          availableDeferrals[i] = null;
          return true;
        }
      }
    }
    return false;
  };

  const consumeMatchingMsiPlan = (rec: PendingRegularRecord): RawTransaction | null => {
    const regCore = stripMsiAndCardNoise(rec.description_raw);
    const regAmt = roundTo(Math.abs(rec.amount_native), 2);
    const regCur = rec.msi_current_installment;
    const regTot = rec.msi_total_installments;

    for (let i = 0; i < availableMsi.length; i += 1) {
      const plan = availableMsi[i];
      if (!plan) {
        continue;
      }
      if (
        plan.msi_current_installment === regCur &&
        plan.msi_total_installments === regTot &&
        Math.abs(roundTo(Math.abs(plan.amount_native), 2) - regAmt) <= 0.05 &&
        stripMsiAndCardNoise(plan.description_raw) === regCore
      ) {
        availableMsi[i] = null;
        return plan;
      }
    }

    if (isAdminFeeDesc(rec.description_raw)) {
      for (let i = 0; i < availableMsi.length; i += 1) {
        const plan = availableMsi[i];
        if (!plan) {
          continue;
        }
        if (
          plan.msi_current_installment === regCur &&
          plan.msi_total_installments === regTot &&
          Math.abs(roundTo(Math.abs(plan.amount_native), 2) - regAmt) <= 0.05 &&
          isAdminFeeDesc(plan.description_raw)
        ) {
          availableMsi[i] = null;
          return plan;
        }
      }
    }
    return null;
  };

  const combined: RawTransaction[] = [];
  let regularCount = 0;
  let msiCount = 0;

  for (const rec of regularTxs) {
    if (matchesDeferralInfo(rec)) {
      continue;
    }

    if (rec.msi_total_installments && rec.msi_total_installments > 1) {
      const matchedPlan = consumeMatchingMsiPlan(rec);
      if (matchedPlan) {
        rec.msi_original_purchase_date = matchedPlan.msi_original_purchase_date ?? null;
        rec.msi_original_total_amount = matchedPlan.msi_original_total_amount ?? null;
        rec.msi_remaining_balance = matchedPlan.msi_remaining_balance ?? null;
      } else if (msiTableTxs.length > 0) {
        rec.msi_remaining_balance = 0.0;
      }
      msiCount += 1;
    } else {
      regularCount += 1;
    }

    combined.push({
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
      msi_current_installment: rec.msi_current_installment,
      msi_total_installments: rec.msi_total_installments,
      msi_original_purchase_date: rec.msi_original_purchase_date,
      msi_original_total_amount: rec.msi_original_total_amount,
      msi_remaining_balance: rec.msi_remaining_balance,
      source_file: rec.source_file,
      notes: rec.notes.length > 0 ? rec.notes.join('; ') : null,
    });
  }

  for (const remainingPlan of availableMsi) {
    if (remainingPlan) {
      combined.push(remainingPlan);
      msiCount += 1;
    }
  }

  const seenOccurrences = new Map<string, number>();
  const indexed: RawTransaction[] = combined.map((tx) => {
    const occKey = [
      tx.transaction_date,
      tx.description_raw.replace(/\s+/g, ' ').trim().toUpperCase(),
      tx.amount_native.toFixed(2),
      String(tx.msi_current_installment ?? ''),
      String(tx.msi_total_installments ?? ''),
      tx.msi_original_purchase_date ?? '',
      tx.msi_original_total_amount != null ? tx.msi_original_total_amount.toFixed(2) : '',
    ].join('|');
    const occ = (seenOccurrences.get(occKey) ?? 0) + 1;
    seenOccurrences.set(occKey, occ);
    return occ > 1 ? { ...tx, occurrence_index: occ } : { ...tx, occurrence_index: 1 };
  });

  return { transactions: indexed, regularCount, msiCount };
}

export function parseBbvaText(text: string, sourceFile: string | null = null): BbvaParseResult {
  let openingDate: Date | null = null;
  let closingDate: Date | null = null;

  const mPeriod = PERIOD_RE.exec(text);
  if (mPeriod) {
    openingDate = parseBbvaDate(mPeriod[1]);
    closingDate = parseBbvaDate(mPeriod[2]);
  }
  const mClosing = CLOSING_DATE_RE.exec(text);
  if (mClosing) {
    closingDate = parseBbvaDate(mClosing[1]);
  }
  if (!closingDate && sourceFile) {
    const mFile = FILENAME_YM_RE.exec(sourceFile);
    if (mFile) {
      const y = Number(mFile[1]);
      const m = Number(mFile[2]);
      if (m >= 1 && m <= 12) {
        closingDate = makeUtcDate(y, m, lastDayOfMonth(y, m));
      }
    }
  }

  if (!closingDate) {
    throw new Error(
      `No se pudo determinar la fecha de corte (Periodo / Fecha de corte) en ${sourceFile ?? 'PDF BBVA'}.`,
    );
  }

  const statementMonth = formatUtcIso(closingDate).slice(0, 7);
  const mLast4 = CARD_LAST4_RE.exec(text);
  const accountLast4 = mLast4 ? mLast4[1] : null;

  const lines = text.split(/\r?\n/);
  const hasKnownSections = lines.some(
    (l) => SECTION_MSI_RE.test(l) || SECTION_REGULAR_RE.test(l) || SECTION_PAYMENTS_RE.test(l),
  );
  let currentSection: 'unknown' | 'msi' | 'regular' | 'payments' | 'ignore' = hasKnownSections
    ? 'unknown'
    : 'regular';

  const regularRecords: PendingRegularRecord[] = [];
  const msiTransactions: RawTransaction[] = [];
  let currentCardNote: string | null = null;
  const warnings: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const stripped = line.trim();
    if (!stripped) {
      continue;
    }

    if (SECTION_MSI_RE.test(line)) {
      currentSection = 'msi';
      continue;
    }
    if (SECTION_REGULAR_RE.test(line)) {
      currentSection = 'regular';
      continue;
    }
    if (SECTION_PAYMENTS_RE.test(line)) {
      currentSection = 'payments';
      continue;
    }
    if (SECTION_IGNORE_RE.test(line)) {
      currentSection = 'ignore';
      continue;
    }

    if (currentSection === 'unknown' || currentSection === 'ignore') {
      continue;
    }

    if (CARD_SUBHEADER_RE.test(line)) {
      const label = stripped.replace(/\s+/g, ' ');
      currentCardNote = label.toUpperCase().includes('TITULAR') ? null : label;
      continue;
    }

    if (SKIP_LINE_RE.test(line)) {
      continue;
    }

    if (currentSection === 'msi') {
      const msiTx = parseMsiRow(
        line,
        statementMonth,
        openingDate,
        closingDate,
        sourceFile,
        currentCardNote,
      );
      if (msiTx) {
        msiTransactions.push(msiTx);
      }
      continue;
    }

    const mTx = REGULAR_TX_RE.exec(line);
    if (mTx) {
      const [, opDateTok, postDateTok, descRaw, amountTok] = mTx;
      const txDate = parseBbvaDate(opDateTok, openingDate, closingDate);
      if (!txDate) {
        continue;
      }
      const postDate = postDateTok ? parseBbvaDate(postDateTok, openingDate, closingDate) : null;
      const descClean = descRaw.replace(/\s+/g, ' ').trim();
      if (!descClean || SKIP_LINE_RE.test(descClean)) {
        continue;
      }

      let [amountMxn, hasExplicitSign] = parseAmountWithSignFlag(amountTok);
      if (Number.isNaN(amountMxn)) {
        continue;
      }
      if (currentSection === 'payments' && !hasExplicitSign) {
        amountMxn = -Math.abs(amountMxn);
      }

      let msiCurrent: number | null = null;
      let msiTotal: number | null = null;
      const mInst = MSI_INSTALLMENT_RE.exec(descClean);
      if (mInst && amountMxn > 0) {
        const cInst = Number(mInst[1]);
        const tInst = Number(mInst[2]);
        if (cInst >= 1 && cInst <= tInst && tInst > 1) {
          msiCurrent = cInst;
          msiTotal = tInst;
        }
      }

      const notesList: string[] = [];
      if (currentCardNote) {
        notesList.push(currentCardNote);
      }

      regularRecords.push({
        account_id: ACCOUNT_ID,
        statement_month: statementMonth,
        transaction_date: formatUtcIso(txDate),
        posting_date: postDate ? formatUtcIso(postDate) : null,
        description_raw: descClean,
        amount_native: roundTo(amountMxn, 2),
        currency: NATIVE_CURRENCY,
        original_currency: null,
        original_amount: null,
        statement_exchg_rate: null,
        msi_current_installment: msiCurrent,
        msi_total_installments: msiTotal,
        msi_original_purchase_date: null,
        msi_original_total_amount: null,
        msi_remaining_balance: null,
        source_file: sourceFile,
        notes: notesList,
      });
      continue;
    }

    if (regularRecords.length > 0) {
      const mFx = BBVA_FX_LINE_RE.exec(line);
      if (mFx) {
        const [, curr1, amt1, amt2, curr2, rateStr] = mFx;
        const origCurr = (curr1 || curr2 || '').toUpperCase();
        const origAmtStr = amt1 || amt2;
        if ((origCurr === 'USD' || origCurr === 'MXN') && origAmtStr) {
          const lastTx = regularRecords[regularRecords.length - 1];
          lastTx.original_currency = origCurr;
          lastTx.original_amount = roundTo(Math.abs(parseAmountWithSignFlag(origAmtStr)[0]), 2);
          if (rateStr) {
            lastTx.statement_exchg_rate = roundTo(Number.parseFloat(rateStr), 6);
          }
        }
      }
    }
  }

  const { transactions, regularCount, msiCount } = mergeRegularAndMsi(
    regularRecords,
    msiTransactions,
  );

  if (transactions.length === 0) {
    warnings.push(`No se encontraron movimientos en ${sourceFile ?? 'PDF BBVA'}.`);
  }

  return {
    sourceFile,
    statementMonth,
    openingDate: openingDate ? formatUtcIso(openingDate) : null,
    closingDate: formatUtcIso(closingDate),
    accountLast4,
    regularCount,
    msiCount,
    transactions,
    warnings,
  };
}
