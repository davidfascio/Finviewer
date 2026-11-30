"""Normalizador y consolidador de transacciones de tarjetas de crédito.

Este módulo recibe transacciones crudas extraídas por los parsers específicos
(`parse_chase.py` y `parse_bbva.py`) y genera el JSON consolidado que consume
`web_app` (ver contrato en `web_app/src/types/finanzas.ts`).

Reglas de negocio clave (ver `docs/CONTEXTO_PROYECTO.md`):
1. Mes calendario real (`YYYY-MM`): derivado de `transaction_date`, nunca de la
   fecha de corte del estado de cuenta.
2. Sin bolsas de cuadre: no se generan partidas de ajuste o redondeo artificiales.
3. Bruto vs. Neto: reembolsos, devoluciones, créditos y bonificaciones (p. ej.
   Hot Sale BBVA) se registran explícitamente para auditar gasto bruto y neto.
4. Canales de Costco diferenciados: `costco_en_linea` vs `costco_sucursal`.
5. Seguimiento de MSI: distingue compras nuevas del mes de parcialidades arrastradas.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
from typing import Any, Iterable, Literal

SCHEMA_VERSION = "1.0.0"
DEFAULT_REFERENCE_FX_RATE_MXN_PER_USD = 17.70

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CATEGORIES_PATH = REPO_ROOT / "config" / "categories.json"
DEFAULT_FX_CONFIG_PATH = REPO_ROOT / "config" / "fx_config.json"

AccountId = Literal["amazon_chase", "bbva_oro", "bbva_debito", "nafin_inversion"]
CurrencyCode = Literal["USD", "MXN"]
TransactionType = Literal[
    "charge",
    "refund",
    "credit",
    "bonus",
    "fee",
    "interest",
    "payment",
    "deposit",
    "withdrawal",
    "interbank_charge",
    "investment",
    "yield",
    "investment_interest",
    "tax_withholding",
]
PurchaseChannel = Literal["online", "physical", "subscription", "other"]
FxRateSource = Literal["statement_exchg_rate", "reference_config", "identity"]


@dataclass(frozen=True)
class RawTransaction:
    """Contrato de entrada que deben emitir `parse_chase.py` y `parse_bbva.py`."""

    account_id: AccountId
    statement_month: str  # YYYY-MM del estado de cuenta de origen
    transaction_date: str  # YYYY-MM-DD fecha real de operación
    description_raw: str
    amount_native: float  # > 0 cargo/comisión/interés, < 0 reembolso/crédito/bonificación/pago
    currency: CurrencyCode
    posting_date: str | None = None
    original_currency: CurrencyCode | None = None
    original_amount: float | None = None
    statement_exchg_rate: float | None = None  # Ej. EXCHG RATE en Amazon Chase
    msi_current_installment: int | None = None
    msi_total_installments: int | None = None
    msi_original_purchase_date: str | None = None
    msi_original_total_amount: float | None = None
    msi_remaining_balance: float | None = None
    source_file: str | None = None
    notes: str | None = None
    occurrence_index: int = 1

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "RawTransaction":
        return cls(
            account_id=data["account_id"],
            statement_month=data["statement_month"],
            transaction_date=data["transaction_date"],
            description_raw=data["description_raw"],
            amount_native=float(data["amount_native"]),
            currency=data["currency"],
            posting_date=data.get("posting_date"),
            original_currency=data.get("original_currency"),
            original_amount=(
                float(data["original_amount"])
                if data.get("original_amount") is not None
                else None
            ),
            statement_exchg_rate=(
                float(data["statement_exchg_rate"])
                if data.get("statement_exchg_rate") is not None
                else None
            ),
            msi_current_installment=data.get("msi_current_installment"),
            msi_total_installments=data.get("msi_total_installments"),
            msi_original_purchase_date=data.get("msi_original_purchase_date"),
            msi_original_total_amount=(
                float(data["msi_original_total_amount"])
                if data.get("msi_original_total_amount") is not None
                else None
            ),
            msi_remaining_balance=(
                float(data["msi_remaining_balance"])
                if data.get("msi_remaining_balance") is not None
                else None
            ),
            source_file=data.get("source_file"),
            notes=data.get("notes"),
            occurrence_index=int(data.get("occurrence_index") or 1),
        )


@dataclass(frozen=True)
class FxInfo:
    rate_mxn_per_usd: float
    source: FxRateSource
    original_currency: CurrencyCode | None = None
    original_amount: float | None = None
    statement_exchg_rate: float | None = None

    def to_camel_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "rateMxnPerUsd": round(self.rate_mxn_per_usd, 6),
            "source": self.source,
        }
        if self.original_currency is not None:
            payload["originalCurrency"] = self.original_currency
        if self.original_amount is not None:
            payload["originalAmount"] = round(self.original_amount, 2)
        if self.statement_exchg_rate is not None:
            payload["statementExchgRate"] = round(self.statement_exchg_rate, 6)
        return payload


@dataclass(frozen=True)
class MsiPlanInfo:
    is_msi: bool
    plan_id: str | None = None
    current_installment: int | None = None
    total_installments: int | None = None
    original_purchase_date: str | None = None
    original_total_amount: float | None = None
    remaining_balance: float | None = None
    remaining_installments: int | None = None
    is_new_purchase_this_month: bool | None = None

    def to_camel_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"isMsi": self.is_msi}
        optional_fields = {
            "planId": self.plan_id,
            "currentInstallment": self.current_installment,
            "totalInstallments": self.total_installments,
            "originalPurchaseDate": self.original_purchase_date,
            "originalTotalAmount": (
                round(self.original_total_amount, 2)
                if self.original_total_amount is not None
                else None
            ),
            "remainingBalance": (
                round(self.remaining_balance, 2)
                if self.remaining_balance is not None
                else None
            ),
            "remainingInstallments": self.remaining_installments,
            "isNewPurchaseThisMonth": self.is_new_purchase_this_month,
        }
        for key, value in optional_fields.items():
            if value is not None:
                payload[key] = value
        return payload


@dataclass(frozen=True)
class NormalizedTransaction:
    id: str
    account_id: AccountId
    statement_month: str
    transaction_date: str
    calendar_month: str
    description_raw: str
    merchant_normalized: str
    category_id: str
    subcategory_id: str
    channel: PurchaseChannel
    transaction_type: TransactionType
    currency: CurrencyCode
    amount_native: float
    amount_mxn: float
    amount_usd: float
    fx: FxInfo
    is_excluded_from_spend: bool
    posting_date: str | None = None
    msi: MsiPlanInfo | None = None
    source_file: str | None = None
    notes: str | None = None

    def to_camel_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "id": self.id,
            "accountId": self.account_id,
            "statementMonth": self.statement_month,
            "transactionDate": self.transaction_date,
            "calendarMonth": self.calendar_month,
            "descriptionRaw": self.description_raw,
            "merchantNormalized": self.merchant_normalized,
            "categoryId": self.category_id,
            "subcategoryId": self.subcategory_id,
            "channel": self.channel,
            "transactionType": self.transaction_type,
            "currency": self.currency,
            "amountNative": round(self.amount_native, 2),
            "amountMxn": round(self.amount_mxn, 2),
            "amountUsd": round(self.amount_usd, 2),
            "fx": self.fx.to_camel_dict(),
            "isExcludedFromSpend": self.is_excluded_from_spend,
        }
        if self.posting_date is not None:
            payload["postingDate"] = self.posting_date
        if self.msi is not None:
            payload["msi"] = self.msi.to_camel_dict()
        if self.source_file is not None:
            payload["sourceFile"] = self.source_file
        if self.notes is not None:
            payload["notes"] = self.notes
        return payload


@dataclass
class _GrossNetAccumulator:
    gross_spend_mxn: float = 0.0
    refunds_and_bonuses_mxn: float = 0.0
    gross_spend_usd: float = 0.0
    refunds_and_bonuses_usd: float = 0.0
    transaction_count: int = 0
    channels: set[PurchaseChannel] = field(default_factory=set)

    def add(self, tx: NormalizedTransaction) -> None:
        if tx.is_excluded_from_spend:
            return
        self.transaction_count += 1
        self.channels.add(tx.channel)
        if tx.amount_native >= 0:
            self.gross_spend_mxn += tx.amount_mxn
            self.gross_spend_usd += tx.amount_usd
        else:
            self.refunds_and_bonuses_mxn += abs(tx.amount_mxn)
            self.refunds_and_bonuses_usd += abs(tx.amount_usd)

    def to_camel_dict(self) -> dict[str, Any]:
        net_mxn = self.gross_spend_mxn - self.refunds_and_bonuses_mxn
        net_usd = self.gross_spend_usd - self.refunds_and_bonuses_usd
        return {
            "grossSpendMxn": round(self.gross_spend_mxn, 2),
            "refundsAndBonusesMxn": round(self.refunds_and_bonuses_mxn, 2),
            "netSpendMxn": round(net_mxn, 2),
            "grossSpendUsd": round(self.gross_spend_usd, 2),
            "refundsAndBonusesUsd": round(self.refunds_and_bonuses_usd, 2),
            "netSpendUsd": round(net_usd, 2),
            "transactionCount": self.transaction_count,
        }


def load_categories_config(path: Path = DEFAULT_CATEGORIES_PATH) -> dict[str, Any]:
    """Carga el catálogo de categorías y reglas desde `config/categories.json`."""
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def load_reference_fx_rate(fx_config_path: Path | None = DEFAULT_FX_CONFIG_PATH) -> float:
    """Lee el tipo de cambio de referencia (MXN/USD) si existe `config/fx_config.json`."""
    if fx_config_path is not None and fx_config_path.exists():
        with fx_config_path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        rate = data.get("referenceFxRateMxnPerUsd") or data.get("mxn_per_usd")
        if rate is not None:
            return float(rate)
    return DEFAULT_REFERENCE_FX_RATE_MXN_PER_USD


def derive_calendar_month(transaction_date: str) -> str:
    """Valida `YYYY-MM-DD` y devuelve el mes calendario real `YYYY-MM`."""
    parsed = datetime.strptime(transaction_date, "%Y-%m-%d")
    return parsed.strftime("%Y-%m")


_MSI_PREFIX_OR_TAG_RE = re.compile(
    r"(?:^\s*(?:PARC\.?\s*)?\d{1,2}\s*(?:DE|/)\s*\d{1,2}\s+|"
    r"\s+(?:PARC\.?\s*)?\d{1,2}\s*(?:DE|/)\s*\d{1,2}(?:\s*MSI)?\b)",
    re.IGNORECASE,
)
_CARD_DIGITAL_SUFFIX_RE = re.compile(r"\s*;\s*Tarjeta\s+.*$", re.IGNORECASE)


def _normalize_text(value: str) -> str:
    return re.sub(r"\s+", " ", value.strip()).upper()


def _clean_merchant_display(description_raw: str) -> str:
    """Elimina prefijos de parcialidad (`03 DE 09 `) para dar un nombre estable entre meses."""
    cleaned = _MSI_PREFIX_OR_TAG_RE.sub(" ", description_raw.strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned or description_raw.strip()


def _clean_msi_plan_merchant_key(merchant: str) -> str:
    """Clave canónica del comercio para agrupar el mismo plan MSI a través de varios meses."""
    cleaned = _CARD_DIGITAL_SUFFIX_RE.sub("", merchant)
    cleaned = _MSI_PREFIX_OR_TAG_RE.sub(" ", cleaned)
    return _normalize_text(cleaned)


def _matches_any_pattern(text_upper: str, patterns: Iterable[str]) -> bool:
    return any(pattern.upper() in text_upper for pattern in patterns)


def categorize_transaction(
    description_raw: str,
    account_id: AccountId,
    categories_config: dict[str, Any],
    amount_native: float | None = None,
) -> tuple[str, str, str, PurchaseChannel, TransactionType | None]:
    """Clasifica una transacción usando reglas prioritarias y luego keywords.

    Retorna `(merchant_normalized, category_id, subcategory_id, channel, tx_type_override)`.
    """
    desc_upper = _normalize_text(description_raw)

    # En cuentas de débito, un abono `PAGO CUENTA DE TERCERO` (monto < 0) es ingreso/depósito,
    # mientras que el cargo con el mismo título (monto > 0) es una transferencia enviada.
    if (
        account_id == "bbva_debito"
        and amount_native is not None
        and amount_native < 0
        and "PAGO CUENTA DE TERCERO" in desc_upper
    ):
        return (
            _clean_merchant_display(description_raw),
            "ingresos_y_depositos",
            "depositos_y_abonos",
            "other",
            "deposit",
        )

    # 1. Reglas explícitas por comercio ordenadas por prioridad (ej. Costco en línea vs sucursal).
    merchant_rules = sorted(
        categories_config.get("merchantRules", []),
        key=lambda rule: rule.get("priority", 999),
    )
    for rule in merchant_rules:
        rule_account = rule.get("accountId")
        if rule_account and rule_account != account_id:
            continue

        match_type = rule.get("matchType", "contains")
        pattern = rule["pattern"]
        matched = (
            bool(re.search(pattern, desc_upper, flags=re.IGNORECASE))
            if match_type == "regex"
            else pattern.upper() in desc_upper
        )
        if matched:
            return (
                rule["merchantNormalized"],
                rule["categoryId"],
                rule["subcategoryId"],
                rule.get("channel", "other"),
                rule.get("transactionTypeOverride"),
            )

    # 2. Coincidencia general por keywords de subcategoría.
    for category in categories_config.get("categories", []):
        for subcategory in category.get("subcategories", []):
            if _matches_any_pattern(desc_upper, subcategory.get("keywords", [])):
                channel: PurchaseChannel = (
                    "subscription"
                    if category["id"] == "suscripciones_y_digital"
                    else "other"
                )
                return (
                    _clean_merchant_display(description_raw),
                    category["id"],
                    subcategory["id"],
                    channel,
                    None,
                )

    # 3. Fallback explícito (sin bolsas de cuadre, visible para revisión manual).
    return (
        _clean_merchant_display(description_raw),
        categories_config.get("defaultCategory", "sin_clasificar"),
        categories_config.get("defaultSubcategory", "por_revisar"),
        "other",
        None,
    )


def classify_transaction_type(
    raw: RawTransaction,
    categories_config: dict[str, Any],
    tx_type_override: TransactionType | None = None,
) -> tuple[TransactionType, bool]:
    """Determina `transaction_type` y si el movimiento debe excluirse del gasto."""
    desc_upper = _normalize_text(raw.description_raw)
    type_rules = categories_config.get("transactionTypeRules", {})

    if raw.account_id == "nafin_inversion":
        if raw.amount_native > 0 and (
            "RETENCION ISR" in desc_upper
            or "RETENCIÓN ISR" in desc_upper
            or "ISR RETENIDO" in desc_upper
        ):
            return "tax_withholding", False
        if raw.amount_native < 0:
            if "INTERESES" in desc_upper:
                return "investment_interest", False
            return "yield", False

    if _matches_any_pattern(desc_upper, type_rules.get("paymentPatterns", [])):
        return "payment", True

    if raw.amount_native > 0 and _matches_any_pattern(
        desc_upper, type_rules.get("investmentPatterns", [])
    ):
        return "investment", True

    if tx_type_override is not None:
        return tx_type_override, tx_type_override in ("payment", "investment")

    if raw.amount_native < 0:
        if _matches_any_pattern(desc_upper, type_rules.get("bonusPatterns", [])):
            return "bonus", False
        if _matches_any_pattern(desc_upper, type_rules.get("refundPatterns", [])):
            return "refund", False
        if raw.account_id == "bbva_debito":
            return "deposit", False
        return "credit", False

    if _matches_any_pattern(desc_upper, type_rules.get("interestPatterns", [])):
        return "interest", False
    if _matches_any_pattern(desc_upper, type_rules.get("feePatterns", [])):
        return "fee", False
    if raw.account_id == "bbva_debito":
        return "withdrawal", False
    return "charge", False


def convert_amounts(
    amount_native: float,
    currency: CurrencyCode,
    reference_fx_rate: float,
    statement_exchg_rate: float | None = None,
    original_currency: CurrencyCode | None = None,
    original_amount: float | None = None,
) -> tuple[float, float, FxInfo]:
    """Convierte montos entre USD y MXN preservando trazabilidad de tipo de cambio.

    - Para Amazon Chase (USD) con cargo original en MXN y `EXCHG RATE`, se preserva
      el monto MXN original cuando está disponible o se calcula con la tasa del estado.
    - En el resto de los casos se aplica el tipo de cambio de referencia (`17.70 MXN/USD`).
    """
    if currency == "USD":
        if (
            original_currency == "MXN"
            and original_amount is not None
            and amount_native != 0
        ):
            implied_rate = abs(original_amount / amount_native)
            effective_rate = statement_exchg_rate or implied_rate
            amount_mxn = (
                -abs(original_amount) if amount_native < 0 else abs(original_amount)
            )
            return (
                amount_mxn,
                amount_native,
                FxInfo(
                    rate_mxn_per_usd=effective_rate,
                    source="statement_exchg_rate",
                    original_currency=original_currency,
                    original_amount=original_amount,
                    statement_exchg_rate=statement_exchg_rate,
                ),
            )

        if statement_exchg_rate is not None and statement_exchg_rate > 0:
            return (
                amount_native * statement_exchg_rate,
                amount_native,
                FxInfo(
                    rate_mxn_per_usd=statement_exchg_rate,
                    source="statement_exchg_rate",
                    original_currency=original_currency,
                    original_amount=original_amount,
                    statement_exchg_rate=statement_exchg_rate,
                ),
            )

        return (
            amount_native * reference_fx_rate,
            amount_native,
            FxInfo(
                rate_mxn_per_usd=reference_fx_rate,
                source="reference_config",
                original_currency=original_currency,
                original_amount=original_amount,
            ),
        )

    # Moneda nativa MXN (ej. Tarjeta Oro BBVA)
    return (
        amount_native,
        amount_native / reference_fx_rate,
        FxInfo(
            rate_mxn_per_usd=reference_fx_rate,
            source="reference_config",
            original_currency=original_currency,
            original_amount=original_amount,
            statement_exchg_rate=statement_exchg_rate,
        ),
    )


def build_msi_info(
    raw: RawTransaction,
    merchant_normalized: str,
) -> MsiPlanInfo | None:
    """Construye metadata de MSI si la transacción corresponde a parcialidades."""
    if raw.msi_total_installments is None or raw.msi_total_installments <= 1:
        return None

    current = raw.msi_current_installment or 1
    total = raw.msi_total_installments
    remaining_installments = max(total - current, 0)

    # Identificador estable del plan MSI para relacionar parcialidades mes a mes
    # sin verse afectado por el número de parcialidad (`03 DE 09` vs `04 DE 09`).
    plan_seed = "|".join(
        [
            raw.account_id,
            _clean_msi_plan_merchant_key(merchant_normalized),
            raw.msi_original_purchase_date or "",
            str(total),
            f"{raw.msi_original_total_amount:.2f}"
            if raw.msi_original_total_amount is not None
            else f"{abs(raw.amount_native):.2f}",
        ]
    )
    plan_id = f"msi_{hashlib.sha256(plan_seed.encode('utf-8')).hexdigest()[:12]}"

    remaining_balance = raw.msi_remaining_balance
    if remaining_balance is not None and remaining_balance <= 0.005:
        # Plan liquidado (última cuota o liquidación anticipada con saldo $0.00).
        remaining_balance = 0.0
        remaining_installments = 0
    elif remaining_balance is None:
        remaining_balance = round(abs(raw.amount_native) * remaining_installments, 2)

    return MsiPlanInfo(
        is_msi=True,
        plan_id=plan_id,
        current_installment=current,
        total_installments=total,
        original_purchase_date=raw.msi_original_purchase_date,
        original_total_amount=raw.msi_original_total_amount,
        remaining_balance=remaining_balance,
        remaining_installments=remaining_installments,
        is_new_purchase_this_month=(current == 1),
    )


def build_transaction_id(raw: RawTransaction) -> str:
    """Genera un ID determinístico para deduplicar transacciones entre cortes."""
    parts = [
        raw.account_id,
        raw.transaction_date,
        _normalize_text(raw.description_raw),
        f"{raw.amount_native:.2f}",
        raw.currency,
        str(raw.msi_current_installment or ""),
        str(raw.msi_total_installments or ""),
        raw.msi_original_purchase_date or "",
        (
            f"{raw.msi_original_total_amount:.2f}"
            if raw.msi_original_total_amount is not None
            else ""
        ),
    ]
    if raw.occurrence_index > 1:
        parts.append(f"occ={raw.occurrence_index}")
    fingerprint = "|".join(parts)
    digest = hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]
    return f"tx_{digest}"


def normalize_transaction(
    raw: RawTransaction,
    categories_config: dict[str, Any],
    reference_fx_rate: float,
) -> NormalizedTransaction:
    """Normaliza una sola transacción cruda al esquema consolidado."""
    calendar_month = derive_calendar_month(raw.transaction_date)
    (
        merchant_normalized,
        category_id,
        subcategory_id,
        channel,
        tx_type_override,
    ) = categorize_transaction(
        raw.description_raw,
        raw.account_id,
        categories_config,
        amount_native=raw.amount_native,
    )
    transaction_type, is_excluded_from_spend = classify_transaction_type(
        raw,
        categories_config,
        tx_type_override=tx_type_override,
    )
    amount_mxn, amount_usd, fx = convert_amounts(
        amount_native=raw.amount_native,
        currency=raw.currency,
        reference_fx_rate=reference_fx_rate,
        statement_exchg_rate=raw.statement_exchg_rate,
        original_currency=raw.original_currency,
        original_amount=raw.original_amount,
    )
    msi = build_msi_info(raw, merchant_normalized)

    return NormalizedTransaction(
        id=build_transaction_id(raw),
        account_id=raw.account_id,
        statement_month=raw.statement_month,
        transaction_date=raw.transaction_date,
        posting_date=raw.posting_date,
        calendar_month=calendar_month,
        description_raw=raw.description_raw.strip(),
        merchant_normalized=merchant_normalized,
        category_id=category_id,
        subcategory_id=subcategory_id,
        channel=channel,
        transaction_type=transaction_type,
        currency=raw.currency,
        amount_native=raw.amount_native,
        amount_mxn=amount_mxn,
        amount_usd=amount_usd,
        fx=fx,
        msi=msi,
        is_excluded_from_spend=is_excluded_from_spend,
        source_file=Path(raw.source_file).name if raw.source_file else None,
        notes=raw.notes,
    )


def reconcile_debit_card_payments(
    transactions: list[NormalizedTransaction],
    max_day_diff: int = 7,
) -> list[NormalizedTransaction]:
    """Concilia pagos a TDC hechos desde débito contra movimientos de tarjetas de crédito.

    Si un pago a tarjeta desde `bbva_debito` (`transaction_type == "payment"`, `amount_native > 0`)
    tiene un movimiento correspondiente en otra tarjeta de crédito por la misma cantidad
    (dentro de `max_day_diff` días), permanece como `payment` excluido de gasto para evitar
    doble conteo. Si NO tiene relación con ningún movimiento de crédito cargado, se reclasifica
    como `interbank_charge` ("Cargo interbancario") y se acumula en el total de cargos.
    """
    credit_candidates: list[tuple[int, NormalizedTransaction, datetime]] = []
    for idx, tx in enumerate(transactions):
        if tx.account_id != "bbva_debito" and tx.amount_native < 0:
            credit_candidates.append(
                (idx, tx, datetime.strptime(tx.transaction_date, "%Y-%m-%d"))
            )

    matched_credit_indices: set[int] = set()
    reconciled: list[NormalizedTransaction] = []

    for tx in transactions:
        if (
            tx.account_id == "bbva_debito"
            and tx.transaction_type == "payment"
            and tx.amount_native > 0
        ):
            deb_dt = datetime.strptime(tx.transaction_date, "%Y-%m-%d")
            deb_amt = round(abs(tx.amount_mxn), 2)

            best_match: tuple[int, int, int] | None = None  # (priority, day_diff, cred_idx)
            for cred_idx, cred_tx, cred_dt in credit_candidates:
                if cred_idx in matched_credit_indices:
                    continue
                day_diff = abs((deb_dt - cred_dt).days)
                if day_diff > max_day_diff:
                    continue
                cred_amt_mxn = round(abs(cred_tx.amount_mxn), 2)
                cred_amt_nat = (
                    round(abs(cred_tx.amount_native), 2)
                    if cred_tx.currency == "MXN"
                    else None
                )
                same_amount = abs(deb_amt - cred_amt_mxn) <= 0.01 or (
                    cred_amt_nat is not None and abs(deb_amt - cred_amt_nat) <= 0.01
                )
                if not same_amount:
                    continue
                priority = 0 if cred_tx.transaction_type == "payment" else 1
                candidate_key = (priority, day_diff, cred_idx)
                if best_match is None or candidate_key < best_match:
                    best_match = candidate_key

            if best_match is not None:
                matched_credit_indices.add(best_match[2])
                reconciled.append(tx)
            else:
                reconciled.append(
                    replace(
                        tx,
                        transaction_type="interbank_charge",
                        is_excluded_from_spend=False,
                        category_id="efectivo_y_transferencias",
                        subcategory_id="cargos_interbancarios",
                    )
                )
        else:
            reconciled.append(tx)

    return reconciled


def deduplicate_transactions(
    transactions: Iterable[NormalizedTransaction],
) -> list[NormalizedTransaction]:
    """Elimina duplicados exactos conservando orden cronológico por fecha real."""
    seen: dict[str, NormalizedTransaction] = {}
    for tx in transactions:
        if tx.id not in seen:
            seen[tx.id] = tx
    return sorted(
        seen.values(),
        key=lambda tx: (tx.transaction_date, tx.account_id, tx.id),
    )


def build_monthly_summaries(
    transactions: Iterable[NormalizedTransaction],
) -> list[dict[str, Any]]:
    """Agrupa métricas por mes calendario real (`YYYY-MM`) sin bolsas de cuadre."""
    by_month: dict[str, list[NormalizedTransaction]] = defaultdict(list)
    for tx in transactions:
        by_month[tx.calendar_month].append(tx)

    summaries: list[dict[str, Any]] = []
    for month in sorted(by_month.keys()):
        month_txs = by_month[month]
        totals = _GrossNetAccumulator()
        by_account: dict[str, _GrossNetAccumulator] = {
            "amazon_chase": _GrossNetAccumulator(),
            "bbva_oro": _GrossNetAccumulator(),
            "bbva_debito": _GrossNetAccumulator(),
            "nafin_inversion": _GrossNetAccumulator(),
        }
        by_category: dict[str, _GrossNetAccumulator] = defaultdict(_GrossNetAccumulator)
        by_subcategory: dict[tuple[str, str], _GrossNetAccumulator] = defaultdict(
            _GrossNetAccumulator
        )

        new_charges_mxn = 0.0
        msi_installments_mxn = 0.0
        new_charges_usd = 0.0
        msi_installments_usd = 0.0

        for tx in month_txs:
            totals.add(tx)
            by_account[tx.account_id].add(tx)
            by_category[tx.category_id].add(tx)
            by_subcategory[(tx.category_id, tx.subcategory_id)].add(tx)

            if not tx.is_excluded_from_spend and tx.amount_native > 0:
                is_carried_msi = bool(
                    tx.msi and tx.msi.is_msi and not tx.msi.is_new_purchase_this_month
                )
                if is_carried_msi:
                    msi_installments_mxn += tx.amount_mxn
                    msi_installments_usd += tx.amount_usd
                else:
                    new_charges_mxn += tx.amount_mxn
                    new_charges_usd += tx.amount_usd

        category_breakdowns: list[dict[str, Any]] = []
        for cat_id in sorted(by_category.keys()):
            sub_items: list[dict[str, Any]] = []
            for (c_id, sub_id), acc in sorted(by_subcategory.items()):
                if c_id != cat_id:
                    continue
                sub_payload = {
                    "categoryId": c_id,
                    "subcategoryId": sub_id,
                    **acc.to_camel_dict(),
                }
                if len(acc.channels) == 1:
                    sub_payload["channel"] = next(iter(acc.channels))
                sub_items.append(sub_payload)

            category_breakdowns.append(
                {
                    "categoryId": cat_id,
                    **by_category[cat_id].to_camel_dict(),
                    "subcategories": sub_items,
                }
            )

        summaries.append(
            {
                "calendarMonth": month,
                "totals": totals.to_camel_dict(),
                "newChargesMxn": round(new_charges_mxn, 2),
                "msiInstallmentsMxn": round(msi_installments_mxn, 2),
                "newChargesUsd": round(new_charges_usd, 2),
                "msiInstallmentsUsd": round(msi_installments_usd, 2),
                "byAccount": {
                    account_id: acc.to_camel_dict()
                    for account_id, acc in by_account.items()
                },
                "byCategory": category_breakdowns,
            }
        )

    return summaries


def build_active_msi_plans(
    transactions: Iterable[NormalizedTransaction],
    reference_fx_rate: float,
) -> list[dict[str, Any]]:
    """Consolida los planes MSI que continúan activos en el último corte de cada cuenta.

    Un plan se considera activo únicamente si:
    - Aparece en el estado de cuenta más reciente (`statement_month`) disponible
      para esa tarjeta (si dejó de aparecer en cortes posteriores, ya fue saldado
      o cancelado).
    - Mantiene parcialidades restantes > 0 y saldo pendiente > 0.
    """
    tx_list = list(transactions)
    latest_statement_by_account: dict[str, str] = {}
    for tx in tx_list:
        prev_stmt = latest_statement_by_account.get(tx.account_id)
        if prev_stmt is None or tx.statement_month > prev_stmt:
            latest_statement_by_account[tx.account_id] = tx.statement_month

    latest_by_plan: dict[str, NormalizedTransaction] = {}
    for tx in tx_list:
        if not tx.msi or not tx.msi.is_msi or not tx.msi.plan_id:
            continue
        existing = latest_by_plan.get(tx.msi.plan_id)
        if existing is None or (
            tx.statement_month,
            tx.calendar_month,
            tx.msi.current_installment or 0,
        ) > (
            existing.statement_month,
            existing.calendar_month,
            existing.msi.current_installment or 0 if existing.msi else 0,
        ):
            latest_by_plan[tx.msi.plan_id] = tx

    active_plans: list[dict[str, Any]] = []
    for plan_id, tx in sorted(latest_by_plan.items()):
        assert tx.msi is not None
        latest_account_stmt = latest_statement_by_account.get(tx.account_id)
        if latest_account_stmt and tx.statement_month < latest_account_stmt:
            continue
        remaining_installments = tx.msi.remaining_installments or 0
        remaining_native = tx.msi.remaining_balance or 0.0
        if remaining_installments <= 0 or remaining_native <= 0.005:
            continue
        remaining_mxn = (
            remaining_native * reference_fx_rate
            if tx.currency == "USD"
            else remaining_native
        )
        remaining_usd = (
            remaining_native
            if tx.currency == "USD"
            else remaining_native / reference_fx_rate
        )
        plan_payload: dict[str, Any] = {
            "planId": plan_id,
            "accountId": tx.account_id,
            "merchantNormalized": tx.merchant_normalized,
            "categoryId": tx.category_id,
            "subcategoryId": tx.subcategory_id,
            "currency": tx.currency,
            "monthlyInstallmentAmount": round(abs(tx.amount_native), 2),
            "currentInstallment": tx.msi.current_installment or 1,
            "totalInstallments": tx.msi.total_installments or 1,
            "remainingInstallments": remaining_installments,
            "remainingBalanceNative": round(remaining_native, 2),
            "remainingBalanceMxn": round(remaining_mxn, 2),
            "remainingBalanceUsd": round(remaining_usd, 2),
            "lastSeenMonth": tx.calendar_month,
        }
        if tx.msi.original_purchase_date is not None:
            plan_payload["originalPurchaseDate"] = tx.msi.original_purchase_date
        if tx.msi.original_total_amount is not None:
            plan_payload["originalTotalAmount"] = round(
                tx.msi.original_total_amount, 2
            )
        active_plans.append(plan_payload)

    active_plans.sort(
        key=lambda plan: (
            plan.get("originalPurchaseDate") or "9999-99-99",
            -float(plan.get("remainingBalanceMxn", 0.0)),
            plan.get("merchantNormalized", ""),
        )
    )
    return active_plans


def deduplicate_investment_summaries(
    summaries: Iterable[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Deduplica resúmenes mensuales de inversión por `(accountId, calendarMonth)`."""
    by_key: dict[tuple[str, str], dict[str, Any]] = {}
    for item in summaries:
        key = (str(item.get("accountId", "nafin_inversion")), str(item.get("calendarMonth", "")))
        if key[1]:
            by_key[key] = item
    return sorted(by_key.values(), key=lambda s: (s["calendarMonth"], s["accountId"]))


def consolidate_dataset(
    raw_transactions: Iterable[RawTransaction],
    categories_path: Path = DEFAULT_CATEGORIES_PATH,
    fx_config_path: Path | None = DEFAULT_FX_CONFIG_PATH,
    base_currency: CurrencyCode = "MXN",
    investment_summaries: Iterable[dict[str, Any]] = (),
) -> dict[str, Any]:
    """Ejecuta el pipeline completo y devuelve el payload `ConsolidatedFinanceDataset`."""
    categories_config = load_categories_config(categories_path)
    reference_fx_rate = load_reference_fx_rate(fx_config_path)

    normalized = [
        normalize_transaction(raw, categories_config, reference_fx_rate)
        for raw in raw_transactions
    ]
    deduped = reconcile_debit_card_payments(deduplicate_transactions(normalized))
    deduped_investments = deduplicate_investment_summaries(investment_summaries)

    payload: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "referenceFxRateMxnPerUsd": round(reference_fx_rate, 4),
        "baseCurrency": base_currency,
        "accounts": categories_config.get("accounts", {}),
        "transactions": [tx.to_camel_dict() for tx in deduped],
        "monthlySummaries": build_monthly_summaries(deduped),
        "activeMsiPlans": build_active_msi_plans(deduped, reference_fx_rate),
    }
    if deduped_investments:
        payload["investmentSummaries"] = deduped_investments
    return payload


def load_raw_transactions_from_json(paths: Iterable[Path]) -> list[RawTransaction]:
    """Carga listas de transacciones crudas desde uno o más archivos JSON intermedios."""
    records: list[RawTransaction] = []
    for path in paths:
        with path.open("r", encoding="utf-8") as fh:
            payload = json.load(fh)
        items = payload if isinstance(payload, list) else payload.get("transactions", [])
        records.extend(RawTransaction.from_dict(item) for item in items)
    return records


def load_investment_summaries_from_json(paths: Iterable[Path]) -> list[dict[str, Any]]:
    """Carga resúmenes mensuales de inversión presentes en archivos JSON intermedios."""
    summaries: list[dict[str, Any]] = []
    for path in paths:
        with path.open("r", encoding="utf-8") as fh:
            payload = json.load(fh)
        if isinstance(payload, dict):
            items = payload.get("investment_summaries") or payload.get("investmentSummaries") or []
            if isinstance(items, list):
                summaries.extend(items)
    return summaries


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Normaliza y consolida transacciones crudas de Chase y BBVA."
    )
    parser.add_argument(
        "--input",
        type=Path,
        nargs="+",
        required=True,
        help="Uno o más archivos JSON con transacciones crudas (salida de parse_chase/parse_bbva).",
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Ruta de salida para el JSON consolidado (ej. data_local/processed/consolidado.json).",
    )
    parser.add_argument(
        "--categories",
        type=Path,
        default=DEFAULT_CATEGORIES_PATH,
        help="Ruta a config/categories.json.",
    )
    parser.add_argument(
        "--fx-config",
        type=Path,
        default=DEFAULT_FX_CONFIG_PATH,
        help="Ruta opcional a config/fx_config.json.",
    )
    parser.add_argument(
        "--base-currency",
        choices=("MXN", "USD"),
        default="MXN",
        help="Moneda base sugerida para visualización.",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    raw_transactions = load_raw_transactions_from_json(args.input)
    investment_summaries = load_investment_summaries_from_json(args.input)
    dataset = consolidate_dataset(
        raw_transactions=raw_transactions,
        categories_path=args.categories,
        fx_config_path=args.fx_config,
        base_currency=args.base_currency,
        investment_summaries=investment_summaries,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8") as fh:
        json.dump(dataset, fh, ensure_ascii=False, indent=2)
    print(
        f"Consolidado generado en {args.output} "
        f"({len(dataset['transactions'])} transacciones, "
        f"{len(dataset['monthlySummaries'])} meses)."
    )


if __name__ == "__main__":
    main()
