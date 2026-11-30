import { useRef, useState } from 'react';
import type { ChangeEvent, DragEvent } from 'react';
import { parseAndMergeUploadedFiles } from '../parsers/parseFiles';
import type { RawTransaction } from '../parsers/types';
import type {
  ConsolidatedFinanceDataset,
  InvestmentMonthlySummary,
} from '../types/finanzas';

interface FileLoaderBarProps {
  dataset: ConsolidatedFinanceDataset | null;
  existingRawTransactions: RawTransaction[];
  existingInvestmentSummaries: InvestmentMonthlySummary[];
  loadedFileNames: string[];
  errorMessage: string | null;
  warnings: string[];
  onFilesMerged: (
    dataset: ConsolidatedFinanceDataset,
    mergedRaw: RawTransaction[],
    mergedInvestments: InvestmentMonthlySummary[],
    addedFileNames: string[],
    warnings: string[],
  ) => void;
  onError: (message: string) => void;
  onCleanup: () => void;
}

export function FileLoaderBar({
  dataset,
  existingRawTransactions,
  existingInvestmentSummaries,
  loadedFileNames,
  errorMessage,
  warnings,
  onFilesMerged,
  onError,
  onCleanup,
}: FileLoaderBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingLabel, setProcessingLabel] = useState<string>('');

  const handleFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) {
      return;
    }

    setIsProcessing(true);
    setProcessingLabel(
      files.length === 1
        ? `Agregando ${files[0].name}...`
        : `Agregando ${files.length} archivos localmente...`,
    );

    try {
      const result = await parseAndMergeUploadedFiles(
        files,
        existingRawTransactions,
        existingInvestmentSummaries,
      );
      onFilesMerged(
        result.dataset,
        result.rawTransactions,
        result.investmentSummaries,
        result.addedFileNames,
        result.warnings,
      );
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'No se pudieron procesar los archivos seleccionados.';
      onError(message);
    } finally {
      setIsProcessing(false);
      setProcessingLabel('');
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files && event.target.files.length > 0) {
      void handleFiles(event.target.files);
    }
    event.target.value = '';
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (event.dataTransfer.files && event.dataTransfer.files.length > 0) {
      void handleFiles(event.dataTransfer.files);
    }
  };

  const handleDownloadJson = () => {
    if (!dataset) {
      return;
    }
    const blob = new Blob([JSON.stringify(dataset, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'consolidado.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const hasDataset = dataset !== null;
  const loadedSummaryLabel =
    loadedFileNames.length === 1
      ? `Cargado: ${loadedFileNames[0]}`
      : `Cargados: ${loadedFileNames.length} archivos`;

  const formattedGenDate = (() => {
    if (!dataset?.generatedAt) {
      return null;
    }
    const date = new Date(dataset.generatedAt);
    if (Number.isNaN(date.getTime())) {
      return dataset.generatedAt;
    }
    return new Intl.DateTimeFormat('es-MX', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  })();

  return (
    <section
      className={`loader-bar ${isDragging ? 'loader-bar--dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={handleDrop}
    >
      <div className="loader-bar__info">
        <div className="loader-bar__badges">
          {isProcessing ? (
            <span className="pill pill--warning">{processingLabel}</span>
          ) : hasDataset ? (
            <>
              <span
                className="pill pill--live"
                title={loadedFileNames.join('\n')}
              >
                {loadedSummaryLabel}
              </span>
              <span className="pill pill--neutral">{dataset.transactions.length} movimientos</span>
              <span className="pill pill--neutral">
                TC Ref: ${dataset.referenceFxRateMxnPerUsd.toFixed(2)} MXN/USD
              </span>
              {formattedGenDate && (
                <span className="loader-bar__meta">Actualizado: {formattedGenDate}</span>
              )}
            </>
          ) : (
            <span className="pill pill--neutral">Sin datos cargados</span>
          )}
        </div>
        <p className="loader-bar__hint">
          Arrastra o selecciona uno o varios <code>.pdf</code> (Chase / BBVA Crédito y Débito /
          NAFIN Inversión) o <code>.json</code> para ir agregándolos al consolidado actual sin
          perder los anteriores (se deduplican automáticamente). Usa <strong>Limpiar datos</strong>{' '}
          para empezar de cero.
        </p>
        {errorMessage && <p className="loader-bar__error">{errorMessage}</p>}
        {warnings.length > 0 && (
          <ul className="loader-bar__warnings">
            {warnings.map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
          </ul>
        )}
      </div>

      <div className="loader-bar__actions">
        <input
          ref={inputRef}
          type="file"
          multiple
          accept=".pdf,.json,application/pdf,application/json"
          className="sr-only"
          onChange={handleFileChange}
        />
        <button
          type="button"
          className="btn btn--primary"
          disabled={isProcessing}
          onClick={() => inputRef.current?.click()}
        >
          {isProcessing
            ? 'Procesando...'
            : hasDataset
              ? 'Agregar PDFs / JSON'
              : 'Cargar PDFs o JSON'}
        </button>
        {hasDataset && (
          <button
            type="button"
            className="btn btn--ghost"
            onClick={handleDownloadJson}
            title="Guarda el consolidado actual como consolidado.json"
          >
            Descargar JSON
          </button>
        )}
        {(hasDataset || errorMessage || warnings.length > 0) && (
          <button
            type="button"
            className="btn btn--danger-ghost"
            disabled={isProcessing}
            onClick={onCleanup}
          >
            Limpiar datos
          </button>
        )}
      </div>
    </section>
  );
}
