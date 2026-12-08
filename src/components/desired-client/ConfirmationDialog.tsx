"use client";
import { useEffect, useRef, type ReactNode } from "react";

export function ConfirmationDialog({ open, labelledBy, onClose, children, withinVisibleFrame = false }: {
  open: boolean;
  labelledBy: string;
  onClose: () => void;
  children: ReactNode;
  withinVisibleFrame?: boolean;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const cancel = (event: Event) => { event.preventDefault(); closeRef.current(); };
    dialog.addEventListener("cancel", cancel);
    return () => { dialog.removeEventListener("cancel", cancel); if (dialog.open) dialog.close(); };
  }, []);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!open) {
      if (dialog.open) dialog.close();
      return;
    }
    if (dialog.open) return;
    if (!withinVisibleFrame || window.parent === window || typeof IntersectionObserver === "undefined") {
      dialog.showModal();
      return;
    }

    // Measure on each open because the parent can scroll without resizing the frame.
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      if (!active) return;
      const visible = entry?.intersectionRect;
      if (visible && visible.height > 0) {
        dialog.style.setProperty("--dc-dialog-visible-center", `${visible.top + visible.height / 2}px`);
        dialog.style.setProperty("--dc-dialog-visible-height", `${visible.height}px`);
      } else {
        dialog.style.removeProperty("--dc-dialog-visible-center");
        dialog.style.removeProperty("--dc-dialog-visible-height");
      }
      dialog.showModal();
    });
    observer.observe(document.documentElement);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [open, withinVisibleFrame]);
  return <dialog ref={dialogRef} className={withinVisibleFrame ? "dc-dialog dc-dialog--visible-frame" : "dc-dialog"} data-ui-component-content="desired-client-confirmation" aria-modal="true" aria-labelledby={labelledBy}>{children}</dialog>;
}
