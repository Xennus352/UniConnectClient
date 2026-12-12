'use client';

// ============================================================================
// components/shared/ExportPreviewModal.tsx
//
// The generic "preview before you download" modal used by every Excel export
// in the admin area.
//
// It renders the very same sheet models that are written into the workbook
// (`components/shared/excelExport.ts`), so the admin sees the real content —
// not a mock-up — before anything is downloaded.
//
//   • "Cancel"        → closes the modal, nothing is exported
//   • "Export Excel" → writes the .xlsx and downloads it
// ============================================================================

import React, { useMemo, useState } from 'react';
import { Download, FileSpreadsheet, X } from 'lucide-react';
import {
  buildSheetPreview,
  rolePreviewStyle,
  type ExportSheetModel,
} from '@/components/shared/excelExport';

export interface ExportPreviewSheet {
  name: string;
  model: ExportSheetModel;
}

interface ExportPreviewModalProps {
  /** Heading of the modal, e.g. "Export preview". */
  title: string;
  /** One-line description shown under the heading. */
  subtitle: string;
  /** Name of the file that will be downloaded. */
  fileName: string;
  /** The sheets of the workbook, in the order they appear in the file. */
  sheets: ExportPreviewSheet[];
  /** Extra information shown in the footer (left of the buttons). */
  footerNote?: string;
  /** True while the workbook is being written. */
  exporting: boolean;
  /** Close the preview without exporting. */
  onCancel: () => void;
  /** Build the workbook and download it. */
  onConfirm: () => void;
}

export default function ExportPreviewModal({
  title,
  subtitle,
  fileName,
  sheets,
  footerNote,
  exporting,
  onCancel,
  onConfirm,
}: ExportPreviewModalProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const active = sheets[Math.min(activeIndex, sheets.length - 1)] ?? sheets[0];
  const preview = useMemo(
    () => (active ? buildSheetPreview(active.model, 18, 10) : null),
    [active]
  );

  if (!active || !preview) return null;

  return (
    <dialog
      className="modal modal-open z-[999]"
      open
      onCancel={(e) => {
        e.preventDefault();
        if (!exporting) onCancel();
      }}
    >
      <div
        className="modal-box w-[96vw] max-w-6xl"
        style={{
          borderRadius: 'var(--radius-lg)',
          border: '1px solid var(--surface-border)',
          boxShadow: 'var(--shadow-lg)',
          padding: 0,
          overflow: 'hidden',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '16px 20px',
            borderBottom: '1px solid var(--surface)',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
              style={{ background: 'linear-gradient(135deg, var(--primary), var(--primary-dark))', color: '#fff' }}
            >
              <FileSpreadsheet size={17} />
            </div>
            <div className="min-w-0">
              <div className="truncate font-semibold" style={{ color: 'var(--accent)', fontSize: 15 }}>
                {title}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-light)' }}>
                {subtitle} · {sheets.length} sheet{sheets.length === 1 ? '' : 's'}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={exporting}
            className="btn btn-ghost btn-circle btn-sm"
            title="Close preview"
          >
            <X size={16} />
          </button>
        </div>

        {/* Sheet switcher */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '10px 20px',
            borderBottom: '1px solid var(--surface)',
            overflowX: 'auto',
          }}
        >
          <div role="tablist" className="tabs tabs-box tabs-sm">
            {sheets.map((sheet, index) => (
              <button
                key={sheet.name}
                role="tab"
                type="button"
                className={`tab whitespace-nowrap ${index === activeIndex ? 'tab-active' : ''}`}
                onClick={() => setActiveIndex(index)}
              >
                {sheet.name}
              </button>
            ))}
          </div>
        </div>

        {/* Preview body */}
        <div style={{ padding: '14px 20px', maxHeight: '56vh', overflow: 'auto' }}>
          <div className="overflow-x-auto">
            <table className="table table-xs" style={{ borderCollapse: 'separate', borderSpacing: 0 }}>
              <tbody>
                {preview.rows.map((row, r) => (
                  <tr key={`r-${r}`}>
                    {row.map((cell, c) => (
                      <td
                        key={`c-${r}-${c}`}
                        colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}
                        rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                        style={{
                          ...rolePreviewStyle(cell.role),
                          whiteSpace: 'pre-line',
                          padding: '7px 9px',
                          border: '1px solid var(--surface-border)',
                          verticalAlign: 'middle',
                          minWidth: 92,
                          maxWidth: 220,
                          overflow: 'hidden',
                        }}
                      >
                        {cell.value}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(preview.hiddenRows > 0 || preview.hiddenCols > 0) && (
            <p style={{ fontSize: 11.5, color: 'var(--text-lighter)', marginTop: 10 }}>
              Preview truncated — the exported sheet contains {preview.totalRows} rows ×{' '}
              {preview.totalCols} columns
              {preview.hiddenRows > 0 ? ` (${preview.hiddenRows} more rows)` : ''}
              {preview.hiddenCols > 0 ? ` (${preview.hiddenCols} more columns)` : ''}.
            </p>
          )}
        </div>

        {/* Footer */}
        <div
          className="modal-action"
          style={{
            margin: 0,
            padding: '14px 20px',
            borderTop: '1px solid var(--surface)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ fontSize: 11.5, color: 'var(--text-lighter)', minWidth: 0 }}>
            <div className="truncate" style={{ fontFamily: 'Consolas, Menlo, monospace' }}>
              {fileName}
            </div>
            {footerNote && <div style={{ marginTop: 2 }}>{footerNote}</div>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={onCancel}
              disabled={exporting}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-sm gap-1.5 border-none text-white"
              onClick={onConfirm}
              disabled={exporting}
              style={{
                background: 'linear-gradient(var(--primary), var(--primary-dark))',
                opacity: exporting ? 0.6 : 1,
              }}
            >
              <Download size={14} /> {exporting ? 'Exporting…' : 'Export Excel'}
            </button>
          </div>
        </div>
      </div>
      <form method="dialog" className="modal-backdrop">
        <button type="button" onClick={onCancel} disabled={exporting} aria-label="Cancel export" />
      </form>
    </dialog>
  );
}
