// src/modules/aiChat/types/chatTypes.ts
// Shared types for the AI chat module.

export interface AttachedFile {
  file: File;
  preview?: string;
  type: 'image' | 'document' | 'other';
  id: string;
}

/** One write action the backend blocked until the user explicitly confirms it. */
export interface ActionConfirmationItem {
  actionType: string;
  table: string;
  operation: string;
  rowCount: number;
  targetLabel: string | null;
  summary: string;
  customPrompt: string;
  confirmLabel: string;
  declineLabel: string;
}

/**
 * The batched confirmation state shown while the user decides on pending actions.
 * Mirrors the mobile app's PendingConfirmationBatch: one ask covers every pending
 * action and a single reply resolves the whole batch. A legacy per-action
 * `confirmation_required` event is normalized as a batch of one.
 */
export interface PendingConfirmationBatch {
  count: number;
  summary: string;
  items: ActionConfirmationItem[];
  confirmLabel: string;
  declineLabel: string;
}
