/**
 * Parser 100% client-side para estados de cuenta PDF de Inversión NAFIN / CETESDirecto (MXN).
 * Portado 1-a-1 de `parser_python/parse_nafin.py`.
 *
 * Extrae:
 * 1. `investmentSummary`: Saldo Inicial, Saldo Final, Aportaciones/Retiros (espejo con BBVA Débito),
 *    Rendimiento BONDDIA/ENERFIN, Intereses del período, ISR Retenido, Ganancia Neta de Cartera,
 *    Rendimiento % / Rendimiento Neto % y posiciones finales.
 * 2. `transactions`: eventos reales de cash flow (Rendimiento BONDDIA/ENERFIN, Intereses y Retención ISR),
 *    sin duplicar transferencias espejo con BBVA ni compras/ventas internas de títulos.
 */

import type {
  CalendarMonth,
  InvestmentMonthlySummary,
  InvestmentPosition,
  IsoDateString,
} from '../types/finanzas';
import type { RawTransaction } from './types';

const ACCOUNT_ID = 'nafin_inversion' as const;
const NATIVE_CURRENCY = 'MXN' as const;

const PERIOD_RE = /Per[ií]odo\s+del:\s*(\d{2}\/\d{2}\/\d{4})\s+al\s+(\d{2}\/\d{2}\/\d{4})/i;
const DAYS_RE = /N[uú]mero\s+de\s+d[ií]as\s+del\s+per[ií]odo:\s*(\d+)/i;
const CLABE_RE = /Contrato\/Cuenta\s+CLABE:\s*(\d{10,})/i;

const ISR_PERIOD_RE = /ISR\s+Retenido\s*del\s+per[ií]odo:\s*\$\s*([-\d,]+\.\d{2})/i;
const INTEREST_PERIOD_RE = /Intereses\s+del\s+per[ií]odo:\s*\$\s*([-\d,]+\.\d{2})/i;
const EARLY_SALE_PERIOD_RE =
  /Resultado\s+por\s+Venta\s+Anticipada\s+GUBER\s+Per[ií]odo:\s*\$\s*([-\d,]+\.\d{2})/i;
const DEPOSITS_RE = /Ingresos\s+del\s+per[ií]odo:\s*\$\s*([-\d,]+\.\d{2})/i;
const WITHDRAWALS_RE = /Egresos\s+del\s+per[ií]odo:\s*\$\s*([-\d,]+\.\d{2})/i;
const BONDDIA_YIELD_RE = /Rendimiento\s+BONDDIA:\s*\$\s*([-\d,]+\.\d{2})/i;
const ENERFIN_YIELD_RE = /Rendimiento\s+ENERFIN:\s*\$\s*([-\d,]+\.\d{2})/i;
const TOTAL_PORTFOLIO_RE = /Total\s+de\s+cartera:\s*\$\s*([-\d,]+\.\d{2})/i;
const TOTAL_CASH_RE = /Total\s+de\s+efectivo:\s*\$\s*([-\d,]+\.\d{2})/i;
const TOTAL_FINAL_RE = /Total\s+final:\s*\$\s*([-\d,]+\.\d{2})/i;
const TOTAL_INITIAL_RE = /Total\s+inicial:\s*\$\s*([-\d,]+\.\d{2})/i;
const PERIOD_RETURN_PCT_RE = /Rendimiento\s+del\s+per[ií]odo:\s*([-\d.]+)\s*%/i;
const NET_PERIOD_RETURN_PCT_RE = /Rendimiento\s+Neto\s+del\s+per[ií]odo:\s*([-\d.]+)\s*%/i;

const FINAL_POS_RE =
  /^\s*(BONDDIA|ENERFIN|CETES|BONDES[DF]?|BONOS|UDIBONOS|BPAG\d*|BPA\d*)\s+([A-Z0-9]+)\s+([\d,]+)\s+\$([\d,]+\.\d+)\s+\$([\d,]+\.\d{2})\s+([\d.]+)%\s+\$([\d,]+\.\d+)(?:\s+(\d+))?(?:\s+([\d.]+)%)?\s*$/i;

const MOV_ISR_RE =
  /^\s*(\d{2}\/\d{2}\/\d{2,4})\s+(\d{2}\/\d{2}\/\d{2,4})\s+([A-Z0-9]+)\s+ISR\s+([A-Z0-9]+)\s+([A-Z0-9]+)\s+.*?([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+[-\d,]+\.\d{2}\s*$/i;

export interface NafinParseResult {
  sourceFile: string;
  statementMonth: string | null;
  investmentSummary: InvestmentMonthlySummary | null;
  transactions: RawTransaction[];
  warnings: string[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseMoney(raw: string): number {
  return round2(Number(raw.replace(/,/g, '').trim()));
}

function parseDdMmYyyy(raw: string): IsoDateString {
  const [dStr, mStr, yStr] = raw.split('/');
  let year = Number(yStr);
  if (year < 100) {
    year += 2000;
  }
  const month = String(Number(mStr)).padStart(2, '0');
  const day = String(Number(dStr)).padStart(2, '0');
  return `${year}-${month}-${day}` as IsoDateString;
}

function daysBetweenIso(startIso: string, endIso: string): number {
  const [sy, sm, sd] = startIso.split('-').map(Number);
  const [ey, em, ed] = endIso.split('-').map(Number);
  const ms = Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd);
  return Math.round(ms / 86_400_000) + 1;
}

function grabMoney(pattern: RegExp, source: string): number {
  const match = source.match(pattern);
  return match ? parseMoney(match[1]) : 0;
}

function extractPositionsFinal(text: string): InvestmentPosition[] {
  const positions: InvestmentPosition[] = [];
  let inFinal = false;

  for (const line of text.split(/\r?\n/)) {
    if (/Posici[oó]n\s+final\s+del\s+per[ií]odo/i.test(line)) {
      inFinal = true;
      continue;
    }
    if (inFinal && /Posici[oó]n\s+Total|Posici[oó]n\s+inicial/i.test(line)) {
      inFinal = false;
      continue;
    }
    if (!inFinal) {
      continue;
    }
    const m = line.match(FINAL_POS_RE);
    if (!m) {
      continue;
    }
    const titles = Number(m[3].replace(/,/g, ''));
    const valuationMxn = parseMoney(m[5]);
    const weightedPrice = Number(m[7].replace(/,/g, ''));
    const costBasisMxn = round2(titles * weightedPrice);
    const unrealizedGainMxn = round2(valuationMxn - costBasisMxn);
    const pos: InvestmentPosition = {
      issuer: m[1].toUpperCase(),
      series: m[2].toUpperCase(),
      titles,
      marketPrice: Number(m[4].replace(/,/g, '')),
      valuationMxn,
      allocationPct: round2(Number(m[6])),
      weightedPrice,
      costBasisMxn,
      unrealizedGainMxn,
    };
    if (m[8]) {
      pos.daysToMaturity = Number(m[8]);
    }
    if (m[9]) {
      pos.weightedRatePct = round2(Number(m[9]));
    }
    positions.push(pos);
  }

  return positions;
}

export function parseNafinText(text: string, sourceFile = 'nafin.pdf'): NafinParseResult {
  const warnings: string[] = [];
  const periodMatch = text.match(PERIOD_RE);
  if (!periodMatch) {
    warnings.push(`No se encontró el período en "${sourceFile}".`);
    return {
      sourceFile,
      statementMonth: null,
      investmentSummary: null,
      transactions: [],
      warnings,
    };
  }

  const periodStart = parseDdMmYyyy(periodMatch[1]);
  const periodEnd = parseDdMmYyyy(periodMatch[2]);
  const calendarMonth = periodEnd.slice(0, 7) as CalendarMonth;

  const daysMatch = text.match(DAYS_RE);
  const daysInPeriod = daysMatch ? Number(daysMatch[1]) : daysBetweenIso(periodStart, periodEnd);

  const clabeMatch = text.match(CLABE_RE);
  const contractClabe = clabeMatch ? clabeMatch[1] : undefined;

  const initMatch = text.match(/Posici[oó]n\s+inicial\s+del\s+per[ií]odo/i);
  const headBlock = initMatch && initMatch.index !== undefined ? text.slice(0, initMatch.index) : text;
  const initBlock = initMatch && initMatch.index !== undefined ? text.slice(initMatch.index) : '';

  const closingPortfolio = grabMoney(TOTAL_PORTFOLIO_RE, headBlock);
  const closingCash = grabMoney(TOTAL_CASH_RE, headBlock);
  let closingBalance = grabMoney(TOTAL_FINAL_RE, headBlock);
  if (closingBalance === 0 && (closingPortfolio > 0 || closingCash > 0)) {
    closingBalance = round2(closingPortfolio + closingCash);
  }

  const openingPortfolio = grabMoney(TOTAL_PORTFOLIO_RE, initBlock);
  const openingCash = grabMoney(TOTAL_CASH_RE, initBlock);
  let openingBalance = grabMoney(TOTAL_INITIAL_RE, initBlock);
  if (openingBalance === 0 && (openingPortfolio > 0 || openingCash > 0)) {
    openingBalance = round2(openingPortfolio + openingCash);
  }

  const deposits = grabMoney(DEPOSITS_RE, headBlock);
  const withdrawals = grabMoney(WITHDRAWALS_RE, headBlock);
  const isrWithheld = grabMoney(ISR_PERIOD_RE, headBlock);
  const interests = grabMoney(INTEREST_PERIOD_RE, headBlock);
  const bonddiaYield = grabMoney(BONDDIA_YIELD_RE, headBlock);
  const enerfinYield = grabMoney(ENERFIN_YIELD_RE, headBlock);
  const earlySaleResult = grabMoney(EARLY_SALE_PERIOD_RE, headBlock);

  const netDeposits = round2(deposits - withdrawals);
  const netPortfolioGain = round2(closingBalance - openingBalance - netDeposits);
  const grossMonthlyGain = round2(netPortfolioGain + isrWithheld);
  let cetesMonthlyGain = round2(grossMonthlyGain - bonddiaYield - enerfinYield);
  if (Math.abs(cetesMonthlyGain) <= 0.02) {
    cetesMonthlyGain = 0;
  }

  const retPctMatch = text.match(PERIOD_RETURN_PCT_RE);
  const periodReturnPct = retPctMatch ? Number(Number(retPctMatch[1]).toFixed(4)) : undefined;
  const netRetPctMatch = text.match(NET_PERIOD_RETURN_PCT_RE);
  const netPeriodReturnPct = netRetPctMatch
    ? Number(Number(netRetPctMatch[1]).toFixed(4))
    : undefined;

  const positions = extractPositionsFinal(text);

  const investmentSummary: InvestmentMonthlySummary = {
    accountId: ACCOUNT_ID,
    calendarMonth,
    periodStart,
    periodEnd,
    daysInPeriod,
    currency: NATIVE_CURRENCY,
    ...(contractClabe ? { contractClabe } : {}),
    openingBalanceMxn: openingBalance,
    openingPortfolioMxn: openingPortfolio,
    openingCashMxn: openingCash,
    closingBalanceMxn: closingBalance,
    closingPortfolioMxn: closingPortfolio,
    closingCashMxn: closingCash,
    depositsMxn: deposits,
    withdrawalsMxn: withdrawals,
    netDepositsMxn: netDeposits,
    isrWithheldMxn: isrWithheld,
    interestsMxn: interests,
    bonddiaYieldMxn: bonddiaYield,
    enerfinYieldMxn: enerfinYield,
    earlySaleResultMxn: earlySaleResult,
    grossMonthlyGainMxn: grossMonthlyGain,
    cetesMonthlyGainMxn: cetesMonthlyGain,
    netPortfolioGainMxn: netPortfolioGain,
    ...(periodReturnPct !== undefined ? { periodReturnPct } : {}),
    ...(netPeriodReturnPct !== undefined ? { netPeriodReturnPct } : {}),
    ...(positions.length > 0 ? { positions } : {}),
    sourceFile,
  };

  const transactions: RawTransaction[] = [];
  const occCounter = new Map<string, number>();
  let isrRowsSum = 0;

  for (const line of initBlock.split(/\r?\n/)) {
    const mIsr = line.match(MOV_ISR_RE);
    if (!mIsr) {
      continue;
    }
    const regDate = parseDdMmYyyy(mIsr[1]);
    const liqDate = parseDdMmYyyy(mIsr[2]);
    const folio = mIsr[3];
    const issuer = mIsr[4].toUpperCase();
    const series = mIsr[5].toUpperCase();
    const cargo = parseMoney(mIsr[6]);
    if (cargo <= 0) {
      continue;
    }
    isrRowsSum = round2(isrRowsSum + cargo);
    const desc = `RETENCION ISR · ${issuer} ${series}`;
    const occKey = `${regDate}|${desc.toUpperCase()}|${cargo.toFixed(2)}`;
    const occ = (occCounter.get(occKey) ?? 0) + 1;
    occCounter.set(occKey, occ);

    transactions.push({
      account_id: ACCOUNT_ID,
      statement_month: calendarMonth,
      transaction_date: regDate,
      posting_date: liqDate,
      description_raw: desc,
      amount_native: cargo,
      currency: NATIVE_CURRENCY,
      source_file: sourceFile,
      notes: `Folio ${folio}`,
      occurrence_index: occ,
    });
  }

  if (isrWithheld > 0 && Math.abs(isrRowsSum - isrWithheld) > 0.01) {
    if (isrRowsSum === 0) {
      transactions.push({
        account_id: ACCOUNT_ID,
        statement_month: calendarMonth,
        transaction_date: periodEnd,
        posting_date: periodEnd,
        description_raw: `RETENCION ISR · NAFIN ${calendarMonth}`,
        amount_native: isrWithheld,
        currency: NATIVE_CURRENCY,
        source_file: sourceFile,
        notes: 'ISR Retenido del período',
        occurrence_index: 1,
      });
    } else {
      warnings.push(
        `Diferencia en ISR en "${sourceFile}": tabla $${isrRowsSum.toFixed(2)} vs resumen $${isrWithheld.toFixed(2)}.`,
      );
    }
  }

  if (bonddiaYield !== 0) {
    transactions.push({
      account_id: ACCOUNT_ID,
      statement_month: calendarMonth,
      transaction_date: periodEnd,
      posting_date: periodEnd,
      description_raw: `RENDIMIENTO BONDDIA · ${calendarMonth}`,
      amount_native: -round2(bonddiaYield),
      currency: NATIVE_CURRENCY,
      source_file: sourceFile,
      notes: `Saldo inicial $${openingBalance.toFixed(2)} -> final $${closingBalance.toFixed(2)}`,
      occurrence_index: 1,
    });
  }

  if (enerfinYield !== 0) {
    transactions.push({
      account_id: ACCOUNT_ID,
      statement_month: calendarMonth,
      transaction_date: periodEnd,
      posting_date: periodEnd,
      description_raw: `RENDIMIENTO ENERFIN · ${calendarMonth}`,
      amount_native: -round2(enerfinYield),
      currency: NATIVE_CURRENCY,
      source_file: sourceFile,
      notes: 'Rendimiento mensual ENERFIN',
      occurrence_index: 1,
    });
  }

  if (interests !== 0) {
    transactions.push({
      account_id: ACCOUNT_ID,
      statement_month: calendarMonth,
      transaction_date: periodEnd,
      posting_date: periodEnd,
      description_raw: `INTERESES DEL PERIODO · NAFIN ${calendarMonth}`,
      amount_native: -round2(interests),
      currency: NATIVE_CURRENCY,
      source_file: sourceFile,
      notes: 'Intereses cobrados en el período (CETES/Cupones)',
      occurrence_index: 1,
    });
  }

  return {
    sourceFile,
    statementMonth: calendarMonth,
    investmentSummary,
    transactions,
    warnings,
  };
}
