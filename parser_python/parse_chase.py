"""Parser de estados de cuenta PDF para Amazon Chase (USD).

Extrae movimientos desde estados de cuenta de Chase (`XXXX XXXX XXXX 1289`) y
emite objetos `RawTransaction` compatibles con `parser_python/normalize.py`.

Características clave:
- Soporta extracción desde PDF mediante `pdfplumber`, `pypdf`/`PyPDF2`, `fitz`
  (PyMuPDF) o `pdftotext -layout`, y también lectura directa de texto plano
  (`.txt`) para depuración y pruebas unitarias.
- Resuelve el año real de cada transacción `MM/DD` a partir del periodo del
  estado de cuenta (`Opening/Closing Date`), incluyendo cruces de año (dic -> ene)
  y cargos de meses previos aplicados en un corte posterior.
- Captura conversiones de moneda extranjera con `EXCHG RATE` (ej. cargos en
  `MEXICAN PESO` convertidos a USD) normalizando `statement_exchg_rate` a
  **MXN por 1 USD** según el contrato de `normalize.py`.
- Preserva la convención de signos: `+` para cargos/comisiones/intereses y `-`
  para reembolsos/créditos/pagos, sin crear bolsas de cuadre.
"""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass, field
from datetime import date, timedelta
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
from typing import Any

# Permite ejecutar el script tanto como módulo (`python -m parser_python.parse_chase`)
# como directamente (`python parser_python/parse_chase.py`).
_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from normalize import CurrencyCode, RawTransaction  # noqa: E402

ACCOUNT_ID = "amazon_chase"
NATIVE_CURRENCY: CurrencyCode = "USD"

# Encabezados de periodo y fecha de corte en estados de cuenta de Chase
_OPENING_CLOSING_RE = re.compile(
    r"Opening\s*/\s*Closing\s+Date\s*:?\s*"
    r"(\d{1,2}/\d{1,2}/\d{2,4})\s*[-–—]\s*(\d{1,2}/\d{1,2}/\d{2,4})",
    re.IGNORECASE,
)
_STATEMENT_DATE_RE = re.compile(
    r"(?:Statement|Closing)\s+Date\s*:?\s*(\d{1,2}/\d{1,2}/\d{2,4})",
    re.IGNORECASE,
)
_FILENAME_DATE_RE = re.compile(r"(20\d{2})(\d{2})(\d{2})")
_ACCOUNT_LAST4_RE = re.compile(
    r"Account\s+Number\s*:?\s*(?:[X*\d]{4}[\s-]*){3}(\d{4})",
    re.IGNORECASE,
)

# Secciones del estado de cuenta de Chase
_ACTIVITY_START_RE = re.compile(r"^\s*ACCOUNT\s+ACTIVITY\b", re.IGNORECASE)
_ACTIVITY_END_RE = re.compile(
    r"^\s*(?:"
    r"20\d{2}\s+Totals\s+Year-to-Date|"
    r"INTEREST\s+CHARGES\b|"
    r"(?:AMAZON|PRIME|ULTIMATE)?\s*REWARDS\s+SUMMARY\b|"
    r"IMPORTANT\s+INFORMATION\b|"
    r"YOUR\s+ACCOUNT\s+MESSAGES\b"
    r")",
    re.IGNORECASE,
)
_SUBSECTION_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"^\s*PAYMENTS\s+AND\s+OTHER\s+CREDITS\b", re.IGNORECASE), "payments_and_credits"),
    (re.compile(r"^\s*PURCHASES?\b", re.IGNORECASE), "purchases"),
    (re.compile(r"^\s*FEES\s+CHARGED\b", re.IGNORECASE), "fees"),
    (re.compile(r"^\s*INTEREST\s+CHARGED\b", re.IGNORECASE), "interest"),
    (re.compile(r"^\s*CASH\s+ADVANCES?\b", re.IGNORECASE), "cash_advances"),
    (re.compile(r"^\s*BALANCE\s+TRANSFERS?\b", re.IGNORECASE), "balance_transfers"),
]

# Líneas de totales, encabezados o ruido dentro de ACCOUNT ACTIVITY
_SKIP_LINE_RE = re.compile(
    r"^\s*(?:"
    r"Date\s+of\s+Transaction\b|"
    r"Merchant\s+Name\s+or\s+Transaction\s+Description\b|"
    r"TOTAL\s+(?:FEES|INTEREST|PURCHASES|PAYMENTS)\b|"
    r"Page\s+\d+\s+of\s+\d+\b|"
    r"Account\s+Number\b|"
    r"Opening\s*/\s*Closing\s+Date\b|"
    r"Previous\s+Balance\b|"
    r"New\s+Balance\b|"
    r"Minimum\s+Payment\s+Due\b|"
    r"Payment\s+Due\s+Date\b|"
    r"Credit\s+Access\s+Line\b|"
    r"Available\s+Credit\b|"
    r"Statement\s+Date\b"
    r")",
    re.IGNORECASE,
)

# Línea principal de transacción: MM/DD [MM/DD] DESCRIPCIÓN MONTO (incluye montos < $1 como `.80`)
_DECIMAL_NUM = r"(?:\d[\d,]*)?\.\d{2}"
_AMOUNT_TOKEN = rf"(?:[+-]?\s*\$?\s*{_DECIMAL_NUM}-?|\(\$?\s*{_DECIMAL_NUM}\))"
_TX_LINE_RE = re.compile(
    rf"^\s*(\d{{1,2}}/\d{{1,2}})"
    rf"(?:\s+(\d{{1,2}}/\d{{1,2}}))?"
    rf"\s+(.+?)\s+({_AMOUNT_TOKEN})\s*$"
)

# Líneas de continuación de moneda extranjera en Chase
# Formato A (2 líneas):
#   11/28 MEXICAN PESO
#   1,780.00 X 0.056179775 (EXCHG RATE)
# Formato B (1 línea):
#   1,780.00 MEXICAN PESO X 0.056179775 (EXCHG RATE)
_FX_CURRENCY_ONLY_RE = re.compile(
    r"^\s*(?:\d{1,2}/\d{1,2}\s+)?([A-Z][A-Z\s]{2,30})\s*$",
    re.IGNORECASE,
)
_FX_RATE_LINE_RE = re.compile(
    rf"^\s*(?:\d{{1,2}}/\d{{1,2}}\s+)?"
    rf"([+-]?{_DECIMAL_NUM})\s+"
    r"(?:([A-Z][A-Z\s]{1,28}?)\s+)?"
    r"[xX×]\s*([\d.]+)\s*\(?\s*EXCH(?:G|ANGE)?\s*RATE\s*\)?\s*$",
    re.IGNORECASE,
)
_ORDER_NUMBER_RE = re.compile(r"^\s*(Order\s+Number\s*:?\s*[\w-]+)\s*$", re.IGNORECASE)

_MXN_CURRENCY_ALIASES = {
    "MEXICAN PESO",
    "MEXICAN PESOS",
    "MXN",
    "PESO MEXICANO",
    "PESOS MEXICANOS",
    "NUEVO PESO",
}
_USD_CURRENCY_ALIASES = {
    "US DOLLAR",
    "US DOLLARS",
    "USD",
    "U.S. DOLLAR",
    "U.S. DOLLARS",
}


@dataclass
class ChaseParseResult:
    """Resultado estructurado del parseo de un estado de cuenta de Chase."""

    source_file: str | None
    statement_month: str
    opening_date: str | None = None
    closing_date: str | None = None
    account_last4: str | None = None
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
                "transaction_count": len(self.transactions),
                "warnings": self.warnings,
            },
            "transactions": [asdict(tx) for tx in self.transactions],
        }


def extract_text_from_pdf(pdf_path: Path) -> str:
    """Extrae texto de un PDF usando el primer backend disponible en el entorno."""
    if not pdf_path.exists():
        raise FileNotFoundError(f"No existe el archivo PDF: {pdf_path}")

    # 1. pdfplumber (preferido porque conserva columnas y layout)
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

    # 2. pypdf / PyPDF2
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

    # 3. PyMuPDF (fitz)
    try:
        import fitz  # type: ignore

        with fitz.open(str(pdf_path)) as doc:
            return "\n".join(page.get_text("text") for page in doc)
    except ImportError:
        pass

    # 4. pdftotext (poppler-utils)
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


def _parse_us_full_date(value: str) -> date:
    month_s, day_s, year_s = value.strip().split("/")
    year = int(year_s)
    if year < 100:
        year += 2000
    return date(year, int(month_s), int(day_s))


def _parse_amount(token: str) -> float:
    cleaned = token.strip().replace("$", "").replace(",", "").replace(" ", "")
    negative = False
    if cleaned.startswith("(") and cleaned.endswith(")"):
        negative = True
        cleaned = cleaned[1:-1]
    elif cleaned.endswith("-"):
        negative = True
        cleaned = cleaned[:-1]
    elif cleaned.startswith("-"):
        negative = True
        cleaned = cleaned[1:]
    elif cleaned.startswith("+"):
        cleaned = cleaned[1:]
    value = float(cleaned)
    return -abs(value) if negative else value


def _extract_period_metadata(
    text: str,
    source_file: str | None = None,
    statement_month_override: str | None = None,
) -> tuple[date | None, date | None, str, str | None]:
    """Obtiene `(opening_date, closing_date, statement_month, account_last4)`."""
    opening_date: date | None = None
    closing_date: date | None = None

    m_period = _OPENING_CLOSING_RE.search(text)
    if m_period:
        opening_date = _parse_us_full_date(m_period.group(1))
        closing_date = _parse_us_full_date(m_period.group(2))
    else:
        m_stmt = _STATEMENT_DATE_RE.search(text)
        if m_stmt:
            closing_date = _parse_us_full_date(m_stmt.group(1))

    if closing_date is None and source_file:
        m_file = _FILENAME_DATE_RE.search(Path(source_file).name)
        if m_file:
            try:
                closing_date = date(
                    int(m_file.group(1)), int(m_file.group(2)), int(m_file.group(3))
                )
            except ValueError:
                closing_date = None

    if statement_month_override:
        statement_month = statement_month_override
        if closing_date is None:
            year_s, month_s = statement_month_override.split("-")
            closing_date = date(int(year_s), int(month_s), 28)
    elif closing_date is not None:
        statement_month = closing_date.strftime("%Y-%m")
    else:
        raise ValueError(
            "No se pudo determinar la fecha de corte (`Opening/Closing Date`) del estado "
            "de cuenta de Chase. Pasa `--statement-month YYYY-MM` manualmente."
        )

    m_last4 = _ACCOUNT_LAST4_RE.search(text)
    account_last4 = m_last4.group(1) if m_last4 else None
    return opening_date, closing_date, statement_month, account_last4


def _resolve_mmdd_date(
    mmdd: str,
    opening_date: date | None,
    closing_date: date,
) -> date:
    """Resuelve `MM/DD` a una fecha ISO real contemplando cruces de año."""
    month_s, day_s = mmdd.strip().split("/")
    month, day = int(month_s), int(day_s)

    candidates: list[date] = []
    for candidate_year in (closing_date.year - 1, closing_date.year, closing_date.year + 1):
        try:
            candidates.append(date(candidate_year, month, day))
        except ValueError:
            continue

    if not candidates:
        raise ValueError(f"Fecha MM/DD inválida en estado de cuenta de Chase: {mmdd!r}")

    # 1. Preferencia: fechas dentro de [opening_date - 45d, closing_date + 3d].
    upper_bound = closing_date + timedelta(days=3)
    if opening_date is not None:
        in_window = [
            d for d in candidates if (opening_date - timedelta(days=45)) <= d <= upper_bound
        ]
        if in_window:
            return min(in_window, key=lambda d: abs((closing_date - d).days))

    # 2. En su defecto, fecha <= closing_date + 3d más cercana al cierre.
    not_future = [d for d in candidates if d <= upper_bound]
    if not_future:
        return max(not_future)

    return min(candidates, key=lambda d: abs((closing_date - d).days))


def _normalize_fx_rate_to_mxn_per_usd(
    raw_rate: float,
    original_amount: float,
    usd_amount: float,
) -> float | None:
    """Convierte el `EXCHG RATE` de Chase (USD/MXN) a MXN por 1 USD."""
    if raw_rate <= 0:
        return None
    # Chase suele reportar USD por 1 MXN (ej. 0.056179775 -> 17.80 MXN/USD).
    if raw_rate < 1.0:
        return round(1.0 / raw_rate, 6)
    # Si el estado ya reportara MXN por 1 USD (> 1.0), validamos coherencia.
    if usd_amount != 0 and original_amount > 0:
        implied = abs(original_amount / usd_amount)
        if abs(raw_rate - implied) / max(implied, 1e-6) <= 0.15:
            return round(raw_rate, 6)
    return round(raw_rate, 6)


def _match_subsection(line: str) -> str | None:
    for pattern, name in _SUBSECTION_PATTERNS:
        if pattern.match(line):
            return name
    return None


def parse_chase_text(
    text: str,
    source_file: str | None = None,
    statement_month_override: str | None = None,
) -> ChaseParseResult:
    """Parsea el texto completo extraído de un estado de cuenta PDF de Amazon Chase."""
    opening_date, closing_date, statement_month, account_last4 = _extract_period_metadata(
        text,
        source_file=source_file,
        statement_month_override=statement_month_override,
    )
    assert closing_date is not None

    lines = text.splitlines()
    has_activity_header = any(_ACTIVITY_START_RE.match(line) for line in lines)
    in_activity = not has_activity_header

    pending_records: list[dict[str, Any]] = []
    pending_fx_currency_label: str | None = None
    warnings: list[str] = []
    source_name = Path(source_file).name if source_file else None

    for raw_line in lines:
        line = raw_line.rstrip()
        stripped = line.strip()
        if not stripped:
            continue

        if _ACTIVITY_START_RE.match(line):
            in_activity = True
            pending_fx_currency_label = None
            continue

        if not in_activity:
            continue

        if _ACTIVITY_END_RE.match(line):
            in_activity = False
            pending_fx_currency_label = None
            continue

        if _match_subsection(line) is not None:
            pending_fx_currency_label = None
            continue

        if _SKIP_LINE_RE.match(line):
            pending_fx_currency_label = None
            continue

        # 1. ¿Es una línea principal de transacción?
        m_tx = _TX_LINE_RE.match(line)
        if m_tx:
            tx_mmdd, post_mmdd, desc_raw, amount_token = m_tx.groups()
            try:
                tx_date = _resolve_mmdd_date(tx_mmdd, opening_date, closing_date)
                post_date = (
                    _resolve_mmdd_date(post_mmdd, opening_date, closing_date).isoformat()
                    if post_mmdd
                    else None
                )
            except ValueError:
                continue

            # Descarta líneas de resumen con fechas accidentales
            desc_clean = re.sub(r"\s+", " ", desc_raw).strip()
            if not desc_clean or _SKIP_LINE_RE.match(desc_clean):
                continue

            amount_usd = _parse_amount(amount_token)
            pending_records.append(
                {
                    "account_id": ACCOUNT_ID,
                    "statement_month": statement_month,
                    "transaction_date": tx_date.isoformat(),
                    "posting_date": post_date,
                    "description_raw": desc_clean,
                    "amount_native": amount_usd,
                    "currency": NATIVE_CURRENCY,
                    "original_currency": None,
                    "original_amount": None,
                    "statement_exchg_rate": None,
                    "source_file": source_name,
                    "notes": [],
                }
            )
            pending_fx_currency_label = None
            continue

        # Si aún no hay transacción previa a la cual adjuntar detalles, omitimos.
        if not pending_records:
            continue

        last_tx = pending_records[-1]

        # 2. ¿Es una línea de tasa de cambio `EXCHG RATE`?
        m_fx = _FX_RATE_LINE_RE.match(line)
        if m_fx:
            orig_amount_s, inline_currency, rate_s = m_fx.groups()
            orig_amount = abs(_parse_amount(orig_amount_s))
            raw_rate = float(rate_s)
            currency_label = (inline_currency or pending_fx_currency_label or "").strip().upper()
            currency_label = re.sub(r"\s+", " ", currency_label)

            if currency_label in _MXN_CURRENCY_ALIASES or (
                not currency_label and 0 < raw_rate < 0.2
            ):
                rate_mxn_per_usd = _normalize_fx_rate_to_mxn_per_usd(
                    raw_rate=raw_rate,
                    original_amount=orig_amount,
                    usd_amount=last_tx["amount_native"],
                )
                last_tx["original_currency"] = "MXN"
                last_tx["original_amount"] = round(orig_amount, 2)
                last_tx["statement_exchg_rate"] = rate_mxn_per_usd
            elif currency_label in _USD_CURRENCY_ALIASES:
                last_tx["original_currency"] = "USD"
                last_tx["original_amount"] = round(orig_amount, 2)
            else:
                # Otras monedas (EUR, CAD, etc.): no violan CurrencyCode ('USD'|'MXN');
                # se registran en `notes` para auditoría y `normalize.py` usa USD + TC ref.
                label_display = currency_label or "FX"
                last_tx["notes"].append(
                    f"Moneda original: {label_display} {orig_amount:.2f} @ {raw_rate}"
                )

            pending_fx_currency_label = None
            continue

        # 3. ¿Es una línea previa de moneda extranjera (ej. `11/28 MEXICAN PESO`)?
        m_curr = _FX_CURRENCY_ONLY_RE.match(line)
        if m_curr:
            candidate_label = re.sub(r"\s+", " ", m_curr.group(1).strip().upper())
            if (
                candidate_label in _MXN_CURRENCY_ALIASES
                or candidate_label in _USD_CURRENCY_ALIASES
                or any(
                    word in candidate_label
                    for word in ("PESO", "EURO", "DOLLAR", "POUND", "YEN", "FRANC", "REAL")
                )
            ):
                pending_fx_currency_label = candidate_label
                continue

        # 4. ¿Es un número de orden de Amazon (`Order Number 114-...`)?
        m_order = _ORDER_NUMBER_RE.match(line)
        if m_order:
            last_tx["notes"].append(m_order.group(1))
            continue

    transactions: list[RawTransaction] = []
    seen_occurrences: dict[tuple[str, str, str], int] = {}
    for rec in pending_records:
        notes_list = rec.pop("notes")
        rec["notes"] = "; ".join(notes_list) if notes_list else None
        occ_key = (
            rec["transaction_date"],
            re.sub(r"\s+", " ", rec["description_raw"]).strip().upper(),
            f"{rec['amount_native']:.2f}",
        )
        occ = seen_occurrences.get(occ_key, 0) + 1
        seen_occurrences[occ_key] = occ
        rec["occurrence_index"] = occ
        transactions.append(RawTransaction(**rec))

    if not transactions:
        warnings.append(
            "No se encontraron transacciones en el texto proporcionado. "
            "Verifica el formato del PDF con `--dump-text`."
        )

    return ChaseParseResult(
        source_file=source_name,
        statement_month=statement_month,
        opening_date=opening_date.isoformat() if opening_date else None,
        closing_date=closing_date.isoformat() if closing_date else None,
        account_last4=account_last4,
        transactions=transactions,
        warnings=warnings,
    )


def parse_chase_file(
    input_path: Path,
    statement_month_override: str | None = None,
) -> ChaseParseResult:
    """Lee un archivo `.pdf` o `.txt` de Amazon Chase y devuelve el resultado parseado."""
    if input_path.suffix.lower() == ".txt":
        text = input_path.read_text(encoding="utf-8")
    else:
        text = extract_text_from_pdf(input_path)
    return parse_chase_text(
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
        description="Extrae transacciones crudas de estados de cuenta PDF de Amazon Chase (USD)."
    )
    parser.add_argument(
        "--input",
        type=Path,
        nargs="+",
        required=True,
        help="Uno o más archivos PDF/TXT (o carpetas con PDFs) de Amazon Chase.",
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
        result = parse_chase_file(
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
            f"Chase: {len(all_transactions)} transacciones extraídas desde "
            f"{len(input_files)} archivo(s) -> {args.output}"
        )
    else:
        print(json.dumps(payload, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
