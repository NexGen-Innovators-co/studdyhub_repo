// streaming-handler.ts - Server-Sent Events streaming for agentic thinking

export interface StreamEvent {
  type: 'thinking_step' | 'content_chunk' | 'content_reset' | 'done' | 'error' | 'heartbeat' | 'confirmation_required' | 'confirmation_batch_required';
  data: any;
}

export class StreamingHandler {
  private encoder: TextEncoder;
  private controller: ReadableStreamDefaultController;
  private closed = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private disconnectCallbacks: Array<() => void> = [];

  constructor(controller: ReadableStreamDefaultController) {
    this.encoder = new TextEncoder();
    this.controller = controller;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Register a callback to be invoked when the client disconnects mid-stream. */
  onClientDisconnect(cb: () => void) {
    this.disconnectCallbacks.push(cb);
  }

  private notifyDisconnect() {
    for (const cb of this.disconnectCallbacks) {
      try { cb(); } catch { /* ignore */ }
    }
  }

  sendEvent(event: StreamEvent) {
    if (this.closed) return;
    try {
      const data = `data: ${JSON.stringify(event)}\n\n`;
      this.controller.enqueue(this.encoder.encode(data));
    } catch (e) {
      // Stream was closed by the client disconnecting
      this.closed = true;
      this.stopHeartbeat();
      this.notifyDisconnect();
    }
  }

  /** Send a lightweight keep-alive ping so the client doesn't time out */
  sendHeartbeat() {
    this.sendEvent({ type: 'heartbeat', data: { ts: Date.now() } });
  }

  /** Start an automatic heartbeat every `intervalMs` (default 15s) */
  startHeartbeat(intervalMs = 15_000) {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.closed) {
        this.stopHeartbeat();
        return;
      }
      this.sendHeartbeat();
    }, intervalMs);
  }

  /** Stop the automatic heartbeat */
  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  sendThinkingStep(
    type: 'understanding' | 'retrieval' | 'reasoning' | 'memory' | 'verification' | 'action',
    title: string,
    detail: string,
    status: 'pending' | 'in-progress' | 'completed' | 'failed' = 'completed',
    metadata?: any,
    stepId?: string
  ) {
    this.sendEvent({
      type: 'thinking_step',
      data: {
        id: stepId || crypto.randomUUID(),
        type,
        title,
        detail,
        status,
        timestamp: new Date().toISOString(),
        metadata
      }
    });
  }

  sendContentChunk(content: string) {
    this.sendEvent({
      type: 'content_chunk',
      data: { content }
    });
  }

  /** Clear streamed text that turned out to be reasoning before a tool call. */
  sendContentReset() {
    this.sendEvent({
      type: 'content_reset',
      data: {}
    });
  }

  /** Emit a structured request for the client to confirm (or decline/customize) a proposed action. */
  sendConfirmationRequired(payload: any) {
    this.sendEvent({
      type: 'confirmation_required',
      data: payload
    });
  }

  /**
   * Emit a SINGLE batched confirmation covering MULTIPLE pending actions. The client
   * resolves the whole batch with one reply; the legacy per-action
   * `confirmation_required` event is left untouched for older app builds.
   */
  sendConfirmationBatchRequired(payload: any) {
    this.sendEvent({
      type: 'confirmation_batch_required',
      data: payload
    });
  }

  sendDone(finalData: any) {
    this.sendEvent({
      type: 'done',
      data: finalData
    });
  }

  sendError(error: string) {
    this.sendEvent({
      type: 'error',
      data: { error }
    });
  }

  close() {
    if (this.closed) return;
    this.stopHeartbeat();
    this.closed = true;
    this.notifyDisconnect();
    try {
      this.controller.close();
    } catch (_) {
      // Already closed
    }
  }
}

export function createStreamResponse(signal?: AbortSignal): {
  stream: ReadableStream;
  handler: StreamingHandler;
} {
  let handler: StreamingHandler;

  const stream = new ReadableStream({
    start(controller) {
      handler = new StreamingHandler(controller);

      if (signal) {
        if (signal.aborted) {
          handler.close();
        } else {
          const onAbort = () => {
            try {
              handler.sendError('Client aborted the request');
            } catch (e) {
              // ignore
            }
            handler.close();
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
    }
  });

  return { stream, handler: handler! };
}

