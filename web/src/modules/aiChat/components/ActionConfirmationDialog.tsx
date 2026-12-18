import React, { useEffect, useRef, useState } from 'react';
import { Pencil, PlusCircle, Sparkles, Trash2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/components/dialog';
import { Button } from '../../ui/components/button';
import { Textarea } from '../../ui/components/textarea';
import type { PendingConfirmationBatch } from '../types/chatTypes';

interface ActionConfirmationDialogProps {
  pending: PendingConfirmationBatch;
  onRespond: (accepted: boolean, customText?: string) => void | Promise<unknown>;
  onDismiss: () => void;
}

/**
 * Web port of the mobile AIChatScreen confirmation AlertDialog.
 * Shown when the backend holds write actions and emits
 * `confirmation_batch_required` (or the legacy `confirmation_required`).
 */
export const ActionConfirmationDialog: React.FC<ActionConfirmationDialogProps> = ({
  pending,
  onRespond,
  onDismiss,
}) => {
  const [customInput, setCustomInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  // Fresh input for each new confirmation request (mirrors remember(pending)).
  useEffect(() => {
    setCustomInput('');
    setSubmitting(false);
  }, [pending]);

  const itemCount = Math.max(pending.count, pending.items.length);
  const firstItem = pending.items[0];
  const firstOp = firstItem?.operation || 'MODIFY';

  const title = itemCount > 1
    ? `Confirm ${itemCount} Actions`
    : firstOp === 'DELETE'
      ? 'Confirm Delete'
      : firstOp === 'UPDATE'
        ? 'Confirm Update'
        : firstOp === 'INSERT'
          ? 'Confirm Create'
          : 'Confirmation Needed';

  const Icon = firstOp === 'DELETE'
    ? Trash2
    : firstOp === 'UPDATE'
      ? Pencil
      : firstOp === 'INSERT'
        ? PlusCircle
        : Sparkles;

  const isDelete = firstOp === 'DELETE';
  const summary = pending.summary?.trim()
    ? pending.summary
    : itemCount > 1
      ? `${itemCount} items ready to be saved or changed.`
      : `The AI would like to ${firstOp.toLowerCase()} a record.`;

  const visibleItems = pending.items.slice(0, 6);
  const extraCount = pending.items.length - visibleItems.length;
  const customPrompt = firstItem?.customPrompt || 'Anything to change first?';

  const handleDecline = () => {
    if (submitting) return;
    setSubmitting(true);
    void onRespond(false);
  };

  const handleConfirm = () => {
    if (submitting) return;
    setSubmitting(true);
    const trimmed = customInput.trim();
    void onRespond(true, trimmed || undefined);
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onDismiss(); }}>
      <DialogContent
        ref={contentRef}
        tabIndex={-1}
        className="max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-lg overflow-y-auto rounded-xl border-border bg-background p-5 text-foreground shadow-2xl focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-gray-100 sm:p-6"
        onOpenAutoFocus={(event) => {
          // Focus the dialog itself rather than the instruction textarea so the
          // on-screen keyboard doesn't pop open before the user has read the ask.
          event.preventDefault();
          contentRef.current?.focus();
        }}
      >
        <DialogHeader className="space-y-2 text-left">
          <DialogTitle className="flex items-center gap-2 pr-6 text-base font-bold text-foreground dark:text-gray-100 sm:text-lg">
            <Icon
              className={`h-5 w-5 shrink-0 ${isDelete ? 'text-red-500 dark:text-red-400' : 'text-blue-600 dark:text-blue-400'}`}
              aria-hidden="true"
            />
            <span>{title}</span>
          </DialogTitle>
          <DialogDescription className="sr-only">
            Review the AI's proposed action and confirm or decline it.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <p className="text-sm leading-relaxed text-foreground dark:text-gray-200">
            {summary}
          </p>

          {visibleItems.length > 0 && (
            <ul className="space-y-1 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground dark:border-slate-700 dark:bg-slate-800/60 dark:text-gray-400">
              {visibleItems.map((item, index) => (
                <li key={`${item.actionType}-${item.table}-${item.operation}-${index}`} className="break-words">
                  • {item.operation} {item.rowCount} in {item.table}
                  {item.targetLabel ? `: "${item.targetLabel}"` : ''}
                </li>
              ))}
              {extraCount > 0 && (
                <li>+ {extraCount} more</li>
              )}
            </ul>
          )}

          <p className="text-xs leading-relaxed text-muted-foreground dark:text-gray-400">
            Nothing has been changed yet — the AI will only act once you confirm.
          </p>

          <div className="pt-1">
            <label
              htmlFor="action-confirmation-instruction"
              className="block text-xs font-medium text-foreground dark:text-gray-200"
            >
              {customPrompt}
            </label>
            <Textarea
              id="action-confirmation-instruction"
              value={customInput}
              onChange={(event) => setCustomInput(event.target.value)}
              placeholder="Type your own instruction…"
              rows={2}
              className="mt-1.5 min-h-[64px] resize-none rounded-lg border-input bg-background text-sm text-foreground placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-0 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 dark:placeholder:text-gray-500"
            />
          </div>
        </div>

        <DialogFooter className="mt-1 flex flex-row items-center justify-between gap-2 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            onClick={handleDecline}
            disabled={submitting}
            className="h-9 px-3 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground dark:bg-transparent dark:text-gray-300 dark:hover:bg-gray-800 dark:hover:text-white"
          >
            {pending.declineLabel || 'No, cancel'}
          </Button>
          <Button
            type="button"
            onClick={handleConfirm}
            disabled={submitting}
            className={`h-9 px-4 text-sm font-semibold text-white shadow-sm ${
              isDelete
                ? 'bg-red-600 hover:bg-red-700 dark:bg-red-600 dark:text-white dark:hover:bg-red-700'
                : 'bg-blue-600 hover:bg-blue-700 dark:bg-blue-600 dark:text-white dark:hover:bg-blue-700'
            }`}
          >
            {pending.confirmLabel || 'Yes, proceed'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export default ActionConfirmationDialog;
