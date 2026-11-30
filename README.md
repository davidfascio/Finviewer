# Finviewer (`finanzas-consolidador`)

Aplicación personal, autogestionada y sin servidor dedicado para consolidar estados de cuenta PDF de **Amazon Chase** (crédito USD), **Tarjeta Oro BBVA** (crédito MXN) y **Cuenta Débito BBVA / Libretón Nómina** (MXN — Depósitos/Abonos y Retiros/Cargos), exportar reportes a Excel (`.xlsx`), sincronizar con **Google Drive** y analizar tendencias desde **Chromebook, PC o Android**.

---

## Reglas de negocio principales

- **Mes calendario real (`YYYY-MM`):** cada transacción se clasifica por su fecha real de operación (`transactionDate`), evitando que cargos de un mes previo listados en un corte posterior o remanentes del saldo anterior distorsionen las métricas.
- **Sin bolsas de cuadre:** no se fabrican partidas artificiales de ajuste ni redondeo.
- **Bruto vs. Neto trazable:** los reembolsos, devoluciones, créditos y bonificaciones (como Hot Sale BBVA) se contabilizan de forma explícita; los pagos a tarjeta (`BMOVIL.PAGO TDC`, `PAYMENT THANK YOU`, etc.) se excluyen del gasto bruto/neto.
- **Canales diferenciados:** separa explícitamente compras en línea vs. sucursal física (por ejemplo, **Costco** y **Walmart** en `Compras en Línea y Retail` frente a **Costco Sucursal Física**, **Walmart Sucursal Física** y **OXXO Sucursal Física** en `Supermercado y Despensa`).
- **Seguimiento de MSI:** separa compras nuevas del mes de parcialidades arrastradas, evita doble conteo de líneas informativas de diferimiento (`A 06 MSI`, `A 06 MESES S/I`, anualidad diferida) y reporta únicamente los planes vigentes con saldo pendiente al último corte.
- **Tipo de cambio:** preserva el `EXCHG RATE` exacto de Amazon Chase cuando existe cargo original en MXN y aplica `$17.70 MXN/USD` (`config/fx_config.json`) como tasa de referencia en el resto.

---

## Estructura del repositorio

```text
Finviewer/
├── .gitignore
├── README.md
├── docs/
│   └── CONTEXTO_PROYECTO.md
├── config/
│   ├── categories.json          # Catálogo de cuentas, categorías, subcategorías y reglas
│   └── fx_config.json           # Tipo de cambio de referencia (17.70 MXN/USD)
├── parser_python/
│   ├── parse_chase.py           # Extractor PDF/TXT para Amazon Chase (USD)
│   ├── parse_bbva.py            # Extractor PDF/TXT + tabla MSI para Tarjeta Oro BBVA (MXN)
│   ├── parse_bbva_debit.py      # Extractor PDF/TXT para Cuenta Débito BBVA (Depósitos/Abonos y Retiros/Cargos)
│   ├── parse_nafin.py           # Extractor PDF/TXT para Inversión NAFIN / CETESDirecto (Saldo, Rendimientos, Intereses, ISR)
│   ├── normalize.py             # Normalizador, deduplicador y consolidador a JSON
│   └── export_excel.py          # Exportador multi-hoja a .xlsx (openpyxl o OpenXML nativo)
├── drive_sync/
│   └── sync_drive.py            # Sincronización bidireccional con Google Drive API v3
├── data_local/                  # IGNORADO EN GIT (PDFs reales, JSON y XLSX sensibles)
│   ├── raw_pdfs/
│   │   ├── chase/Credit/
│   │   ├── bbva/Credit/
│   │   ├── bbva/Debit/
│   │   └── nafin/invest/
│   └── processed/
└── web_app/                     # Dashboard React + TypeScript + Vite (100% client-side)
    ├── index.html
    ├── package.json
    ├── tsconfig.json
    ├── vite.config.ts
    └── src/
        ├── App.tsx
        ├── types/finanzas.ts
        ├── utils/format.ts
        ├── data/categories.ts
        └── components/
```

---

## Requisitos e instalación

### 1. Entorno Python (parsers, Excel y Google Drive)
Se recomienda Python 3.11+ (funciona en Python 3.10+):

```bash
python3 -m venv .venv
source .venv/bin/activate

# Requerido para leer PDFs:
pip install pdfplumber

# Opcional (Excel con auto-filtros y ajuste de columnas; sin él usa generador OpenXML nativo):
pip install openpyxl

# Opcional (solo si usarás drive_sync/sync_drive.py):
pip install google-api-python-client google-auth-httplib2 google-auth-oauthlib
```

### 2. Entorno Web (`web_app`)
Requiere **Node.js 20 LTS** (o superior):

```bash
cd web_app
npm install
```

---

## Flujo de uso local

### 1. Colocar tus estados de cuenta PDF
Guarda tus PDFs dentro de `data_local/raw_pdfs/` (carpeta ignorada por Git):
- Amazon Chase (Crédito): `data_local/raw_pdfs/chase/Credit/`
- Tarjeta Oro BBVA (Crédito): `data_local/raw_pdfs/bbva/Credit/`
- Cuenta Débito BBVA (Libretón Nómina): `data_local/raw_pdfs/bbva/Debit/`

### 2. Extraer, consolidar y exportar a Excel

```bash
# 1) Extraer transacciones crudas
python3 parser_python/parse_chase.py \
  --input data_local/raw_pdfs/chase/Credit/ \
  --output data_local/processed/chase_credit_raw.json

python3 parser_python/parse_bbva.py \
  --input data_local/raw_pdfs/bbva/Credit/ \
  --output data_local/processed/bbva_credit_raw.json

python3 parser_python/parse_bbva_debit.py \
  --input data_local/raw_pdfs/bbva/Debit/ \
  --output data_local/processed/bbva_debit_raw.json

# 2) Consolidar en un solo JSON (puedes combinar crédito y débito o generarlos por separado)
python3 parser_python/normalize.py \
  --input data_local/processed/chase_credit_raw.json data_local/processed/bbva_credit_raw.json data_local/processed/bbva_debit_raw.json \
  --output data_local/processed/consolidado.json

# 3) Exportar libro Excel (5 hojas: Resumen_Mensual, Por_Subcategoria, Subcategoria_vs_Mes, Planes_MSI_Activos, Movimientos)
python3 parser_python/export_excel.py \
  --input data_local/processed/consolidado.json \
  --output data_local/processed/consolidado.xlsx
```

*(Para depurar un PDF nuevo sin exponer datos, ambos parsers soportan `--dump-text`).*

### 3. Abrir el dashboard web

```bash
cd web_app
npm run dev
```

Abre `http://localhost:5173` y arrastra `data_local/processed/consolidado.json` (todo se procesa localmente en tu navegador, sin enviar datos a ningún servidor).

**Funciones del dashboard:**
- Selector de tema **Claro / Oscuro** y moneda **MXN / USD**.
- Filtro por tarjeta (**Todas / Amazon Chase / BBVA Oro**) y **rango de meses (`De X a Y`)**.
- Limpieza automática al cargar un nuevo JSON + botón manual **Limpiar datos**.
- **Tendencia por mes calendario real** (ancho completo), **Gráfica de pastel por subcategoría**, **Gasto por subcategoría vs. Tiempo**, **Planes activos MSI** en lista colapsable ordenados por antigüedad, y **Detalle de movimientos** con barra de totales dinámicos (`Total cargos`, `Total abonos` y `Diferencia en lista`).

---

## Configuración de Google Drive (`drive_sync/sync_drive.py`)

Para usar `pull`, `push` o `sync` necesitas credenciales de Google Cloud (ya ignoradas en `.gitignore`).

### Opción A: Uso local con OAuth2 (`credentials.json`)
1. Entra a [Google Cloud Console](https://console.cloud.google.com/) y crea (o selecciona) un proyecto.
2. En **APIs & Services → Library**, busca y habilita **Google Drive API**.
3. En **APIs & Services → OAuth consent screen** (o *Google Auth Platform*):
   - Elige tipo **External** (para cuenta personal de Gmail), completa nombre de app y correo.
   - En **Audience / Test users**, agrega tu propio correo de Google.
4. En **Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Desktop app**.
   - Descarga el archivo JSON y guárdalo en la raíz del repositorio como:
     ```text
     /home/davidgarcia/personal/Finviewer/credentials.json
     ```
5. Verifica el estado y haz una prueba en seco (se abrirá el navegador la primera vez para autorizar y se creará `token.json` automáticamente):
   ```bash
   python3 drive_sync/sync_drive.py status
   python3 drive_sync/sync_drive.py sync --dry-run
   ```

### Opción B: Automatización desatendida (GitHub Actions / Service Account)
1. Crea una **Service Account** en Google Cloud Console, genera su llave JSON y guárdala como `service_account.json` (o en el secreto `GOOGLE_SERVICE_ACCOUNT_JSON`).
2. Comparte tu carpeta raíz `Finviewer` en Google Drive con el correo de la Service Account (permiso de **Editor**) y define su ID en `.env`:
   ```bash
   DRIVE_ROOT_FOLDER_ID=tu_folder_id_aqui
   ```

### Estructura en Google Drive y comandos disponibles
```text
Finviewer/
├── raw_pdfs/
│   ├── chase/Credit/*.pdf
│   └── bbva/Credit/*.pdf
└── processed/
    ├── consolidado.json
    └── consolidado.xlsx
```

```bash
python3 drive_sync/sync_drive.py status              # Diagnóstico local
python3 drive_sync/sync_drive.py pull                # Bajar PDFs nuevos desde Drive
python3 drive_sync/sync_drive.py push                # Subir consolidado.json y consolidado.xlsx
python3 drive_sync/sync_drive.py sync                # Flujo completo: pull -> parsers -> normalize -> excel -> push
```

---

## Personalización

- **Categorías, subcategorías y palabras clave:** edita `config/categories.json` y vuelve a ejecutar `normalize.py` (el dashboard lee ese mismo archivo automáticamente).
- **Tipo de cambio de referencia:** edita `referenceFxRateMxnPerUsd` en `config/fx_config.json`.

---

## Seguridad y privacidad

Nunca subas a Git tus estados de cuenta ni credenciales. El archivo `.gitignore` excluye por defecto:
- `data_local/`, `*.pdf`, `*.xlsx`, `*.xls`, `*.csv`
- `.env`, `.env.*`, `credentials.json`, `token.json`, `service_account*.json`, `*.pem`, `*.key`
- `.venv/`, `__pycache__/`, `web_app/node_modules/`, `web_app/dist/`
