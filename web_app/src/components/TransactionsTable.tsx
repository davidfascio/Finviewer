import { useMemo, useState } from 'react';
import { categoriesConfig, getCategoryLabel, getSubcategoryLabel } from '../data/categories';
import type {
  CurrencyCode,
  NormalizedTransaction,
  PurchaseChannel,
  TransactionType,
} from '../types/finanzas';
import {
  formatIsoDate,
  formatMoney,
  getAccountShortName,
  getChannelLabel,
  getTransactionTypeLabel,
  pickCurrencyValue,
} from '../utils/format';

interface TransactionsTableProps {
  transactions: NormalizedTransaction[];
  currency: CurrencyCode;
  selectedCategoryId: string | null;
  selectedSubcategoryId: string | null;
  onClearCategoryFilter: () => void;
}

export function TransactionsTable({
  transactions,
  currency,
  selectedCategoryId,
  selectedSubcategoryId,
  onClearCategoryFilter,
}: TransactionsTableProps) {
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<TransactionType | 'ALL'>('ALL');
  // Soporta 'ALL', 'channel:<PurchaseChannel>', 'cat:<categoryId>' o 'sub:<categoryId>::<subcategoryId>'
  const [channelOrSubFilter, setChannelOrSubFilter] = useState<string>('ALL');
  const [showPayments, setShowPayments] = useState(false);

  const excludedCount = useMemo(
    () => transactions.filter((tx) => tx.isExcludedFromSpend).length,
    [transactions],
  );

  // Cuenta cuántas transacciones existen por categoría y subcategoría para dar contexto en el selector.
  const { categoryCounts, subcategoryCounts } = useMemo(() => {
    const catCounts = new Map<string, number>();
    const subCounts = new Map<string, number>();
    for (const tx of transactions) {
      if (!showPayments && tx.isExcludedFromSpend) {
        continue;
      }
      catCounts.set(tx.categoryId, (catCounts.get(tx.categoryId) ?? 0) + 1);
      const key = `${tx.categoryId}::${tx.subcategoryId}`;
      subCounts.set(key, (subCounts.get(key) ?? 0) + 1);
    }
    return { categoryCounts: catCounts, subcategoryCounts: subCounts };
  }, [transactions, showPayments]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    const forceShowExcluded = typeFilter === 'payment' || typeFilter === 'investment';
    return transactions
      .filter((tx) => {
        if (!showPayments && !forceShowExcluded && tx.isExcludedFromSpend) {
          return false;
        }
        if (selectedCategoryId && tx.categoryId !== selectedCategoryId) {
          return false;
        }
        if (selectedSubcategoryId && tx.subcategoryId !== selectedSubcategoryId) {
          return false;
        }
        if (typeFilter !== 'ALL' && tx.transactionType !== typeFilter) {
          return false;
        }
        if (channelOrSubFilter.startsWith('channel:')) {
          const expectedChannel = channelOrSubFilter.slice('channel:'.length) as PurchaseChannel;
          if (tx.channel !== expectedChannel) {
            return false;
          }
        } else if (channelOrSubFilter.startsWith('cat:')) {
          const expectedCat = channelOrSubFilter.slice('cat:'.length);
          if (tx.categoryId !== expectedCat) {
            return false;
          }
        } else if (channelOrSubFilter.startsWith('sub:')) {
          const expectedPair = channelOrSubFilter.slice('sub:'.length);
          if (`${tx.categoryId}::${tx.subcategoryId}` !== expectedPair) {
            return false;
          }
        }
        if (query) {
          const haystack = [
            tx.merchantNormalized,
            tx.descriptionRaw,
            tx.notes ?? '',
            getCategoryLabel(tx.categoryId),
            getSubcategoryLabel(tx.categoryId, tx.subcategoryId),
          ]
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(query)) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) => b.transactionDate.localeCompare(a.transactionDate));
  }, [
    transactions,
    showPayments,
    selectedCategoryId,
    selectedSubcategoryId,
    typeFilter,
    channelOrSubFilter,
    search,
  ]);

  const summary = useMemo(() => {
    let totalCargos = 0;
    let cargosCount = 0;
    let totalNuevos = 0;
    let nuevosCount = 0;
    let totalMsi = 0;
    let msiCount = 0;
    let totalAbonos = 0;
    let abonosCount = 0;

    for (const tx of filtered) {
      const value = pickCurrencyValue(tx.amountMxn, tx.amountUsd, currency);
      if (tx.amountNative >= 0) {
        totalCargos += value;
        cargosCount += 1;
        const isCarriedMsi = Boolean(tx.msi?.isMsi && !tx.msi.isNewPurchaseThisMonth);
        if (isCarriedMsi) {
          totalMsi += value;
          msiCount += 1;
        } else {
          totalNuevos += value;
          nuevosCount += 1;
        }
      } else {
        totalAbonos += value;
        abonosCount += 1;
      }
    }

    return {
      totalCargos,
      cargosCount,
      totalNuevos,
      nuevosCount,
      totalMsi,
      msiCount,
      totalAbonos,
      abonosCount,
      netoListado: totalCargos + totalAbonos,
    };
  }, [filtered, currency]);

  return (
    <section className="card panel">
      <div className="panel__header">
        <div>
          <h2>Detalle de movimientos</h2>
          <p className="panel__subtitle">
            Mostrando <strong>{filtered.length}</strong> movimientos ordenados por fecha real de
            operación.
          </p>
        </div>

        {selectedCategoryId && (
          <div className="active-filter-chip">
            <span>
              Gráfica: <strong>{getCategoryLabel(selectedCategoryId)}</strong>
              {selectedSubcategoryId &&
                ` / ${getSubcategoryLabel(selectedCategoryId, selectedSubcategoryId)}`}
            </span>
            <button
              type="button"
              className="chip-close"
              onClick={onClearCategoryFilter}
              aria-label="Quitar filtro de categoría"
            >
              ×
            </button>
          </div>
        )}
      </div>

      <div className="table-controls">
        <input
          type="search"
          className="input-control input-control--search"
          placeholder="Buscar comercio, descripción, orden o nota..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />

        <select
          className="input-control"
          aria-label="Filtrar por tipo de movimiento"
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value as TransactionType | 'ALL')}
        >
          <option value="ALL">Todos los tipos</option>
          <option value="charge">Cargos (Crédito)</option>
          <option value="deposit">Depósitos / Abonos (Débito)</option>
          <option value="withdrawal">Retiros / Cargos (Débito)</option>
          <option value="interbank_charge">Cargos interbancarios</option>
          <option value="refund">Reembolsos</option>
          <option value="bonus">Bonificaciones</option>
          <option value="credit">Créditos</option>
          <option value="fee">Comisiones</option>
          <option value="interest">Intereses</option>
          <option value="payment">Pagos a tarjeta</option>
          <option value="investment">Inversiones (No gasto)</option>
          <option value="yield">Rendimientos (Inversión)</option>
          <option value="investment_interest">Intereses ganados (Inversión)</option>
          <option value="tax_withholding">Retenciones ISR</option>
        </select>

        <select
          className="input-control"
          aria-label="Filtrar por canal, categoría o subcategoría"
          value={channelOrSubFilter}
          onChange={(e) => setChannelOrSubFilter(e.target.value)}
        >
          <option value="ALL">Todos los canales, categorías y subcategorías</option>
          <optgroup label="Canales generales">
            <option value="channel:online">Canal: En línea</option>
            <option value="channel:physical">Canal: Sucursal física</option>
            <option value="channel:subscription">Canal: Suscripción</option>
            <option value="channel:other">Canal: Otro</option>
          </optgroup>
          {categoriesConfig.categories.map((category) => {
            const catCount = categoryCounts.get(category.id) ?? 0;
            return (
              <optgroup key={category.id} label={category.label}>
                <option value={`cat:${category.id}`}>
                  Todas en {category.label}
                  {catCount > 0 ? ` (${catCount})` : ''}
                </option>
                {category.subcategories.map((sub) => {
                  const pairKey = `${category.id}::${sub.id}`;
                  const count = subcategoryCounts.get(pairKey) ?? 0;
                  return (
                    <option key={pairKey} value={`sub:${pairKey}`}>
                      ↳ {sub.label}
                      {count > 0 ? ` (${count})` : ''}
                    </option>
                  );
                })}
              </optgroup>
            );
          })}
        </select>

        <label className="checkbox-control">
          <input
            type="checkbox"
            checked={showPayments}
            onChange={(e) => setShowPayments(e.target.checked)}
          />
          <span>
            Mostrar pagos a tarjeta y no gastos{excludedCount > 0 ? ` (${excludedCount})` : ''}
          </span>
        </label>
      </div>

      <div className="tx-summary-bar tabular-nums" aria-label="Totales de la lista visible">
        <div className="tx-summary-bar__item">
          <span className="tx-summary-bar__label">
            Total cargos ({summary.cargosCount})
          </span>
          <strong className="tx-summary-bar__value">
            {formatMoney(summary.totalCargos, currency)}
          </strong>
          <div className="tx-summary-bar__sub">
            <span>
              Nuevos ({summary.nuevosCount}):{' '}
              <strong>{formatMoney(summary.totalNuevos, currency)}</strong>
            </span>
            <span>
              MSI ({summary.msiCount}):{' '}
              <strong>{formatMoney(summary.totalMsi, currency)}</strong>
            </span>
          </div>
        </div>

        <div className="tx-summary-bar__item">
          <span className="tx-summary-bar__label">
            Total abonos ({summary.abonosCount})
          </span>
          <strong className="tx-summary-bar__value text-positive">
            {summary.totalAbonos < 0
              ? formatMoney(summary.totalAbonos, currency)
              : formatMoney(0, currency)}
          </strong>
        </div>

        <div className="tx-summary-bar__item">
          <span className="tx-summary-bar__label">Diferencia en lista ({currency})</span>
          <strong className="tx-summary-bar__value">
            {formatMoney(summary.netoListado, currency)}
          </strong>
        </div>
      </div>

      {filtered.length === 0 ? (
        <p className="empty-state">No se encontraron movimientos con los filtros actuales.</p>
      ) : (
        <div className="table-wrap">
          <table className="tx-table">
            <thead>
              <tr>
                <th>Fecha real</th>
                <th>Comercio / Descripción</th>
                <th>Cuenta y categoría</th>
                <th>Detalles (MSI / FX)</th>
                <th className="num">Nativo</th>
                <th className="num">Consolidado ({currency})</th>
              </tr>
            </thead>
            <tbody className="tabular-nums">
              {filtered.map((tx) => {
                const consolidated = pickCurrencyValue(tx.amountMxn, tx.amountUsd, currency);
                const crossedCutoff = tx.statementMonth !== tx.calendarMonth;
                const isCredit = tx.amountNative < 0;

                return (
                  <tr
                    key={tx.id}
                    className={tx.isExcludedFromSpend ? 'tx-row--excluded' : ''}
                  >
                    <td className="tx-date-cell">
                      <strong>{formatIsoDate(tx.transactionDate)}</strong>
                      {crossedCutoff && (
                        <span
                          className="pill pill--cutoff"
                          title={`Listado en el estado de cuenta de ${tx.statementMonth}, pero asignado al mes calendario real ${tx.calendarMonth}`}
                        >
                          Corte {tx.statementMonth}
                        </span>
                      )}
                    </td>

                    <td>
                      <div className="tx-merchant">{tx.merchantNormalized}</div>
                      {tx.descriptionRaw !== tx.merchantNormalized && (
                        <div className="tx-raw">{tx.descriptionRaw}</div>
                      )}
                      {tx.notes && <div className="tx-note">{tx.notes}</div>}
                    </td>

                    <td>
                      <div className="tx-badges-row">
                        <span
                          className={`pill ${
                            tx.accountId === 'amazon_chase'
                              ? 'pill--chase'
                              : tx.accountId === 'bbva_debito'
                                ? 'pill--bbva-debit'
                                : tx.accountId === 'nafin_inversion'
                                  ? 'pill--nafin'
                                  : 'pill--bbva'
                          }`}
                        >
                          {getAccountShortName(tx.accountId)}
                        </span>
                        <span className={`pill pill--channel pill--channel-${tx.channel}`}>
                          {getChannelLabel(tx.channel)}
                        </span>
                      </div>
                      <div className="tx-category-line">
                        {getCategoryLabel(tx.categoryId)} ·{' '}
                        <span className="muted">
                          {getSubcategoryLabel(tx.categoryId, tx.subcategoryId)}
                        </span>
                      </div>
                    </td>

                    <td>
                      <div className="tx-badges-row">
                        {tx.transactionType !== 'charge' && (
                          <span
                            className={`pill ${
                              tx.transactionType === 'payment' ||
                              tx.transactionType === 'investment'
                                ? 'pill--neutral'
                                : tx.transactionType === 'withdrawal' ||
                                    tx.transactionType === 'interbank_charge'
                                  ? 'pill--debit-out'
                                  : isCredit
                                    ? 'pill--positive'
                                    : 'pill--warning'
                            }`}
                          >
                            {getTransactionTypeLabel(tx.transactionType)}
                          </span>
                        )}
                        {tx.msi?.isMsi && (
                          <span
                            className={`pill ${
                              (tx.msi.remainingBalance ?? 0) <= 0.005 ||
                              (tx.msi.remainingInstallments ?? 0) === 0
                                ? 'pill--positive'
                                : 'pill--msi'
                            }`}
                            title={
                              (tx.msi.remainingBalance ?? 0) <= 0.005 ||
                              (tx.msi.remainingInstallments ?? 0) === 0
                                ? 'Saldo pendiente $0.00 — plan liquidado (no aparece en planes activos)'
                                : undefined
                            }
                          >
                            MSI {tx.msi.currentInstallment}/{tx.msi.totalInstallments}{' '}
                            {(tx.msi.remainingBalance ?? 0) <= 0.005 ||
                            (tx.msi.remainingInstallments ?? 0) === 0
                              ? '· Liquidado'
                              : tx.msi.isNewPurchaseThisMonth
                                ? '· Nueva'
                                : '· Arrastrada'}
                          </span>
                        )}
                        {tx.fx.source === 'statement_exchg_rate' && (
                          <span
                            className="pill pill--fx"
                            title="Tipo de cambio exacto reportado en el estado de cuenta"
                          >
                            EXCHG {tx.fx.rateMxnPerUsd.toFixed(2)}
                          </span>
                        )}
                      </div>
                    </td>

                    <td className={`num ${isCredit ? 'text-positive' : ''}`}>
                      {formatMoney(tx.amountNative, tx.currency)}
                    </td>

                    <td className={`num ${isCredit ? 'text-positive' : ''}`}>
                      <strong>{formatMoney(consolidated, currency)}</strong>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
