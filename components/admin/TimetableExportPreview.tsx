'use client';

// ============================================================================
// components/admin/TimetableExportPreview.tsx
//
// Preview modal for the published-timetable Excel export.
//
// The modal renders the very same sheet models that are written into the
// workbook (`components/shared/timetableExport.ts`), so the admin sees the
// real schedule table — not a mock-up — before anything is downloaded.
//
//   • "Cancel"        → closes the modal, nothing is exported
//   • "Export Excel" → writes the .xlsx and downloads it
// ============================================================================

import ExportPreviewModal from '@/components/shared/ExportPreviewModal';
import {
  exportSheetEntries,
  type TimetableExportModel,
} from '@/components/shared/timetableExport';

interface TimetableExportPreviewProps {
  model: TimetableExportModel;
  fileName: string;
  exporting: boolean;
  /** Close the preview without exporting. */
  onCancel: () => void;
  /** Build the workbook and download it. */
  onConfirm: () => void;
}

export default function TimetableExportPreview({
  model,
  fileName,
  exporting,
  onCancel,
  onConfirm,
}: TimetableExportPreviewProps) {
  const sheets = exportSheetEntries(model);

  return (
    <ExportPreviewModal
      title="Export preview"
      subtitle={`${model.context.termLabel} · ${model.context.scopeLabel}`}
      fileName={fileName}
      sheets={sheets}
      footerNote={`${model.cohorts.length} schedule table${model.cohorts.length === 1 ? '' : 's'} · ${model.master.aoa.length} master schedule rows`}
      exporting={exporting}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
