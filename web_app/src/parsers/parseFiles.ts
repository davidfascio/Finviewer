/**
 * Orquestador multi-archivo en el navegador: acepta uno o varios `.pdf` (Chase y/o BBVA)
 * y/o archivos `.json` consolidados o crudos, los procesa 100% localmente y permite
 * ir agregando archivos de forma incremental (deduplicando automáticamente).
 */

import type { ConsolidatedFinanceDataset } from '../types/finanzas';
import { isValidConsolidatedDataset } from '../utils/format';
import { consolidateRawTransactions } from './normalize';
import { parseBbvaText } from './parseBbva';
import { parseBbvaDebitDocument } from './parseBbvaDebit';
import { parseChaseText } from './parseChase';
import { extractDocumentFromPdfBuffer } from './pdfTextExtractor';
import type { RawTransaction } from './types';

export type DetectedBank = 'amazon_chase' | 'bbva_oro' | 'bbva_debito' | 'unknown';

export function detectStatementBank(text: string, fileName?: string): DetectedBank {
  const upper = text.toUpperCase();
  const hasChaseMarkers =
    upper.includes('ACCOUNT ACTIVITY') ||
    upper.includes('OPENING/CLOSING DATE') ||
    upper.includes('CHASE.COM') ||
    upper.includes('JPMORGAN CHASE');
  const hasBbvaCreditMarkers =
    upper.includes('CARGOS,COMPRAS Y ABONOS REGULARES') ||
    upper.includes('CARGOS, COMPRAS Y ABONOS REGULARES') ||
    upper.includes('COMPRAS Y CARGOS DIFERIDOS A MESES SIN INTERESES') ||
    upper.includes('PAGO PARA NO GENERAR INTERESES');
  const hasBbvaDebitMarkers =
    upper.includes('LIBRETON') ||
    upper.includes('DETALLE DE MOVIMIENTOS REALIZADOS') ||
    upper.includes('TOTAL IMPORTE CARGOS') ||
    upper.includes('TOTAL IMPORTE ABONOS') ||
    (upper.includes('BBVA') && upper.includes('RETIROS / CARGOS'));
  const hasGenericBbva = upper.includes('BBVA');

  if (hasBbvaDebitMarkers && !hasBbvaCreditMarkers && !hasChaseMarkers) {
    return 'bbva_debito';
  }
  if ((hasBbvaCreditMarkers || hasGenericBbva) && !hasChaseMarkers) {
    return 'bbva_oro';
  }
  if (hasChaseMarkers && !hasGenericBbva && !hasBbvaCreditMarkers && !hasBbvaDebitMarkers) {
    return 'amazon_chase';
  }
  if (hasBbvaDebitMarkers && !hasBbvaCreditMarkers) {
    return 'bbva_debito';
  }
  if (hasBbvaCreditMarkers || hasGenericBbva) {
    return 'bbva_oro';
  }
  if (hasChaseMarkers) {
    return 'amazon_chase';
  }

  const lowerName = (fileName ?? '').toLowerCase();
  if (lowerName.includes('debit') || lowerName.includes('debito') || lowerName.includes('nomina')) {
    return 'bbva_debito';
  }
  if (lowerName.includes('bbva')) {
    return 'bbva_oro';
  }
  if (lowerName.includes('chase')) {
    return 'amazon_chase';
  }
  return 'unknown';
}

function isRawTransactionListPayload(value: unknown): RawTransaction[] | null {
  const candidate = Array.isArray(value)
    ? value
    : value &&
        typeof value === 'object' &&
        Array.isArray((value as { transactions?: unknown }).transactions)
      ? (value as { transactions: unknown[] }).transactions
      : null;

  if (!candidate || candidate.length === 0) {
    return null;
  }
  const first = candidate[0] as Record<string, unknown>;
  if (
    first &&
    typeof first === 'object' &&
    typeof first.account_id === 'string' &&
    typeof first.transaction_date === 'string' &&
    typeof first.description_raw === 'string' &&
    typeof first.amount_native === 'number'
  ) {
    return candidate as RawTransaction[];
  }
  return null;
}

/**
 * Convierte un `ConsolidatedFinanceDataset` de vuelta a `RawTransaction[]` preservando
 * `occurrence_index` para cargos idénticos del mismo día/corte al fusionar con más PDFs.
 */
export function datasetToRawTransactions(
  dataset: ConsolidatedFinanceDataset,
  fallbackSource?: string,
): RawTransaction[] {
  const seenOccurrences = new Map<string, number>();

  return dataset.transactions.map((tx) => {
    const occKey = [
      tx.accountId,
      tx.statementMonth,
      tx.transactionDate,
      tx.descriptionRaw.replace(/\s+/g, ' ').trim().toUpperCase(),
      tx.amountNative.toFixed(2),
      String(tx.msi?.currentInstallment ?? ''),
      String(tx.msi?.totalInstallments ?? ''),
      tx.msi?.originalPurchaseDate ?? '',
      tx.msi?.originalTotalAmount != null ? tx.msi.originalTotalAmount.toFixed(2) : '',
    ].join('|');
    const occ = (seenOccurrences.get(occKey) ?? 0) + 1;
    seenOccurrences.set(occKey, occ);

    return {
      account_id: tx.accountId,
      statement_month: tx.statementMonth,
      transaction_date: tx.transactionDate,
      posting_date: tx.postingDate ?? null,
      description_raw: tx.descriptionRaw,
      amount_native: tx.amountNative,
      currency: tx.currency,
      original_currency: tx.fx.originalCurrency ?? null,
      original_amount: tx.fx.originalAmount ?? null,
      statement_exchg_rate: tx.fx.statementExchgRate ?? null,
      msi_current_installment: tx.msi?.currentInstallment ?? null,
      msi_total_installments: tx.msi?.totalInstallments ?? null,
      msi_original_purchase_date: tx.msi?.originalPurchaseDate ?? null,
      msi_original_total_amount: tx.msi?.originalTotalAmount ?? null,
      msi_remaining_balance: tx.msi?.remainingBalance ?? null,
      source_file: tx.sourceFile ?? fallbackSource ?? null,
      notes: tx.notes ?? null,
      occurrence_index: occ,
    };
  });
}

export interface LoadFilesResult {
  dataset: ConsolidatedFinanceDataset;
  rawTransactions: RawTransaction[];
  addedFileNames: string[];
  warnings: string[];
}

export async function parseAndMergeUploadedFiles(
  files: File[],
  existingRaw: RawTransaction[] = [],
): Promise<LoadFilesResult> {
  if (files.length === 0) {
    throw new Error('No se seleccionó ningún archivo.');
  }

  // Atajo solo cuando no había datos previos y el usuario sube un único JSON consolidado.
  if (
    existingRaw.length === 0 &&
    files.length === 1 &&
    files[0].name.toLowerCase().endsWith('.json')
  ) {
    const text = await files[0].text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`No se pudo leer ${files[0].name}. Verifica que sea un JSON válido.`);
    }

    if (isValidConsolidatedDataset(parsed)) {
      return {
        dataset: parsed,
        rawTransactions: datasetToRawTransactions(parsed, files[0].name),
        addedFileNames: [files[0].name],
        warnings: [],
      };
    }

    const rawList = isRawTransactionListPayload(parsed);
    if (rawList) {
      return {
        dataset: consolidateRawTransactions(rawList),
        rawTransactions: rawList,
        addedFileNames: [files[0].name],
        warnings: [],
      };
    }

    throw new Error(
      `El archivo ${files[0].name} no coincide con el formato de consolidado ni de transacciones crudas.`,
    );
  }

  const incomingRaw: RawTransaction[] = [];
  const addedFileNames: string[] = [];
  const warnings: string[] = [];

  for (const file of files) {
    const lower = file.name.toLowerCase();

    if (lower.endsWith('.pdf')) {
      const buffer = await file.arrayBuffer();
      const doc = await extractDocumentFromPdfBuffer(buffer);
      const bank = detectStatementBank(doc.text, file.name);

      if (bank === 'amazon_chase') {
        const res = parseChaseText(doc.text, file.name);
        incomingRaw.push(...res.transactions);
        warnings.push(...res.warnings);
        addedFileNames.push(file.name);
      } else if (bank === 'bbva_oro') {
        const res = parseBbvaText(doc.text, file.name);
        incomingRaw.push(...res.transactions);
        warnings.push(...res.warnings);
        addedFileNames.push(file.name);
      } else if (bank === 'bbva_debito') {
        const res = parseBbvaDebitDocument(doc, file.name);
        incomingRaw.push(...res.transactions);
        warnings.push(...res.warnings);
        addedFileNames.push(file.name);
      } else {
        warnings.push(
          `No se reconoció el banco en "${file.name}" (se omitió; se soportan estados de cuenta de Amazon Chase, BBVA Oro y BBVA Débito).`,
        );
      }
      continue;
    }

    if (lower.endsWith('.json')) {
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        warnings.push(`"${file.name}" no es un JSON válido y se omitió.`);
        continue;
      }
      const rawList = isRawTransactionListPayload(parsed);
      if (rawList) {
        incomingRaw.push(...rawList);
        addedFileNames.push(file.name);
      } else if (isValidConsolidatedDataset(parsed)) {
        incomingRaw.push(...datasetToRawTransactions(parsed, file.name));
        addedFileNames.push(file.name);
      } else {
        warnings.push(`"${file.name}" no tiene un formato JSON reconocido y se omitió.`);
      }
      continue;
    }

    warnings.push(`Formato no soportado en "${file.name}" (usa .pdf o .json).`);
  }

  if (incomingRaw.length === 0) {
    throw new Error(
      warnings[0] ?? 'No se pudieron extraer movimientos de los archivos seleccionados.',
    );
  }

  const mergedRaw = [...existingRaw, ...incomingRaw];
  const dataset = consolidateRawTransactions(mergedRaw);

  return {
    dataset,
    rawTransactions: mergedRaw,
    addedFileNames,
    warnings,
  };
}
