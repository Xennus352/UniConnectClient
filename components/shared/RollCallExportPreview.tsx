'use client';

// ============================================================================
// components/shared/RollCallExportPreview.tsx
//
// Preview modal for the Roll Call attendance Excel export.
//
//   • "Cancel"        → closes the modal, nothing is exported
//   • "Export Excel" → writes the .xlsx and downloads it
// ============================================================================

import ExportPreviewModal from '@/components/shared/ExportPreviewModal';
import {
  rollCallExportSheetEntries,
  type RollCallExportModel,
} from '@/components/shared/rollcallExport';

interface RollCallExportPreviewProps {
  model: RollCallExportModel;
  fileName: string;
  exporting: boolean;
  /** Close the preview without exporting. */
  onCancel: () => void;
  /** Build the workbook and download it. */
  onConfirm: () => void;
}

export default function RollCallExportPreview(props: RollCallExportPreviewProps) {
  const { model, fileName, exporting, onCancel, onConfirm } = props;
  const sheets = rollCallExportSheetEntries(model);
  const present = model.roster.aoa.slice(3).filter((r) => r[3] === 'Present').length;

  return (
    <ExportPreviewModal
      title="Attendance export preview"
      subtitle={`${model.context.courseCode} — ${model.context.sectionName} · ${model.context.sessionDate}`}
      fileName={fileName}
      sheets={sheets}
      footerNote={`${present} present · ${model.context.sessionDate}`}
      exporting={exporting}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
