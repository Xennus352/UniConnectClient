'use client';

// ============================================================================
// components/shared/RollCallExportButton.tsx
//
// Self-contained Excel export for one live Roll Call session.
//
// The button only OPENS the preview. Nothing is written to disk until the user
// presses "Export Excel" inside the preview modal; "Cancel" closes it without
// exporting.
// ============================================================================

import { useCallback, useMemo, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { toast } from 'sonner';
import {
  buildRollCallExportModel,
  rollCallExportFileName,
  rollCallExportSheetEntries,
  type RollCallExportContext,
  type RollCallExportSlot,
  type RollCallExportStudent,
} from '@/components/shared/rollcallExport';
import { buildWorkbook, downloadWorkbook, loadSpreadsheet } from '@/components/shared/excelExport';
import RollCallExportPreview from '@/components/shared/RollCallExportPreview';

export interface RollCallExportButtonProps {
  /** Context of the live session; `exportedAt` is stamped when the preview opens. */
  context: Omit<RollCallExportContext, 'exportedAt'> | null;
  students: RollCallExportStudent[];
  slots: RollCallExportSlot[];
  disabled?: boolean;
  title?: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

interface ExportSnapshot {
  context: RollCallExportContext;
  students: RollCallExportStudent[];
  slots: RollCallExportSlot[];
}

export default function RollCallExportButton(props: RollCallExportButtonProps) {
  const { context, students, slots, disabled = false, title, className, style, children } = props;
  const [pending, setPending] = useState<ExportSnapshot | null>(null);
  const [exporting, setExporting] = useState(false);

  const model = useMemo(
    () => (pending ? buildRollCallExportModel(pending) : null),
    [pending]
  );
  const fileName = pending ? rollCallExportFileName(pending.context) : '';

  const openPreview = useCallback(() => {
    if (!context || students.length === 0) {
      toast.error('Nothing to export — this session has no students yet.');
      return;
    }
    setPending({
      context: { ...context, exportedAt: new Date().toISOString() },
      students,
      slots,
    });
  }, [context, students, slots]);

  const closePreview = useCallback(() => {
    if (exporting) return;
    setPending(null);
  }, [exporting]);

  const handleExport = useCallback(async () => {
    if (!pending || exporting) return;
    setExporting(true);
    try {
      const XLSX = await loadSpreadsheet();
      const workbook = buildWorkbook(XLSX, rollCallExportSheetEntries(model ?? buildRollCallExportModel(pending)), {
        Title: `Attendance — ${pending.context.courseCode} ${pending.context.sectionName}`,
        Subject: `Roll Call attendance (${pending.context.sessionDate})`,
        Author: 'UniConnect',
        CreatedDate: new Date(pending.context.exportedAt),
      });
      const name = rollCallExportFileName(pending.context);
      downloadWorkbook(XLSX, workbook, name);
      setPending(null);
      toast.success(`Exported attendance · ${name}`);
    } catch (err) {
      console.error('[rollcall] Excel export failed', err);
      toast.error('Excel export failed — please try again.');
    } finally {
      setExporting(false);
    }
  }, [pending, exporting, model]);

  return (
    <>
      <button
        type="button"
        onClick={openPreview}
        disabled={disabled}
        title={title}
        className={className}
        style={style}
      >
        {children}
      </button>
      {pending && model && (
        <RollCallExportPreview
          model={model}
          fileName={fileName}
          exporting={exporting}
          onCancel={closePreview}
          onConfirm={() => void handleExport()}
        />
      )}
    </>
  );
}
