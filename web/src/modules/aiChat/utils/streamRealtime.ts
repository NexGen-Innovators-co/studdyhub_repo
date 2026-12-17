// Shared helpers for syncing a live AI chat stream across devices.
// The sender and other devices join the same Supabase Realtime Broadcast
// channel for the active chat session.

export const STREAM_BROADCAST_EVENT = 'stream';
export const STREAM_CHANNEL_PREFIX = 'ai_chat_stream';

export const getStreamChannelName = (userId: string, sessionId: string) =>
  `${STREAM_CHANNEL_PREFIX}_${userId}_${sessionId}`;

const CLIENT_ID_KEY = 'studdyhub-realtime-client-id';

/** Stable per-tab ID so a device can ignore its own stream broadcasts. */
export const getRealtimeClientId = (): string => {
  try {
    let id = sessionStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      id = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `client-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      sessionStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  } catch {
    return `client-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
};

export const REMOTE_STREAM_PREFIX = 'remote-ai-';
