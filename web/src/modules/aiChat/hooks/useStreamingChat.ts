import { useState, useCallback, useRef } from 'react';
import { ThinkingStep } from '@/types/Class';
import { supabase } from '@/integrations/supabase/client';


import { supabaseUrl } from '@/integrations/supabase/client';
import { STREAM_BROADCAST_EVENT, getRealtimeClientId, getStreamChannelName } from '../utils/streamRealtime';

const REALTIME_CLIENT_ID = getRealtimeClientId();

interface StreamingState {
  isStreaming: boolean;
  isPaused: boolean;
  error: string | null;
  currentMessageId: string | null;
}

interface StreamedData {
  thinkingSteps: ThinkingStep[];
  content: string;
  isDone: boolean;
}

interface StreamingChatHook {
  streamingState: StreamingState;
  startStreaming: (params: StreamingParams) => Promise<boolean>;
  stopStreaming: () => void;
  pauseStreaming: () => void;
  resumeStreaming: () => void;
  accumulatedDataRef: React.MutableRefObject<StreamedData>;
}

interface StreamingParams {
  userId: string;
  sessionId: string;
  learningStyle: string;
  learningPreferences: any;
  chatHistory: Array<{ role: string; parts: any[] }>;
  message: string;
  messageParts: any[];
  files?: any[];
  preuploadedDocumentIds?: string[];
  filesMetadata?: any[];
  attachedDocumentIds?: string[];
  attachedNoteIds?: string[];
  imageUrl?: string;
  courseContext?: { id: string; code?: string; title?: string } | null;
  aiMessageIdToUpdate?: string | null;
  userMessageIdToUpdate?: string | null;
  onThinkingStep: (step: ThinkingStep) => void;
  onContentChunk: (chunk: string) => void;
  onContentReset?: () => void;
  onConfirmationRequired?: (payload: unknown) => void;
  onConfirmationBatchRequired?: (payload: unknown) => void;
  onComplete: (finalMessage: any) => void; // Changed to any to match backend response
  onError: (error: string) => void;
  imageMimeType?: string;
}

/**
 * Hook for handling streaming chat responses from the Supabase Edge Function
 * Uses EventSource for Server-Sent Events (SSE) to receive real-time updates
 */
export const useStreamingChat = (): StreamingChatHook => {
  const [streamingState, setStreamingState] = useState<StreamingState>({
    isStreaming: false,
    isPaused: false,
    error: null,
    currentMessageId: null,
  });

  const abortControllerRef = useRef<AbortController | null>(null);
  const isPausedRef = useRef<boolean>(false);
  const bufferRef = useRef<{ type: string; data: any }[]>([]);
  const accumulatedDataRef = useRef<StreamedData>({
    thinkingSteps: [],
    content: '',
    isDone: false,
  });
  const broadcastRef = useRef<{
    channel: any;
    streamId: string;
    send: (type: string, payload?: Record<string, any>) => void;
    finished: boolean;
  } | null>(null);
  const contentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const closeBroadcast = useCallback(() => {
    if (contentTimerRef.current) {
      clearTimeout(contentTimerRef.current);
      contentTimerRef.current = null;
    }
    const b = broadcastRef.current;
    if (b) {
      broadcastRef.current = null;
      // Delay removal so the final broadcast event can leave the socket.
      setTimeout(() => {
        try { supabase.removeChannel(b.channel); } catch { /* ignore */ }
      }, 1000);
    }
  }, []);

  const stopStreaming = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    const b = broadcastRef.current;
    if (b && !b.finished) {
      b.finished = true;
      b.send('stream_stop', {});
    }
    closeBroadcast();
    setStreamingState(prev => ({
      ...prev,
      isStreaming: false,
      isPaused: false,
      error: null,
      currentMessageId: null,
    }));
    isPausedRef.current = false;
    bufferRef.current = [];
    // Note: We don't reset accumulatedDataRef here because onComplete might need it
  }, [closeBroadcast]);

  const pauseStreaming = useCallback(() => {
    setStreamingState(prev => ({ ...prev, isPaused: true }));
    isPausedRef.current = true;
  }, []);

  const resumeStreaming = useCallback(() => {
    setStreamingState(prev => ({ ...prev, isPaused: false }));
    isPausedRef.current = false;

    // Process buffered data
    if (bufferRef.current.length > 0) {
      // We don't have direct access to the callbacks here easily without a complex setup
      // but the main loop in startStreaming will handle it if we check isPausedRef
    }
  }, []);

  const startStreaming = useCallback(async (params: StreamingParams) => {
    // Stop any existing stream
    stopStreaming();

    // Reset accumulated data
    accumulatedDataRef.current = {
      thinkingSteps: [],
      content: '',
      isDone: false,
    };

    abortControllerRef.current = new AbortController();
    isPausedRef.current = false;
    bufferRef.current = [];

    try {
      // Get the session for authentication
      const { data: { session }, error: authError } = await supabase.auth.getSession();
      if (authError || !session) {
        throw new Error('Authentication required for streaming');
      }

      // Join the per-session broadcast channel so other devices can show the
      // live thinking steps and streamed text.
      const streamId = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `stream-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const streamChannel = supabase.channel(getStreamChannelName(params.userId, params.sessionId));
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => { if (!settled) { settled = true; resolve(); } };
        const timer = setTimeout(finish, 1000);
        streamChannel.subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            clearTimeout(timer);
            finish();
          }
        });
      });
      broadcastRef.current = {
        channel: streamChannel,
        streamId,
        finished: false,
        send: (type: string, payload: Record<string, any> = {}) => {
          try {
            streamChannel.send({
              type: 'broadcast',
              event: STREAM_BROADCAST_EVENT,
              payload: {
                type,
                streamId,
                senderId: REALTIME_CLIENT_ID,
                sessionId: params.sessionId,
                ...payload,
              },
            });
          } catch { /* broadcast is best-effort */ }
        },
      };

      // Build the URL for the edge function with streaming enabled
      const functionUrl = `${supabaseUrl}/functions/v1/gemini-chat`;
      const url = new URL(functionUrl);

      const requestBody = {
        ...params,
        enableStreaming: true,
      };

      setStreamingState({
        isStreaming: true,
        isPaused: false,
        error: null,
        currentMessageId: params.aiMessageIdToUpdate || null,
      });

      const response = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify(requestBody),
        signal: abortControllerRef.current.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Streaming failed (${response.status}): ${errorText || response.statusText}`);
      }

      if (!response.body) {
        throw new Error('Response body is null');
      }

      const contentType = response.headers.get('content-type');
      if (!contentType?.includes('text/event-stream')) {
        //console.warn('⚠️ [Streaming] Response is not SSE, falling back to regular mode');
        const data = await response.json();
        // console.debug('[useStreamingChat] non-SSE fallback payload:', data);
        if (data?.pendingConfirmation) {
          params.onConfirmationBatchRequired?.(data.pendingConfirmation);
        }
        if (data.response) {
          params.onContentChunk(data.response);
          params.onComplete(data);
          stopStreaming();
          return true;
        }
        throw new Error('Invalid response format');
      }

      // Let other devices show a live placeholder before the first token arrives.
      broadcastRef.current?.send('stream_start', { timestamp: new Date().toISOString() });

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let lastEventTime = Date.now();
      const STREAM_TIMEOUT = 180000; // 3 minutes — server sends heartbeats every 15s

      const timeoutCheck = setInterval(() => {
        const timeSinceLastEvent = Date.now() - lastEventTime;
        if (timeSinceLastEvent > STREAM_TIMEOUT) {
          //console.error('⏱️ [Streaming] Timeout - no events for 60s');
          if (abortControllerRef.current) abortControllerRef.current.abort();
        }
      }, 5000);

      try {
        while (true) {
          // Check for abortion
          if (abortControllerRef.current?.signal.aborted) break;

          const { done, value } = await reader.read();
          if (done) break;

          lastEventTime = Date.now();
          const chunk = decoder.decode(value, { stream: true });
          buffer += chunk;

          const events = buffer.split('\n\n');
          buffer = events.pop() || '';

          for (const event of events) {
            if (!event.trim()) continue;

            const lines = event.split('\n');
            let eventType = '';
            let eventData = '';

            for (const line of lines) {
              if (line.startsWith('event: ')) {
                eventType = line.substring(7).trim();
              } else if (line.startsWith('data: ')) {
                eventData = line.substring(6).trim();
              }
            }

            if (!eventType && eventData) {
              try {
                const parsed = JSON.parse(eventData);
                if (parsed.type) {
                  eventType = parsed.type;
                  eventData = JSON.stringify(parsed.data || parsed);
                }
              } catch { continue; }
            }

            if (!eventType || !eventData) continue;

            try {
              const data = JSON.parse(eventData);

              // PAUSE LOGIC: If paused, wait before proceeding
              while (isPausedRef.current) {
                await new Promise(r => setTimeout(r, 100));
                if (abortControllerRef.current?.signal.aborted) break;
              }

              if (abortControllerRef.current?.signal.aborted) break;

              switch (eventType) {
                case 'heartbeat':
                  // Keep-alive ping from server — just reset the timeout timer
                  break;
                case 'thinking_step': {
                  // A step can be sent again with the same id to update its status
                  // (for example in-progress -> completed). Replace it in place.
                  const steps = accumulatedDataRef.current.thinkingSteps;
                  const existingIndex = steps.findIndex((s: ThinkingStep) => s.id === data.id);
                  if (existingIndex >= 0) {
                    steps[existingIndex] = { ...steps[existingIndex], ...data };
                  } else {
                    steps.push(data);
                  }
                  params.onThinkingStep(data);
                  broadcastRef.current?.send('thinking_step', {
                    thinkingSteps: accumulatedDataRef.current.thinkingSteps,
                  });
                  break;
                }
                case 'content_reset': {
                  accumulatedDataRef.current.content = '';
                  params.onContentReset?.();
                  broadcastRef.current?.send('content_chunk', { content: '' });
                  break;
                }
                case 'content_chunk': {
                  accumulatedDataRef.current.content += (data.content || data.chunk || '');
                  params.onContentChunk(data.content || data.chunk || '');
                  // Throttle full-content snapshots so late joiners catch up.
                  if (broadcastRef.current && !contentTimerRef.current) {
                    contentTimerRef.current = setTimeout(() => {
                      contentTimerRef.current = null;
                      broadcastRef.current?.send('content_chunk', {
                        content: accumulatedDataRef.current.content,
                      });
                    }, 150);
                  }
                  break;
                }
                case 'confirmation_required': {
                  params.onConfirmationRequired?.(data);
                  break;
                }
                case 'confirmation_batch_required': {
                  params.onConfirmationBatchRequired?.(data);
                  break;
                }
                case 'done': {
                  accumulatedDataRef.current.isDone = true;
                  if (contentTimerRef.current) {
                    clearTimeout(contentTimerRef.current);
                    contentTimerRef.current = null;
                  }
                  const broadcast = broadcastRef.current;
                  if (broadcast) {
                    broadcast.send('content_chunk', { content: accumulatedDataRef.current.content });
                    broadcast.send('stream_done', {
                      response: data.response || accumulatedDataRef.current.content,
                      thinkingSteps: accumulatedDataRef.current.thinkingSteps,
                      aiMessageId: data.aiMessageId,
                      modelUsed: data.modelUsed,
                      modelLabel: data.modelLabel,
                      timestamp: data.aiMessageTimestamp || new Date().toISOString(),
                    });
                    broadcast.finished = true;
                  }
                  params.onComplete(data);
                  clearInterval(timeoutCheck);
                  stopStreaming();
                  return true;
                }
                case 'error': {
                  // Surface backend errors to the user instead of silently swallowing them
                  const errMsg = data.error || data.message || 'Unknown streaming error';
                  const broadcast = broadcastRef.current;
                  if (broadcast) {
                    broadcast.send('stream_error', { error: errMsg });
                    broadcast.finished = true;
                  }
                  setStreamingState({
                    isStreaming: false,
                    isPaused: false,
                    error: errMsg,
                    currentMessageId: null,
                  });
                  params.onError(errMsg);
                  clearInterval(timeoutCheck);
                  stopStreaming();
                  return false;
                }
              }
            } catch (e) {
              // Non-fatal parse error on a single SSE event — skip and continue
            }
          }
        }
      } finally {
        clearInterval(timeoutCheck);
        reader.releaseLock();
      }

      // Handle cases where loop ends without 'done' event (like abortion or natural end)
      if (!accumulatedDataRef.current.isDone) {
        if (accumulatedDataRef.current.content || accumulatedDataRef.current.thinkingSteps.length > 0) {
          // INTERRUPTED but has data - act as if complete with what we have
          const broadcast = broadcastRef.current;
          if (broadcast) {
            broadcast.send('content_chunk', { content: accumulatedDataRef.current.content });
            broadcast.send('stream_done', {
              response: accumulatedDataRef.current.content,
              thinkingSteps: accumulatedDataRef.current.thinkingSteps,
              timestamp: new Date().toISOString(),
            });
            broadcast.finished = true;
          }
          params.onComplete({
            response: accumulatedDataRef.current.content,
            thinkingSteps: accumulatedDataRef.current.thinkingSteps,
            interrupted: true
          });
          stopStreaming();
          return true;
        } else {
          // Stream ended with no content and no done event — edge function likely timed out
          const errMsg = 'The AI took too long to respond. Please try again.';
          const broadcast = broadcastRef.current;
          if (broadcast) {
            broadcast.send('stream_error', { error: errMsg });
            broadcast.finished = true;
          }
          setStreamingState({
            isStreaming: false,
            isPaused: false,
            error: errMsg,
            currentMessageId: null,
          });
          params.onError(errMsg);
          stopStreaming();
          return false;
        }
      }

      return accumulatedDataRef.current.isDone;
    } catch (error: any) {
      if (error.name === 'AbortError') {
        //console.log('🛑 [Streaming] Stream aborted by user');
        return false;
      }

      const errorMessage = error.message || 'Unknown streaming error';
      //console.error('❌ [Streaming] Fatal error:', error);

      const broadcast = broadcastRef.current;
      if (broadcast) {
        broadcast.send('stream_error', { error: errorMessage });
        broadcast.finished = true;
      }

      setStreamingState({
        isStreaming: false,
        isPaused: false,
        error: errorMessage,
        currentMessageId: null,
      });

      params.onError(errorMessage);
      stopStreaming();
      return false;
    }
  }, [stopStreaming]);

  return {
    streamingState,
    startStreaming,
    stopStreaming,
    pauseStreaming,
    resumeStreaming,
    accumulatedDataRef,
  };
};
