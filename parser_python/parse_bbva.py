"""Parser de estados de cuenta PDF para Tarjeta Oro BBVA México (MXN).

Extrae movimientos regulares y parcialidades de Meses Sin Intereses (MSI) desde
estados de cuenta de BBVA (`XXXXXX2608`) y emite objetos `RawTransaction`
compatibles con `parser_python/normalize.py`.

Características clave:
- Soporta extracción desde PDF mediante `pdfplumber`, `pypdf`/`PyPDF2`, `fitz`
  (PyMuPDF) o `pdftotext -layout`, así como lectura directa de `.txt` para
  depuración y pruebas unitarias.
- Respeta el mes calendario real (`YYYY-MM`) usando la **fecha de la operación**
  (`transaction_date`) y conservando la fecha de cargo como `posting_date`.
- Parsea la tabla de **Compras y cargos diferidos a Meses Sin Intereses (MSI)**
  extrayendo fecha original de compra, monto original, saldo pendiente, pago
  requerido del mes y número de parcialidad (`N de M` o `N/M`), distinguiendo
  compras nuevas del mes de parcialidades arrastradas.
- Preserva reembolsos, devoluciones, bonificaciones (ej. Hot Sale BBVA) y pagos
  con signo negativo (`< 0`) sin crear bolsas de cuadre.
"""

from __future__ import annotations

import argparse
import calendar
from dataclasses import asdict, dataclass, field
from datetime import date, timedelta
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
from typing import Any

_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from normalize import CurrencyCode, RawTransaction  # noqa: E402

ACCOUNT_ID = "bbva_oro"
NATIVE_CURRENCY: CurrencyCode = "MXN"

_SPANISH_MONTHS: dict[str, int] = {
    "ene": 1,
    "enero": 1,
    "feb": 2,
    "febrero": 2,
    "mar": 3,
    "marzo": 3,
    "abr": 4,
    "abril": 4,
    "may": 5,
    "mayo": 5,
    "jun": 6,
    "junio": 6,
    "jul": 7,
    "julio": 7,
    "ago": 8,
    "agosto": 8,
    "sep": 9,
    "sept": 9,
    "septiembre": 9,
    "oct": 10,
    "octubre": 10,
    "nov": 11,
    "noviembre": 11,
    "dic": 12,
    "diciembre": 12,
}

_MONTH_PATTERN = (
    r"(?:ene(?:ro)?|feb(?:rero)?|mar(?:zo)?|abr(?:il)?|may(?:o)?|jun(?:io)?|"
    r"jul(?:io)?|ago(?:sto)?|sept?(?:iembre)?|oct(?:ubre)?|nov(?:iembre)?|dic(?:iembre)?)\.?"
)
# Soporta: 15-nov-2026, 15/nov/2026, 15 nov 2026, 15/11/2026, 15-11-26, 15-nov, 15/11
_DATE_TOKEN = (
    rf"(?:\d{{1,2}}[-/\s]{_MONTH_PATTERN}(?:[-/\s]\d{{2,4}})?|"
    rf"\d{{1,2}}[-/]\d{{1,2}}(?:[-/]\d{{2,4}})?)"
)
_FULL_DATE_TOKEN = (
    rf"(?:\d{{1,2}}[-/\s]{_MONTH_PATTERN}[-/\s]\d{{2,4}}|"
    rf"\d{{1,2}}\s+de\s+{_MONTH_PATTERN}\s+de\s+\d{{4}}|"
    rf"\d{{1,2}}[-/]\d{{1,2}}[-/]\d{{2,4}})"
)

# Encabezados del estado de cuenta BBVA
_PERIOD_RE = re.compile(
    rf"Per[ií]odo\s*:?\s*(?:del\s+)?({_FULL_DATE_TOKEN})\s*(?:al|a|-|–|—)\s*({_FULL_DATE_TOKEN})",
    re.IGNORECASE,
)
_CLOSING_DATE_RE = re.compile(
    rf"Fecha\s+de\s+corte\s*:?\s*({_FULL_DATE_TOKEN})",
    re.IGNORECASE,
)
_CARD_LAST4_RE = re.compile(
    r"(?:Tarjeta|Cuenta|N[uú]mero\s+de\s+tarjeta)\s*:?\s*[X*\d\s-]*?(\d{4})\b",
    re.IGNORECASE,
)
_FILENAME_YM_RE = re.compile(r"(20\d{2})[-_]?(\d{2})")

# Detección de secciones en PDFs de BBVA México
_SECTION_MSI_RE = re.compile(
    r"^\s*(?:COMPRAS\s+Y\s+CARGOS\s+DIFERIDOS\s+A\s+MESES\s+SIN\s+INTERESES|"
    r"CARGOS\s+DIFERIDOS\s+A\s+MESES\s+SIN\s+INTERESES|"
    r"PROMOCIONES\s+(?:CON|A)\s+MESES\s+SIN\s+INTERESES|"
    r"MESES\s+SIN\s+INTERESES)\b",
    re.IGNORECASE,
)
_SECTION_REGULAR_RE = re.compile(
    r"^\s*(?:CARGOS,\s*COMPRAS\s+Y\s+ABONOS\s+REGULARES|"
    r"MOVIMIENTOS\s+EFECTUADOS|"
    r"DETALLE\s+DE\s+MOVIMIENTOS|"
    r"COMPRAS\s+Y\s+CARGOS\s+REGULARES)\b",
    re.IGNORECASE,
)
_SECTION_PAYMENTS_RE = re.compile(
    r"^\s*(?:PAGOS\s+Y\s+ABONOS|ABONOS\s+Y\s+BONIFICACIONES)\b",
    re.IGNORECASE,
)
_SECTION_IGNORE_RE = re.compile(
    r"^\s*(?:RESUMEN\s+DE\s+CARGOS\s+Y\s+ABONOS|"
    r"MENSAJES\s+IMPORTANTES|"
    r"INFORMACI[OÓ]N\s+DE\s+INTER[EÉ]S|"
    r"GLOSARIO\s+DE\s+ABREVIATURAS|"
    r"ESTADO\s+DE\s+CUENTA\s+DE\s+PUNTOS|"
    r"PUNTOS\s+BBVA|"
    r"BENEFICIOS\s+DE\s+TU\s+TARJETA)\b",
    re.IGNORECASE,
)
_CARD_SUBHEADER_RE = re.compile(
    r"^\s*(?:TARJETA\s+(?:TITULAR|ADICIONAL|DIGITAL)\s*[:#-]?\s*[X*\d\s-]+)\s*$",
    re.IGNORECASE,
)

# Líneas de totales, encabezados de tabla y pies de página a omitir
_SKIP_LINE_RE = re.compile(
    r"^\s*(?:"
    r"Fecha\s+de\s+la\s+operaci[oó]n\b|"
    r"Fecha\s+de\s+operaci[oó]n\b|"
    r"Descripci[oó]n\s+del\s+movimiento\b|"
    r"TOTAL\s+(?:CARGOS|ABONOS|MOVIMIENTOS|PAGO\s+REQUERIDO|SALDO\s+PENDIENTE|DE\s+COMPRAS)\b|"
    r"SALDO\s+(?:ANTERIOR|AL\s+CORTE|FINAL|INSOLUTO|PENDIENTE\s+TOTAL)\b|"
    r"PAGO\s+(?:PARA\s+NO\s+GENERAR\s+INTERESES|M[IÍ]NIMO)\b|"
    r"P[aá]gina\s+\d+\s+de\s+\d+\b|"
    r"BBVA\s+M[eé]xico,\s+S\.A\."
    r")",
    re.IGNORECASE,
)

_AMOUNT_TOKEN = (
    r"(?:[+-]\s*\$?\s*[\d,]+\.\d{2}|"
    r"\$\s*[+-]?\s*[\d,]+\.\d{2}|"
    r"[\d,]+\.\d{2}\s*(?:-|CR)?|"
    r"\(\$?\s*[\d,]+\.\d{2}\))"
)

# Movimiento regular: FechaOp [FechaCargo] Descripción Monto
_REGULAR_TX_RE = re.compile(
    rf"^\s*({_DATE_TOKEN})"
    rf"(?:\s+({_DATE_TOKEN}))?"
    rf"\s+(.+?)\s+({_AMOUNT_TOKEN})\s*$",
    re.IGNORECASE,
)

# Fila de tabla MSI:
# FechaCompra  Descripción  $Original  [$SaldoPend]  $PagoMes  N de M  [0.00%]
_MSI_INSTALLMENT_RE = re.compile(
    r"\b(?:PARC\.?\s*)?(\d{1,2})\s*(?:de|/)\s*(\d{1,2})(?:\s*MSI)?\b",
    re.IGNORECASE,
)
_MSI_ROW_RE = re.compile(
    rf"^\s*({_DATE_TOKEN})\s+(.+?)\s+"
    rf"((?:{_AMOUNT_TOKEN}\s+){{1,3}})"
    rf"(\d{{1,2}}\s*(?:de|/)\s*\d{{1,2}})"
    rf"(?:\s+[\d.,]+%?)?\s*$",
    re.IGNORECASE,
)
_SINGLE_AMOUNT_FIND_RE = re.compile(_AMOUNT_TOKEN, re.IGNORECASE)

# Línea de continuación de moneda extranjera en BBVA (ej. compras en USD)
_BBVA_FX_LINE_RE = re.compile(
    r"(?:MONTO\s+ORIGINAL\s*:?\s*)?"
    r"(?:(USD|MXN)\s*\$?\s*([\d,]+\.\d{2})|\$?\s*([\d,]+\.\d{2})\s*(USD|MXN))"
    r"(?:.*?(?:TIPO\s+DE\s+CAMBIO|T\.?\s*C\.?)\s*:?\s*\$?\s*([\d.]+))?",
    re.IGNORECASE,
)


@dataclass
class BbvaParseResult:
    """Resultado estructurado del parseo de un estado de cuenta de Tarjeta Oro BBVA."""

    source_file: str | None
    statement_month: str
    opening_date: str | None = None
    closing_date: str | None = None
    account_last4: str | None = None
    regular_count: int = 0
    msi_count: int = 0
    transactions: list[RawTransaction] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "account_id": ACCOUNT_ID,
            "statement_month": self.statement_month,
            "source_file": self.source_file,
            "metadata": {
                "opening_date": self.opening_date,
                "closing_date": self.closing_date,
                "account_last4": self.account_last4,
                "regular_count": self.regular_count,
                "msi_count": self.msi_count,
                "transaction_count": len(self.transactions),
                "warnings": self.warnings,
            },
            "transactions": [asdict(tx) for tx in self.transactions],
        }


def extract_text_from_pdf(pdf_path: Path) -> str:
    """Extrae texto de un PDF usando el primer backend disponible en el entorno."""
    if not pdf_path.exists():
        raise FileNotFoundError(f"No existe el archivo PDF: {pdf_path}")

    try:
        import pdfplumber  # type: ignore

        pages_text: list[str] = []
        with pdfplumber.open(str(pdf_path)) as pdf:
            for page in pdf.pages:
                text = page.extract_text(layout=True) or page.extract_text() or ""
                pages_text.append(text)
        return "\n".join(pages_text)
    except ImportError:
        pass

    for module_name in ("pypdf", "PyPDF2"):
        try:
            mod = __import__(module_name)
            reader = mod.PdfReader(str(pdf_path))
            pages_text = []
            for page in reader.pages:
                try:
                    text = page.extract_text(extraction_mode="layout") or ""
                except TypeError:
                    text = page.extract_text() or ""
                pages_text.append(text)
            return "\n".join(pages_text)
        except ImportError:
            continue

    try:
        import fitz  # type: ignore

        with fitz.open(str(pdf_path)) as doc:
            return "\n".join(page.get_text("text") for page in doc)
    except ImportError:
        pass

    pdftotext_bin = shutil.which("pdftotext")
    if pdftotext_bin:
        proc = subprocess.run(
            [pdftotext_bin, "-layout", str(pdf_path), "-"],
            check=True,
            capture_output=True,
            text=True,
        )
        return proc.stdout

    raise RuntimeError(
        "No se encontró un extractor de PDF disponible. Instala `pdfplumber` "
        "(`pip install pdfplumber`) o `pypdf` (`pip install pypdf`), o bien "
        "`poppler-utils` (`pdftotext`)."
    )


def _add_months(base_date: date, months: int) -> date:
    """Suma `months` meses calendario manteniendo el día (acotado al fin de mes)."""
    total_months = (base_date.year * 12 + (base_date.month - 1)) + months
    year = total_months // 12
    month = (total_months % 12) + 1
    last_day = calendar.monthrange(year, month)[1]
    return date(year, month, min(base_date.day, last_day))


def _parse_bbva_date(
    token: str,
    opening_date: date | None = None,
    closing_date: date | None = None,
) -> date:
    """Parsea fechas BBVA (`15-nov-2026`, `15/nov/2026`, `15/11/2026`, `15-nov`)."""
    cleaned = re.sub(r"\s+", " ", token.strip().lower()).replace(".", "")
    cleaned = re.sub(r"\s+de\s+", " ", cleaned)
    parts = [p for p in re.split(r"[-/\s]+", cleaned) if p]
    if len(parts) not in (2, 3):
        raise ValueError(f"Formato de fecha BBVA no reconocido: {token!r}")

    day = int(parts[0])
    month_token = parts[1]
    if month_token.isdigit():
        month = int(month_token)
    elif month_token in _SPANISH_MONTHS:
        month = _SPANISH_MONTHS[month_token]
    else:
        raise ValueError(f"Mes no reconocido en fecha BBVA: {token!r}")

    if len(parts) == 3:
        year = int(parts[2])
        if year < 100:
            year += 2000
        return date(year, month, day)

    # Fecha sin año (ej. `15-nov`): resolver contra el periodo del estado de cuenta.
    if closing_date is None:
        raise ValueError(
            f"Fecha sin año ({token!r}) sin fecha de corte de referencia."
        )

    candidates: list[date] = []
    for candidate_year in (closing_date.year - 1, closing_date.year, closing_date.year + 1):
        try:
            candidates.append(date(candidate_year, month, day))
        except ValueError:
            continue

    upper_bound = closing_date + timedelta(days=3)
    if opening_date is not None:
        in_window = [
            d for d in candidates if (opening_date - timedelta(days=45)) <= d <= upper_bound
        ]
        if in_window:
            return min(in_window, key=lambda d: abs((closing_date - d).days))

    not_future = [d for d in candidates if d <= upper_bound]
    if not_future:
        return max(not_future)
    return min(candidates, key=lambda d: abs((closing_date - d).days))


def _parse_amount_with_sign_flag(token: str) -> tuple[float, bool]:
    """Parsea un monto MXN y devuelve `(valor_con_signo, tiene_signo_explicito)`."""
    raw = token.strip().upper()
    has_explicit_sign = False
    negative = False

    if raw.startswith("(") and raw.endswith(")"):
        negative = True
        has_explicit_sign = True
        raw = raw[1:-1]
    if raw.endswith("CR"):
        negative = True
        has_explicit_sign = True
        raw = raw[:-2].strip()
    if raw.endswith("-"):
        negative = True
        has_explicit_sign = True
        raw = raw[:-1].strip()

    cleaned = raw.replace("$", "").replace(",", "").replace(" ", "")
    if cleaned.startswith("-"):
        negative = True
        has_explicit_sign = True
        cleaned = cleaned[1:]
    elif cleaned.startswith("+"):
        has_explicit_sign = True
        cleaned = cleaned[1:]

    value = float(cleaned)
    return (-abs(value) if negative else abs(value)), has_explicit_sign


def _extract_period_metadata(
    text: str,
    source_file: str | None = None,
    statement_month_override: str | None = None,
) -> tuple[date | None, date | None, str, str | None]:
    """Obtiene `(opening_date, closing_date, statement_month, account_last4)`."""
    opening_date: date | None = None
    closing_date: date | None = None

    m_period = _PERIOD_RE.search(text)
    if m_period:
        opening_date = _parse_bbva_date(m_period.group(1))
        closing_date = _parse_bbva_date(m_period.group(2))

    m_closing = _CLOSING_DATE_RE.search(text)
    if m_closing:
        closing_date = _parse_bbva_date(m_closing.group(1))

    if closing_date is None and source_file:
        m_file = _FILENAME_YM_RE.search(Path(source_file).name)
        if m_file:
            year, month = int(m_file.group(1)), int(m_file.group(2))
            if 1 <= month <= 12:
                closing_date = date(year, month, calendar.monthrange(year, month)[1])

    if statement_month_override:
        statement_month = statement_month_override
        if closing_date is None:
            year_s, month_s = statement_month_override.split("-")
            year, month = int(year_s), int(month_s)
            closing_date = date(year, month, calendar.monthrange(year, month)[1])
    elif closing_date is not None:
        statement_month = closing_date.strftime("%Y-%m")
    else:
        raise ValueError(
            "No se pudo determinar la fecha de corte (`Periodo` / `Fecha de corte`) del "
            "estado de cuenta BBVA. Pasa `--statement-month YYYY-MM` manualmente."
        )

    m_last4 = _CARD_LAST4_RE.search(text)
    account_last4 = m_last4.group(1) if m_last4 else None
    return opening_date, closing_date, statement_month, account_last4


_MSI_DEFERRAL_INFO_RE = re.compile(
    r"\bA\s+(\d{1,2})\s+(?:MSI|MESES\s*S/I|MESES\s+SIN\s+INTERESES)\b",
    re.IGNORECASE,
)
_CARD_SUFFIX_RE = re.compile(r";\s*Tarjeta\s+.*$", re.IGNORECASE)


def _strip_msi_and_card_noise(description: str) -> str:
    """Normaliza la descripción de un comercio MSI para empatar tabla MSI y movimientos."""
    cleaned = _CARD_SUFFIX_RE.sub("", description)
    cleaned = _MSI_INSTALLMENT_RE.sub(" ", cleaned)
    cleaned = _MSI_DEFERRAL_INFO_RE.sub(" ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip().upper()
    return cleaned


def _is_admin_fee_desc(description: str) -> bool:
    upper = description.upper()
    return ("ADM" in upper and "TAR" in upper) or "ANUALIDAD" in upper


def _resolve_msi_installment_date(
    original_purchase_date: date,
    current_installment: int,
    closing_date: date,
) -> date:
    """Asigna una fecha real existente en el PDF (nunca sintetiza días intermedios).

    - Parcialidad 1 de compras del periodo: fecha de compra original (si cae cerca del corte).
    - Parcialidades arrastradas (> 1): fecha de corte del estado de cuenta (que es
      la fecha real con la que BBVA registra el cobro mensual de parcialidades).
    """
    if current_installment <= 1 and (closing_date - original_purchase_date).days <= 45:
        return original_purchase_date
    return closing_date


def _parse_msi_row(
    line: str,
    statement_month: str,
    opening_date: date | None,
    closing_date: date,
    source_name: str | None,
    card_note: str | None,
) -> RawTransaction | None:
    """Parsea una fila de la tabla de Meses Sin Intereses de BBVA."""
    m = _MSI_ROW_RE.match(line)
    if not m:
        return None

    date_token, desc_raw, amounts_blob, installment_token = m.groups()
    try:
        original_purchase_date = _parse_bbva_date(
            date_token, opening_date=opening_date, closing_date=closing_date
        )
    except ValueError:
        return None

    m_inst = _MSI_INSTALLMENT_RE.search(installment_token)
    if not m_inst:
        return None
    current_inst = int(m_inst.group(1))
    total_inst = int(m_inst.group(2))
    if total_inst <= 1 or current_inst < 1 or current_inst > total_inst:
        return None

    raw_amounts = [
        abs(_parse_amount_with_sign_flag(tok)[0])
        for tok in _SINGLE_AMOUNT_FIND_RE.findall(amounts_blob)
    ]
    if not raw_amounts:
        return None

    original_total: float | None = None
    remaining_balance: float | None = None
    monthly_payment: float

    if len(raw_amounts) >= 3:
        # Orden estándar BBVA: Monto original | Saldo pendiente | Pago requerido
        original_total = raw_amounts[0]
        remaining_balance = raw_amounts[1]
        monthly_payment = raw_amounts[2]
    elif len(raw_amounts) == 2:
        original_total = raw_amounts[0]
        monthly_payment = raw_amounts[1]
    else:
        monthly_payment = raw_amounts[0]

    tx_date = _resolve_msi_installment_date(
        original_purchase_date=original_purchase_date,
        current_installment=current_inst,
        closing_date=closing_date,
    )

    desc_clean = re.sub(r"\s+", " ", desc_raw).strip()

    return RawTransaction(
        account_id=ACCOUNT_ID,
        statement_month=statement_month,
        transaction_date=tx_date.isoformat(),
        posting_date=closing_date.isoformat(),
        description_raw=desc_clean,
        amount_native=round(monthly_payment, 2),
        currency=NATIVE_CURRENCY,
        msi_current_installment=current_inst,
        msi_total_installments=total_inst,
        msi_original_purchase_date=original_purchase_date.isoformat(),
        msi_original_total_amount=round(original_total, 2) if original_total is not None else None,
        msi_remaining_balance=(
            round(remaining_balance, 2) if remaining_balance is not None else None
        ),
        source_file=source_name,
        notes=card_note,
    )


def _merge_regular_and_msi(
    regular_txs: list[dict[str, Any]],
    msi_table_txs: list[RawTransaction],
) -> tuple[list[RawTransaction], int, int]:
    """Fusiona movimientos regulares con la tabla MSI sin duplicar ni inventar fechas.

    En estados de cuenta recientes de BBVA México:
    1. Cada parcialidad cobrada en el corte aparece en `CARGOS, COMPRAS Y ABONOS
       REGULARES` con su fecha real de corte (ej. `07-nov-2026`, `06 DE 15 ...`),
       mientras que la tabla `COMPRAS Y CARGOS DIFERIDOS A MESES SIN INTERESES`
       aporta los metadatos del plan (fecha original, monto original, saldo pendiente).
    2. Cuando una compra nueva se difiere a MSI, aparece una línea informativa
       `... A 06 MSI` por el total original además de la parcialidad `01 DE 06`;
       BBVA excluye ese total de `Cargos regulares` y solo cobra la parcialidad 1.
    """
    available_msi: list[RawTransaction | None] = list(msi_table_txs)
    # Pool 1-a-1 de planes 1/N para descartar líneas informativas de diferimiento sin perder compras gemelas.
    available_deferrals: list[RawTransaction | None] = [
        plan for plan in msi_table_txs if plan.msi_current_installment == 1
    ]

    def _matches_deferral_info(rec: dict[str, Any]) -> bool:
        if rec["amount_native"] <= 0 or rec["msi_total_installments"] is not None:
            return False

        m_def = _MSI_DEFERRAL_INFO_RE.search(rec["description_raw"])
        reg_core = _strip_msi_and_card_noise(rec["description_raw"])

        if m_def:
            total_msi = int(m_def.group(1))
            for idx, plan in enumerate(available_deferrals):
                if plan is None:
                    continue
                if (
                    plan.msi_total_installments == total_msi
                    and plan.msi_original_total_amount is not None
                    and abs(plan.msi_original_total_amount - rec["amount_native"]) <= 0.05
                    and _strip_msi_and_card_noise(plan.description_raw) == reg_core
                ):
                    available_deferrals[idx] = None
                    return True
            return False

        # Caso especial BBVA: anualidad diferida automáticamente (`ADMINISTRACION TARJ. TITULAR` + `ADM.TAR.TIT. 1 DE 03`).
        if _is_admin_fee_desc(rec["description_raw"]):
            for idx, plan in enumerate(available_deferrals):
                if plan is None:
                    continue
                if (
                    _is_admin_fee_desc(plan.description_raw)
                    and plan.msi_original_total_amount is not None
                    and abs(plan.msi_original_total_amount - rec["amount_native"]) <= 0.05
                ):
                    available_deferrals[idx] = None
                    return True
        return False

    def _consume_matching_msi_plan(rec: dict[str, Any]) -> RawTransaction | None:
        reg_core = _strip_msi_and_card_noise(rec["description_raw"])
        reg_amt = round(abs(rec["amount_native"]), 2)
        reg_cur = rec["msi_current_installment"]
        reg_tot = rec["msi_total_installments"]

        # 1. Coincidencia exacta por comercio normalizado + monto + parcialidad
        for idx, plan in enumerate(available_msi):
            if plan is None:
                continue
            if (
                plan.msi_current_installment == reg_cur
                and plan.msi_total_installments == reg_tot
                and abs(round(abs(plan.amount_native), 2) - reg_amt) <= 0.05
                and _strip_msi_and_card_noise(plan.description_raw) == reg_core
            ):
                available_msi[idx] = None
                return plan

        # 2. Respaldo para anualidad/administración abreviada (ADM.TAR.TIT. <-> ADMINISTRACION TARJ. TITULAR)
        if _is_admin_fee_desc(rec["description_raw"]):
            for idx, plan in enumerate(available_msi):
                if plan is None:
                    continue
                if (
                    plan.msi_current_installment == reg_cur
                    and plan.msi_total_installments == reg_tot
                    and abs(round(abs(plan.amount_native), 2) - reg_amt) <= 0.05
                    and _is_admin_fee_desc(plan.description_raw)
                ):
                    available_msi[idx] = None
                    return plan
        return None

    combined: list[RawTransaction] = []
    regular_count = 0
    msi_count = 0

    for rec in regular_txs:
        if _matches_deferral_info(rec):
            continue

        notes_list = rec.pop("notes")
        rec["notes"] = "; ".join(notes_list) if notes_list else None

        if rec["msi_total_installments"] and rec["msi_total_installments"] > 1:
            matched_plan = _consume_matching_msi_plan(rec)
            if matched_plan is not None:
                rec["msi_original_purchase_date"] = matched_plan.msi_original_purchase_date
                rec["msi_original_total_amount"] = matched_plan.msi_original_total_amount
                rec["msi_remaining_balance"] = matched_plan.msi_remaining_balance
            elif msi_table_txs:
                # Si el PDF incluye tabla de MSI activos y esta parcialidad NO aparece ahí
                # (ej. última cuota `06 DE 06` o liquidación anticipada `12 DE 15`), su saldo
                # pendiente al corte es $0.00.
                rec["msi_remaining_balance"] = 0.0
            msi_count += 1
        else:
            regular_count += 1

        combined.append(RawTransaction(**rec))

    # Si alguna parcialidad solo vino en la tabla MSI (formatos BBVA sin desglose en regulares),
    # se agrega sin duplicar las que ya se enriquecieron.
    for remaining_plan in available_msi:
        if remaining_plan is not None:
            combined.append(remaining_plan)
            msi_count += 1

    # Asigna índice de ocurrencia dentro del mismo corte para preservar cargos idénticos del mismo día.
    seen_occurrences: dict[tuple[str, str, str, int | None, int | None, str | None, float | None], int] = {}
    indexed: list[RawTransaction] = []
    for tx in combined:
        occ_key = (
            tx.transaction_date,
            re.sub(r"\s+", " ", tx.description_raw).strip().upper(),
            f"{tx.amount_native:.2f}",
            tx.msi_current_installment,
            tx.msi_total_installments,
            tx.msi_original_purchase_date,
            tx.msi_original_total_amount,
        )
        occ = seen_occurrences.get(occ_key, 0) + 1
        seen_occurrences[occ_key] = occ
        if occ > 1:
            data = asdict(tx)
            data["occurrence_index"] = occ
            indexed.append(RawTransaction(**data))
        else:
            indexed.append(tx)

    return indexed, regular_count, msi_count


def parse_bbva_text(
    text: str,
    source_file: str | None = None,
    statement_month_override: str | None = None,
) -> BbvaParseResult:
    """Parsea el texto completo extraído de un estado de cuenta PDF de Tarjeta Oro BBVA."""
    opening_date, closing_date, statement_month, account_last4 = _extract_period_metadata(
        text,
        source_file=source_file,
        statement_month_override=statement_month_override,
    )
    assert closing_date is not None

    lines = text.splitlines()
    has_known_sections = any(
        _SECTION_MSI_RE.match(line)
        or _SECTION_REGULAR_RE.match(line)
        or _SECTION_PAYMENTS_RE.match(line)
        for line in lines
    )
    current_section: str = "unknown" if has_known_sections else "regular"

    regular_records: list[dict[str, Any]] = []
    msi_transactions: list[RawTransaction] = []
    current_card_note: str | None = None
    warnings: list[str] = []
    source_name = Path(source_file).name if source_file else None

    for raw_line in lines:
        line = raw_line.rstrip()
        stripped = line.strip()
        if not stripped:
            continue

        # Detección de cambio de sección
        if _SECTION_MSI_RE.match(line):
            current_section = "msi"
            continue
        if _SECTION_REGULAR_RE.match(line):
            current_section = "regular"
            continue
        if _SECTION_PAYMENTS_RE.match(line):
            current_section = "payments"
            continue
        if _SECTION_IGNORE_RE.match(line):
            current_section = "ignore"
            continue

        if current_section in ("unknown", "ignore"):
            continue

        if _CARD_SUBHEADER_RE.match(line):
            label = re.sub(r"\s+", " ", stripped)
            current_card_note = label if "TITULAR" not in label.upper() else None
            continue

        if _SKIP_LINE_RE.match(line):
            continue

        # 1. Sección MSI
        if current_section == "msi":
            msi_tx = _parse_msi_row(
                line=line,
                statement_month=statement_month,
                opening_date=opening_date,
                closing_date=closing_date,
                source_name=source_name,
                card_note=current_card_note,
            )
            if msi_tx is not None:
                msi_transactions.append(msi_tx)
            continue

        # 2. Secciones de movimientos regulares y abonos/pagos
        m_tx = _REGULAR_TX_RE.match(line)
        if m_tx:
            op_date_tok, post_date_tok, desc_raw, amount_tok = m_tx.groups()
            try:
                tx_date = _parse_bbva_date(
                    op_date_tok, opening_date=opening_date, closing_date=closing_date
                )
                post_date = (
                    _parse_bbva_date(
                        post_date_tok, opening_date=opening_date, closing_date=closing_date
                    ).isoformat()
                    if post_date_tok
                    else None
                )
            except ValueError:
                continue

            desc_clean = re.sub(r"\s+", " ", desc_raw).strip()
            if not desc_clean or _SKIP_LINE_RE.match(desc_clean):
                continue

            amount_mxn, has_explicit_sign = _parse_amount_with_sign_flag(amount_tok)
            if current_section == "payments" and not has_explicit_sign:
                amount_mxn = -abs(amount_mxn)

            # Detecta si la descripción regular ya incluye un indicador de parcialidad (ej. `03/12` o `3 de 12`)
            msi_current: int | None = None
            msi_total: int | None = None
            m_inst = _MSI_INSTALLMENT_RE.search(desc_clean)
            if m_inst and amount_mxn > 0:
                c_inst, t_inst = int(m_inst.group(1)), int(m_inst.group(2))
                if 1 <= c_inst <= t_inst and t_inst > 1:
                    msi_current, msi_total = c_inst, t_inst

            notes_list: list[str] = []
            if current_card_note:
                notes_list.append(current_card_note)

            regular_records.append(
                {
                    "account_id": ACCOUNT_ID,
                    "statement_month": statement_month,
                    "transaction_date": tx_date.isoformat(),
                    "posting_date": post_date,
                    "description_raw": desc_clean,
                    "amount_native": round(amount_mxn, 2),
                    "currency": NATIVE_CURRENCY,
                    "original_currency": None,
                    "original_amount": None,
                    "statement_exchg_rate": None,
                    "msi_current_installment": msi_current,
                    "msi_total_installments": msi_total,
                    "msi_original_purchase_date": None,
                    "msi_original_total_amount": None,
                    "msi_remaining_balance": None,
                    "source_file": source_name,
                    "notes": notes_list,
                }
            )
            continue

        # 3. Línea de continuación con detalle de divisa extranjera (ej. USD en BBVA)
        if regular_records:
            m_fx = _BBVA_FX_LINE_RE.search(line)
            if m_fx:
                curr1, amt1, amt2, curr2, rate_s = m_fx.groups()
                orig_curr = (curr1 or curr2 or "").upper()
                orig_amt_s = amt1 or amt2
                if orig_curr in ("USD", "MXN") and orig_amt_s:
                    last_tx = regular_records[-1]
                    last_tx["original_currency"] = orig_curr
                    last_tx["original_amount"] = round(
                        abs(_parse_amount_with_sign_flag(orig_amt_s)[0]), 2
                    )
                    if rate_s:
                        last_tx["statement_exchg_rate"] = round(float(rate_s), 6)
                    continue

    all_transactions, regular_final_count, msi_final_count = _merge_regular_and_msi(
        regular_records, msi_transactions
    )

    if not all_transactions:
        warnings.append(
            "No se encontraron movimientos en el texto proporcionado. "
            "Verifica el formato del PDF con `--dump-text`."
        )

    return BbvaParseResult(
        source_file=source_name,
        statement_month=statement_month,
        opening_date=opening_date.isoformat() if opening_date else None,
        closing_date=closing_date.isoformat() if closing_date else None,
        account_last4=account_last4,
        regular_count=regular_final_count,
        msi_count=msi_final_count,
        transactions=all_transactions,
        warnings=warnings,
    )


def parse_bbva_file(
    input_path: Path,
    statement_month_override: str | None = None,
) -> BbvaParseResult:
    """Lee un archivo `.pdf` o `.txt` de BBVA y devuelve el resultado parseado."""
    if input_path.suffix.lower() == ".txt":
        text = input_path.read_text(encoding="utf-8")
    else:
        text = extract_text_from_pdf(input_path)
    return parse_bbva_text(
        text,
        source_file=str(input_path),
        statement_month_override=statement_month_override,
    )


def _expand_inputs(paths: list[Path]) -> list[Path]:
    resolved: list[Path] = []
    for path in paths:
        if path.is_dir():
            resolved.extend(sorted(path.glob("*.pdf")))
        else:
            resolved.append(path)
    return resolved


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Extrae transacciones crudas y planes MSI de estados de cuenta PDF de BBVA (MXN)."
    )
    parser.add_argument(
        "--input",
        type=Path,
        nargs="+",
        required=True,
        help="Uno o más archivos PDF/TXT (o carpetas con PDFs) de Tarjeta Oro BBVA.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        help="Ruta de salida JSON compatible con `normalize.py --input`.",
    )
    parser.add_argument(
        "--statement-month",
        type=str,
        default=None,
        help="Sobrescribe el mes de estado de cuenta (YYYY-MM) si el encabezado no es legible.",
    )
    parser.add_argument(
        "--dump-text",
        action="store_true",
        help="Imprime el texto extraído del PDF para depuración local y termina.",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    input_files = _expand_inputs(args.input)
    if not input_files:
        raise SystemExit("No se encontraron archivos de entrada.")

    if args.dump_text:
        for file_path in input_files:
            print(f"===== {file_path.name} =====")
            text = (
                file_path.read_text(encoding="utf-8")
                if file_path.suffix.lower() == ".txt"
                else extract_text_from_pdf(file_path)
            )
            print(text)
        return

    all_transactions: list[dict[str, Any]] = []
    statements_meta: list[dict[str, Any]] = []

    for file_path in input_files:
        result = parse_bbva_file(
            file_path,
            statement_month_override=args.statement_month,
        )
        all_transactions.extend(asdict(tx) for tx in result.transactions)
        statements_meta.append(
            {
                "source_file": result.source_file,
                "statement_month": result.statement_month,
                "opening_date": result.opening_date,
                "closing_date": result.closing_date,
                "account_last4": result.account_last4,
                "regular_count": result.regular_count,
                "msi_count": result.msi_count,
                "transaction_count": len(result.transactions),
                "warnings": result.warnings,
            }
        )

    payload = {
        "account_id": ACCOUNT_ID,
        "statements": statements_meta,
        "transactions": all_transactions,
    }

    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
        print(
            f"BBVA: {len(all_transactions)} transacciones extraídas desde "
            f"{len(input_files)} archivo(s) -> {args.output}"
        )
    else:
        print(json.dumps(payload, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
