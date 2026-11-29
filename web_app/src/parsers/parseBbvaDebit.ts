/**
 * Parser 100% client-side para estados de cuenta PDF de Cuenta Débito BBVA México
 * (Libretón Nómina / MXN). Portado 1-a-1 de `parser_python/parse_bbva_debit.py`.
 *
 * Usa las coordenadas horizontales exactas (`x`, `x + width`) extraídas con `pdfjs-dist`
 * para clasificar cada movimiento en:
 * - **Retiros / Cargos** (`amount_native > 0`): columna `CARGOS`.
 * - **Depósitos / Abonos** (`amount_native < 0`): columna `ABONOS`.
 */

import type { ExtractedPdfDocument } from './pdfTextExtractor';
import type { RawTransaction } from './types';

const ACCOUNT_ID = 'bbva_debito' as const;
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

const DATE_TOKEN_RE = /^(\d{2})\/([A-ZÁÉÍÓÚ]{3})$/i;
const AMOUNT_TOKEN_RE = /^(?:\d{1,3}(?:,\d{3})*|\d+)\.\d{2}$/;

const PERIOD_RE = /Periodo\s+DEL\s+(\d{2}\/\d{2}\/\d{4})\s+AL\s+(\d{2}\/\d{2}\/\d{4})/i;
const CUTOFF_RE = /Fecha\s+de\s+Corte\s+(\d{2}\/\d{2}\/\d{4})/i;
const ACCOUNT_NO_RE = /No\.\s*de\s*Cuenta\s+(\d{6,})/i;
const TOTAL_CARGOS_RE =
  /TOTAL\s+IMPORTE\s+CARGOS\s+([\d,]+\.\d{2})\s+TOTAL\s+MOVIMIENTOS\s+CARGOS\s+(\d+)/i;
const TOTAL_ABONOS_RE =
  /TOTAL\s+IMPORTE\s+ABONOS\s+([\d,]+\.\d{2})\s+TOTAL\s+MOVIMIENTOS\s+ABONOS\s+(\d+)/i;

const SKIP_LINE_RE =
  /^(?:FECHA\b|OPER\s+LIQ\b|Estado\s+de\s+Cuenta\b|LIBRETON\b|PAGINA\s+\d+|No\.\s*de\s*(?:Cuenta|Cliente)\b|La\s+GAT\s+Real\b|BBVA\s+MEXICO\b|Av\.\s*Paseo\s+de\s+la\s+Reforma\b)/i;

const SPEI_RECIBIDO_GLUED_RE = /^(SPEI\s+RECIBIDO)([A-Z]{2,})/i;
const NUMERIC_CODE_LINE_RE = /^[\d\s/\-]{7,}$/;
const TRACKING_KEY_RE = /^(?:MBAN\d{10,}|[0-9]{10,}[A-Z0-9\-]*)$/i;

interface SimpleDate {
  year: number;
  month: number;
  day: number;
}

interface PendingRow {
  opTok: string;
  liqTok: string;
  title: string;
  amount: number;
  descLines: string[];
  refLines: string[];
}

export interface BbvaDebitParseResult {
  sourceFile: string;
  statementMonth: string | null;
  accountNumber: string | null;
  transactions: RawTransaction[];
  warnings: string[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseMoney(value: string): number {
  return round2(Number(value.replace(/,/g, '').trim()));
}

function parseDdMmYyyy(value: string): SimpleDate {
  const [d, m, y] = value.split('/').map((part) => Number(part));
  return { year: y, month: m, day: d };
}

function formatIsoDate(d: SimpleDate): string {
  return `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

function formatYearMonth(d: SimpleDate): string {
  return `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}`;
}

function resolveShortDate(
  token: string,
  periodStart: SimpleDate | null,
  periodEnd: SimpleDate | null,
): SimpleDate | null {
  const match = token.trim().match(DATE_TOKEN_RE);
  if (!match) {
    return null;
  }
  const day = Number(match[1]);
  const monthKey = match[2].toLowerCase().replace(/\.$/, '');
  const month = SPANISH_MONTHS[monthKey];
  if (!month) {
    return null;
  }

  const now = new Date();
  const ref: SimpleDate = periodEnd ??
    periodStart ?? {
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      day: now.getDate(),
    };

  let year = ref.year;
  if (periodStart && periodEnd && periodStart.year !== periodEnd.year) {
    year = month === periodStart.month ? periodStart.year : periodEnd.year;
  } else if (periodEnd && month === 12 && periodEnd.month === 1) {
    year = periodEnd.year - 1;
  } else if (periodStart && month === 1 && periodStart.month === 12) {
    year = periodStart.year + 1;
  }

  if (day < 1 || day > 31) {
    return null;
  }
  return { year, month, day };
}

function cleanTitle(rawTitle: string): string {
  const collapsed = rawTitle.replace(/\s+/g, ' ').trim();
  return collapsed.replace(SPEI_RECIBIDO_GLUED_RE, '$1 $2');
}

function buildDescriptionAndNotes(
  title: string,
  descLines: string[],
  refLines: string[],
): { descriptionRaw: string; notes: string | null } {
  const cleanedTitle = cleanTitle(title);
  const meaningful: string[] = [];
  const extraCodes: string[] = [];

  for (const rawLine of descLines) {
    const line = rawLine.replace(/\s+/g, ' ').trim();
    if (!line) {
      continue;
    }
    if (NUMERIC_CODE_LINE_RE.test(line) || TRACKING_KEY_RE.test(line)) {
      extraCodes.push(line);
    } else {
      meaningful.push(line);
    }
  }

  const selectedDetails: string[] = [];
  if (meaningful.length > 0) {
    selectedDetails.push(meaningful[0]);
    if (meaningful.length > 1) {
      const last = meaningful[meaningful.length - 1];
      if (last.toUpperCase() !== meaningful[0].toUpperCase()) {
        selectedDetails.push(last);
      }
    }
  }

  const descriptionRaw =
    selectedDetails.length > 0
      ? `${cleanedTitle} · ${selectedDetails.join(' · ')}`
      : cleanedTitle;

  const noteParts: string[] = [];
  for (const ref of refLines) {
    const cleanedRef = ref.replace(/\s+/g, ' ').trim();
    if (cleanedRef) {
      noteParts.push(cleanedRef);
    }
  }
  if (extraCodes.length > 0) {
    noteParts.push(extraCodes.join(' / '));
  }

  return {
    descriptionRaw,
    notes: noteParts.length > 0 ? noteParts.join(' | ') : null,
  };
}

export function parseBbvaDebitDocument(
  doc: ExtractedPdfDocument,
  sourceFile = 'bbva_debit.pdf',
): BbvaDebitParseResult {
  const fullText = doc.text;
  const warnings: string[] = [];

  let periodStart: SimpleDate | null = null;
  let periodEnd: SimpleDate | null = null;
  let statementMonth: string | null = null;

  const periodMatch = fullText.match(PERIOD_RE);
  if (periodMatch) {
    periodStart = parseDdMmYyyy(periodMatch[1]);
    periodEnd = parseDdMmYyyy(periodMatch[2]);
    statementMonth = formatYearMonth(periodEnd);
  } else {
    const cutoffMatch = fullText.match(CUTOFF_RE);
    if (cutoffMatch) {
      periodEnd = parseDdMmYyyy(cutoffMatch[1]);
      statementMonth = formatYearMonth(periodEnd);
    }
  }

  const acctMatch = fullText.match(ACCOUNT_NO_RE);
  const accountNumber = acctMatch ? acctMatch[1] : null;

  const totalCargosMatch = fullText.match(TOTAL_CARGOS_RE);
  const expectedCargosTotal = totalCargosMatch ? parseMoney(totalCargosMatch[1]) : null;
  const expectedCargosCount = totalCargosMatch ? Number(totalCargosMatch[2]) : null;

  const totalAbonosMatch = fullText.match(TOTAL_ABONOS_RE);
  const expectedAbonosTotal = totalAbonosMatch ? parseMoney(totalAbonosMatch[1]) : null;
  const expectedAbonosCount = totalAbonosMatch ? Number(totalAbonosMatch[2]) : null;

  let inMovs = false;
  let cargosMaxX1 = 435;
  let abonosMaxX1 = 485;
  let refMinX0 = 305;
  const amtMinX0 = 350;

  const pendingRows: PendingRow[] = [];
  let current: PendingRow | null = null;

  for (const pageLines of doc.pages) {
    for (const line of pageLines) {
      const tokens = line.items
        .map((it) => ({
          str: it.str.trim(),
          x0: it.x,
          x1: it.x + Math.max(it.width, 0),
        }))
        .filter((it) => it.str.length > 0);

      if (tokens.length === 0) {
        continue;
      }

      const joined = tokens.map((t) => t.str).join(' ');

      if (/Detalle\s+de\s+Movimientos\s+Realizados/i.test(joined)) {
        inMovs = true;
        current = null;
        continue;
      }
      if (/^Total\s+de\s+Movimientos\b/i.test(joined)) {
        inMovs = false;
        current = null;
        continue;
      }
      if (!inMovs) {
        continue;
      }

      const cargosHdr = tokens.find((t) => t.str.toUpperCase() === 'CARGOS');
      if (cargosHdr) {
        cargosMaxX1 = cargosHdr.x1 + 18;
        abonosMaxX1 = cargosHdr.x1 + 68;
        const refHdr = tokens.find((t) => t.str.toUpperCase() === 'REFERENCIA');
        if (refHdr) {
          refMinX0 = refHdr.x0 - 15;
        }
        continue;
      }

      if (SKIP_LINE_RE.test(joined)) {
        current = null;
        continue;
      }

      if (
        tokens.length >= 3 &&
        DATE_TOKEN_RE.test(tokens[0].str) &&
        DATE_TOKEN_RE.test(tokens[1].str)
      ) {
        const opTok = tokens[0].str;
        const liqTok = tokens[1].str;
        const descParts: string[] = [];
        let cargoAmt: number | null = null;
        let abonoAmt: number | null = null;

        for (let i = 2; i < tokens.length; i += 1) {
          const tok = tokens[i];
          if (AMOUNT_TOKEN_RE.test(tok.str) && tok.x0 >= amtMinX0) {
            const val = parseMoney(tok.str);
            if (tok.x1 <= cargosMaxX1) {
              cargoAmt = val;
            } else if (tok.x1 <= abonosMaxX1) {
              abonoAmt = val;
            }
          } else if (tok.x0 < amtMinX0 + 15) {
            descParts.push(tok.str);
          }
        }

        if (cargoAmt === null && abonoAmt === null) {
          warnings.push(`Movimiento sin monto en CARGOS/ABONOS en "${sourceFile}": ${joined}`);
          current = null;
          continue;
        }

        current = {
          opTok,
          liqTok,
          title: descParts.join(' '),
          amount: cargoAmt !== null ? cargoAmt : -(abonoAmt as number),
          descLines: [],
          refLines: [],
        };
        pendingRows.push(current);
      } else if (current) {
        const leftWords = tokens.filter((t) => t.x0 < refMinX0).map((t) => t.str);
        const rightWords = tokens.filter((t) => t.x0 >= refMinX0).map((t) => t.str);
        if (leftWords.length > 0) {
          current.descLines.push(leftWords.join(' '));
        }
        if (rightWords.length > 0) {
          current.refLines.push(rightWords.join(' '));
        }
      }
    }
  }

  const transactions: RawTransaction[] = [];
  const occCounter = new Map<string, number>();

  let cargosSum = 0;
  let cargosCount = 0;
  let abonosSum = 0;
  let abonosCount = 0;

  for (const row of pendingRows) {
    const opDate = resolveShortDate(row.opTok, periodStart, periodEnd);
    const liqDate = resolveShortDate(row.liqTok, periodStart, periodEnd);
    if (!opDate) {
      warnings.push(`Fecha de operación inválida "${row.opTok}" en "${sourceFile}".`);
      continue;
    }

    const amount = round2(row.amount);
    if (amount >= 0) {
      cargosSum += amount;
      cargosCount += 1;
    } else {
      abonosSum += Math.abs(amount);
      abonosCount += 1;
    }

    const { descriptionRaw, notes } = buildDescriptionAndNotes(
      row.title,
      row.descLines,
      row.refLines,
    );
    const txDateStr = formatIsoDate(opDate);
    const occKey = `${txDateStr}|${descriptionRaw.replace(/\s+/g, ' ').toUpperCase()}|${amount.toFixed(2)}`;
    const occ = (occCounter.get(occKey) ?? 0) + 1;
    occCounter.set(occKey, occ);

    transactions.push({
      account_id: ACCOUNT_ID,
      statement_month: statementMonth ?? txDateStr.slice(0, 7),
      transaction_date: txDateStr,
      posting_date: liqDate ? formatIsoDate(liqDate) : null,
      description_raw: descriptionRaw,
      amount_native: amount,
      currency: NATIVE_CURRENCY,
      source_file: sourceFile,
      notes,
      occurrence_index: occ,
    });
  }

  cargosSum = round2(cargosSum);
  abonosSum = round2(abonosSum);

  if (expectedCargosTotal !== null && Math.abs(cargosSum - expectedCargosTotal) > 0.01) {
    warnings.push(
      `Diferencia en Retiros/Cargos en "${sourceFile}": extraído $${cargosSum.toFixed(2)} vs PDF $${expectedCargosTotal.toFixed(2)}.`,
    );
  }
  if (expectedCargosCount !== null && cargosCount !== expectedCargosCount) {
    warnings.push(
      `Diferencia en conteo de Retiros/Cargos en "${sourceFile}": extraído ${cargosCount} vs PDF ${expectedCargosCount}.`,
    );
  }
  if (expectedAbonosTotal !== null && Math.abs(abonosSum - expectedAbonosTotal) > 0.01) {
    warnings.push(
      `Diferencia en Depósitos/Abonos en "${sourceFile}": extraído $${abonosSum.toFixed(2)} vs PDF $${expectedAbonosTotal.toFixed(2)}.`,
    );
  }
  if (expectedAbonosCount !== null && abonosCount !== expectedAbonosCount) {
    warnings.push(
      `Diferencia en conteo de Depósitos/Abonos en "${sourceFile}": extraído ${abonosCount} vs PDF ${expectedAbonosCount}.`,
    );
  }

  return {
    sourceFile,
    statementMonth,
    accountNumber,
    transactions,
    warnings,
  };
}
