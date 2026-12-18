import type { ActionConfirmationItem, PendingConfirmationBatch } from '../types/chatTypes';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const asString = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value.trim() ? value : fallback;

const asPositiveNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export const normalizeConfirmationItem = (raw: unknown): ActionConfirmationItem => {
  const source = isRecord(raw) ? raw : {};
  return {
    actionType: asString(source.actionType, 'DB_ACTION'),
    table: asString(source.table, 'record'),
    operation: asString(source.operation, 'MODIFY').toUpperCase(),
    rowCount: Math.max(1, asPositiveNumber(source.rowCount) ?? 1),
    targetLabel: typeof source.targetLabel === 'string' && source.targetLabel.trim()
      ? source.targetLabel
      : null,
    summary: typeof source.summary === 'string' ? source.summary : '',
    customPrompt: asString(source.customPrompt, 'Anything to change first?'),
    confirmLabel: asString(source.confirmLabel, 'Yes, proceed'),
    declineLabel: asString(source.declineLabel, 'No, cancel'),
  };
};

export const normalizeBatchConfirmation = (payload: unknown): PendingConfirmationBatch | null => {
  if (!isRecord(payload)) return null;
  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const items = rawItems.map(normalizeConfirmationItem);
  const rawCount = asPositiveNumber(payload.count);
  const count = rawCount !== null
    ? Math.max(rawCount, items.length, 1)
    : Math.max(items.length, 1);
  return {
    count,
    summary: typeof payload.summary === 'string' ? payload.summary : '',
    items,
    confirmLabel: asString(payload.confirmLabel, 'Yes, proceed'),
    declineLabel: asString(payload.declineLabel, 'No, cancel'),
  };
};

/** Wraps a legacy per-action `confirmation_required` payload as a batch of one. */
export const normalizeSingleConfirmation = (payload: unknown): PendingConfirmationBatch | null => {
  if (!isRecord(payload)) return null;
  const item = normalizeConfirmationItem(payload);
  return {
    count: 1,
    summary: typeof payload.summary === 'string' ? payload.summary : item.summary,
    items: [item],
    confirmLabel: asString(payload.confirmLabel, item.confirmLabel),
    declineLabel: asString(payload.declineLabel, item.declineLabel),
  };
};
