import type { AccountId, CurrencyCode, InvestmentMonthlySummary } from '../types/finanzas';

export interface RawTransaction {
  account_id: AccountId;
  statement_month: string; // YYYY-MM
  transaction_date: string; // YYYY-MM-DD
  description_raw: string;
  amount_native: number;
  currency: CurrencyCode;
  posting_date?: string | null;
  original_currency?: CurrencyCode | null;
  original_amount?: number | null;
  statement_exchg_rate?: number | null;
  msi_current_installment?: number | null;
  msi_total_installments?: number | null;
  msi_original_purchase_date?: string | null;
  msi_original_total_amount?: number | null;
  msi_remaining_balance?: number | null;
  source_file?: string | null;
  notes?: string | null;
  occurrence_index?: number;
}

export type RawInvestmentSummary = InvestmentMonthlySummary;
