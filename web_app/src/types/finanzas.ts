/**
 * Tipos de dominio para el Consolidador Financiero (finanzas-consolidador).
 *
 * Convenciones clave (ver docs/CONTEXTO_PROYECTO.md):
 * - Todas las transacciones se agrupan por mes calendario real (`calendarMonth`: YYYY-MM)
 *   derivado de `transactionDate`, nunca por fecha de corte ni remanentes.
 * - No existen bolsas de cuadre ni ajustes artificiales.
 * - Signo de montos en transacciones individuales (`amountNative`, `amountMxn`, `amountUsd`):
 *     > 0 : cargo, comisión o interés (aumenta gasto bruto)
 *     < 0 : reembolso, devolución, crédito, bonificación o pago a tarjeta
 * - En resúmenes (`GrossNetBreakdown`), `refundsAndBonuses*` se almacena como magnitud positiva
 *   de forma que `netSpend = grossSpend - refundsAndBonuses`.
 */

export type AccountId = 'amazon_chase' | 'bbva_oro' | 'bbva_debito' | 'nafin_inversion';

export type CurrencyCode = 'USD' | 'MXN';

/** Mes calendario real en formato `YYYY-MM` (ej. `2026-11`). */
export type CalendarMonth = `${number}-${string}`;

/** Fecha ISO corta en formato `YYYY-MM-DD`. */
export type IsoDateString = `${number}-${string}-${string}`;

export type TransactionType =
  | 'charge'
  | 'refund'
  | 'credit'
  | 'bonus'
  | 'fee'
  | 'interest'
  | 'payment'
  | 'deposit'
  | 'withdrawal'
  | 'interbank_charge'
  | 'investment'
  | 'yield'
  | 'investment_interest'
  | 'tax_withholding';

export type PurchaseChannel = 'online' | 'physical' | 'subscription' | 'other';

export type FxRateSource = 'statement_exchg_rate' | 'reference_config' | 'identity';

export interface AccountMetadata {
  id: AccountId;
  name: string;
  institution: 'Chase' | 'BBVA' | 'NAFIN';
  maskedNumber: string;
  nativeCurrency: CurrencyCode;
}

export interface FxInfo {
  /** Tipo de cambio efectivo en MXN por 1 USD (ej. 17.70). */
  rateMxnPerUsd: number;
  /** Origen del tipo de cambio aplicado. */
  source: FxRateSource;
  /** Moneda original del comercio cuando difiere de la moneda nativa de la tarjeta (ej. MXN en Chase). */
  originalCurrency?: CurrencyCode;
  /** Monto original reportado por el comercio antes de conversión del banco. */
  originalAmount?: number;
  /** Tipo de cambio explícito del estado de cuenta (ej. `EXCHG RATE` en Amazon Chase). */
  statementExchgRate?: number;
}

export interface MsiPlanInfo {
  /** Indica si la transacción corresponde a un plan de Meses Sin Intereses (MSI). */
  isMsi: boolean;
  /** Identificador determinístico del plan para seguir parcialidades entre meses. */
  planId?: string;
  /** Número de parcialidad actual (ej. 3 de 12). */
  currentInstallment?: number;
  /** Total de parcialidades del plan (ej. 12). */
  totalInstallments?: number;
  /** Fecha real de la compra original (cuando esté disponible en el estado de cuenta). */
  originalPurchaseDate?: IsoDateString;
  /** Monto total original del plan en moneda nativa. */
  originalTotalAmount?: number;
  /** Saldo pendiente después de esta parcialidad en moneda nativa. */
  remainingBalance?: number;
  /** Parcialidades restantes después del cargo actual. */
  remainingInstallments?: number;
  /**
   * True cuando es la compra inicial (parcialidad 1 o alta del plan en ese mes);
   * false cuando es una parcialidad arrastrada de un mes anterior.
   */
  isNewPurchaseThisMonth?: boolean;
}

export interface NormalizedTransaction {
  /** Identificador determinístico para deduplicación entre estados de cuenta. */
  id: string;
  accountId: AccountId;
  /** Mes del estado de cuenta PDF del cual se extrajo (solo trazabilidad). */
  statementMonth: CalendarMonth;
  /** Fecha real en la que ocurrió la operación (`YYYY-MM-DD`). */
  transactionDate: IsoDateString;
  /** Fecha de aplicación/registro bancario (`YYYY-MM-DD`), si el PDF la reporta. */
  postingDate?: IsoDateString;
  /** Mes calendario real derivado de `transactionDate` (`YYYY-MM`). */
  calendarMonth: CalendarMonth;
  /** Descripción original tal como aparece en el estado de cuenta. */
  descriptionRaw: string;
  /** Nombre limpio y estandarizado del comercio (ej. `Costco En Línea` vs `Costco Guadalajara`). */
  merchantNormalized: string;
  categoryId: string;
  subcategoryId: string;
  channel: PurchaseChannel;
  transactionType: TransactionType;
  /** Moneda nativa de la tarjeta en que se liquida el movimiento. */
  currency: CurrencyCode;
  /** Monto con signo en moneda nativa (+ cargo, - reembolso/crédito/bonificación/pago). */
  amountNative: number;
  /** Monto con signo consolidado en MXN. */
  amountMxn: number;
  /** Monto con signo consolidado en USD. */
  amountUsd: number;
  fx: FxInfo;
  msi?: MsiPlanInfo;
  /** True para pagos a tarjeta que no deben contabilizarse como gasto ni como bonificación. */
  isExcludedFromSpend: boolean;
  /** Nombre de archivo de origen (sin ruta sensible) para auditoría. */
  sourceFile?: string;
  notes?: string;
}

export interface GrossNetBreakdown {
  /** Suma de cargos, comisiones e intereses (> 0) en MXN. */
  grossSpendMxn: number;
  /** Magnitud positiva de reembolsos, devoluciones, créditos y bonificaciones en MXN. */
  refundsAndBonusesMxn: number;
  /** Gasto neto (`grossSpendMxn - refundsAndBonusesMxn`) en MXN. */
  netSpendMxn: number;
  /** Suma de cargos, comisiones e intereses (> 0) en USD. */
  grossSpendUsd: number;
  /** Magnitud positiva de reembolsos, devoluciones, créditos y bonificaciones en USD. */
  refundsAndBonusesUsd: number;
  /** Gasto neto (`grossSpendUsd - refundsAndBonusesUsd`) en USD. */
  netSpendUsd: number;
  /** Número de transacciones incluidas en este desglose (excluyendo pagos a tarjeta). */
  transactionCount: number;
}

export interface SubcategoryBreakdown extends GrossNetBreakdown {
  categoryId: string;
  subcategoryId: string;
  channel?: PurchaseChannel;
}

export interface CategoryBreakdown extends GrossNetBreakdown {
  categoryId: string;
  subcategories: SubcategoryBreakdown[];
}

export interface MonthlySummary {
  calendarMonth: CalendarMonth;
  totals: GrossNetBreakdown;
  /** Gasto bruto de compras nuevas del mes (excluye parcialidades MSI arrastradas) en MXN. */
  newChargesMxn: number;
  /** Parcialidades MSI arrastradas de compras anteriores cobradas en el mes en MXN. */
  msiInstallmentsMxn: number;
  /** Gasto bruto de compras nuevas del mes en USD. */
  newChargesUsd: number;
  /** Parcialidades MSI arrastradas cobradas en el mes en USD. */
  msiInstallmentsUsd: number;
  byAccount: Record<AccountId, GrossNetBreakdown>;
  byCategory: CategoryBreakdown[];
}

export interface MsiActivePlanSummary {
  planId: string;
  accountId: AccountId;
  merchantNormalized: string;
  categoryId: string;
  subcategoryId: string;
  originalPurchaseDate?: IsoDateString;
  currency: CurrencyCode;
  originalTotalAmount?: number;
  monthlyInstallmentAmount: number;
  currentInstallment: number;
  totalInstallments: number;
  remainingInstallments: number;
  remainingBalanceNative: number;
  remainingBalanceMxn: number;
  remainingBalanceUsd: number;
  lastSeenMonth: CalendarMonth;
}

export interface InvestmentPosition {
  issuer: string;
  series: string;
  titles: number;
  marketPrice: number;
  valuationMxn: number;
  allocationPct: number;
  weightedPrice?: number;
  costBasisMxn?: number;
  unrealizedGainMxn?: number;
  weightedRatePct?: number;
  daysToMaturity?: number;
}

export interface InvestmentMonthlySummary {
  accountId: 'nafin_inversion';
  calendarMonth: CalendarMonth;
  periodStart: IsoDateString;
  periodEnd: IsoDateString;
  daysInPeriod: number;
  currency: CurrencyCode;
  contractClabe?: string;
  openingBalanceMxn: number;
  openingPortfolioMxn: number;
  openingCashMxn: number;
  closingBalanceMxn: number;
  closingPortfolioMxn: number;
  closingCashMxn: number;
  /** Aportaciones desde cuenta bancaria (BBVA Débito -> NAFIN). */
  depositsMxn: number;
  /** Retiros hacia cuenta bancaria (NAFIN -> BBVA Débito). */
  withdrawalsMxn: number;
  /** Capital neto ingresado/retirado en el mes (`depositsMxn - withdrawalsMxn`). */
  netDepositsMxn?: number;
  /** ISR retenido en el período (magnitud positiva). */
  isrWithheldMxn: number;
  /** Intereses cobrados en el período (flujo fiscal al vencer CETES / cupones). */
  interestsMxn: number;
  /** Rendimiento BONDDIA del período. */
  bonddiaYieldMxn: number;
  /** Rendimiento ENERFIN del período. */
  enerfinYieldMxn: number;
  /** Resultado por venta anticipada gubernamental del período. */
  earlySaleResultMxn: number;
  /** Ganancia bruta generada en el mes antes de ISR (`netPortfolioGainMxn + isrWithheldMxn`). */
  grossMonthlyGainMxn?: number;
  /** Devengado generado exclusivamente en el mes por CETES/otros instrumentos (`grossMonthlyGainMxn - bonddia - enerfin`). */
  cetesMonthlyGainMxn?: number;
  /** Ganancia neta total de cartera del mes: `(closing - opening) - (deposits - withdrawals)`. */
  netPortfolioGainMxn: number;
  /** Rendimiento porcentual bruto reportado en página 3 (ej. 0.56). */
  periodReturnPct?: number;
  /** Rendimiento porcentual neto reportado en página 3 (ej. 0.45). */
  netPeriodReturnPct?: number;
  positions?: InvestmentPosition[];
  sourceFile?: string;
}

export interface ConsolidatedFinanceDataset {
  schemaVersion: string;
  /** Marca de tiempo ISO-8601 de generación del JSON consolidado. */
  generatedAt: string;
  /** Tipo de cambio de referencia usado para consolidación (ej. 17.70 MXN/USD). */
  referenceFxRateMxnPerUsd: number;
  baseCurrency: CurrencyCode;
  accounts: Record<AccountId, AccountMetadata>;
  transactions: NormalizedTransaction[];
  monthlySummaries: MonthlySummary[];
  activeMsiPlans: MsiActivePlanSummary[];
  /** Resúmenes mensuales de cuentas de inversión (NAFIN / CETESDirecto). */
  investmentSummaries?: InvestmentMonthlySummary[];
}

/* -------------------------------------------------------------------------- */
/* Tipos correspondientes a config/categories.json                            */
/* -------------------------------------------------------------------------- */

export interface SubcategoryDefinition {
  id: string;
  label: string;
  keywords: string[];
}

export interface CategoryDefinition {
  id: string;
  label: string;
  color: string;
  subcategories: SubcategoryDefinition[];
}

export interface MerchantRule {
  id: string;
  priority: number;
  accountId?: AccountId;
  matchType: 'contains' | 'regex';
  pattern: string;
  merchantNormalized: string;
  categoryId: string;
  subcategoryId: string;
  channel: PurchaseChannel;
  transactionTypeOverride?: TransactionType;
}

export interface TransactionTypeRules {
  paymentPatterns: string[];
  bonusPatterns: string[];
  refundPatterns: string[];
  feePatterns: string[];
  interestPatterns: string[];
  investmentPatterns?: string[];
}

export interface CategoriesConfig {
  version: string;
  description?: string;
  defaultCategory: string;
  defaultSubcategory: string;
  accounts: Record<AccountId, AccountMetadata>;
  categories: CategoryDefinition[];
  merchantRules: MerchantRule[];
  transactionTypeRules: TransactionTypeRules;
}
