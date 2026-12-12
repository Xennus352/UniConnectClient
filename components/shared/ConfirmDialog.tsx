'use client';

// ============================================================================
// components/shared/ConfirmDialog.tsx
//
// Shared confirmation modal — replaces native `window.confirm` /
// `window.alert` wherever a destructive or irreversible action needs the
// user's approval. Styling matches the existing daisyUI `modal modal-open`
// dialogs used across the app (see MessagesSection).
// ============================================================================

import { useState } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';

export interface ConfirmDialogProps {
  /** Whether the dialog is visible. */
  open: boolean;
  /** Short title, e.g. "Delete room". */
  title: string;
  /** Body copy explaining the consequences of confirming. */
  message: ReactNode;
  /** Text for the destructive/primary button. Defaults to "Delete". */
  confirmLabel?: string;
  cancelLabel?: string;
  /** Danger renders red; primary renders the theme accent. */
  tone?: 'danger' | 'primary';
  /** Button label while the confirmation action is running. */
  busyLabel?: string;
  /** Runs when the user confirms. The parent should set `open` false when it returns. */
  onConfirm: () => void | Promise<void>;
  /** Dismiss without doing anything. */
  onClose: () => void;
}

export default function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  tone = 'danger',
  busyLabel = 'Working…',
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const [pending, setPending] = useState(false);

  if (!open) return null;

  const handleClose = () => {
    if (pending) return;
    setPending(false);
    onClose();
  };

  const handleConfirm = async () => {
    if (pending) return;
    setPending(true);
    try {
      await onConfirm();
    } finally {
      setPending(false);
    }
  };

  return (
    <dialog
      className="modal modal-open"
      onClick={(e) => {
        // Backdrop click dismisses, but not while the action is running.
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="modal-box" role="alertdialog" aria-modal="true" aria-label={title}>
        <div className="flex items-center gap-3">
          {tone === 'danger' && (
            <div
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
              style={{ background: 'rgba(239,68,68,0.12)', color: 'var(--danger)' }}
            >
              <AlertTriangle size={18} />
            </div>
          )}
          <h3 className="font-bold text-lg" style={{ color: 'var(--accent)', margin: 0 }}>
            {title}
          </h3>
        </div>
        <div className="py-4 text-sm leading-relaxed" style={{ color: 'var(--text)' }}>
          {message}
        </div>
        <div className="modal-action">
          <button className="btn btn-ghost btn-sm" onClick={handleClose} disabled={pending}>
            {cancelLabel}
          </button>
          <button
            className={`btn btn-sm gap-1.5 ${tone === 'danger' ? 'btn-error' : 'btn-primary'}`}
            onClick={handleConfirm}
            disabled={pending}
          >
            {pending && <Loader2 size={13} className="animate-spin" />}
            {pending ? busyLabel : confirmLabel}
          </button>
        </div>
      </div>
      <form
        method="dialog"
        className="modal-backdrop"
        onClick={handleClose}
      >
        <button aria-label="close">close</button>
      </form>
    </dialog>
  );
}
