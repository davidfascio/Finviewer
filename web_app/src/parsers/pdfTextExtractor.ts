/**
 * Extractor de texto PDF 100% client-side usando `pdfjs-dist` (cargado bajo demanda).
 * Reconstruye líneas visuales ordenadas por coordenadas `(y, x)` para preservar columnas
 * de estados de cuenta de Chase y BBVA.
 */

export interface PositionedItem {
  str: string;
  x: number;
  y: number;
  width: number;
}

export interface VisualLine {
  y: number;
  items: PositionedItem[];
}

export interface ExtractedPdfDocument {
  text: string;
  pages: VisualLine[][];
}

export function groupItemsIntoVisualLines(items: PositionedItem[]): VisualLine[] {
  const lines: VisualLine[] = [];
  const yTolerance = 2.6;

  for (const item of items) {
    if (!item.str || !item.str.trim()) {
      continue;
    }
    let targetLine: VisualLine | undefined;
    for (const line of lines) {
      if (Math.abs(line.y - item.y) <= yTolerance) {
        targetLine = line;
        break;
      }
    }
    if (!targetLine) {
      targetLine = { y: item.y, items: [] };
      lines.push(targetLine);
    }
    targetLine.items.push(item);
  }

  // En PDF el eje Y crece hacia arriba, así que ordenamos descendente por Y.
  lines.sort((a, b) => b.y - a.y);

  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    // Elimina duplicados de "faux bold" (PDFs de Chase imprimen encabezados dos veces en la misma x).
    const dedupedItems: PositionedItem[] = [];
    for (const item of line.items) {
      const prev = dedupedItems[dedupedItems.length - 1];
      if (prev && prev.str === item.str && Math.abs(item.x - prev.x) <= 1.8) {
        continue;
      }
      dedupedItems.push(item);
    }
    line.items = dedupedItems;
  }

  return lines;
}

export function visualLinesToText(lines: VisualLine[]): string {
  const outputLines: string[] = [];
  for (const line of lines) {
    const dedupedItems = line.items;
    let lineText = '';
    let prevRight = 0;

    for (let i = 0; i < dedupedItems.length; i += 1) {
      const current = dedupedItems[i];
      const token = current.str;
      if (i === 0) {
        lineText = token;
      } else {
        const gap = current.x - prevRight;
        if (gap > 14) {
          lineText += '   ' + token;
        } else if (gap > 1.8) {
          lineText += ' ' + token;
        } else {
          // Evita pegar tokens cuando no hay espacio explícito pero sí separación leve
          const needsSpace =
            gap > 0.5 &&
            !lineText.endsWith(' ') &&
            !token.startsWith(' ') &&
            !/[.,$/-]$/.test(lineText) &&
            !/^[.,%]/.test(token);
          lineText += (needsSpace ? ' ' : '') + token;
        }
      }
      prevRight = current.x + Math.max(current.width, 0);
    }

    outputLines.push(lineText.trimEnd());
  }

  return outputLines.join('\n');
}

export function reconstructLinesFromTextItems(items: PositionedItem[]): string {
  return visualLinesToText(groupItemsIntoVisualLines(items));
}

let pdfjsWorkerConfigured = false;

export async function extractDocumentFromPdfBuffer(
  data: ArrayBuffer | Uint8Array,
): Promise<ExtractedPdfDocument> {
  const pdfjsLib = await import('pdfjs-dist');

  if (!pdfjsWorkerConfigured && typeof window !== 'undefined') {
    const workerModule = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
    pdfjsLib.GlobalWorkerOptions.workerSrc = workerModule.default;
    pdfjsWorkerConfigured = true;
  }

  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const loadingTask = pdfjsLib.getDocument({
    data: bytes,
    useSystemFonts: true,
    isEvalSupported: false,
  });

  const pdfDoc = await loadingTask.promise;
  const pageTexts: string[] = [];
  const pages: VisualLine[][] = [];

  for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum += 1) {
    const page = await pdfDoc.getPage(pageNum);
    const rotation = page.rotate ?? 0;
    const viewport = rotation !== 0 ? page.getViewport({ scale: 1 }) : null;
    const content = await page.getTextContent();
    const positioned: PositionedItem[] = [];

    for (const rawItem of content.items) {
      if ('str' in rawItem && Array.isArray(rawItem.transform) && rawItem.transform.length >= 6) {
        let x = Number(rawItem.transform[4]);
        let y = Number(rawItem.transform[5]);
        if (viewport) {
          const tx = pdfjsLib.Util.transform(viewport.transform, rawItem.transform);
          x = Number(tx[4]);
          y = viewport.height - Number(tx[5]);
        }
        positioned.push({
          str: rawItem.str,
          x,
          y,
          width: typeof rawItem.width === 'number' ? rawItem.width : 0,
        });
      }
    }

    const visualLines = groupItemsIntoVisualLines(positioned);
    pages.push(visualLines);
    pageTexts.push(visualLinesToText(visualLines));
  }

  await pdfDoc.destroy();
  return {
    text: pageTexts.join('\n'),
    pages,
  };
}

export async function extractTextFromPdfBuffer(data: ArrayBuffer | Uint8Array): Promise<string> {
  const doc = await extractDocumentFromPdfBuffer(data);
  return doc.text;
}
