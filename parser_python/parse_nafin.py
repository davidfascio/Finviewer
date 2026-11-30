"""Parser de estados de cuenta PDF para Inversión NAFIN / CETESDirecto (MXN).

Extrae dos salidas complementarias desde cada estado de cuenta mensual:
1. `investment_summaries`: resumen mensual completo del portafolio:
   - Saldo inicial (`Posición inicial del período` -> cartera + efectivo)
   - Saldo final (`Total final` -> cartera + efectivo)
   - Aportaciones (`Ingresos del período`, espejo de envíos desde BBVA Débito)
   - Retiros (`Egresos del período`, espejo de abonos recibidos en BBVA Débito)
   - Rendimiento BONDDIA, Rendimiento ENERFIN, Intereses del período e ISR Retenido
   - Ganancia neta real de cartera `(Saldo Final - Saldo Inicial) - (Ingresos - Egresos)`
   - Rendimiento % y Rendimiento Neto % reportados, y posiciones finales del período
2. `transactions` (`RawTransaction`): eventos reales de cash flow de la inversión
   (`Rendimiento BONDDIA/ENERFIN`, `Intereses del período` y `Retención ISR`),
   omitiendo compras/ventas internas de títulos (`COMPRA`/`COMPSI`/`VTASI`/`AMORTIZACION`)
   y transferencias espejo con BBVA Débito (`INGEFVO`/`EGREFVO`) para evitar doble conteo.
"""

from __future__ import annotations

import argparse
from collections import Counter
from dataclasses import asdict, dataclass, field
from datetime import date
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

ACCOUNT_ID = "nafin_inversion"
NATIVE_CURRENCY: CurrencyCode = "MXN"

_PERIOD_RE = re.compile(
    r"Per[ií]odo\s+del:\s*(\d{2}/\d{2}/\d{4})\s+al\s+(\d{2}/\d{2}/\d{4})",
    re.IGNORECASE,
)
_DAYS_RE = re.compile(r"N[uú]mero\s+de\s+d[ií]as\s+del\s+per[ií]odo:\s*(\d+)", re.IGNORECASE)
_CLABE_RE = re.compile(r"Contrato/Cuenta\s+CLABE:\s*(\d{10,})", re.IGNORECASE)

_ISR_PERIOD_RE = re.compile(
    r"ISR\s+Retenido\s*del\s+per[ií]odo:\s*\$\s*([-\d,]+\.\d{2})", re.IGNORECASE
)
_INTEREST_PERIOD_RE = re.compile(
    r"Intereses\s+del\s+per[ií]odo:\s*\$\s*([-\d,]+\.\d{2})", re.IGNORECASE
)
_EARLY_SALE_PERIOD_RE = re.compile(
    r"Resultado\s+por\s+Venta\s+Anticipada\s+GUBER\s+Per[ií]odo:\s*\$\s*([-\d,]+\.\d{2})",
    re.IGNORECASE,
)
_DEPOSITS_RE = re.compile(
    r"Ingresos\s+del\s+per[ií]odo:\s*\$\s*([-\d,]+\.\d{2})", re.IGNORECASE
)
_WITHDRAWALS_RE = re.compile(
    r"Egresos\s+del\s+per[ií]odo:\s*\$\s*([-\d,]+\.\d{2})", re.IGNORECASE
)
_BONDDIA_YIELD_RE = re.compile(
    r"Rendimiento\s+BONDDIA:\s*\$\s*([-\d,]+\.\d{2})", re.IGNORECASE
)
_ENERFIN_YIELD_RE = re.compile(
    r"Rendimiento\s+ENERFIN:\s*\$\s*([-\d,]+\.\d{2})", re.IGNORECASE
)
_TOTAL_PORTFOLIO_RE = re.compile(
    r"Total\s+de\s+cartera:\s*\$\s*([-\d,]+\.\d{2})", re.IGNORECASE
)
_TOTAL_CASH_RE = re.compile(
    r"Total\s+de\s+efectivo:\s*\$\s*([-\d,]+\.\d{2})", re.IGNORECASE
)
_TOTAL_FINAL_RE = re.compile(
    r"Total\s+final:\s*\$\s*([-\d,]+\.\d{2})", re.IGNORECASE
)
_TOTAL_INITIAL_RE = re.compile(
    r"Total\s+inicial:\s*\$\s*([-\d,]+\.\d{2})", re.IGNORECASE
)
_PERIOD_RETURN_PCT_RE = re.compile(
    r"Rendimiento\s+del\s+per[ií]odo:\s*([-\d.]+)\s*%", re.IGNORECASE
)
_NET_PERIOD_RETURN_PCT_RE = re.compile(
    r"Rendimiento\s+Neto\s+del\s+per[ií]odo:\s*([-\d.]+)\s*%", re.IGNORECASE
)

# Fila de posición final del período:
# BONDDIA PF2 530,340 $2.38567800 $1,265,220.47 38.46% $2.35339361 6.45%
# CETES 261224 51,641 $9.90417700 $511,461.60 15.55% $9.68208330 54 6.75%
_FINAL_POS_RE = re.compile(
    r"^\s*(BONDDIA|ENERFIN|CETES|BONDES[DF]?|BONOS|UDIBONOS|BPAG\d*|BPA\d*)\s+"
    r"([A-Z0-9]+)\s+"
    r"([\d,]+)\s+"
    r"\$([\d,]+\.\d+)\s+"
    r"\$([\d,]+\.\d{2})\s+"
    r"([\d.]+)%\s+"
    r"\$([\d,]+\.\d+)"
    r"(?:\s+(\d+))?"
    r"(?:\s+([\d.]+)%)?\s*$",
    re.IGNORECASE,
)

# Fila de retención ISR dentro de `Movimientos del período`:
# 01/10/26 01/10/26 SVD685845642 ISR CETES 261001 0 3,365.74 0.00 1,521,255.64
_MOV_ISR_RE = re.compile(
    r"^\s*(\d{2}/\d{2}/\d{2,4})\s+(\d{2}/\d{2}/\d{2,4})\s+"
    r"([A-Z0-9]+)\s+ISR\s+([A-Z0-9]+)\s+([A-Z0-9]+)\s+.*?"
    r"([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+[-\d,]+\.\d{2}\s*$",
    re.IGNORECASE,
)


@dataclass
class ParseNafinResult:
    source_file: str
    statement_month: str | None
    investment_summary: dict[str, Any] | None = None
    transactions: list[RawTransaction] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def _parse_money(raw: str) -> float:
    return round(float(raw.replace(",", "").strip()), 2)


def _parse_ddmmyyyy(raw: str) -> date:
    day_s, month_s, year_s = raw.split("/")
    year = int(year_s)
    if year < 100:
        year += 2000
    return date(year, int(month_s), int(day_s))


def _extract_text_from_pdf(pdf_path: Path) -> str:
    """Extrae texto respetando rotación de página (NAFIN usa hojas horizontales rotadas 90°)."""
    if shutil.which("pdftotext"):
        proc = subprocess.run(
            ["pdftotext", "-layout", str(pdf_path), "-"],
            capture_output=True,
            text=True,
            check=True,
        )
        return proc.stdout

    try:
        import pdfplumber  # type: ignore

        with pdfplumber.open(str(pdf_path)) as pdf:
            return "\n".join(page.extract_text(layout=True) or "" for page in pdf.pages)
    except ImportError as exc:
        raise RuntimeError(
            "No se pudo leer el PDF de NAFIN. Instala `pdftotext` o `pdfplumber`."
        ) from exc


def _extract_positions_final(text: str) -> list[dict[str, Any]]:
    positions: list[dict[str, Any]] = []
    in_final = False
    for line in text.splitlines():
        if re.search(r"Posici[oó]n\s+final\s+del\s+per[ií]odo", line, re.IGNORECASE):
            in_final = True
            continue
        if in_final and re.search(r"Posici[oó]n\s+Total|Posici[oó]n\s+inicial", line, re.IGNORECASE):
            in_final = False
            continue
        if not in_final:
            continue
        m = _FINAL_POS_RE.match(line)
        if not m:
            continue
        titles = int(m.group(3).replace(",", ""))
        valuation_mxn = _parse_money(m.group(5))
        weighted_price = float(m.group(7).replace(",", ""))
        cost_basis = round(titles * weighted_price, 2)
        unrealized_gain = round(valuation_mxn - cost_basis, 2)
        pos: dict[str, Any] = {
            "issuer": m.group(1).upper(),
            "series": m.group(2).upper(),
            "titles": titles,
            "marketPrice": float(m.group(4).replace(",", "")),
            "valuationMxn": valuation_mxn,
            "allocationPct": round(float(m.group(6)), 2),
            "weightedPrice": weighted_price,
            "costBasisMxn": cost_basis,
            "unrealizedGainMxn": unrealized_gain,
        }
        if m.group(8):
            pos["daysToMaturity"] = int(m.group(8))
        if m.group(9):
            pos["weightedRatePct"] = round(float(m.group(9)), 2)
        positions.append(pos)
    return positions


def parse_nafin_text(text: str, source_name: str = "nafin.pdf") -> ParseNafinResult:
    warnings: list[str] = []

    m_period = _PERIOD_RE.search(text)
    if not m_period:
        warnings.append(f"No se encontró el período en {source_name}.")
        return ParseNafinResult(source_file=source_name, statement_month=None, warnings=warnings)

    period_start = _parse_ddmmyyyy(m_period.group(1))
    period_end = _parse_ddmmyyyy(m_period.group(2))
    calendar_month = period_end.strftime("%Y-%m")

    m_days = _DAYS_RE.search(text)
    days_in_period = int(m_days.group(1)) if m_days else (period_end - period_start).days + 1

    m_clabe = _CLABE_RE.search(text)
    contract_clabe = m_clabe.group(1) if m_clabe else None

    def grab_money(pattern: re.Pattern[str], source: str = text) -> float:
        m = pattern.search(source)
        return _parse_money(m.group(1)) if m else 0.0

    # Separa bloque inicial (página 2) del bloque final (página 1)
    init_idx = re.search(r"Posici[oó]n\s+inicial\s+del\s+per[ií]odo", text, re.IGNORECASE)
    head_block = text[: init_idx.start()] if init_idx else text
    init_block = text[init_idx.start() :] if init_idx else ""

    closing_portfolio = grab_money(_TOTAL_PORTFOLIO_RE, head_block)
    closing_cash = grab_money(_TOTAL_CASH_RE, head_block)
    closing_balance = grab_money(_TOTAL_FINAL_RE, head_block)
    if closing_balance == 0.0 and (closing_portfolio > 0 or closing_cash > 0):
        closing_balance = round(closing_portfolio + closing_cash, 2)

    opening_portfolio = grab_money(_TOTAL_PORTFOLIO_RE, init_block)
    opening_cash = grab_money(_TOTAL_CASH_RE, init_block)
    opening_balance = grab_money(_TOTAL_INITIAL_RE, init_block)
    if opening_balance == 0.0 and (opening_portfolio > 0 or opening_cash > 0):
        opening_balance = round(opening_portfolio + opening_cash, 2)

    deposits = grab_money(_DEPOSITS_RE, head_block)
    withdrawals = grab_money(_WITHDRAWALS_RE, head_block)
    isr_withheld = grab_money(_ISR_PERIOD_RE, head_block)
    interests = grab_money(_INTEREST_PERIOD_RE, head_block)
    bonddia_yield = grab_money(_BONDDIA_YIELD_RE, head_block)
    enerfin_yield = grab_money(_ENERFIN_YIELD_RE, head_block)
    early_sale_result = grab_money(_EARLY_SALE_PERIOD_RE, head_block)

    net_deposits = round(deposits - withdrawals, 2)
    net_portfolio_gain = round((closing_balance - opening_balance) - net_deposits, 2)
    gross_monthly_gain = round(net_portfolio_gain + isr_withheld, 2)
    cetes_monthly_gain = round(gross_monthly_gain - bonddia_yield - enerfin_yield, 2)
    if abs(cetes_monthly_gain) <= 0.02:
        cetes_monthly_gain = 0.0

    m_ret_pct = _PERIOD_RETURN_PCT_RE.search(text)
    period_return_pct = round(float(m_ret_pct.group(1)), 4) if m_ret_pct else None
    m_net_ret_pct = _NET_PERIOD_RETURN_PCT_RE.search(text)
    net_period_return_pct = round(float(m_net_ret_pct.group(1)), 4) if m_net_ret_pct else None

    positions = _extract_positions_final(text)

    summary: dict[str, Any] = {
        "accountId": ACCOUNT_ID,
        "calendarMonth": calendar_month,
        "periodStart": period_start.isoformat(),
        "periodEnd": period_end.isoformat(),
        "daysInPeriod": days_in_period,
        "currency": NATIVE_CURRENCY,
        "openingBalanceMxn": opening_balance,
        "openingPortfolioMxn": opening_portfolio,
        "openingCashMxn": opening_cash,
        "closingBalanceMxn": closing_balance,
        "closingPortfolioMxn": closing_portfolio,
        "closingCashMxn": closing_cash,
        "depositsMxn": deposits,
        "withdrawalsMxn": withdrawals,
        "netDepositsMxn": net_deposits,
        "isrWithheldMxn": isr_withheld,
        "interestsMxn": interests,
        "bonddiaYieldMxn": bonddia_yield,
        "enerfinYieldMxn": enerfin_yield,
        "earlySaleResultMxn": early_sale_result,
        "grossMonthlyGainMxn": gross_monthly_gain,
        "cetesMonthlyGainMxn": cetes_monthly_gain,
        "netPortfolioGainMxn": net_portfolio_gain,
        "sourceFile": source_name,
    }
    if contract_clabe:
        summary["contractClabe"] = contract_clabe
    if period_return_pct is not None:
        summary["periodReturnPct"] = period_return_pct
    if net_period_return_pct is not None:
        summary["netPeriodReturnPct"] = net_period_return_pct
    if positions:
        summary["positions"] = positions

    # Extrae movimientos reales de cash flow de la inversión:
    # 1) Retenciones de ISR (con fecha y folio exacto de la tabla `Movimientos del período`)
    transactions: list[RawTransaction] = []
    occ_counter: Counter[tuple[str, str, str]] = Counter()
    isr_rows_sum = 0.0

    for line in init_block.splitlines():
        m_isr = _MOV_ISR_RE.match(line)
        if not m_isr:
            continue
        reg_dt = _parse_ddmmyyyy(m_isr.group(1))
        liq_dt = _parse_ddmmyyyy(m_isr.group(2))
        folio = m_isr.group(3)
        issuer = m_isr.group(4).upper()
        series = m_isr.group(5).upper()
        cargo = _parse_money(m_isr.group(6))
        if cargo <= 0:
            continue
        isr_rows_sum = round(isr_rows_sum + cargo, 2)
        desc = f"RETENCION ISR · {issuer} {series}"
        occ_key = (reg_dt.isoformat(), desc.upper(), f"{cargo:.2f}")
        occ_counter[occ_key] += 1
        transactions.append(
            RawTransaction(
                account_id=ACCOUNT_ID,
                statement_month=calendar_month,
                transaction_date=reg_dt.isoformat(),
                posting_date=liq_dt.isoformat(),
                description_raw=desc,
                amount_native=cargo,
                currency=NATIVE_CURRENCY,
                source_file=source_name,
                notes=f"Folio {folio}",
                occurrence_index=occ_counter[occ_key],
            )
        )

    # Si el resumen reporta ISR del período sin fila detallada (o diferencia), usa el total del resumen
    if isr_withheld > 0 and abs(isr_rows_sum - isr_withheld) > 0.01:
        if isr_rows_sum == 0.0:
            desc = f"RETENCION ISR · NAFIN {calendar_month}"
            transactions.append(
                RawTransaction(
                    account_id=ACCOUNT_ID,
                    statement_month=calendar_month,
                    transaction_date=period_end.isoformat(),
                    posting_date=period_end.isoformat(),
                    description_raw=desc,
                    amount_native=isr_withheld,
                    currency=NATIVE_CURRENCY,
                    source_file=source_name,
                    notes="ISR Retenido del período",
                )
            )
        else:
            warnings.append(
                f"Diferencia en ISR de {source_name}: tabla ${isr_rows_sum:,.2f} vs resumen ${isr_withheld:,.2f}."
            )

    # 2) Rendimiento BONDDIA (abono/ingreso)
    if bonddia_yield != 0.0:
        amt = -round(bonddia_yield, 2)
        desc = f"RENDIMIENTO BONDDIA · {calendar_month}"
        transactions.append(
            RawTransaction(
                account_id=ACCOUNT_ID,
                statement_month=calendar_month,
                transaction_date=period_end.isoformat(),
                posting_date=period_end.isoformat(),
                description_raw=desc,
                amount_native=amt,
                currency=NATIVE_CURRENCY,
                source_file=source_name,
                notes=f"Saldo inicial ${opening_balance:,.2f} -> final ${closing_balance:,.2f}",
            )
        )

    # 3) Rendimiento ENERFIN (abono/ingreso)
    if enerfin_yield != 0.0:
        amt = -round(enerfin_yield, 2)
        desc = f"RENDIMIENTO ENERFIN · {calendar_month}"
        transactions.append(
            RawTransaction(
                account_id=ACCOUNT_ID,
                statement_month=calendar_month,
                transaction_date=period_end.isoformat(),
                posting_date=period_end.isoformat(),
                description_raw=desc,
                amount_native=amt,
                currency=NATIVE_CURRENCY,
                source_file=source_name,
                notes="Rendimiento mensual ENERFIN",
            )
        )

    # 4) Intereses del período (CETES / cupones)
    if interests != 0.0:
        amt = -round(interests, 2)
        desc = f"INTERESES DEL PERIODO · NAFIN {calendar_month}"
        transactions.append(
            RawTransaction(
                account_id=ACCOUNT_ID,
                statement_month=calendar_month,
                transaction_date=period_end.isoformat(),
                posting_date=period_end.isoformat(),
                description_raw=desc,
                amount_native=amt,
                currency=NATIVE_CURRENCY,
                source_file=source_name,
                notes="Intereses cobrados en el período (CETES/Cupones)",
            )
        )

    return ParseNafinResult(
        source_file=source_name,
        statement_month=calendar_month,
        investment_summary=summary,
        transactions=transactions,
        warnings=warnings,
    )


def parse_nafin_file(path: Path) -> ParseNafinResult:
    if path.suffix.lower() == ".txt":
        text = path.read_text(encoding="utf-8")
    else:
        text = _extract_text_from_pdf(path)
    return parse_nafin_text(text, source_name=path.name)


def parse_nafin_path(input_path: Path) -> list[ParseNafinResult]:
    if input_path.is_file():
        return [parse_nafin_file(input_path)]
    files = sorted(
        p for p in input_path.iterdir()
        if p.is_file() and p.suffix.lower() in {".pdf", ".txt"}
    )
    return [parse_nafin_file(p) for p in files]


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Extrae cash flow mensual (retenciones, rendimientos, intereses y saldo inicial) de PDFs NAFIN / CETESDirecto."
    )
    parser.add_argument(
        "--input",
        type=Path,
        required=True,
        help="Archivo PDF/TXT o directorio con estados de cuenta NAFIN.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Ruta de salida para el JSON crudo.",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    results = parse_nafin_path(args.input)
    all_txs: list[dict[str, Any]] = []
    all_summaries: list[dict[str, Any]] = []
    all_warnings: list[str] = []

    for res in results:
        all_txs.extend(asdict(tx) for tx in res.transactions)
        if res.investment_summary is not None:
            all_summaries.append(res.investment_summary)
        all_warnings.extend(res.warnings)

    all_summaries.sort(key=lambda s: s["calendarMonth"])

    payload = {
        "account_id": ACCOUNT_ID,
        "currency": NATIVE_CURRENCY,
        "files_parsed": len(results),
        "transaction_count": len(all_txs),
        "investment_summary_count": len(all_summaries),
        "warnings": all_warnings,
        "transactions": all_txs,
        "investment_summaries": all_summaries,
    }

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    tot_rend = sum(s["bonddiaYieldMxn"] + s["enerfinYieldMxn"] for s in all_summaries)
    tot_int = sum(s["interestsMxn"] for s in all_summaries)
    tot_isr = sum(s["isrWithheldMxn"] for s in all_summaries)
    print(
        f"NAFIN Inversión procesado: {len(results)} archivo(s), {len(all_summaries)} meses, "
        f"{len(all_txs)} movimientos | Rendimientos=${tot_rend:,.2f}, Intereses=${tot_int:,.2f}, "
        f"ISR=${tot_isr:,.2f} -> {args.output}"
    )
    for w in all_warnings:
        print(f"  [WARN] {w}")


if __name__ == "__main__":
    main()
