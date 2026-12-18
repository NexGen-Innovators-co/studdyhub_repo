import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { supabase } from '../../../integrations/supabase/client';
import { useAppContext } from '../../../hooks/useAppContext';
import { Message, FileData, MessagePart, ThinkingStep } from '../../../types/Class';
import { Document as AppDocument } from '../../../types/Document';
import { Note } from '../../../types/Note';
import { v4 as uuidv4 } from 'uuid';
import { estimateChatRequestTokens, TOKEN_LIMITS, formatTokenCount } from '../utils/tokenCounter';
import { useStreamingChat } from './useStreamingChat';
import { offlineStorage, STORES } from '../../../utils/offlineStorage';
import type { PendingConfirmationBatch } from '../types/chatTypes';
import {
  normalizeBatchConfirmation,
  normalizeSingleConfirmation,
} from '../utils/confirmation';

export const useMessageHandlers = () => {
  const {
    user,
    activeChatSessionId,
    allChatMessages,
    documents,
    notes,
    userProfile,
    filteredChatMessages,
    setChatMessages,
    createNewChatSession,
    dispatch,
    selectedDocumentIds,
    currentCourse,
  } = useAppContext();

  const {
    startStreaming,
    stopStreaming,
    pauseStreaming,
    resumeStreaming,
    streamingState,
    accumulatedDataRef
  } = useStreamingChat();

  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmationBatch | null>(null);

  // A confirmation ask belongs to the chat turn that produced it. Switching
  // sessions abandons it, just like the mobile ViewModel does.
  useEffect(() => {
    setPendingConfirmation(null);
  }, [activeChatSessionId]);

  const buildRichContext = useCallback((
    documentIdsToInclude: string[],
    noteIdsToInclude: string[],
    allDocuments: AppDocument[],
    allNotes: Note[]
  ) => {
    const selectedDocs = (allDocuments ?? []).filter(doc =>
      (documentIdsToInclude ?? []).includes(doc.id)
    );
    const selectedNotes = (allNotes ?? []).filter(note =>
      (noteIdsToInclude ?? []).includes(note.id)
    );

    let context = '';

    if (selectedDocs.length > 0) {
      // Documents stay attached to the chat session, but their full text is NOT
      // sent with every message. The AI reads them on demand with read_document.
      context += 'ATTACHED DOCUMENTS (available for this chat; the AI reads them only when needed):\n';
      for (const doc of selectedDocs) {
        const statusNote = doc.content_extracted
          ? 'content available on demand'
          : (doc.processing_status === 'completed'
            ? 'No extractable content found'
            : `Processing status: ${doc.processing_status || 'pending'}`);
        context += `- Title: ${doc.title} | File: ${doc.file_name} | Type: ${doc.type} | ${statusNote}\n`;
      }
      context += '\n';
    }

    if (selectedNotes.length > 0) {
      context += 'ATTACHED NOTES:\n';
      selectedNotes.forEach(note => {
        const noteInfo = `Title: ${note.title}\nCategory: ${note.category}\n`;
        let noteContent = '';
        if (note.content) {
          noteContent = note.content;
        }

        const noteBlock = noteInfo + (noteContent ? `Content: ${noteContent}\n` : '') +
          (note.ai_summary ? `Summary: ${note.ai_summary}\n` : '') +
          (note.tags?.length ? `Tags: ${note.tags.join(', ')}\n` : '') + '\n';

        context += noteBlock;
      });
    }

    return context;
  }, []);

  const handleSubmitMessage = useCallback(async (
    messageContent: string,
    attachedDocumentIds?: string[],
    attachedNoteIds?: string[],
    imageUrl?: string,
    imageMimeType?: string,
    imageDataBase64?: string,
    aiMessageIdToUpdate: string | null = null,
    userMessageIdToUpdate: string | null = null,
    attachedFiles?: FileData[],
    enableStreaming?: boolean  // NEW: Enable streaming mode
  ) => {
    const hasTextContent = messageContent?.trim();
    const hasAttachments = (attachedDocumentIds && attachedDocumentIds.length > 0) ||
      (attachedNoteIds && attachedNoteIds.length > 0) ||
      imageUrl ||
      (attachedFiles && attachedFiles.length > 0);

    if (!hasTextContent && !hasAttachments) {
      toast.warning('Please enter a message or attach files to send.');
      return false;
    }

    // Validate file count limit (max 10 files)
    if (attachedFiles && attachedFiles.length > TOKEN_LIMITS.MAX_TOTAL_FILES) {
      toast.error(
        `Too many files attached. Maximum is ${TOKEN_LIMITS.MAX_TOTAL_FILES} files per message.`,
        { description: 'Please remove some files and try again.' }
      );
      dispatch({ type: 'SET_IS_SUBMITTING_USER_MESSAGE', payload: false });
      dispatch({ type: 'SET_IS_AI_LOADING', payload: false });
      return false;
    }

    setPendingConfirmation(null);
    dispatch({ type: 'SET_IS_SUBMITTING_USER_MESSAGE', payload: true });
    dispatch({ type: 'SET_IS_AI_LOADING', payload: true });

    const cleanupTimeout: NodeJS.Timeout | null = null;

    try {
      const { data: { user: currentUser } } = await supabase.auth.getUser();
      if (!currentUser) {
        toast.error('You must be logged in to chat.');
        return false;
      }

      let currentSessionId = activeChatSessionId;

      // **VALIDATE SESSION ID**
      if (currentSessionId) {
        const { data: sessionData, error: sessionError } = await supabase
          .from('chat_sessions')
          .select('id')
          .eq('id', currentSessionId)
          .eq('user_id', currentUser.id)
          .single();

        if (sessionError || !sessionData) {
          //console.warn('Invalid session ID. Creating a new session.');
          currentSessionId = null; // Reset session ID to force creation of a new one
        }
      }

      if (!currentSessionId) {
        currentSessionId = await createNewChatSession();
        if (!currentSessionId) {
          toast.error('Failed to create chat session. Please try again.');
          return false;
        }
      }

      // Pre-uploaded attachments carry a documentId (registered + extracted by
      // the preflight flow). They are sent as document IDs — never as base64.
      const legacyFiles: FileData[] = (attachedFiles || []).filter(f => !f.documentId);
      const preuploadedFiles: FileData[] = (attachedFiles || []).filter(f => !!f.documentId);
      const preuploadedDocIds = preuploadedFiles.map(f => f.documentId as string);
      const preuploadedMeta = preuploadedFiles.map(f => ({
        id: f.documentId as string,
        name: f.name,
        mimeType: f.mimeType,
        type: f.type,
        size: f.size,
        processing_status: 'completed',
        processing_error: null,
        documentId: f.documentId as string,
      }));

      // Only documents/notes attached with THIS message belong on it. Session
      // documents stay available to the AI through chat_sessions.document_ids.
      const finalAttachedDocumentIds = [...new Set([
        ...(attachedDocumentIds || []),
        ...preuploadedDocIds,
      ])];
      const finalAttachedNoteIds = attachedNoteIds || [];

      // Build the parts for the current user message
      const currentMessageParts: MessagePart[] = [];
      let processedMessageContent = messageContent;
      // Auto-convert bare image URLs to Markdown image syntax for inline rendering
      if (processedMessageContent) {
        // Regex to match image URLs (png, jpg, jpeg, gif, webp)
        processedMessageContent = processedMessageContent.replace(
          /(https?:\/\/[\w\-./%?=&]+\.(?:png|jpg|jpeg|gif|webp))(?!\))/gi,
          (url) => `![image](${url})`
        );
        currentMessageParts.push({ text: processedMessageContent });
      }

      const currentAttachedContext = buildRichContext(
        finalAttachedDocumentIds,
        finalAttachedNoteIds,
        documents,
        notes
      );
      if (currentAttachedContext) {
        currentMessageParts.push({ text: `\n\nAttached Context:\n${currentAttachedContext}` });
      }

      if (imageUrl && imageMimeType) {
        if (imageDataBase64) {
          currentMessageParts.push({
            inlineData: { mimeType: imageMimeType, data: imageDataBase64 }
          });
        }
      }

      // Legacy (not pre-uploaded) files are still sent as content/base64.
      const processedFiles: FileData[] = legacyFiles;
      const allFilesMetadata = [...processedFiles, ...preuploadedMeta];

      processedFiles.forEach(file => {
        if (file.content) {
          currentMessageParts.push({ text: `[File: ${file.name}]\n${file.content}` });
        } else if (file.type === 'image') {
          currentMessageParts.push({
            inlineData: { mimeType: file.mimeType, data: file.data }
          });
        }
      });

      // **TOKEN VALIDATION**: Estimate token count before sending
      const conversationHistory = allChatMessages
        .filter(msg => msg.session_id === currentSessionId)
        .filter(msg => !(aiMessageIdToUpdate && msg.id === aiMessageIdToUpdate))
        .slice(-20) // Use last 20 messages for estimation
        .map(msg => ({ role: msg.role, content: msg.content }));

      const tokenEstimate = estimateChatRequestTokens({
        message: messageContent,
        files: processedFiles.map(f => ({
          content: f.content,
          data: f.data,
          mimeType: f.mimeType,
          type: f.type
        })),
        documentsContext: currentAttachedContext,
        conversationHistory: conversationHistory,
      });

      // Check if token limit exceeded
      if (tokenEstimate.exceedsLimit) {
        toast.error(
          'Content too large to process',
          {
            description: `Total: ${formatTokenCount(tokenEstimate.totalTokens)}. Maximum is ${formatTokenCount(TOKEN_LIMITS.GEMINI_MAX_INPUT)}. Please reduce the number of attachments or message length.`
          }
        );
        dispatch({ type: 'SET_IS_SUBMITTING_USER_MESSAGE', payload: false });
        dispatch({ type: 'SET_IS_AI_LOADING', payload: false });
        return false;
      }

      // Show warnings if approaching limit
      if (tokenEstimate.warnings.length > 0) {
        toast.warning(
          'Large context detected',
          { description: tokenEstimate.warnings.join('. ') + `. Total: ${formatTokenCount(tokenEstimate.totalTokens)}` }
        );
      }

      const historicalMessagesForAI = allChatMessages
        .filter(msg => msg.session_id === currentSessionId)
        .filter(msg => !(aiMessageIdToUpdate && msg.id === aiMessageIdToUpdate))
        .slice(-1000); // MAX_HISTORY_MESSAGES

      const chatHistoryForAI: Array<{ role: string; parts: MessagePart[] }> = [];

      historicalMessagesForAI.forEach(msg => {
        const msgParts: MessagePart[] = [{ text: msg.content }];
        if (msg.attachedDocumentIds && msg.attachedDocumentIds.length > 0 ||
          msg.attachedNoteIds && msg.attachedNoteIds.length > 0) {
          const historicalContext = buildRichContext(
            msg.attachedDocumentIds || [],
            msg.attachedNoteIds || [],
            documents,
            notes
          );
          if (historicalContext && historicalContext.length < 1000000) {
            msgParts.push({ text: `\n\nPrevious Context:\n${historicalContext}` });
          }
        }
        chatHistoryForAI.push({ role: msg.role, parts: msgParts });
      });

      // Create optimistic user message (reuse existing ID when updating)
      const optimisticUserMessageId = userMessageIdToUpdate || `optimistic-user-${uuidv4()}`;
      const optimisticUserMessage: Message = {
        id: optimisticUserMessageId,
        content: messageContent || '[Files attached]',
        role: 'user',
        timestamp: new Date().toISOString(),
        isError: false,
        attachedDocumentIds: finalAttachedDocumentIds,
        attachedNoteIds: finalAttachedNoteIds,
        session_id: currentSessionId,
        has_been_displayed: true,
        image_url: imageUrl,
        image_mime_type: imageMimeType,
        files_metadata: allFilesMetadata.length > 0 ? JSON.stringify(allFilesMetadata) : undefined,
      };

      // Create optimistic AI message with special loading flag
      const optimisticAiMessageId = aiMessageIdToUpdate || `optimistic-ai-${uuidv4()}`;
      const optimisticAiMessage: Message = {
        id: optimisticAiMessageId,
        content: '', // Empty content to trigger loading animation
        role: 'assistant',
        timestamp: new Date().toISOString(),
        isError: false,
        attachedDocumentIds: [],
        attachedNoteIds: [],
        session_id: currentSessionId,
        has_been_displayed: false,
        isLoading: true, // Add loading flag
        thinking_steps: [], // Initialize thinking steps array
        isStreaming: enableStreaming || false, // Set streaming flag
      };

      // Add or update optimistic messages in-place to avoid creating duplicates
      setChatMessages(prev => {
        let foundUser = false;
        let foundAi = false;
        const mapped = (prev || []).map(msg => {
          if (msg.id === optimisticUserMessageId) {
            foundUser = true;
            return { ...msg, ...optimisticUserMessage, isLoading: false };
          }
          if (msg.id === optimisticAiMessageId) {
            foundAi = true;
            return { ...msg, ...optimisticAiMessage };
          }
          return msg;
        });
        const result = [...mapped];
        if (!foundUser) result.push(optimisticUserMessage);
        if (!foundAi) result.push(optimisticAiMessage);
        return result;
      });

      // Update file processing progress
      if (processedFiles.length > 0) {
        dispatch({
          type: 'SET_FILE_PROCESSING_PROGRESS',
          payload: { processing: true, completed: 0, total: processedFiles.length, phase: 'uploading' }
        });
      }

      // Choose between streaming and regular response
      if (enableStreaming && navigator.onLine) {
        // === STREAMING MODE ===
        const streamSucceeded = await startStreaming({
          userId: currentUser.id,
          sessionId: currentSessionId,
          learningStyle: userProfile?.learning_style || 'visual',
          learningPreferences: userProfile?.learning_preferences || {
            explanation_style: 'detailed',
            examples: false,
            difficulty: 'intermediate',
          },
          chatHistory: chatHistoryForAI,
          message: messageContent || '',
          messageParts: currentMessageParts,
          files: processedFiles,
          preuploadedDocumentIds: preuploadedDocIds,
          filesMetadata: preuploadedMeta,
          attachedDocumentIds: finalAttachedDocumentIds,
          attachedNoteIds: finalAttachedNoteIds,
          courseContext: currentCourse || null,
          imageUrl: imageUrl,
          imageMimeType: imageMimeType,
          aiMessageIdToUpdate: aiMessageIdToUpdate,
          userMessageIdToUpdate: userMessageIdToUpdate,
          onThinkingStep: (step: ThinkingStep) => {
            // Update the optimistic AI message with the new or updated step.
            // A step keeps its id, so a later 'completed' event replaces the
            // earlier 'in-progress' version instead of adding a second step.
            setChatMessages(prev => {
              return prev.map(msg => {
                if (msg.id === optimisticAiMessageId) {
                  const existing = msg.thinking_steps || [];
                  const index = existing.findIndex((s: ThinkingStep) => s.id === step.id);
                  const nextSteps = index >= 0
                    ? existing.map((s: ThinkingStep, i: number) => (i === index ? { ...s, ...step } : s))
                    : [...existing, step];
                  return {
                    ...msg,
                    thinking_steps: nextSteps,
                    isStreaming: true,
                  };
                }
                return msg;
              });
            });
          },
          onContentChunk: (chunk: string) => {
            // Append content chunk to the optimistic AI message
            setChatMessages(prev => {
              return prev.map(msg => {
                if (msg.id === optimisticAiMessageId) {
                  return {
                    ...msg,
                    content: msg.content + chunk,
                    isStreaming: true,
                    isLoading: false, // Remove loading indicator once content starts
                  };
                }
                return msg;
              });
            });
          },
          onConfirmationRequired: (payload: unknown) => {
            const normalized = normalizeSingleConfirmation(payload);
            if (normalized) setPendingConfirmation(normalized);
          },
          onConfirmationBatchRequired: (payload: unknown) => {
            const normalized = normalizeBatchConfirmation(payload);
            if (normalized) setPendingConfirmation(normalized);
          },
          onContentReset: () => {
            // Clear text that turned out to be reasoning before a tool call
            setChatMessages(prev => {
              return prev.map(msg => {
                if (msg.id === optimisticAiMessageId) {
                  return { ...msg, content: '', isStreaming: true, isLoading: true };
                }
                return msg;
              });
            });
          },
          onComplete: async (finalData: any) => {
            // Fetch real messages from database using the IDs returned from backend
            const userMessageId = finalData.userMessageId;
            const aiMessageId = finalData.aiMessageId;

            if (userMessageId && aiMessageId) {
              // Fetch both messages from database
              const { data: messages, error } = await supabase
                .from('chat_messages')
                .select('*')
                .in('id', [userMessageId, aiMessageId])
                .order('timestamp', { ascending: true });

              const fallbackContent = finalData.response || accumulatedDataRef.current?.content || '';

              if (!error && messages) {
                // Map DB snake_case to frontend camelCase and never let an empty
                // saved row replace text that was already streamed to the user.
                const mappedMessages = messages.map((msg: any) => {
                  const isAssistant = msg.role === 'assistant';
                  const content = isAssistant && !msg.content ? fallbackContent : msg.content;
                  return {
                    ...msg,
                    content,
                    isError: msg.is_error || false,
                    isLoading: false,
                    isStreaming: false,
                    attachedDocumentIds: msg.attached_document_ids || [],
                    attachedNoteIds: msg.attached_note_ids || [],
                    thinking_steps: (isAssistant && (msg.thinking_steps?.length ? msg.thinking_steps : accumulatedDataRef.current?.thinkingSteps)) || msg.thinking_steps || undefined,
                    // Inject model info from backend response for assistant messages
                    ...(isAssistant && finalData.modelLabel ? {
                      model: finalData.modelUsed,
                      modelLabel: finalData.modelLabel,
                    } : {}),
                  };
                });

                // Replace or insert mapped messages into existing UI messages
                setChatMessages(prev => {
                  const prevList = (prev || []).filter(pm =>
                    pm.id !== optimisticUserMessageId &&
                    pm.id !== optimisticAiMessageId &&
                    !(pm.role === 'assistant' && pm.id.startsWith('remote-ai-') && pm.session_id === currentSessionId)
                  );
                  const result = prevList.map(pm => {
                    const found = mappedMessages.find(mm => mm.id === pm.id);
                    return found ? found : pm;
                  });
                  // Append any mapped messages that didn't exist in prev
                  mappedMessages.forEach(mm => {
                    if (!result.find(r => r.id === mm.id)) result.push(mm);
                  });
                  return result;
                });
              } else {
                //console.error('Error fetching final messages:', error);
                // Fallback: create messages from finalData and merge in-place
                const realUserMessage: Message = {
                  id: userMessageId || optimisticUserMessageId,
                  content: messageContent || '[Files attached]',
                  role: 'user',
                  timestamp: finalData.userMessageTimestamp || optimisticUserMessage.timestamp,
                  isError: false,
                  attachedDocumentIds: finalAttachedDocumentIds,
                  attachedNoteIds: finalAttachedNoteIds,
                  session_id: currentSessionId,
                  has_been_displayed: true,
                  image_url: imageUrl,
                  image_mime_type: imageMimeType,
                  files_metadata: allFilesMetadata.length > 0 ? JSON.stringify(allFilesMetadata) : undefined,
                };

                const finalMessage: Message = {
                  id: aiMessageId,
                  content: fallbackContent,
                  role: 'assistant',
                  timestamp: finalData.aiMessageTimestamp || new Date().toISOString(),
                  isError: false,
                  attachedDocumentIds: finalAttachedDocumentIds,
                  attachedNoteIds: finalAttachedNoteIds,
                  session_id: currentSessionId,
                  has_been_displayed: false,
                  isLoading: false,
                  isStreaming: false,
                  thinking_steps: accumulatedDataRef.current?.thinkingSteps || [],
                  model: finalData.modelUsed,
                  modelLabel: finalData.modelLabel,
                  images: Array.isArray(finalData.images) ? finalData.images : [],
                  executedActions: Array.isArray(finalData.executedActions) ? finalData.executedActions : [],
                  image_url: (Array.isArray(finalData.images) && finalData.images.length > 0 && finalData.images[0])
                    ? finalData.images[0]
                    : (Array.isArray(finalData.executedActions) && finalData.executedActions.length > 0 && finalData.executedActions[0] && finalData.executedActions[0].data && finalData.executedActions[0].data.imageUrl)
                      ? finalData.executedActions[0].data.imageUrl
                      : (typeof finalData.response === 'string' && finalData.response.match(/^https?:\/\//))
                        ? finalData.response
                        : null,
                  image_mime_type: imageMimeType,
                };

                setChatMessages(prev => {
                  const prevList = (prev || []).filter(pm =>
                    pm.id !== optimisticUserMessageId &&
                    pm.id !== optimisticAiMessageId &&
                    !(pm.role === 'assistant' && pm.id.startsWith('remote-ai-') && pm.session_id === currentSessionId)
                  );
                  const replacements = [realUserMessage, finalMessage];
                  const result = prevList.map(pm => {
                    const found = replacements.find(r => r.id === pm.id);
                    return found ? found : pm;
                  });
                  replacements.forEach(r => { if (!result.find(x => x.id === r.id)) result.push(r); });
                  return result;
                });
              }
            } else {
              //console.error('Missing message IDs in finalData');
            }

            // Update the session title if provided
            dispatch({
              type: 'UPDATE_CHAT_SESSION',
              payload: {
                id: currentSessionId,
                updates: {
                  last_message_at: new Date().toISOString(),
                  document_ids: [...new Set([...selectedDocumentIds, ...finalAttachedDocumentIds])],
                }
              }
            });

            dispatch({ type: 'SET_IS_SUBMITTING_USER_MESSAGE', payload: false });
            dispatch({ type: 'SET_IS_AI_LOADING', payload: false });
          },
          onError: (error: string) => {
            // Remove optimistic messages on error
            setChatMessages(prev => {
              return prev.filter(msg => !msg.id.startsWith('optimistic-'));
            });
            setPendingConfirmation(null);

            toast.error(`Streaming error: ${error}`);
            dispatch({ type: 'SET_IS_SUBMITTING_USER_MESSAGE', payload: false });
            dispatch({ type: 'SET_IS_AI_LOADING', payload: false });
          },
        });
        if (!streamSucceeded) return false;

      } else if (navigator.onLine) {
        // === REGULAR MODE (Non-streaming) ===
        // Send the message to AI service
        const { data, error } = await supabase.functions.invoke('gemini-chat', {
          body: {
            userId: currentUser.id,
            sessionId: currentSessionId,
            learningStyle: userProfile?.learning_style || 'visual',
            learningPreferences: userProfile?.learning_preferences || {
              explanation_style: 'detailed',
              examples: false,
              difficulty: 'intermediate',
            },
            chatHistory: chatHistoryForAI,
            message: messageContent || '',
            messageParts: currentMessageParts,
            files: processedFiles,
            preuploadedDocumentIds: preuploadedDocIds,
            filesMetadata: preuploadedMeta,
            attachedDocumentIds: finalAttachedDocumentIds,
            attachedNoteIds: finalAttachedNoteIds,
            courseContext: currentCourse || null,
            imageUrl: imageUrl,
            imageMimeType: imageMimeType,
            userMessageIdToUpdate: userMessageIdToUpdate,
            aiMessageIdToUpdate: aiMessageIdToUpdate,
            enableStreaming: false, // Explicitly disable streaming
          },
        });

        if (error) {
          ////console.error('Edge function error:', error);
          throw new Error(`AI service error: ${error.message || 'Unknown error'}`);
        }

        if (!data || !data.response) {
          throw new Error('Empty response from AI service');
        }

        // Non-streaming responses (Fast Mode / resume) may carry held actions
        // that need explicit confirmation; surface the same approval modal.
        const pendingPayload = data.pendingConfirmation;
        if (pendingPayload) {
          const normalized = Array.isArray(pendingPayload.items)
            ? normalizeBatchConfirmation(pendingPayload)
            : normalizeSingleConfirmation(pendingPayload);
          if (normalized) setPendingConfirmation(normalized);
        }

        ////console.log('[handleSubmitMessage] Backend response:', data);

        // **Merge backend response into existing messages in-place**
        const realUserMessage: Message = {
          id: data.userMessageId || optimisticUserMessageId,
          content: messageContent || '[Files attached]',
          role: 'user',
          timestamp: data.timestamp || new Date().toISOString(),
          isError: false,
          attachedDocumentIds: finalAttachedDocumentIds,
          attachedNoteIds: finalAttachedNoteIds,
          session_id: currentSessionId,
          has_been_displayed: true,
          image_url: imageUrl,
          image_mime_type: imageMimeType,
          files_metadata: allFilesMetadata.length > 0 ? JSON.stringify(allFilesMetadata) : undefined,
        };

        const realAiMessage: Message = {
          id: data.aiMessageId || optimisticAiMessageId,
          content: data.response,
          role: 'assistant',
          timestamp: data.timestamp || new Date().toISOString(),
          isError: false,
          attachedDocumentIds: [],
          attachedNoteIds: [],
          session_id: currentSessionId,
          has_been_displayed: false,
          images: Array.isArray(data.images) ? data.images : [],
          executedActions: Array.isArray(data.executedActions) ? data.executedActions : [],
          image_url: (Array.isArray(data.images) && data.images.length > 0 && data.images[0])
            ? data.images[0]
            : (Array.isArray(data.executedActions) && data.executedActions.length > 0 && data.executedActions[0] && data.executedActions[0].data && data.executedActions[0].data.imageUrl)
              ? data.executedActions[0].data.imageUrl
              : (typeof data.response === 'string' && data.response.match(/^https?:\/\//))
                ? data.response
                : null,
        };

        setChatMessages(prev => {
          const prevList = (prev || []).filter(pm =>
            pm.id !== optimisticUserMessageId && pm.id !== optimisticAiMessageId
          );
          const replacements = [realUserMessage, realAiMessage];
          const result = prevList.map(pm => {
            const found = replacements.find(r => r.id === pm.id);
            return found ? found : pm;
          });
          replacements.forEach(r => { if (!result.find(x => x.id === r.id)) result.push(r); });

          // Save to offline storage
          offlineStorage.saveAll(STORES.CHAT_MESSAGES, [realUserMessage, realAiMessage]);

          return result;
        });

        // Update the session with the new title if provided
        if (data.title) {
          dispatch({
            type: 'UPDATE_CHAT_SESSION',
            payload: {
              id: currentSessionId,
              updates: {
                last_message_at: new Date().toISOString(),
                title: data.title,
                document_ids: [...new Set([...selectedDocumentIds, ...finalAttachedDocumentIds])],
              }
            }
          });
        }

        if (processedFiles.length > 0) {
          const successful = processedFiles.filter(f => f.processing_status === 'completed').length;
          const failed = processedFiles.filter(f => f.processing_status === 'failed').length;

          if (successful > 0 && failed === 0) {
            toast.success(`Successfully processed ${successful} file${successful > 1 ? 's' : ''}`);
          } else if (successful > 0 && failed > 0) {
            toast.warning(`Processed ${successful} file${successful > 1 ? 's' : ''}, ${failed} failed`);
          } else if (failed > 0) {
            toast.error(`Failed to process ${failed} file${failed > 1 ? 's' : ''}`);
          }
        }
      } else {
        // === OFFLINE MODE ===
        const offlineAiMessage: Message = {
          id: `offline-ai-${uuidv4()}`,
          content: "I'm currently offline. I'll be able to help you once you're back online!",
          role: 'assistant',
          timestamp: new Date().toISOString(),
          isError: false,
          attachedDocumentIds: [],
          attachedNoteIds: [],
          session_id: currentSessionId,
          has_been_displayed: true,
        };

        // Save user message to offline storage for sync later
        await offlineStorage.save(STORES.CHAT_MESSAGES, optimisticUserMessage);
        await offlineStorage.addPendingSync('create', STORES.CHAT_MESSAGES, {
          content: messageContent,
          role: 'user',
          session_id: currentSessionId,
          attached_document_ids: finalAttachedDocumentIds,
          attached_note_ids: finalAttachedNoteIds,
          timestamp: optimisticUserMessage.timestamp
        });

        setChatMessages(prev => {
          const withoutOptimistic = prev.filter(msg =>
            msg.id !== optimisticUserMessageId && msg.id !== optimisticAiMessageId
          );
          return [...withoutOptimistic, optimisticUserMessage, offlineAiMessage];
        });

        toast.info('Message saved offline. AI will respond when you are back online.');
      }
      return true;
    } catch (error: any) {
      ////console.error('Error in handleSubmitMessage:', error);

      // Remove optimistic messages on error
      setChatMessages(prev => {
        return prev.filter(msg => !msg.id.startsWith('optimistic-'));
      });

      let errorMessage = 'Failed to send message';
      if (error.message?.includes('content size exceeds')) {
        errorMessage = 'Message too large. Please reduce file sizes or message length.';
      } else if (error.message?.includes('rate limit')) {
        errorMessage = 'Service is busy. Please try again in a moment.';
      } else if (error.message?.includes('network')) {
        errorMessage = 'Network error. Please check your connection and try again.';
      } else if (error.message) {
        errorMessage += `: ${error.message}`;
      }
      toast.error(errorMessage);
      return false;
    } finally {
      if (cleanupTimeout) {
        clearTimeout(cleanupTimeout);
      }
      dispatch({ type: 'SET_IS_SUBMITTING_USER_MESSAGE', payload: false });
      dispatch({ type: 'SET_IS_AI_LOADING', payload: false });
      dispatch({
        type: 'SET_FILE_PROCESSING_PROGRESS',
        payload: {
          processing: false,
          completed: 0,
          total: 0,
          phase: 'complete'
        }
      });
    }
  }, [
    user,
    activeChatSessionId,
    createNewChatSession,
    allChatMessages,
    documents,
    notes,
    buildRichContext,
    userProfile,
    dispatch,
    selectedDocumentIds,
    currentCourse,
    setChatMessages,
    startStreaming,
    accumulatedDataRef,
  ]);

  const handleDeleteMessage = useCallback(async (messageId: string) => {
    try {
      if (!user || !activeChatSessionId) {
        toast.error('Authentication required or no active chat session.');
        return;
      }

      // Optimistically remove from UI
      setChatMessages(prevMessages =>
        (prevMessages || []).filter(msg => msg.id !== messageId)
      );
      toast.info('Deleting message...');

      const { error } = await supabase
        .from('chat_messages')
        .delete()
        .eq('id', messageId)
        .eq('session_id', activeChatSessionId)
        .eq('user_id', user.id);

      if (error) {
        ////console.error('Error deleting message from DB:', error);
        toast.error('Failed to delete message from database.');
        // Could reload messages here to restore state
      } else {
        toast.success('Message deleted successfully.');
      }
    } catch (error: any) {
      ////console.error('Error in handleDeleteMessage:', error);
      toast.error(`Error deleting message: ${error.message || 'Unknown error'}`);
    }
  }, [user, activeChatSessionId, setChatMessages]);

  const handleRegenerateResponse = useCallback(async (lastUserMessageContent: string) => {
    if (!user || !activeChatSessionId) {
      toast.error('Authentication required or no active chat session.');
      return;
    }

    const lastAssistantMessage = filteredChatMessages.slice().reverse()
      .find(msg => msg.role === 'assistant');
    const lastUserMessage = filteredChatMessages.slice().reverse()
      .find(msg => msg.role === 'user');

    if (!lastUserMessage) {
      toast.info('No previous user message to regenerate from.');
      return;
    }

    // Mark message as updating in UI if it exists
    if (lastAssistantMessage) {
      setChatMessages(prevAllMessages =>
        (prevAllMessages || []).map(msg =>
          msg.id === lastAssistantMessage.id
            ? { ...msg, content: '', isError: false, isLoading: true, thinking_steps: [] }
            : msg
        )
      );
    }

    toast.info('Regenerating response...');

    try {
      await handleSubmitMessage(
        lastUserMessageContent,
        lastUserMessage.attachedDocumentIds,
        lastUserMessage.attachedNoteIds,
        lastUserMessage.image_url,
        lastUserMessage.image_mime_type,
        undefined,
        lastAssistantMessage?.id || null,
        lastUserMessage.id,
        undefined,
        true // Enable streaming for regeneration
      );
    } catch (error) {
      toast.error('Failed to regenerate response');

      if (lastAssistantMessage) {
        setChatMessages(prevAllMessages =>
          (prevAllMessages || []).map(msg =>
            msg.id === lastAssistantMessage.id
              ? { ...msg, isError: true, isLoading: false }
              : msg
          )
        );
      }
    }
  }, [user, activeChatSessionId, filteredChatMessages, setChatMessages, handleSubmitMessage]);

  const handleRetryFailedMessage = useCallback(async (
    originalUserMessageContent: string,
    failedAiMessageId: string
  ) => {
    if (!user || !activeChatSessionId) {
      toast.error('Authentication required or no active chat session.');
      return;
    }

    const lastUserMessage = filteredChatMessages.slice().reverse()
      .find(msg => msg.role === 'user' && msg.content === originalUserMessageContent);

    if (!lastUserMessage) {
      toast.error('Could not find original user message to retry.');
      return;
    }

    // Mark message as retrying in UI
    setChatMessages(prevAllMessages =>
      (prevAllMessages || []).map(msg =>
        msg.id === failedAiMessageId
          ? { ...msg, content: '', isError: false, isLoading: true }
          : msg
      )
    );

    toast.info('Retrying message...');

    try {
      await handleSubmitMessage(
        originalUserMessageContent,
        lastUserMessage.attachedDocumentIds,
        lastUserMessage.attachedNoteIds,
        lastUserMessage.image_url,
        lastUserMessage.image_mime_type,
        undefined,
        failedAiMessageId,
        lastUserMessage.id,
        undefined,
        true // Enable streaming for retry
      );
    } catch (error) {
      toast.error('Failed to retry message');

      setChatMessages(prevAllMessages =>
        (prevAllMessages || []).map(msg =>
          msg.id === failedAiMessageId
            ? { ...msg, isError: true, isLoading: false }
            : msg
        )
      );
    }
  }, [user, activeChatSessionId, filteredChatMessages, setChatMessages, handleSubmitMessage]);

  const handleInterruptMessage = useCallback(() => {
    stopStreaming();
    toast.info('AI response interrupted.');
  }, [stopStreaming]);

  const handlePauseGeneration = useCallback(() => {
    pauseStreaming();
    toast.info('AI response paused.');
  }, [pauseStreaming]);

  const handleResumeGeneration = useCallback(async (lastUserMessageContent: string, lastAssistantMessageId: string) => {
    if (!user || !activeChatSessionId) {
      toast.error('Authentication required or no active chat session.');
      return;
    }

    const lastUserMessage = filteredChatMessages.slice().reverse()
      .find(msg => msg.role === 'user' && msg.content === lastUserMessageContent);

    if (!lastUserMessage) {
      toast.error('Could not find original user message to resume from.');
      return;
    }

    setChatMessages(prevAllMessages =>
      (prevAllMessages || []).map(msg =>
        msg.id === lastAssistantMessageId
          ? { ...msg, isError: false, isLoading: true }
          : msg
      )
    );

    toast.info('Resuming AI response...');

    try {
      await handleSubmitMessage(
        lastUserMessageContent,
        lastUserMessage.attachedDocumentIds,
        lastUserMessage.attachedNoteIds,
        lastUserMessage.image_url,
        lastUserMessage.image_mime_type,
        undefined,
        lastAssistantMessageId,
        lastUserMessage.id,
        undefined,
        true // Enable streaming for resume
      );
    } catch (error) {
      toast.error('Failed to resume response');
      setChatMessages(prevAllMessages =>
        (prevAllMessages || []).map(msg =>
          msg.id === lastAssistantMessageId
            ? { ...msg, isError: true, isLoading: false }
            : msg
        )
      );
    }
  }, [user, activeChatSessionId, filteredChatMessages, setChatMessages, handleSubmitMessage]);

  const handleEditAndResendMessage = useCallback(async (
    editedUserMessageContent: string,
    originalUserMessageId: string,
    originalAssistantMessageId: string | null,
    attachedDocumentIds: string[] = [],
    attachedNoteIds: string[] = [],
    image_url: string | null = null,
    image_mime_type: string | null = null,
  ) => {
    if (!user || !activeChatSessionId) {
      toast.error('Authentication required or no active chat session.');
      return;
    }

    // Mark original messages as updating in-place instead of removing them
    setChatMessages(prevAllMessages =>
      (prevAllMessages || []).map(msg => {
        if (msg.id === originalUserMessageId) {
          return { ...msg, content: editedUserMessageContent, isError: false, isLoading: true };
        }
        if (originalAssistantMessageId && msg.id === originalAssistantMessageId) {
          return { ...msg, content: '', isError: false, isLoading: true, thinking_steps: [] };
        }
        return msg;
      })
    );

    toast.info('Editing and resending message...');

    try {
      await handleSubmitMessage(
        editedUserMessageContent,
        attachedDocumentIds,
        attachedNoteIds,
        image_url,
        image_mime_type,
        undefined, // No existing AI message update target for the user edit
        originalAssistantMessageId,
        originalUserMessageId,
        undefined,
        true // Enable streaming
      );
    } catch (error) {
      toast.error('Failed to edit and resend message');
      // Optionally re-add original messages or show error state
    }
  }, [user, activeChatSessionId, setChatMessages, handleSubmitMessage]);

  const handleSuggestAiCorrection = useCallback(async (correctionPrompt: string) => {
    if (!user || !activeChatSessionId) {
      toast.error('Authentication required or no active chat session.');
      return;
    }

    toast.info('Sending correction request to AI...');

    try {
      await handleSubmitMessage(
        correctionPrompt,
        [], // No specific documents unless they were already attached
        [], // No specific notes
        undefined,
        undefined,
        undefined,
        null, // This is a new message, not an update to an old one or it can be a new exchange
        undefined,
        undefined,
        true // Enable streaming
      );
    } catch (error) {
      toast.error('Failed to send correction request');
    }
  }, [user, activeChatSessionId, handleSubmitMessage]);

  /**
   * Mirrors mobile AIChatViewModel.respondToConfirmation: clears the pending
   * batch and sends the user's decision as a normal chat message so the
   * backend's confirmation ledger resolves the held actions.
   */
  const respondToConfirmation = useCallback(async (accepted: boolean, customText?: string) => {
    const pending = pendingConfirmation;
    if (!pending) return false;

    setPendingConfirmation(null);

    const trimmed = (customText || '').trim();
    let message: string;
    if (accepted && trimmed) {
      message = `Yes, go ahead. ${trimmed}`;
    } else if (trimmed) {
      message = trimmed;
    } else if (accepted) {
      message = 'Yes, go ahead.';
    } else {
      message = `No, cancel the ${pending.count} pending item(s).`;
    }

    const streamingEnabled = typeof localStorage !== 'undefined'
      && localStorage.getItem('ai-streaming-mode') === 'true';

    return handleSubmitMessage(
      message,
      [],
      [],
      undefined,
      undefined,
      undefined,
      null,
      null,
      undefined,
      streamingEnabled
    );
  }, [pendingConfirmation, handleSubmitMessage]);

  const dismissConfirmation = useCallback(() => {
    setPendingConfirmation(null);
  }, []);

  return {
    handleSubmitMessage,
    handleDeleteMessage,
    handleRegenerateResponse,
    handleRetryFailedMessage,
    handleInterruptMessage,
    handlePauseGeneration,
    handleResumeGeneration,
    handleEditAndResendMessage,
    handleSuggestAiCorrection,
    respondToConfirmation,
    dismissConfirmation,
    buildRichContext,
    streamingState, // Export streaming state
    stopStreaming, // Export stop streaming function
    pendingConfirmation,
  };
};

// Helper hook for session management
export const useSessionHelpers = () => {
  const {
    user,
    chatSessions,
    activeChatSessionId,
    dispatch,
    loadChatSessions
  } = useAppContext();

  const extractFirstSentence = useCallback((text: string): string => {
    if (!text) return 'New Chat';

    // Remove markdown and clean text
    const cleanText = text
      .replace(/[#*`]/g, '')
      .replace(/\n+/g, ' ')
      .trim();

    // Find first sentence
    const sentences = cleanText.split(/[.!?]+/);
    const firstSentence = sentences[0]?.trim();

    if (firstSentence && firstSentence.length > 5) {
      return firstSentence.length > 50
        ? firstSentence.substring(0, 47) + '...'
        : firstSentence;
    }

    return 'New Chat';
  }, []);

  const switchToSession = useCallback(async (sessionId: string) => {
    if (sessionId === activeChatSessionId) return;

    dispatch({ type: 'SET_ACTIVE_CHAT_SESSION', payload: sessionId });

    // Update selected document IDs for the new session
    const session = chatSessions.find(s => s.id === sessionId);
    if (session) {
      dispatch({
        type: 'SET_SELECTED_DOCUMENT_IDS',
        payload: session.document_ids || []
      });
    }
  }, [activeChatSessionId, chatSessions, dispatch]);

  const updateSessionTitle = useCallback(async (sessionId: string, newTitle: string) => {
    if (!user) return;

    try {
      const { error } = await supabase
        .from('chat_sessions')
        .update({ title: newTitle })
        .eq('id', sessionId)
        .eq('user_id', user.id);

      if (error) throw error;

      dispatch({
        type: 'UPDATE_CHAT_SESSION',
        payload: { id: sessionId, updates: { title: newTitle } }
      });

      return true;
    } catch (error) {
      //console.error('Error updating session title:', error);
      return false;
    }
  }, [user, dispatch]);

  return {
    extractFirstSentence,
    switchToSession,
    updateSessionTitle,
  };
};

// Helper hook for data operations
export const useDataHelpers = () => {
  const {
    setNotes,
    setRecordings,
    setDocuments,
    setScheduleItems,
    loadDataIfNeeded,
  } = useAppContext();

  const refreshAllData = useCallback(async () => {
    await Promise.all([
      loadDataIfNeeded('notes'),
      loadDataIfNeeded('recordings'),
      loadDataIfNeeded('documents'),
      loadDataIfNeeded('scheduleItems'),
      loadDataIfNeeded('quizzes'),
    ]);
  }, [loadDataIfNeeded]);

  const addOptimisticNote = useCallback((note: Note) => {
    setNotes(prev => [note, ...prev]);
  }, [setNotes]);

  const updateOptimisticNote = useCallback((noteId: string, updates: Partial<Note>) => {
    setNotes(prev => prev.map(note =>
      note.id === noteId ? { ...note, ...updates } : note
    ));
  }, [setNotes]);

  const removeOptimisticNote = useCallback((noteId: string) => {
    setNotes(prev => prev.filter(note => note.id !== noteId));
  }, [setNotes]);

  return {
    refreshAllData,
    addOptimisticNote,
    updateOptimisticNote,
    removeOptimisticNote,
  };
};

export default useMessageHandlers;
