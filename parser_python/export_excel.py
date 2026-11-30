"""Exportador de reportes consolidados a Excel (.xlsx) para finanzas-consolidador.

Lee el JSON consolidado generado por `parser_python/normalize.py` y crea un libro
`.xlsx` multi-hoja listo para Excel, LibreOffice Calc o Google Sheets:

1. `Resumen_Mensual`: Tendencia por mes calendario real (`YYYY-MM`), compras nuevas,
   MSI arrastrados, gasto bruto, reembolsos/bonificaciones, gasto neto y desglose por tarjeta.
2. `Por_Subcategoria`: Desglose granular por categoría, subcategoría y canal
   (diferenciando Costco / Walmart en línea vs. sucursal física).
3. `Subcategoria_vs_Mes`: Matriz cruzada de gasto neto por subcategoría vs. mes (`YYYY-MM`).
4. `Planes_MSI_Activos`: Planes vigentes ordenados por antigüedad con saldo pendiente.
5. `Movimientos`: Detalle completo y auditable de cada transacción (incluye FX y MSI).

Soporta `openpyxl` (con estilos, filtros automáticos, paneles congelados y formatos
monetarios) y cuenta con un generador nativo OpenXML sin dependencias externas como
respaldo automático si `openpyxl` aún no está instalado.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
import json
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape as xml_escape
import zipfile

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CATEGORIES_PATH = REPO_ROOT / "config" / "categories.json"

CHANNEL_LABELS = {
    "online": "En línea",
    "physical": "Sucursal física",
    "subscription": "Suscripción",
    "other": "Otro",
}

TX_TYPE_LABELS = {
    "charge": "Cargo",
    "refund": "Reembolso",
    "credit": "Crédito",
    "bonus": "Bonificación",
    "fee": "Comisión",
    "interest": "Interés",
    "payment": "Pago tarjeta",
    "deposit": "Depósito / Abono",
    "withdrawal": "Retiro / Cargo",
    "interbank_charge": "Cargo interbancario",
    "investment": "Inversión (No gasto)",
    "yield": "Rendimiento",
    "investment_interest": "Intereses ganados",
    "tax_withholding": "Retención ISR",
}


def load_category_labels(
    categories_path: Path = DEFAULT_CATEGORIES_PATH,
) -> tuple[dict[str, str], dict[tuple[str, str], str]]:
    """Devuelve mapas de etiquetas legibles para categorías y subcategorías."""
    cat_labels: dict[str, str] = {}
    sub_labels: dict[tuple[str, str], str] = {}
    if not categories_path.exists():
        return cat_labels, sub_labels

    cfg = json.loads(categories_path.read_text(encoding="utf-8"))
    for cat in cfg.get("categories", []):
        cat_labels[cat["id"]] = cat.get("label", cat["id"])
        for sub in cat.get("subcategories", []):
            sub_labels[(cat["id"], sub["id"])] = sub.get("label", sub["id"])
    return cat_labels, sub_labels


def build_workbook_tables(
    dataset: dict[str, Any],
    categories_path: Path = DEFAULT_CATEGORIES_PATH,
    currency: str | None = None,
    include_payments: bool = True,
) -> dict[str, tuple[list[str], list[list[Any]], set[int]]]:
    """Construye las 5 hojas del reporte como `(headers, rows, currency_col_indices)`."""
    cat_labels, sub_labels = load_category_labels(categories_path)
    base_currency = (currency or dataset.get("baseCurrency") or "MXN").upper()
    transactions: list[dict[str, Any]] = dataset.get("transactions", [])
    monthly_summaries: list[dict[str, Any]] = dataset.get("monthlySummaries", [])
    active_msi: list[dict[str, Any]] = dataset.get("activeMsiPlans", [])

    def account_name(acc_id: str) -> str:
        accounts = dataset.get("accounts", {})
        if acc_id in accounts and accounts[acc_id].get("name"):
            return str(accounts[acc_id]["name"])
        if acc_id == "amazon_chase":
            return "Amazon Chase"
        if acc_id == "bbva_debito":
            return "Cuenta Débito BBVA"
        if acc_id == "nafin_inversion":
            return "Inversión NAFIN (CETESDirecto)"
        return "Tarjeta Oro BBVA"

    # ------------------------------------------------------------------
    # 1. Resumen_Mensual
    # ------------------------------------------------------------------
    resumen_headers = [
        "Mes Calendario",
        "Compras Nuevas (MXN)",
        "MSI Arrastrados (MXN)",
        "Gasto Bruto (MXN)",
        "Reembolsos/Abonos (MXN)",
        "Gasto/Flujo Neto (MXN)",
        "Amazon Chase Neto (MXN)",
        "BBVA Oro Neto (MXN)",
        "BBVA Débito Neto (MXN)",
        "Neto (USD)",
        "Movimientos",
    ]
    resumen_rows: list[list[Any]] = []
    tot_new_mxn = tot_msi_mxn = tot_gross_mxn = tot_ref_mxn = tot_net_mxn = 0.0
    tot_chase_mxn = tot_bbva_mxn = tot_bbva_debit_mxn = tot_net_usd = 0.0
    tot_count = 0

    for m in monthly_summaries:
        totals = m["totals"]
        chase_net = float(m.get("byAccount", {}).get("amazon_chase", {}).get("netSpendMxn", 0.0))
        bbva_net = float(m.get("byAccount", {}).get("bbva_oro", {}).get("netSpendMxn", 0.0))
        bbva_debit_net = float(m.get("byAccount", {}).get("bbva_debito", {}).get("netSpendMxn", 0.0))
        new_mxn = float(m.get("newChargesMxn", 0.0))
        msi_mxn = float(m.get("msiInstallmentsMxn", 0.0))
        gross_mxn = float(totals.get("grossSpendMxn", 0.0))
        ref_mxn = float(totals.get("refundsAndBonusesMxn", 0.0))
        net_mxn = float(totals.get("netSpendMxn", 0.0))
        net_usd = float(totals.get("netSpendUsd", 0.0))
        cnt = int(totals.get("transactionCount", 0))

        tot_new_mxn += new_mxn
        tot_msi_mxn += msi_mxn
        tot_gross_mxn += gross_mxn
        tot_ref_mxn += ref_mxn
        tot_net_mxn += net_mxn
        tot_chase_mxn += chase_net
        tot_bbva_mxn += bbva_net
        tot_bbva_debit_mxn += bbva_debit_net
        tot_net_usd += net_usd
        tot_count += cnt

        resumen_rows.append(
            [
                m["calendarMonth"],
                round(new_mxn, 2),
                round(msi_mxn, 2),
                round(gross_mxn, 2),
                round(ref_mxn, 2),
                round(net_mxn, 2),
                round(chase_net, 2),
                round(bbva_net, 2),
                round(bbva_debit_net, 2),
                round(net_usd, 2),
                cnt,
            ]
        )

    if resumen_rows:
        resumen_rows.append(
            [
                "TOTAL",
                round(tot_new_mxn, 2),
                round(tot_msi_mxn, 2),
                round(tot_gross_mxn, 2),
                round(tot_ref_mxn, 2),
                round(tot_net_mxn, 2),
                round(tot_chase_mxn, 2),
                round(tot_bbva_mxn, 2),
                round(tot_bbva_debit_mxn, 2),
                round(tot_net_usd, 2),
                tot_count,
            ]
        )

    # ------------------------------------------------------------------
    # 2. Por_Subcategoria y 3. Subcategoria_vs_Mes
    # ------------------------------------------------------------------
    sub_agg: dict[tuple[str, str], dict[str, Any]] = {}
    months_seen: set[str] = set()
    sub_month_net: dict[tuple[str, str], dict[str, float]] = defaultdict(lambda: defaultdict(float))

    for tx in transactions:
        if tx.get("isExcludedFromSpend"):
            continue
        cat_id = tx["categoryId"]
        sub_id = tx["subcategoryId"]
        pair = (cat_id, sub_id)
        cal_month = tx["calendarMonth"]
        months_seen.add(cal_month)

        entry = sub_agg.setdefault(
            pair,
            {
                "gross_mxn": 0.0,
                "ref_mxn": 0.0,
                "gross_usd": 0.0,
                "ref_usd": 0.0,
                "count": 0,
                "channels": set(),
            },
        )
        entry["count"] += 1
        entry["channels"].add(tx.get("channel", "other"))
        amt_mxn = float(tx["amountMxn"])
        amt_usd = float(tx["amountUsd"])
        if float(tx["amountNative"]) >= 0:
            entry["gross_mxn"] += amt_mxn
            entry["gross_usd"] += amt_usd
        else:
            entry["ref_mxn"] += abs(amt_mxn)
            entry["ref_usd"] += abs(amt_usd)

        sub_month_net[pair][cal_month] += amt_mxn if base_currency == "MXN" else amt_usd

    sorted_pairs = sorted(
        sub_agg.keys(),
        key=lambda p: -(sub_agg[p]["gross_mxn"] - sub_agg[p]["ref_mxn"]),
    )
    total_positive_net_mxn = sum(
        max(sub_agg[p]["gross_mxn"] - sub_agg[p]["ref_mxn"], 0.0) for p in sorted_pairs
    )

    sub_headers = [
        "Categoría",
        "Subcategoría",
        "Canal",
        "Gasto Bruto (MXN)",
        "Reembolsos/Bonif (MXN)",
        "Gasto Neto (MXN)",
        "% del Gasto Neto",
        "Gasto Neto (USD)",
        "Movimientos",
    ]
    sub_rows: list[list[Any]] = []
    for pair in sorted_pairs:
        cat_id, sub_id = pair
        info = sub_agg[pair]
        net_mxn = info["gross_mxn"] - info["ref_mxn"]
        net_usd = info["gross_usd"] - info["ref_usd"]
        channels = info["channels"]
        channel_str = (
            CHANNEL_LABELS.get(next(iter(channels)), next(iter(channels)))
            if len(channels) == 1
            else "Mixto"
        )
        share_pct = (
            round((net_mxn / total_positive_net_mxn) * 100, 2)
            if total_positive_net_mxn > 0 and net_mxn > 0
            else 0.0
        )
        sub_rows.append(
            [
                cat_labels.get(cat_id, cat_id),
                sub_labels.get(pair, sub_id),
                channel_str,
                round(info["gross_mxn"], 2),
                round(info["ref_mxn"], 2),
                round(net_mxn, 2),
                share_pct,
                round(net_usd, 2),
                info["count"],
            ]
        )

    if sub_rows:
        sub_rows.append(
            [
                "TOTAL",
                "",
                "",
                round(sum(sub_agg[p]["gross_mxn"] for p in sorted_pairs), 2),
                round(sum(sub_agg[p]["ref_mxn"] for p in sorted_pairs), 2),
                round(sum(sub_agg[p]["gross_mxn"] - sub_agg[p]["ref_mxn"] for p in sorted_pairs), 2),
                100.0 if total_positive_net_mxn > 0 else 0.0,
                round(sum(sub_agg[p]["gross_usd"] - sub_agg[p]["ref_usd"] for p in sorted_pairs), 2),
                sum(sub_agg[p]["count"] for p in sorted_pairs),
            ]
        )

    # Matriz Subcategoria_vs_Mes
    sorted_months = sorted(months_seen)
    matrix_headers = ["Categoría", "Subcategoría", *sorted_months, f"Total ({base_currency})"]
    matrix_rows: list[list[Any]] = []
    month_totals = [0.0] * len(sorted_months)

    for pair in sorted_pairs:
        cat_id, sub_id = pair
        row_vals: list[float] = []
        for idx, m in enumerate(sorted_months):
            val = round(sub_month_net[pair].get(m, 0.0), 2)
            row_vals.append(val)
            month_totals[idx] += val
        matrix_rows.append(
            [
                cat_labels.get(cat_id, cat_id),
                sub_labels.get(pair, sub_id),
                *row_vals,
                round(sum(row_vals), 2),
            ]
        )

    if matrix_rows:
        matrix_rows.append(
            [
                "TOTAL",
                "",
                *[round(v, 2) for v in month_totals],
                round(sum(month_totals), 2),
            ]
        )

    # ------------------------------------------------------------------
    # 4. Planes_MSI_Activos
    # ------------------------------------------------------------------
    msi_headers = [
        "Compra Original",
        "Tarjeta",
        "Comercio",
        "Categoría",
        "Subcategoría",
        "Parcialidad Actual",
        "Total Parcialidades",
        "Restantes",
        "Mensualidad",
        "Total Original",
        "Saldo Pendiente (MXN)",
        "Saldo Pendiente (USD)",
        "Último Corte",
    ]
    sorted_msi = sorted(
        active_msi,
        key=lambda p: (
            p.get("originalPurchaseDate") or "9999-99-99",
            -float(p.get("remainingBalanceMxn", 0.0)),
            p.get("merchantNormalized", ""),
        ),
    )
    msi_rows: list[list[Any]] = []
    for p in sorted_msi:
        pair = (p["categoryId"], p["subcategoryId"])
        msi_rows.append(
            [
                p.get("originalPurchaseDate") or "",
                account_name(p["accountId"]),
                p["merchantNormalized"],
                cat_labels.get(p["categoryId"], p["categoryId"]),
                sub_labels.get(pair, p["subcategoryId"]),
                int(p["currentInstallment"]),
                int(p["totalInstallments"]),
                int(p["remainingInstallments"]),
                round(float(p["monthlyInstallmentAmount"]), 2),
                round(float(p["originalTotalAmount"]), 2)
                if p.get("originalTotalAmount") is not None
                else "",
                round(float(p["remainingBalanceMxn"]), 2),
                round(float(p["remainingBalanceUsd"]), 2),
                p.get("lastSeenMonth", ""),
            ]
        )

    if msi_rows:
        msi_rows.append(
            [
                "TOTAL",
                "",
                f"{len(sorted_msi)} planes activos",
                "",
                "",
                "",
                "",
                "",
                round(sum(float(p["monthlyInstallmentAmount"]) for p in sorted_msi), 2),
                "",
                round(sum(float(p["remainingBalanceMxn"]) for p in sorted_msi), 2),
                round(sum(float(p["remainingBalanceUsd"]) for p in sorted_msi), 2),
                "",
            ]
        )

    # ------------------------------------------------------------------
    # 5. Movimientos
    # ------------------------------------------------------------------
    tx_headers = [
        "Fecha Real",
        "Mes Calendario",
        "Mes Corte",
        "Tarjeta",
        "Comercio",
        "Descripción Original",
        "Categoría",
        "Subcategoría",
        "Canal",
        "Tipo",
        "Excluido de Gasto",
        "Moneda",
        "Monto Nativo",
        "Monto (MXN)",
        "Monto (USD)",
        "TC Aplicado",
        "Fuente TC",
        "MSI",
        "Archivo Origen",
        "Notas",
    ]
    tx_rows: list[list[Any]] = []
    for tx in sorted(transactions, key=lambda t: (t["transactionDate"], t["accountId"], t["id"])):
        if not include_payments and tx.get("isExcludedFromSpend"):
            continue
        pair = (tx["categoryId"], tx["subcategoryId"])
        msi = tx.get("msi")
        msi_label = ""
        if msi and msi.get("isMsi"):
            cur = msi.get("currentInstallment")
            tot = msi.get("totalInstallments")
            rem = msi.get("remainingBalance", 0)
            if rem is not None and float(rem) <= 0.005:
                state = "Liquidado"
            elif msi.get("isNewPurchaseThisMonth"):
                state = "Nueva"
            else:
                state = "Arrastrada"
            msi_label = f"{cur}/{tot} ({state})"

        fx = tx.get("fx", {})
        tx_rows.append(
            [
                tx["transactionDate"],
                tx["calendarMonth"],
                tx["statementMonth"],
                account_name(tx["accountId"]),
                tx["merchantNormalized"],
                tx["descriptionRaw"],
                cat_labels.get(tx["categoryId"], tx["categoryId"]),
                sub_labels.get(pair, tx["subcategoryId"]),
                CHANNEL_LABELS.get(tx.get("channel", "other"), tx.get("channel", "other")),
                TX_TYPE_LABELS.get(tx["transactionType"], tx["transactionType"]),
                "Sí" if tx.get("isExcludedFromSpend") else "No",
                tx["currency"],
                round(float(tx["amountNative"]), 2),
                round(float(tx["amountMxn"]), 2),
                round(float(tx["amountUsd"]), 2),
                round(float(fx.get("rateMxnPerUsd", 0.0)), 4),
                fx.get("source", ""),
                msi_label,
                tx.get("sourceFile") or "",
                tx.get("notes") or "",
            ]
        )

    tables: dict[str, tuple[list[str], list[list[Any]], set[int]]] = {
        "Resumen_Mensual": (resumen_headers, resumen_rows, {1, 2, 3, 4, 5, 6, 7, 8, 9}),
        "Por_Subcategoria": (sub_headers, sub_rows, {3, 4, 5, 7}),
        "Subcategoria_vs_Mes": (
            matrix_headers,
            matrix_rows,
            set(range(2, len(matrix_headers))),
        ),
        "Planes_MSI_Activos": (msi_headers, msi_rows, {8, 9, 10, 11}),
        "Movimientos": (tx_headers, tx_rows, {12, 13, 14}),
    }

    investment_summaries: list[dict[str, Any]] = dataset.get("investmentSummaries") or []
    if investment_summaries:
        inv_headers = [
            "Mes",
            "Saldo Inicial (MXN)",
            "Aportaciones (MXN)",
            "Retiros (MXN)",
            "Rendimiento BONDDIA (MXN)",
            "Rendimiento ENERFIN (MXN)",
            "Intereses (MXN)",
            "Retención ISR (MXN)",
            "Neto Cobrado (MXN)",
            "Rend. Neto %",
            "Saldo Final (MXN)",
        ]
        inv_rows: list[list[Any]] = []
        tot_dep = tot_wdr = tot_rb = tot_re = tot_int = tot_isr = tot_net = 0.0
        for s in sorted(investment_summaries, key=lambda item: item["calendarMonth"]):
            dep = float(s.get("depositsMxn", 0.0))
            wdr = float(s.get("withdrawalsMxn", 0.0))
            rb = float(s.get("bonddiaYieldMxn", 0.0))
            re_ = float(s.get("enerfinYieldMxn", 0.0))
            inter = float(s.get("interestsMxn", 0.0))
            isr = float(s.get("isrWithheldMxn", 0.0))
            net_cobrado = round(rb + re_ + inter - isr, 2)

            tot_dep += dep
            tot_wdr += wdr
            tot_rb += rb
            tot_re += re_
            tot_int += inter
            tot_isr += isr
            tot_net += net_cobrado

            inv_rows.append(
                [
                    s["calendarMonth"],
                    round(float(s.get("openingBalanceMxn", 0.0)), 2),
                    round(dep, 2),
                    round(wdr, 2),
                    round(rb, 2),
                    round(re_, 2),
                    round(inter, 2),
                    round(isr, 2),
                    net_cobrado,
                    s.get("netPeriodReturnPct", ""),
                    round(float(s.get("closingBalanceMxn", 0.0)), 2),
                ]
            )
        inv_rows.append(
            [
                "TOTAL",
                inv_rows[0][1] if inv_rows else 0.0,
                round(tot_dep, 2),
                round(tot_wdr, 2),
                round(tot_rb, 2),
                round(tot_re, 2),
                round(tot_int, 2),
                round(tot_isr, 2),
                round(tot_net, 2),
                "",
                inv_rows[-1][10] if inv_rows else 0.0,
            ]
        )
        tables["Inversiones_NAFIN"] = (
            inv_headers,
            inv_rows,
            {1, 2, 3, 4, 5, 6, 7, 8, 10},
        )

    return tables


def _export_with_openpyxl(
    tables: dict[str, tuple[list[str], list[list[Any]], set[int]]],
    output_path: Path,
) -> None:
    import openpyxl  # type: ignore
    from openpyxl.styles import Alignment, Font, PatternFill  # type: ignore
    from openpyxl.utils import get_column_letter  # type: ignore

    wb = openpyxl.Workbook()
    # Elimina hoja vacía inicial
    default_ws = wb.active
    if default_ws is not None:
        wb.remove(default_ws)

    header_fill = PatternFill(start_color="1E3A8A", end_color="1E3A8A", fill_type="solid")
    header_font = Font(bold=True, color="FFFFFF")
    total_fill = PatternFill(start_color="EFF6FF", end_color="EFF6FF", fill_type="solid")
    total_font = Font(bold=True, color="0F172A")

    for sheet_name, (headers, rows, currency_cols) in tables.items():
        ws = wb.create_sheet(title=sheet_name[:31])
        ws.append(headers)
        for col_idx in range(1, len(headers) + 1):
            cell = ws.cell(row=1, column=col_idx)
            cell.fill = header_fill
            cell.font = header_font
            cell.alignment = Alignment(horizontal="center", vertical="center")

        for row in rows:
            ws.append(row)

        total_rows = len(rows) + 1
        for r_idx in range(2, total_rows + 1):
            is_total_row = ws.cell(row=r_idx, column=1).value == "TOTAL"
            for c_idx in range(1, len(headers) + 1):
                cell = ws.cell(row=r_idx, column=c_idx)
                if (c_idx - 1) in currency_cols and isinstance(cell.value, (int, float)):
                    cell.number_format = "$#,##0.00;-$#,##0.00;$0.00"
                if is_total_row:
                    cell.fill = total_fill
                    cell.font = total_font

        ws.freeze_panes = "A2"
        last_col = get_column_letter(len(headers))
        ws.auto_filter.ref = f"A1:{last_col}{max(total_rows, 1)}"

        # Ajuste automático de ancho de columnas
        for c_idx, header in enumerate(headers, start=1):
            max_len = len(str(header))
            for r in rows[:200]:
                val = r[c_idx - 1]
                max_len = max(max_len, len(str(val)))
            ws.column_dimensions[get_column_letter(c_idx)].width = min(max(max_len + 3, 12), 48)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(str(output_path))


def _col_letter(col_idx_1based: int) -> str:
    result = ""
    n = col_idx_1based
    while n > 0:
        n, rem = divmod(n - 1, 26)
        result = chr(65 + rem) + result
    return result


def _sheet_to_xml(
    headers: list[str],
    rows: list[list[Any]],
    currency_cols: set[int],
) -> str:
    """Genera XML válido de hoja OpenXML (respaldo nativo sin dependencias externas)."""
    xml_rows: list[str] = []
    all_rows = [headers, *rows]

    for r_idx, row in enumerate(all_rows, start=1):
        is_header = r_idx == 1
        is_total = not is_header and len(row) > 0 and row[0] == "TOTAL"
        cells_xml: list[str] = []
        for c_idx, value in enumerate(row, start=1):
            ref = f"{_col_letter(c_idx)}{r_idx}"
            if value is None or value == "":
                continue
            if isinstance(value, bool):
                style = ' s="1"' if is_header else (' s="3"' if is_total else "")
                cells_xml.append(
                    f'<c r="{ref}" t="inlineStr"{style}><is><t>{xml_escape(str(value))}</t></is></c>'
                )
            elif isinstance(value, (int, float)):
                if is_total and (c_idx - 1) in currency_cols:
                    style = ' s="4"'
                elif is_total:
                    style = ' s="3"'
                elif (c_idx - 1) in currency_cols:
                    style = ' s="2"'
                else:
                    style = ""
                cells_xml.append(f'<c r="{ref}"{style}><v>{value}</v></c>')
            else:
                style = ' s="1"' if is_header else (' s="3"' if is_total else "")
                safe_text = xml_escape(str(value))
                cells_xml.append(
                    f'<c r="{ref}" t="inlineStr"{style}><is><t>{safe_text}</t></is></c>'
                )
        xml_rows.append(f'<row r="{r_idx}">{"".join(cells_xml)}</row>')

    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        "<sheetViews><sheetView workbookViewId=\"0\">"
        '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
        "</sheetView></sheetViews>"
        f'<sheetData>{"".join(xml_rows)}</sheetData>'
        "</worksheet>"
    )


def _export_native_xlsx(
    tables: dict[str, tuple[list[str], list[list[Any]], set[int]]],
    output_path: Path,
) -> None:
    """Genera un archivo `.xlsx` OpenXML válido usando únicamente la biblioteca estándar."""
    sheet_names = [name[:31] for name in tables.keys()]

    content_types_sheets = "".join(
        f'<Override PartName="/xl/worksheets/sheet{i}.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        for i in range(1, len(sheet_names) + 1)
    )
    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/styles.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        f"{content_types_sheets}"
        "</Types>"
    )

    root_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="xl/workbook.xml"/>'
        "</Relationships>"
    )

    sheets_decl = "".join(
        f'<sheet name="{xml_escape(name)}" sheetId="{i}" r:id="rId{i}"/>'
        for i, name in enumerate(sheet_names, start=1)
    )
    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f"<sheets>{sheets_decl}</sheets>"
        "</workbook>"
    )

    wb_rels_items = "".join(
        f'<Relationship Id="rId{i}" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
        f'Target="worksheets/sheet{i}.xml"/>'
        for i in range(1, len(sheet_names) + 1)
    )
    styles_rel_id = len(sheet_names) + 1
    wb_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f"{wb_rels_items}"
        f'<Relationship Id="rId{styles_rel_id}" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
        'Target="styles.xml"/>'
        "</Relationships>"
    )

    # Estilos: 0=normal, 1=encabezado negrita azul, 2=moneda, 3=total negrita, 4=total moneda
    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<numFmts count="1">'
        '<numFmt numFmtId="164" formatCode="$#,##0.00;-$#,##0.00;$0.00"/>'
        "</numFmts>"
        '<fonts count="3">'
        '<font><sz val="11"/><name val="Calibri"/></font>'
        '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>'
        '<font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>'
        "</fonts>"
        '<fills count="4">'
        '<fill><patternFill patternType="none"/></fill>'
        '<fill><patternFill patternType="gray125"/></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FF1E3A8A"/></patternFill></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FFEFF6FF"/></patternFill></fill>'
        "</fills>"
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        '<cellXfs count="5">'
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
        '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>'
        '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
        '<xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1"/>'
        '<xf numFmtId="164" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyNumberFormat="1"/>'
        "</cellXfs>"
        "</styleSheet>"
    )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml)
        zf.writestr("_rels/.rels", root_rels_xml)
        zf.writestr("xl/workbook.xml", workbook_xml)
        zf.writestr("xl/_rels/workbook.xml.rels", wb_rels_xml)
        zf.writestr("xl/styles.xml", styles_xml)
        for idx, (_name, (headers, rows, currency_cols)) in enumerate(tables.items(), start=1):
            zf.writestr(f"xl/worksheets/sheet{idx}.xml", _sheet_to_xml(headers, rows, currency_cols))


def export_consolidated_to_excel(
    input_json: Path,
    output_xlsx: Path,
    categories_path: Path = DEFAULT_CATEGORIES_PATH,
    currency: str | None = None,
    include_payments: bool = True,
) -> tuple[str, int]:
    """Exporta un `consolidado.json` a `.xlsx` devolviendo `(backend_usado, num_hojas)`."""
    dataset = json.loads(input_json.read_text(encoding="utf-8"))
    tables = build_workbook_tables(
        dataset=dataset,
        categories_path=categories_path,
        currency=currency,
        include_payments=include_payments,
    )
    try:
        import openpyxl  # noqa: F401  # type: ignore

        _export_with_openpyxl(tables, output_xlsx)
        return "openpyxl", len(tables)
    except ImportError:
        _export_native_xlsx(tables, output_xlsx)
        return "native-openxml", len(tables)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Exporta el JSON consolidado de finanzas-consolidador a un libro Excel (.xlsx)."
    )
    parser.add_argument(
        "--input",
        type=Path,
        required=True,
        help="Ruta al JSON consolidado (ej. data_local/processed/consolidado.json).",
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Ruta de salida del archivo Excel (ej. data_local/processed/consolidado.xlsx).",
    )
    parser.add_argument(
        "--categories",
        type=Path,
        default=DEFAULT_CATEGORIES_PATH,
        help="Ruta a config/categories.json para etiquetas legibles.",
    )
    parser.add_argument(
        "--currency",
        choices=("MXN", "USD"),
        default=None,
        help="Moneda para la matriz Subcategoria_vs_Mes (por defecto la moneda base del JSON).",
    )
    parser.add_argument(
        "--exclude-payments",
        action="store_true",
        help="Omite pagos a tarjeta de la hoja `Movimientos`.",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    backend, sheet_count = export_consolidated_to_excel(
        input_json=args.input,
        output_xlsx=args.output,
        categories_path=args.categories,
        currency=args.currency,
        include_payments=not args.exclude_payments,
    )
    print(
        f"Excel generado en {args.output} ({sheet_count} hojas, motor: {backend})."
    )


if __name__ == "__main__":
    main()
