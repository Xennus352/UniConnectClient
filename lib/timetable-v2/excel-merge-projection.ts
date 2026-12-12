import * as XLSX from 'xlsx-js-style';

export interface MergeRange {
  s: { r: number; c: number };
  e: { r: number; c: number };
}

export type LogicalCellSource = 'EXPLICIT' | 'MERGED_ANCHOR' | 'MERGED_INHERITED' | 'BLANK';

export interface LogicalCell {
  rowIndex: number; // 0-based
  colIndex: number; // 0-based
  excelRowNumber: number; // 1-based
  address: string; // e.g. "B28"
  anchorAddress: string | null; // e.g. "B27" when merged
  source: LogicalCellSource;
  /** Authoritative value used by importer: anchor value for covered cells, raw value otherwise. */
  effectiveValue: string;
  /** Raw XML value stored at this exact coordinate (may be a hidden ghost value on covered cells). */
  rawValue: string;
  /** True when a covered (non-anchor) cell contained a non-empty hidden XML value that was suppressed. */
  hadGhostValue: boolean;
}

export interface LogicalProjectedRow {
  rowIndex: number; // 0-based
  excelRowNumber: number; // 1-based
  cells: LogicalCell[];
  /** Number of covered cells in this row that contained suppressed ghost XML values. */
  suppressedGhostCount: number;
  /** Diagnostic records of suppressed ghost values in this row. */
  suppressedGhosts: Array<{
    address: string;
    anchorAddress: string;
    colIndex: number;
    ghostValue: string;
    anchorValue: string;
  }>;
}

export interface LogicalWorksheetProjection {
  sheetName: string;
  totalRows: number;
  totalCols: number;
  mergeCount: number;
  projectionMs: number;
  totalGhostCellsSuppressed: number;
  rows: LogicalProjectedRow[];
}

function normalizeCellText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function encodeAddress(r: number, c: number): string {
  return XLSX.utils.encode_cell({ r, c });
}

/**
 * Phase 2.2 Merge-Aware Logical Row Projection.
 *
 * Transforms a SheetJS worksheet into logical rows BEFORE semantic parsing:
 * 1. Indexes all ws['!merges'] in O(total merged cells) — avoids O(rows * merges) scans.
 * 2. Preserves merge anchor (top-left) values as authoritative.
 * 3. Suppresses hidden/ghost XML values in covered (non-anchor) cells and resolves
 *    their effectiveValue strictly from the merge anchor.
 * 4. Preserves all explicit values in non-merged columns (such as continuation Meeting Type, PPS, SPW).
 * 5. Preserves 1-based Excel row numbers and A1 cell addresses for diagnostics.
 */
export function projectWorksheetLogicalRows(
  ws: XLSX.WorkSheet,
  sheetName: string,
): LogicalWorksheetProjection {
  const t0 = performance.now();
  const merges: MergeRange[] = (ws['!merges'] as MergeRange[] | undefined) ?? [];

  // Read raw 2D grid from SheetJS (preserving row indices via blankrows: true)
  const rawGrid = XLSX.utils.sheet_to_json<unknown[]>(ws, {
    header: 1,
    defval: '',
    blankrows: true,
  });

  // Determine bounding columns across all rows and merges
  let totalCols = 0;
  for (const row of rawGrid) {
    if (Array.isArray(row) && row.length > totalCols) totalCols = row.length;
  }
  let totalRows = rawGrid.length;
  for (const m of merges) {
    if (m.e.r + 1 > totalRows) totalRows = m.e.r + 1;
    if (m.e.c + 1 > totalCols) totalCols = m.e.c + 1;
  }

  // O(merged cells) lookup table: "r,c" -> MergeRange
  const mergeMap = new Map<string, MergeRange>();
  for (const m of merges) {
    for (let r = m.s.r; r <= m.e.r; r++) {
      for (let c = m.s.c; c <= m.e.c; c++) {
        mergeMap.set(`${r},${c}`, m);
      }
    }
  }

  let totalGhostCellsSuppressed = 0;
  const rows: LogicalProjectedRow[] = [];

  for (let r = 0; r < totalRows; r++) {
    const rawRow = rawGrid[r] ?? [];
    const cells: LogicalCell[] = [];
    const suppressedGhosts: LogicalProjectedRow['suppressedGhosts'] = [];

    for (let c = 0; c < totalCols; c++) {
      const address = encodeAddress(r, c);
      const rawValue = normalizeCellText(rawRow[c]);
      const merge = mergeMap.get(`${r},${c}`);

      if (!merge) {
        cells.push({
          rowIndex: r,
          colIndex: c,
          excelRowNumber: r + 1,
          address,
          anchorAddress: null,
          source: rawValue ? 'EXPLICIT' : 'BLANK',
          effectiveValue: rawValue,
          rawValue,
          hadGhostValue: false,
        });
        continue;
      }

      const isAnchor = r === merge.s.r && c === merge.s.c;
      const anchorAddress = encodeAddress(merge.s.r, merge.s.c);
      const anchorRaw = normalizeCellText((rawGrid[merge.s.r] ?? [])[merge.s.c]);

      if (isAnchor) {
        cells.push({
          rowIndex: r,
          colIndex: c,
          excelRowNumber: r + 1,
          address,
          anchorAddress,
          source: 'MERGED_ANCHOR',
          effectiveValue: anchorRaw,
          rawValue,
          hadGhostValue: false,
        });
      } else {
        const hadGhostValue = rawValue.length > 0;
        if (hadGhostValue) {
          totalGhostCellsSuppressed++;
          suppressedGhosts.push({
            address,
            anchorAddress,
            colIndex: c,
            ghostValue: rawValue,
            anchorValue: anchorRaw,
          });
        }
        cells.push({
          rowIndex: r,
          colIndex: c,
          excelRowNumber: r + 1,
          address,
          anchorAddress,
          source: 'MERGED_INHERITED',
          effectiveValue: anchorRaw,
          rawValue,
          hadGhostValue,
        });
      }
    }

    rows.push({
      rowIndex: r,
      excelRowNumber: r + 1,
      cells,
      suppressedGhostCount: suppressedGhosts.length,
      suppressedGhosts,
    });
  }

  return {
    sheetName,
    totalRows,
    totalCols,
    mergeCount: merges.length,
    projectionMs: Number((performance.now() - t0).toFixed(2)),
    totalGhostCellsSuppressed,
    rows,
  };
}
