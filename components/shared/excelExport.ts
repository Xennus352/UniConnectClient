// ============================================================================
// components/shared/excelExport.ts
//
// The generic Excel (.xlsx) export engine used by every "Export" feature in
// the admin area.
//
// It is deliberately split in two halves:
//
//   1. PURE — sheet models (`createSheet`, `setCell`, `setMergedCell`, …) and
//      the preview builder. No spreadsheet library is imported, so the models
//      can be built (and previewed) without pulling in a ~1 MB dependency.
//
//   2. WRITER — `buildWorkbook()` turns the models into a real workbook. The
//      spreadsheet library is *injected* by the caller, which lazy-loads it
//      only when the user actually clicks "Export Excel".
//
// A sheet model is deliberately dumb: rows of strings + a visual *role* per
// cell + merged ranges + column widths. The role drives both the Excel style
// and the on-screen preview, so the preview modal and the downloaded file can
// never drift apart.
// ============================================================================

import type { CSSProperties } from 'react';
import type * as XLSXNS from 'xlsx-js-style';

export type XlsxModule = typeof XLSXNS;

// ---------------------------------------------------------------------------
// Sheet model
// ---------------------------------------------------------------------------

export type ExportCellRole =
  | 'title'
  | 'subtitle'
  | 'gridHeader'
  | 'gridTime'
  | 'day'
  | 'course'
  | 'lab'
  | 'filler'
  | 'present'
  | 'absent'
  | 'empty'
  | 'metaLabel'
  | 'metaValue'
  | 'sectionTitle'
  | 'tableHeader'
  | 'tableCell';

export interface ExportMerge {
  s: { r: number; c: number };
  e: { r: number; c: number };
}

export interface ExportSheetModel {
  /** Row-major cell values. */
  aoa: string[][];
  /** Visual role per cell, keyed by `${row}:${col}` (0-based). */
  roles: Map<string, ExportCellRole>;
  /** Merged cell ranges. */
  merges: ExportMerge[];
  /** Column widths in characters. */
  colWidths: number[];
  /** Row heights in points. */
  rowHeights: number[];
}

export interface SheetState {
  aoa: string[][];
  roles: Map<string, ExportCellRole>;
  merges: ExportMerge[];
  colWidths: number[];
  rowHeights: number[];
}

export const createSheet = (): SheetState => ({
  aoa: [],
  roles: new Map(),
  merges: [],
  colWidths: [],
  rowHeights: [],
});

export const setCell = (
  sheet: SheetState,
  row: number,
  col: number,
  value: string,
  role: ExportCellRole
): void => {
  while (sheet.aoa.length <= row) sheet.aoa.push([]);
  const cells = sheet.aoa[row];
  while (cells.length <= col) cells.push('');
  cells[col] = value;
  sheet.roles.set(`${row}:${col}`, role);
};

/** Write a value across a column range and merge it horizontally. */
export const setMergedCell = (
  sheet: SheetState,
  row: number,
  fromCol: number,
  toCol: number,
  value: string,
  role: ExportCellRole
): void => {
  setCell(sheet, row, fromCol, value, role);
  for (let c = fromCol + 1; c <= toCol; c += 1) setCell(sheet, row, c, '', role);
  if (toCol > fromCol) {
    sheet.merges.push({ s: { r: row, c: fromCol }, e: { r: row, c: toCol } });
  }
};

export const setWidths = (sheet: SheetState, widths: number[]): void => {
  for (let c = 0; c < widths.length; c += 1) sheet.colWidths[c] = widths[c];
};

export const setHeight = (sheet: SheetState, row: number, points: number): void => {
  sheet.rowHeights[row] = points;
};

/** Freeze the mutable sheet state into an immutable model. */
export const toSheetModel = (sheet: SheetState): ExportSheetModel => ({
  aoa: sheet.aoa,
  roles: sheet.roles,
  merges: sheet.merges,
  colWidths: sheet.colWidths,
  rowHeights: sheet.rowHeights,
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Excel forbids `[]:*?/\` in sheet names and caps them at 31 characters. */
export const safeSheetName = (raw: string, fallback: string): string => {
  const cleaned = String(raw ?? '').replace(/[[\]:*?/\\]/g, ' ').trim();
  return (cleaned || fallback).slice(0, 31);
};

/** Build a safe, descriptive download name: `prefix_part_part.xlsx`. */
export const exportFileName = (prefix: string, parts: Array<string | number | null | undefined>): string => {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  const segments = [safe(prefix), ...parts.map((p) => safe(String(p ?? '')))].filter(Boolean);
  return `${segments.join('_')}.xlsx`;
};

// ---------------------------------------------------------------------------
// Palette + Excel styles
// ---------------------------------------------------------------------------

export const PALETTE = {
  accent: '2872A0',
  accentDark: '1F5C86',
  headerBg: 'DCE9F5',
  lunchBg: 'FDF3D8',
  courseBg: 'E8F1FA',
  labBg: 'E2F6EE',
  fillerBg: 'F3EDFC',
  presentBg: 'E2F6EE',
  absentBg: 'FDE8E8',
  emptyBg: 'F6F8FA',
  border: 'B7C6D4',
  text: '1B2A38',
  muted: '5A6B7B',
};

const THIN_BORDER = {
  top: { style: 'thin', color: { rgb: PALETTE.border } },
  bottom: { style: 'thin', color: { rgb: PALETTE.border } },
  left: { style: 'thin', color: { rgb: PALETTE.border } },
  right: { style: 'thin', color: { rgb: PALETTE.border } },
} as const;

export const roleStyle = (role: ExportCellRole): XLSXNS.CellStyle => {
  switch (role) {
    case 'title':
      return {
        font: { bold: true, sz: 15, color: { rgb: 'FFFFFF' }, name: 'Calibri' },
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.accentDark } },
        alignment: { horizontal: 'left', vertical: 'center' },
      };
    case 'subtitle':
      return {
        font: { italic: true, sz: 10, color: { rgb: PALETTE.muted } },
        alignment: { horizontal: 'left', vertical: 'center' },
      };
    case 'gridHeader':
      return {
        font: { bold: true, sz: 11, color: { rgb: PALETTE.accentDark } },
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.headerBg } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: THIN_BORDER,
      };
    case 'gridTime':
      return {
        font: { sz: 9, color: { rgb: PALETTE.muted } },
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.headerBg } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: THIN_BORDER,
      };
    case 'day':
      return {
        font: { bold: true, sz: 11, color: { rgb: PALETTE.accentDark } },
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.headerBg } },
        alignment: { horizontal: 'left', vertical: 'center' },
        border: THIN_BORDER,
      };
    case 'course':
      return {
        font: { bold: true, sz: 11, color: { rgb: PALETTE.accentDark } },
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.courseBg } },
        alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
        border: THIN_BORDER,
      };
    case 'lab':
      return {
        font: { bold: true, sz: 11, color: { rgb: '047857' } },
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.labBg } },
        alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
        border: THIN_BORDER,
      };
    case 'filler':
      return {
        font: { bold: true, sz: 10, color: { rgb: '6D28D9' } },
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.fillerBg } },
        alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
        border: THIN_BORDER,
      };
    case 'present':
      return {
        font: { bold: true, sz: 11, color: { rgb: '047857' } },
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.presentBg } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: THIN_BORDER,
      };
    case 'absent':
      return {
        font: { bold: true, sz: 11, color: { rgb: '991B1B' } },
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.absentBg } },
        alignment: { horizontal: 'center', vertical: 'center' },
        border: THIN_BORDER,
      };
    case 'empty':
      return {
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.emptyBg } },
        border: THIN_BORDER,
      };
    case 'metaLabel':
      return {
        font: { bold: true, sz: 11, color: { rgb: PALETTE.accentDark } },
        alignment: { horizontal: 'left', vertical: 'center' },
        border: THIN_BORDER,
      };
    case 'metaValue':
      return {
        font: { sz: 11, color: { rgb: PALETTE.text } },
        alignment: { horizontal: 'left', vertical: 'center' },
        border: THIN_BORDER,
      };
    case 'sectionTitle':
      return {
        font: { bold: true, sz: 12, color: { rgb: PALETTE.accentDark } },
        alignment: { horizontal: 'left', vertical: 'center' },
      };
    case 'tableHeader':
      return {
        font: { bold: true, sz: 10.5, color: { rgb: 'FFFFFF' } },
        fill: { patternType: 'solid', fgColor: { rgb: PALETTE.accent } },
        alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
        border: THIN_BORDER,
      };
    case 'tableCell':
    default:
      return {
        font: { sz: 10.5, color: { rgb: PALETTE.text } },
        alignment: { horizontal: 'left', vertical: 'center', wrapText: true },
        border: THIN_BORDER,
      };
  }
};

export const toWorksheet = (XLSX: XlsxModule, model: ExportSheetModel): XLSXNS.WorkSheet => {
  const ws = XLSX.utils.aoa_to_sheet(model.aoa) as XLSXNS.WorkSheet;
  if (model.merges.length > 0) ws['!merges'] = model.merges;
  if (model.colWidths.length > 0) {
    ws['!cols'] = model.colWidths.map((wch) => ({ wch }));
  }
  if (model.rowHeights.length > 0) {
    ws['!rows'] = model.rowHeights.map((hpt) => (hpt ? { hpt } : {}));
  }
  for (const [key, role] of model.roles) {
    const [row, col] = key.split(':').map(Number);
    const address = XLSX.utils.encode_cell({ r: row, c: col });
    const cell = ws[address] ?? { t: 's', v: '' };
    cell.s = roleStyle(role);
    ws[address] = cell;
  }
  return ws;
};

// ---------------------------------------------------------------------------
// Workbook writer (spreadsheet library injected by the caller)
// ---------------------------------------------------------------------------

export interface ExportWorkbookProps {
  Title: string;
  Subject: string;
  Author?: string;
  CreatedDate?: Date;
}

/**
 * Assemble a workbook from a list of sheet models. The spreadsheet library is
 * injected so the caller controls when (and whether) the heavy dependency is
 * loaded.
 */
export const buildWorkbook = (
  XLSX: XlsxModule,
  sheets: Array<{ name: string; model: ExportSheetModel }>,
  props: ExportWorkbookProps
): XLSXNS.WorkBook => {
  const workbook = XLSX.utils.book_new();
  workbook.Props = {
    Title: props.Title,
    Subject: props.Subject,
    Author: props.Author ?? 'UniConnect',
    CreatedDate: props.CreatedDate ?? new Date(),
  };

  const used = new Set<string>();
  for (const entry of sheets) {
    let name = safeSheetName(entry.name, 'Sheet');
    let counter = 2;
    while (used.has(name)) {
      const suffix = ` (${counter})`;
      name = safeSheetName(`${entry.name.slice(0, 31 - suffix.length)}${suffix}`, 'Sheet');
      counter += 1;
    }
    used.add(name);
    XLSX.utils.book_append_sheet(workbook, toWorksheet(XLSX, entry.model), name);
  }

  return workbook;
};

// ---------------------------------------------------------------------------
// Browser download
// ---------------------------------------------------------------------------

/**
 * Lazy-load the spreadsheet library.
 *
 * It is ~1 MB, so it is only pulled in when the user actually clicks
 * "Export Excel" — never for the preview.
 */
export const loadSpreadsheet = async (): Promise<XlsxModule> => {
  const imported = await import('xlsx-js-style');
  return ((imported as { default?: XlsxModule }).default ?? imported) as XlsxModule;
};

/**
 * Write the workbook and hand it to the browser as a download.
 * Must be called from a user gesture (a click handler).
 */
export const downloadWorkbook = (
  XLSX: XlsxModule,
  workbook: XLSXNS.WorkBook,
  fileName: string
): void => {
  const bytes = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([bytes], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoke on the next tick — revoking immediately can cancel the download.
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
};

// ---------------------------------------------------------------------------
// Preview
//
// The preview renders the very same sheet models that are written into the
// workbook, so what the admin sees in the modal is what lands in the file.
// ---------------------------------------------------------------------------

export interface PreviewCell {
  value: string;
  role: ExportCellRole;
  colSpan: number;
  rowSpan: number;
}

export interface SheetPreview {
  /** Visible rows (already trimmed to the preview window). */
  rows: PreviewCell[][];
  /** Size of the real sheet. */
  totalRows: number;
  totalCols: number;
  /** How much of the sheet is not shown in the preview. */
  hiddenRows: number;
  hiddenCols: number;
}

/**
 * Turn a sheet model into a renderable preview. Merged ranges become
 * `colSpan` / `rowSpan` so the preview keeps the shape of the real sheet.
 */
export const buildSheetPreview = (
  model: ExportSheetModel,
  maxRows = 18,
  maxCols = 10
): SheetPreview => {
  const spans = new Map<string, { colSpan: number; rowSpan: number }>();
  const covered = new Set<string>();
  for (const merge of model.merges) {
    spans.set(`${merge.s.r}:${merge.s.c}`, {
      colSpan: merge.e.c - merge.s.c + 1,
      rowSpan: merge.e.r - merge.s.r + 1,
    });
    for (let r = merge.s.r; r <= merge.e.r; r += 1) {
      for (let c = merge.s.c; c <= merge.e.c; c += 1) {
        if (r !== merge.s.r || c !== merge.s.c) covered.add(`${r}:${c}`);
      }
    }
  }

  const totalRows = model.aoa.length;
  const totalCols = model.aoa.reduce((n, row) => Math.max(n, row.length), 0);
  const rowLimit = Math.min(totalRows, maxRows);
  const colLimit = Math.min(totalCols, maxCols);

  const rows: PreviewCell[][] = [];
  for (let r = 0; r < rowLimit; r += 1) {
    const cells: PreviewCell[] = [];
    for (let c = 0; c < colLimit; c += 1) {
      if (covered.has(`${r}:${c}`)) continue;
      const span = spans.get(`${r}:${c}`);
      cells.push({
        value: model.aoa[r]?.[c] ?? '',
        role: model.roles.get(`${r}:${c}`) ?? 'tableCell',
        colSpan: span ? Math.min(span.colSpan, colLimit - c) : 1,
        rowSpan: span ? Math.min(span.rowSpan, rowLimit - r) : 1,
      });
    }
    rows.push(cells);
  }

  return {
    rows,
    totalRows,
    totalCols,
    hiddenRows: totalRows - rowLimit,
    hiddenCols: totalCols - colLimit,
  };
};

// ---------------------------------------------------------------------------
// Preview styling
//
// The preview colours come from the SAME palette as the Excel styles, so the
// modal looks like the workbook it produces.
// ---------------------------------------------------------------------------

export const rolePreviewStyle = (role: ExportCellRole): CSSProperties => {
  switch (role) {
    case 'title':
      return {
        background: '#1F5C86',
        color: '#FFFFFF',
        fontWeight: 800,
        fontSize: 14,
        textAlign: 'left',
      };
    case 'subtitle':
      return {
        color: '#5A6B7B',
        fontSize: 11.5,
        fontStyle: 'italic',
        textAlign: 'left',
      };
    case 'gridHeader':
      return {
        background: '#DCE9F5',
        color: '#1F5C86',
        fontWeight: 800,
        fontSize: 11,
        textAlign: 'center',
        textTransform: 'uppercase',
        letterSpacing: '0.3px',
      };
    case 'gridTime':
      return {
        background: '#DCE9F5',
        color: '#5A6B7B',
        fontSize: 10,
        textAlign: 'center',
      };
    case 'day':
      return {
        background: '#DCE9F5',
        color: '#1F5C86',
        fontWeight: 700,
        fontSize: 11.5,
        textAlign: 'left',
      };
    case 'course':
      return {
        background: '#E8F1FA',
        color: '#1F5C86',
        fontWeight: 700,
        fontSize: 11,
        textAlign: 'center',
      };
    case 'lab':
      return {
        background: '#E2F6EE',
        color: '#047857',
        fontWeight: 700,
        fontSize: 11,
        textAlign: 'center',
      };
    case 'filler':
      return {
        background: '#F3EDFC',
        color: '#6D28D9',
        fontWeight: 700,
        fontSize: 10.5,
        textAlign: 'center',
      };
    case 'present':
      return {
        background: '#E2F6EE',
        color: '#047857',
        fontWeight: 800,
        fontSize: 11,
        textAlign: 'center',
      };
    case 'absent':
      return {
        background: '#FDE8E8',
        color: '#991B1B',
        fontWeight: 800,
        fontSize: 11,
        textAlign: 'center',
      };
    case 'empty':
      return {
        background: '#F6F8FA',
      };
    case 'metaLabel':
      return {
        color: '#1F5C86',
        fontWeight: 700,
        fontSize: 11,
        textAlign: 'left',
      };
    case 'metaValue':
      return {
        color: '#1B2A38',
        fontSize: 11,
        textAlign: 'left',
      };
    case 'sectionTitle':
      return {
        color: '#1F5C86',
        fontWeight: 800,
        fontSize: 12,
        textAlign: 'left',
      };
    case 'tableHeader':
      return {
        background: '#2872A0',
        color: '#FFFFFF',
        fontWeight: 700,
        fontSize: 10.5,
        textAlign: 'center',
      };
    case 'tableCell':
    default:
      return {
        color: '#1B2A38',
        fontSize: 11,
        textAlign: 'left',
      };
  }
};
