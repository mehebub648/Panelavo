"use client";

import React, { useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "./button";
import { useDialogFocus } from "./use-dialog-focus";

export function ConfirmDialog({
  title,
  message,
  confirmText = "Confirm",
  cancelText = "Cancel",
  confirmationPhrase,
  busy = false,
  onConfirm,
  onCancel,
  variant = "danger",
}: {
  title: string;
  message: React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  confirmationPhrase?: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  variant?: "danger" | "default";
}) {
  const [confirmation, setConfirmation] = useState("");
  const dialogRef = useDialogFocus(() => {
    if (!busy) onCancel();
  });
  const confirmed =
    confirmationPhrase === undefined || confirmation === confirmationPhrase;

  // Rendered into <body>: a blurred or clipped card is a containing block for
  // fixed children, which would trap the dialog inside the card.
  // The dialog only opens after a user action, so the document exists.
  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="animate-fade-in fixed inset-0 z-[100] grid place-items-center bg-slate-950/40 p-4 duration-200">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-busy={busy}
        aria-label={title}
        className="animate-zoom-in max-h-[90vh] w-full max-w-md overflow-auto rounded-2xl bg-white p-6 shadow-2xl duration-200"
      >
        <h3 className="text-lg font-bold text-slate-900">{title}</h3>
        <div className="mt-2 text-sm text-slate-500">{message}</div>
        {confirmationPhrase && (
          <label className="mt-5 block text-sm font-medium text-slate-700">
            Type <strong>{confirmationPhrase}</strong> to continue
            <input
              autoComplete="off"
              autoFocus
              className="focus:border-panel-500 focus:ring-panel-500/15 mt-2 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-900 outline-none transition focus:ring-2"
              value={confirmation}
              disabled={busy}
              onChange={(event) => setConfirmation(event.target.value)}
            />
          </label>
        )}
        <div className="mt-6 flex justify-end gap-3">
          <Button variant="outline" onClick={onCancel} disabled={busy}>
            {cancelText}
          </Button>
          <Button
            variant={variant === "danger" ? "danger" : "default"}
            disabled={!confirmed || busy}
            onClick={() => {
              if (confirmed && !busy) onConfirm();
            }}
          >
            {confirmText}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
