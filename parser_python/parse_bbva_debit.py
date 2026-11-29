"""Parser de estados de cuenta PDF para Cuenta Débito BBVA México (Libretón Nómina / MXN).

Extrae movimientos de la sección `Detalle de Movimientos Realizados` clasificando
con exactitud cada partida en:
- **Retiros / Cargos** (`amount_native > 0`): columna `CARGOS`.
- **Depósitos / Abonos** (`amount_native < 0`): columna `ABONOS`.

Características clave:
- Usa las coordenadas horizontales (`x0`, `x1`) de `pdfplumber` (con respaldo de
  posiciones de columna para archivos `.txt` generados con `-layout`) para
  distinguir `CARGOS` vs `ABONOS` vs `SALDO OPERACION`/`SALDO LIQUIDACION` de
  forma 100% determinística, incluso cuando la descripción es idéntica en ambos
  sentidos (ej. `PAGO CUENTA DE TERCERO`).
- Respeta el mes calendario real (`YYYY-MM`) a partir de `FECHA OPER`
  (`transaction_date`), conservando `FECHA LIQ` como `posting_date`.
- Audita automáticamente el conteo y suma extraídos contra el bloque
  `Total de Movimientos` del PDF (`TOTAL IMPORTE CARGOS` / `TOTAL IMPORTE ABONOS`).
"""

from __future__ import annotations

import argparse
from collections import Counter
from dataclasses import asdict, dataclass, field
from datetime import date
import html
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

ACCOUNT_ID = "bbva_debito"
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

_DATE_TOKEN_RE = re.compile(r"^(\d{2})/([A-ZÁÉÍÓÚ]{3})$", re.IGNORECASE)
_AMOUNT_TOKEN_RE = re.compile(r"^(?:\d{1,3}(?:,\d{3})*|\d+)\.\d{2}$")

_PERIOD_RE = re.compile(
    r"Periodo\s+DEL\s+(\d{2}/\d{2}/\d{4})\s+AL\s+(\d{2}/\d{2}/\d{4})",
    re.IGNORECASE,
)
_CUTOFF_RE = re.compile(r"Fecha\s+de\s+Corte\s+(\d{2}/\d{2}/\d{4})", re.IGNORECASE)
_ACCOUNT_NO_RE = re.compile(r"No\.\s*de\s*Cuenta\s+(\d{6,})", re.IGNORECASE)
_SALDO_ANT_RE = re.compile(r"Saldo\s+Anterior\s+([\d,]+\.\d{2})", re.IGNORECASE)
_SALDO_FIN_RE = re.compile(r"Saldo\s+Final\s+([\d,]+\.\d{2})", re.IGNORECASE)
_TOTAL_CARGOS_RE = re.compile(
    r"TOTAL\s+IMPORTE\s+CARGOS\s+([\d,]+\.\d{2})\s+TOTAL\s+MOVIMIENTOS\s+CARGOS\s+(\d+)",
    re.IGNORECASE,
)
_TOTAL_ABONOS_RE = re.compile(
    r"TOTAL\s+IMPORTE\s+ABONOS\s+([\d,]+\.\d{2})\s+TOTAL\s+MOVIMIENTOS\s+ABONOS\s+(\d+)",
    re.IGNORECASE,
)

_SKIP_LINE_RE = re.compile(
    r"^(?:FECHA\b|OPER\s+LIQ\b|Estado\s+de\s+Cuenta\b|LIBRETON\b|"
    r"PAGINA\s+\d+|No\.\s*de\s*(?:Cuenta|Cliente)\b|"
    r"La\s+GAT\s+Real\b|BBVA\s+MEXICO\b|Av\.\s*Paseo\s+de\s+la\s+Reforma\b)",
    re.IGNORECASE,
)

_SPEI_RECIBIDO_GLUED_RE = re.compile(r"^(SPEI\s+RECIBIDO)([A-Z]{2,})", re.IGNORECASE)
_NUMERIC_CODE_LINE_RE = re.compile(r"^[\d\s/\-]{7,}$")
_TRACKING_KEY_RE = re.compile(r"^(?:MBAN\d{10,}|[0-9]{10,}[A-Z0-9\-]*)$", re.IGNORECASE)


@dataclass
class PositionedWord:
    text: str
    x0: float
    x1: float
    top: float


@dataclass
class StatementSummary:
    period_start: date | None = None
    period_end: date | None = None
    statement_month: str | None = None
    account_number: str | None = None
    opening_balance: float | None = None
    closing_balance: float | None = None
    expected_cargos_total: float | None = None
    expected_cargos_count: int | None = None
    expected_abonos_total: float | None = None
    expected_abonos_count: int | None = None


@dataclass
class ParseResult:
    source_file: str
    statement_month: str | None
    account_number: str | None = None
    summary: StatementSummary = field(default_factory=StatementSummary)
    transactions: list[RawTransaction] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def _parse_money(value: str) -> float:
    return round(float(value.replace(",", "").strip()), 2)


def _parse_ddmmyyyy(value: str) -> date:
    day_s, month_s, year_s = value.split("/")
    return date(int(year_s), int(month_s), int(day_s))


def _resolve_short_date(
    token: str,
    period_start: date | None,
    period_end: date | None,
) -> date | None:
    match = _DATE_TOKEN_RE.match(token.strip())
    if not match:
        return None
    day = int(match.group(1))
    month_key = match.group(2).lower().rstrip(".")
    month = _SPANISH_MONTHS.get(month_key)
    if month is None:
        return None

    ref = period_end or period_start or date.today()
    year = ref.year
    if period_start and period_end and period_start.year != period_end.year:
        year = period_start.year if month == period_start.month else period_end.year
    elif period_end and month == 12 and period_end.month == 1:
        year = period_end.year - 1
    elif period_start and month == 1 and period_start.month == 12:
        year = period_start.year + 1

    try:
        return date(year, month, day)
    except ValueError:
        return None


def _clean_title(raw_title: str) -> str:
    collapsed = re.sub(r"\s+", " ", raw_title).strip()
    return _SPEI_RECIBIDO_GLUED_RE.sub(r"\1 \2", collapsed)


def _build_description_and_notes(
    title: str,
    desc_lines: list[str],
    ref_lines: list[str],
) -> tuple[str, str | None]:
    """Combina el título del movimiento con el detalle legible y guarda referencias en `notes`."""
    clean_title = _clean_title(title)
    meaningful: list[str] = []
    extra_codes: list[str] = []

    for raw_line in desc_lines:
        line = re.sub(r"\s+", " ", raw_line).strip()
        if not line:
            continue
        if _NUMERIC_CODE_LINE_RE.match(line) or _TRACKING_KEY_RE.match(line):
            extra_codes.append(line)
        else:
            meaningful.append(line)

    # Conserva las partes más legibles (concepto y, si es SPEI, beneficiario/emisor)
    selected_details: list[str] = []
    if meaningful:
        selected_details.append(meaningful[0])
        if len(meaningful) > 1:
            last = meaningful[-1]
            if last.upper() != meaningful[0].upper():
                selected_details.append(last)

    description_raw = (
        f"{clean_title} · {' · '.join(selected_details)}"
        if selected_details
        else clean_title
    )

    note_parts: list[str] = []
    for ref in ref_lines:
        cleaned_ref = re.sub(r"\s+", " ", ref).strip()
        if cleaned_ref:
            note_parts.append(cleaned_ref)
    if extra_codes:
        note_parts.append(" / ".join(extra_codes))

    notes = " | ".join(note_parts) if note_parts else None
    return description_raw, notes


def _group_words_into_lines(
    words: list[PositionedWord],
    y_tolerance: float = 2.6,
) -> list[list[PositionedWord]]:
    lines: list[tuple[float, list[PositionedWord]]] = []
    for w in words:
        placed = False
        for idx, (y_ref, bucket) in enumerate(lines):
            if abs(y_ref - w.top) <= y_tolerance:
                bucket.append(w)
                placed = True
                break
        if not placed:
            lines.append((w.top, [w]))

    lines.sort(key=lambda item: item[0])
    result: list[list[PositionedWord]] = []
    for _, bucket in lines:
        bucket.sort(key=lambda w: w.x0)
        result.append(bucket)
    return result


def _extract_pages_words_from_pdf(pdf_path: Path) -> tuple[list[list[list[PositionedWord]]], str]:
    """Extrae líneas con coordenadas de palabras por página usando `pdfplumber`."""
    try:
        import pdfplumber  # type: ignore

        pages_lines: list[list[list[PositionedWord]]] = []
        full_text_parts: list[str] = []
        with pdfplumber.open(str(pdf_path)) as pdf:
            for page in pdf.pages:
                raw_words = page.extract_words(use_text_flow=False, keep_blank_chars=False)
                positioned = [
                    PositionedWord(
                        text=str(w["text"]).strip(),
                        x0=float(w["x0"]),
                        x1=float(w["x1"]),
                        top=float(w["top"]),
                    )
                    for w in raw_words
                    if str(w.get("text", "")).strip()
                ]
                pages_lines.append(_group_words_into_lines(positioned))
                full_text_parts.append(page.extract_text(layout=True) or "")
        return pages_lines, "\n".join(full_text_parts)
    except ImportError:
        pass

    # Respaldo con pdftotext -bbox (coordenadas exactas por palabra, sin dependencias Python)
    if shutil.which("pdftotext"):
        proc_bbox = subprocess.run(
            ["pdftotext", "-bbox", str(pdf_path), "-"],
            capture_output=True,
            text=True,
            check=True,
        )
        proc_layout = subprocess.run(
            ["pdftotext", "-layout", str(pdf_path), "-"],
            capture_output=True,
            text=True,
            check=True,
        )
        page_re = re.compile(r"<page\b[^>]*>(.*?)</page>", re.DOTALL | re.IGNORECASE)
        word_re = re.compile(
            r'<word\s+xMin="([^"]+)"\s+yMin="([^"]+)"\s+xMax="([^"]+)"\s+yMax="([^"]+)">(.*?)</word>',
            re.DOTALL | re.IGNORECASE,
        )
        pages_lines: list[list[list[PositionedWord]]] = []
        for page_match in page_re.finditer(proc_bbox.stdout):
            positioned: list[PositionedWord] = []
            for wm in word_re.finditer(page_match.group(1)):
                text = html.unescape(wm.group(5)).strip()
                if not text:
                    continue
                positioned.append(
                    PositionedWord(
                        text=text,
                        x0=float(wm.group(1)),
                        x1=float(wm.group(3)),
                        top=float(wm.group(2)),
                    )
                )
            pages_lines.append(_group_words_into_lines(positioned))
        if pages_lines:
            return pages_lines, proc_layout.stdout
        return [], proc_layout.stdout

    raise RuntimeError(
        "No se pudo leer el PDF de BBVA Débito. Instala `pdfplumber` "
        "(pip install pdfplumber) o `pdftotext`."
    )


def _extract_summary_from_text(full_text: str) -> StatementSummary:
    summary = StatementSummary()
    m_per = _PERIOD_RE.search(full_text)
    if m_per:
        summary.period_start = _parse_ddmmyyyy(m_per.group(1))
        summary.period_end = _parse_ddmmyyyy(m_per.group(2))
        summary.statement_month = summary.period_end.strftime("%Y-%m")
    else:
        m_cut = _CUTOFF_RE.search(full_text)
        if m_cut:
            summary.period_end = _parse_ddmmyyyy(m_cut.group(1))
            summary.statement_month = summary.period_end.strftime("%Y-%m")

    m_acc = _ACCOUNT_NO_RE.search(full_text)
    if m_acc:
        summary.account_number = m_acc.group(1)

    m_si = _SALDO_ANT_RE.search(full_text)
    if m_si:
        summary.opening_balance = _parse_money(m_si.group(1))

    m_sf = _SALDO_FIN_RE.search(full_text)
    if m_sf:
        summary.closing_balance = _parse_money(m_sf.group(1))

    m_tc = _TOTAL_CARGOS_RE.search(full_text)
    if m_tc:
        summary.expected_cargos_total = _parse_money(m_tc.group(1))
        summary.expected_cargos_count = int(m_tc.group(2))

    m_ta = _TOTAL_ABONOS_RE.search(full_text)
    if m_ta:
        summary.expected_abonos_total = _parse_money(m_ta.group(1))
        summary.expected_abonos_count = int(m_ta.group(2))

    return summary


def _parse_from_layout_text(
    full_text: str,
    source_name: str,
) -> ParseResult:
    """Respaldo para archivos `.txt` o salida de `pdftotext -layout` usando columnas de texto."""
    summary = _extract_summary_from_text(full_text)
    warnings: list[str] = []
    if not summary.statement_month:
        warnings.append(f"No se pudo determinar el periodo en {source_name}.")

    # Determina posiciones aproximadas de las columnas CARGOS y ABONOS a partir del encabezado
    cargos_end_col = 115
    abonos_end_col = 132
    ref_start_col = 80
    in_movs = False
    pending_rows: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None

    row_re = re.compile(r"^\s*(\d{2}/[A-Z]{3})\s+(\d{2}/[A-Z]{3})\s+(.*)$", re.IGNORECASE)

    for raw_line in full_text.splitlines():
        stripped = raw_line.strip()
        if not stripped:
            continue
        if re.search(r"Detalle\s+de\s+Movimientos\s+Realizados", stripped, re.IGNORECASE):
            in_movs = True
            current = None
            continue
        if re.search(r"^Total\s+de\s+Movimientos\b", stripped, re.IGNORECASE):
            in_movs = False
            current = None
            continue
        if not in_movs:
            continue

        if "CARGOS" in stripped and "ABONOS" in stripped:
            c_idx = raw_line.find("CARGOS")
            a_idx = raw_line.find("ABONOS")
            r_idx = raw_line.find("REFERENCIA")
            if c_idx >= 0 and a_idx > c_idx:
                cargos_end_col = (c_idx + len("CARGOS") + a_idx) // 2 + 2
                abonos_end_col = a_idx + len("ABONOS") + 6
            if r_idx >= 0:
                ref_start_col = max(r_idx - 2, 40)
            continue

        if _SKIP_LINE_RE.match(stripped):
            current = None
            continue

        m_row = row_re.match(raw_line)
        if m_row:
            op_tok, liq_tok = m_row.group(1), m_row.group(2)
            # Busca tokens de monto con sus posiciones en la línea
            amount_matches = list(
                re.finditer(r"(?<!\S)(?:\d{1,3}(?:,\d{3})*|\d+)\.\d{2}(?!\S)", raw_line)
            )
            cargo_amt: float | None = None
            abono_amt: float | None = None
            first_amt_start = len(raw_line)
            for am in amount_matches:
                if am.start() < ref_start_col:
                    continue
                first_amt_start = min(first_amt_start, am.start())
                end_col = am.end()
                val = _parse_money(am.group(0))
                if end_col <= cargos_end_col:
                    cargo_amt = val
                elif end_col <= abonos_end_col:
                    abono_amt = val

            # Título entre la fecha de liquidación y el primer monto
            liq_end = raw_line.find(liq_tok) + len(liq_tok)
            title = raw_line[liq_end:first_amt_start].strip()
            if cargo_amt is None and abono_amt is None:
                warnings.append(f"Línea sin monto en CARGOS/ABONOS: {stripped}")
                current = None
                continue

            current = {
                "op_tok": op_tok,
                "liq_tok": liq_tok,
                "title": title,
                "amount": cargo_amt if cargo_amt is not None else -abono_amt,  # type: ignore[operator]
                "desc_lines": [],
                "ref_lines": [],
            }
            pending_rows.append(current)
        elif current is not None:
            left_part = raw_line[:ref_start_col].strip()
            right_part = raw_line[ref_start_col:].strip()
            if left_part:
                current["desc_lines"].append(left_part)
            if right_part:
                current["ref_lines"].append(right_part)

    return _finalize_parse_result(pending_rows, summary, source_name, warnings)


def _finalize_parse_result(
    pending_rows: list[dict[str, Any]],
    summary: StatementSummary,
    source_name: str,
    warnings: list[str],
) -> ParseResult:
    transactions: list[RawTransaction] = []
    occ_counter: Counter[tuple[str, str, str]] = Counter()
    stmt_month = summary.statement_month or "unknown"

    cargos_sum = 0.0
    cargos_count = 0
    abonos_sum = 0.0
    abonos_count = 0

    for row in pending_rows:
        op_date = _resolve_short_date(
            row["op_tok"], summary.period_start, summary.period_end
        )
        liq_date = _resolve_short_date(
            row["liq_tok"], summary.period_start, summary.period_end
        )
        if op_date is None:
            warnings.append(f"Fecha de operación inválida '{row['op_tok']}' en {source_name}.")
            continue

        amount = round(float(row["amount"]), 2)
        if amount >= 0:
            cargos_sum += amount
            cargos_count += 1
        else:
            abonos_sum += abs(amount)
            abonos_count += 1

        description_raw, notes = _build_description_and_notes(
            row["title"], row["desc_lines"], row["ref_lines"]
        )
        tx_date_str = op_date.isoformat()
        occ_key = (tx_date_str, re.sub(r"\s+", " ", description_raw).upper(), f"{amount:.2f}")
        occ_counter[occ_key] += 1

        transactions.append(
            RawTransaction(
                account_id=ACCOUNT_ID,
                statement_month=stmt_month if stmt_month != "unknown" else tx_date_str[:7],
                transaction_date=tx_date_str,
                posting_date=liq_date.isoformat() if liq_date else None,
                description_raw=description_raw,
                amount_native=amount,
                currency=NATIVE_CURRENCY,
                source_file=source_name,
                notes=notes,
                occurrence_index=occ_counter[occ_key],
            )
        )

    cargos_sum = round(cargos_sum, 2)
    abonos_sum = round(abonos_sum, 2)

    if summary.expected_cargos_total is not None and abs(cargos_sum - summary.expected_cargos_total) > 0.01:
        warnings.append(
            f"Diferencia en Retiros/Cargos en {source_name}: extraído {cargos_sum:,.2f} "
            f"vs PDF {summary.expected_cargos_total:,.2f}."
        )
    if summary.expected_cargos_count is not None and cargos_count != summary.expected_cargos_count:
        warnings.append(
            f"Diferencia en conteo de Retiros/Cargos en {source_name}: extraído {cargos_count} "
            f"vs PDF {summary.expected_cargos_count}."
        )
    if summary.expected_abonos_total is not None and abs(abonos_sum - summary.expected_abonos_total) > 0.01:
        warnings.append(
            f"Diferencia en Depósitos/Abonos en {source_name}: extraído {abonos_sum:,.2f} "
            f"vs PDF {summary.expected_abonos_total:,.2f}."
        )
    if summary.expected_abonos_count is not None and abonos_count != summary.expected_abonos_count:
        warnings.append(
            f"Diferencia en conteo de Depósitos/Abonos en {source_name}: extraído {abonos_count} "
            f"vs PDF {summary.expected_abonos_count}."
        )

    return ParseResult(
        source_file=source_name,
        statement_month=summary.statement_month,
        account_number=summary.account_number,
        summary=summary,
        transactions=transactions,
        warnings=warnings,
    )


def parse_bbva_debit_pages(
    pages_lines: list[list[list[PositionedWord]]],
    full_text: str,
    source_name: str = "inline.pdf",
) -> ParseResult:
    """Parsea un estado de cuenta BBVA Débito usando coordenadas exactas de palabras."""
    summary = _extract_summary_from_text(full_text)
    warnings: list[str] = []

    in_movs = False
    cargos_max_x1 = 435.0
    abonos_max_x1 = 485.0
    ref_min_x0 = 305.0
    amt_min_x0 = 350.0

    pending_rows: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None

    for page_lines in pages_lines:
        for line_words in page_lines:
            joined = " ".join(w.text for w in line_words)

            if re.search(r"Detalle\s+de\s+Movimientos\s+Realizados", joined, re.IGNORECASE):
                in_movs = True
                current = None
                continue
            if re.search(r"^Total\s+de\s+Movimientos\b", joined, re.IGNORECASE):
                in_movs = False
                current = None
                continue
            if not in_movs:
                continue

            # Calibra límites de columnas a partir del encabezado real de la tabla
            cargos_hdr = next((w for w in line_words if w.text.upper() == "CARGOS"), None)
            if cargos_hdr is not None:
                cargos_max_x1 = cargos_hdr.x1 + 18.0
                abonos_max_x1 = cargos_hdr.x1 + 68.0
                ref_hdr = next((w for w in line_words if w.text.upper() == "REFERENCIA"), None)
                if ref_hdr is not None:
                    ref_min_x0 = ref_hdr.x0 - 15.0
                continue

            if _SKIP_LINE_RE.match(joined):
                current = None
                continue

            if (
                len(line_words) >= 3
                and _DATE_TOKEN_RE.match(line_words[0].text)
                and _DATE_TOKEN_RE.match(line_words[1].text)
            ):
                op_tok = line_words[0].text
                liq_tok = line_words[1].text
                desc_parts: list[str] = []
                cargo_amt: float | None = None
                abono_amt: float | None = None

                for w in line_words[2:]:
                    if _AMOUNT_TOKEN_RE.match(w.text) and w.x0 >= amt_min_x0:
                        val = _parse_money(w.text)
                        if w.x1 <= cargos_max_x1:
                            cargo_amt = val
                        elif w.x1 <= abonos_max_x1:
                            abono_amt = val
                        # Cualquier monto a la derecha de abonos_max_x1 es SALDO (se omite)
                    elif w.x0 < amt_min_x0 + 15.0:
                        desc_parts.append(w.text)

                if cargo_amt is None and abono_amt is None:
                    warnings.append(
                        f"Movimiento sin monto en CARGOS/ABONOS en {source_name}: {joined}"
                    )
                    current = None
                    continue

                signed_amount = cargo_amt if cargo_amt is not None else -abono_amt  # type: ignore[operator]
                current = {
                    "op_tok": op_tok,
                    "liq_tok": liq_tok,
                    "title": " ".join(desc_parts),
                    "amount": signed_amount,
                    "desc_lines": [],
                    "ref_lines": [],
                }
                pending_rows.append(current)
            elif current is not None:
                left_words = [w.text for w in line_words if w.x0 < ref_min_x0]
                right_words = [w.text for w in line_words if w.x0 >= ref_min_x0]
                if left_words:
                    current["desc_lines"].append(" ".join(left_words))
                if right_words:
                    current["ref_lines"].append(" ".join(right_words))

    return _finalize_parse_result(pending_rows, summary, source_name, warnings)


def parse_bbva_debit_file(path: Path) -> ParseResult:
    """Parsea un archivo PDF o TXT de estado de cuenta BBVA Débito."""
    if path.suffix.lower() == ".txt":
        return _parse_from_layout_text(path.read_text(encoding="utf-8"), path.name)

    pages_lines, full_text = _extract_pages_words_from_pdf(path)
    if pages_lines:
        return parse_bbva_debit_pages(pages_lines, full_text, source_name=path.name)
    return _parse_from_layout_text(full_text, path.name)


def parse_bbva_debit_path(input_path: Path) -> list[ParseResult]:
    """Parsea un archivo individual o todos los `.pdf` / `.txt` de una carpeta."""
    if input_path.is_file():
        return [parse_bbva_debit_file(input_path)]
    files = sorted(
        p for p in input_path.iterdir()
        if p.is_file() and p.suffix.lower() in {".pdf", ".txt"}
    )
    return [parse_bbva_debit_file(p) for p in files]


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Extrae movimientos (Depósitos/Abonos y Retiros/Cargos) de PDFs BBVA Débito."
    )
    parser.add_argument(
        "--input",
        type=Path,
        required=True,
        help="Archivo PDF/TXT o directorio con estados de cuenta BBVA Débito.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Ruta de salida para el JSON de transacciones crudas.",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    results = parse_bbva_debit_path(args.input)
    all_transactions: list[dict[str, Any]] = []
    all_warnings: list[str] = []

    for res in results:
        all_transactions.extend(asdict(tx) for tx in res.transactions)
        all_warnings.extend(res.warnings)

    payload = {
        "account_id": ACCOUNT_ID,
        "currency": NATIVE_CURRENCY,
        "files_parsed": len(results),
        "transaction_count": len(all_transactions),
        "warnings": all_warnings,
        "transactions": all_transactions,
    }

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    cargos = [t for t in all_transactions if float(t["amount_native"]) >= 0]
    abonos = [t for t in all_transactions if float(t["amount_native"]) < 0]
    print(
        f"BBVA Débito procesado: {len(results)} archivo(s), {len(all_transactions)} movimientos "
        f"({len(cargos)} Retiros/Cargos = ${sum(t['amount_native'] for t in cargos):,.2f} MXN, "
        f"{len(abonos)} Depósitos/Abonos = ${sum(abs(t['amount_native']) for t in abonos):,.2f} MXN) "
        f"-> {args.output}"
    )
    for w in all_warnings:
        print(f"  [WARN] {w}")


if __name__ == "__main__":
    main()
