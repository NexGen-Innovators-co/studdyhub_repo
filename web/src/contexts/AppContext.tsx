// contexts/AppContext.tsx - Complete implementation with proper types and timeouts
import React, {
  createContext,
  useReducer,
  useCallback,
  useEffect,
  useMemo,
  ReactNode,
  useState,
  useRef
} from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { toast } from 'sonner';
import { supabase } from '../integrations/supabase/client';
import { useAuth } from '../hooks/useAuth';
import { useAppData } from '../hooks/useAppData';
import { useAppOperations } from '../hooks/useAppOperations';
import { useAudioProcessing } from '../modules/classRecordings/hooks/useAudioProcessing';
import { Message, ChatSession, FileData, ClassRecording, ScheduleItem, Quiz } from '../types/Class';
import { Document as AppDocument, UserProfile } from '../types/Document';
import { Note } from '../types/Note';
import { appReducer, initialAppState, AppState, AppAction } from './appReducer';
import { DocumentFolder, FolderTreeNode } from '@/types/Folder';
import { DataLoadingState } from '../hooks/useAppData';
import { useSocialData } from '../hooks/useSocialData';
import { clearCache } from '../utils/socialCache'
import { PlanType, SubscriptionLimits, Subscription, useSubscription, } from '@/hooks/useSubscription';
import { useOfflineSync } from '@/hooks/useOfflineSync';
import { offlineStorage, STORES } from '@/utils/offlineStorage';
import { useEducationContext } from '../modules/onboarding/hooks/useEducationContext';
import { useEducatorPermissions } from '../modules/educator/hooks/useEducatorPermissions';
import type { UserEducationContext, EducatorPermissions } from '../types/Education';
import { chatService } from '../services/chatService';
import { STREAM_BROADCAST_EVENT, REMOTE_STREAM_PREFIX, getRealtimeClientId, getStreamChannelName } from '../modules/aiChat/utils/streamRealtime';

// Context interface
interface AppContextType extends AppState {
  setPendingAttachment: (ids: string[] | null) => void;
  // Auth & data hooks
  user: any;
  authLoading: boolean;

  // Data from useAppData
  notes: Note[];
  recordings: ClassRecording[];
  scheduleItems: ScheduleItem[];
  allChatMessages: Message[];
  documents: AppDocument[];
  userProfile: UserProfile | null;
  activeNote: Note | null;
  searchQuery: string;
  selectedCategory: string;
  isSidebarOpen: boolean;
  isAILoading: boolean;
  filteredNotes: Note[];
  quizzes: Quiz[];
  dataPagination: any;

  // Computed values
  currentActiveTab: string;
  filteredChatMessages: Message[];
  sessionIdFromUrl: string | null;
  currentCourse: { id: string; code?: string; title?: string } | null;

  // Actions
  dispatch: React.Dispatch<AppAction>;

  // Theme actions
  handleThemeChange: (theme: 'light' | 'dark') => void;

  // Chat session actions
  loadChatSessions: () => Promise<void>;
  createNewChatSession: (sourceIds?: string[]) => Promise<string | null>;
  deleteChatSession: (sessionId: string) => Promise<void>;
  renameChatSession: (sessionId: string, newTitle: string) => Promise<void>;
  handleLoadMoreChatSessions: () => void;

  // Message actions
  loadSessionMessages: (sessionId: string) => Promise<void>;
  handleLoadOlderChatMessages: () => Promise<void>;
  handleDeleteMessage: (messageId: string) => Promise<void>;
  handleRegenerateResponse: (lastUserMessageContent: string) => Promise<void>;
  handleRetryFailedMessage: (originalUserMessageContent: string, failedAiMessageId: string) => Promise<void>;
  handleMessageUpdate: (updatedMessage: Message) => void;
  handleReplaceOptimisticMessage: (tempId: string, newMessage: Message) => void;

  // App operations
  appOperations: ReturnType<typeof useAppOperations>;

  // Audio processing
  audioProcessing: ReturnType<typeof useAudioProcessing>;


  // Navigation
  handleNavigateToTab: (tab: string) => void;
  handleCreateNew: (type: 'note' | 'recording' | 'schedule' | 'document') => void;
  handleCreateNoteWithData: (title: string, content: string, category: any) => void;
  isCreateNoteDialogOpen: boolean;
  setIsCreateNoteDialogOpen: (open: boolean) => void;

  // Data setters from useAppData
  setNotes: (notes: Note[] | ((prev: Note[]) => Note[])) => void;
  setRecordings: (recordings: any[] | ((prev: any[]) => any[])) => void;
  setScheduleItems: (items: any[] | ((prev: any[]) => any[])) => void;
  setChatMessages: (messages: Message[] | ((prev: Message[]) => Message[])) => void;
  setDocuments: (docs: AppDocument[] | ((prev: AppDocument[]) => AppDocument[])) => void;
  setUserProfile: (profile: UserProfile | null | ((prev: UserProfile | null) => UserProfile | null)) => void;
  setActiveNote: (note: Note | null | ((prev: Note | null) => Note | null)) => void;
  setSearchQuery: (query: string) => void;
  setSelectedCategory: (category: string) => void;
  setIsSidebarOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  setActiveTab: (tab: any) => void;
  setIsAILoading: (loading: boolean) => void;
  loadDataIfNeeded: (dataType: string, force?: boolean) => void;
  loadMoreNotes: () => void;
  loadMoreRecordings: () => void;
  loadMoreDocuments: () => void;
  loadMoreSchedule: () => void;
  loadMoreQuizzes: () => void;
  addDocument: (document: AppDocument) => void; // Add this function
  forceRefreshDocuments: () => Promise<void>; // Added for context consumers
  folders: DocumentFolder[];
  folderTree: FolderTreeNode[];
  setFolders: (folders: DocumentFolder[] | ((prev: DocumentFolder[]) => DocumentFolder[])) => void;
  loadFolders: (userId: string, isInitial?: boolean) => Promise<void>;
  updateDocument: (document: AppDocument) => void;
  detailedDataLoading: DataLoadingState;

  inputMessage: string;
  setInputMessage: (message: string) => void;
  attachedFiles: FileData[];
  setAttachedFiles: (files: FileData[] | ((prev: FileData[]) => FileData[])) => void;
  expandedMessages: Set<string>;
  setExpandedMessages: (messages: Set<string> | ((prev: Set<string>) => Set<string>)) => void;
  isCurrentlySending: boolean;
  setIsCurrentlySending: (sending: boolean) => void;
  isAiTyping: boolean;
  setIsAiTyping: (typing: boolean) => void;
  isLoadingSession: boolean;
  setIsLoadingSession: (loading: boolean) => void;
  dataErrors: Record<string, string>;
  clearError: (dataType: string) => void;
  retryLoading: (dataType: string) => void;
  // ← Added socialData to the interface
  socialData: ReturnType<typeof useSocialData>;
  refreshNotes: () => Promise<void>; // Add this
  refreshQuizzes: () => Promise<void>;
  refreshData: (dataType: keyof DataLoadingState) => void; // Added generic refresh
  dataLoading: DataLoadingState;
  navigateToNote: (noteId: string | null) => void; // Fix the syntax error
  subscription: Subscription | null;
  subscriptionLoading: boolean;
  subscriptionTier: PlanType;
  subscriptionLimits: SubscriptionLimits;
  checkSubscriptionAccess: (feature: keyof SubscriptionLimits) => boolean;
  refreshSubscription: () => Promise<void>;
  daysRemaining: number;
  bonusAiCredits: number;
  isAdmin: boolean;
  isAdminLoading: boolean;
  educationContext: UserEducationContext | null;
  educationLoading: boolean;
  refetchEducation: () => Promise<void>;
  educatorPermissions: EducatorPermissions | null;
  educatorLoading: boolean;
  refetchEducatorPermissions: () => Promise<void>;
}

// Create context
export const AppContext = createContext<AppContextType | undefined>(undefined);

// Constants
const MAX_HISTORY_MESSAGES = 1000;
const CHAT_SESSIONS_PER_PAGE = 15;
const CHAT_MESSAGES_PER_PAGE = 25;

// Timeout constants
const API_TIMEOUT = 30000; // 30 seconds
const LOADING_TIMEOUT = 10000; // 10 seconds for loading states

// Type definitions for Supabase responses
interface SupabaseChatSession {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  document_ids: string[];
  user_id: string;
  message_count: number;
}

interface SupabaseChatMessage {
  id: string;
  content: string;
  role: 'user' | 'assistant';
  timestamp: string;
  is_error: boolean;
  attached_document_ids: string[];
  attached_note_ids: string[];
  image_url: string | null;
  image_mime_type: string | null;
  session_id: string;
  has_been_displayed: boolean;
  files_metadata: any;
  thinking_steps?: any[] | null;
}

// Helper function for timeout handling
const withTimeout = async <T,>(
  supabaseQuery: any,
  timeoutMs: number,
  errorMessage: string
): Promise<{ data: T | null; error: any }> => {
  try {
    // Create a timeout promise
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${errorMessage} (timeout after ${timeoutMs}ms)`)), timeoutMs)
    );

    // Execute the Supabase query and race it against the timeout
    const result = await Promise.race([supabaseQuery, timeoutPromise]);
    return result;
  } catch (error) {
    return { data: null, error };
  }
};

// Helper function to handle loading state with timeout
const useLoadingWithTimeout = (initialState = false) => {
  const [isLoading, setIsLoading] = useState(initialState);
  const timeoutRef = useRef<NodeJS.Timeout>();

  const setLoadingWithTimeout = useCallback((loading: boolean) => {
    setIsLoading(loading);

    // Clear existing timeout
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
    }

    // Set timeout to automatically reset loading state
    if (loading) {
      timeoutRef.current = setTimeout(() => {
        setIsLoading(false);
        ////console.warn('Loading state timeout - resetting loading state');
      }, LOADING_TIMEOUT);
    }
  }, []);

  // Cleanup timeout on unmount
  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    };
  }, []);

  return [isLoading, setLoadingWithTimeout] as const;
};

// Provider component
export function AppProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(appReducer, initialAppState);
  // Setter for pendingAttachment
  const setPendingAttachment = useCallback((ids: string[] | null) => {
    dispatch({ type: 'SET_PENDING_ATTACHMENT', payload: ids });
  }, []);
  const { user, loading: authLoading, signOut } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  // Use loading states with timeouts
  const [isLoadingSessionMessages, setIsLoadingSessionMessages] = useLoadingWithTimeout(false);
  const [isLoadingChatSessions, setIsLoadingChatSessions] = useLoadingWithTimeout(false);
  const [isCreateNoteDialogOpen, setIsCreateNoteDialogOpen] = useState(false);
  const {
    subscription,
    tier: subscriptionTier,
    limits: subscriptionLimits,
    daysRemaining,
    isLoading: subscriptionLoading,
    bonusAiCredits,
    checkAccess,
    checkAccess: checkSubscriptionAccess,
    refreshSubscription,
  } = useSubscription();

  // Centralized admin check — one query shared by all consumers
  const [isAdmin, setIsAdmin] = useState(false);
  const [isAdminLoading, setIsAdminLoading] = useState(true);

  useEffect(() => {
    const checkAdminStatus = async () => {
      if (!user) {
        setIsAdmin(false);
        setIsAdminLoading(false);
        return;
      }
      if (!navigator.onLine) {
        setIsAdminLoading(false);
        return;
      }
      try {
        const { data, error } = await supabase
          .from('admin_users')
          .select('id, is_active')
          .eq('user_id', user.id)
          .eq('is_active', true)
          .maybeSingle();
        setIsAdmin(!error && !!data);
      } catch {
        setIsAdmin(false);
      } finally {
        setIsAdminLoading(false);
      }
    };
    checkAdminStatus();
  }, [user]);
  // Get all data from useAppData hook
  const appData = useAppData(user);
  const {
    dataErrors,
    clearError,
    notes,
    recordings,
    scheduleItems,
    chatMessages: allChatMessages,
    documents,
    userProfile,
    activeNote,
    searchQuery,
    selectedCategory,
    isSidebarOpen,
    isAILoading,
    filteredNotes,
    loading: overallLoading,
    quizzes,
    dataPagination,
    setNotes,
    setRecordings,
    setScheduleItems,
    setChatMessages,
    setDocuments,
    setUserProfile,
    setActiveNote,
    setSearchQuery,
    setSelectedCategory,
    setIsSidebarOpen,
    setActiveTab,
    setIsAILoading,
    loadDataIfNeeded,
    forceRefreshDocuments,
    loadMoreNotes,
    loadMoreRecordings,
    loadMoreDocuments,
    loadMoreSchedule,
    loadMoreQuizzes,
    setQuizzes,
    folders,
    folderTree,
    setFolders,
    loadFolders,
    loadSpecificDocuments,
    loadSpecificNotes,
    refreshNotes,
    refreshQuizzes,
    retryLoading,
  } = appData;

  const refreshData = useCallback((dataType: keyof DataLoadingState) => {
    retryLoading(dataType);
  }, [retryLoading]);

  // Ref to hold social refresh (set after socialData hook is created)
  const socialRefreshRef = useRef<(() => void) | null>(null);

  const retryAllData = useCallback(() => {
    if (user?.id) {
      retryLoading('profile');
      retryLoading('notes');
      retryLoading('folders');
      retryLoading('documents');
      retryLoading('recordings');
      retryLoading('scheduleItems');
      retryLoading('quizzes');
      // Also refresh social feed on reconnect (throttled — max once per 30s)
      socialRefreshRef.current?.();
    }
  }, [user?.id, retryLoading]);

  const { syncPendingChanges } = useOfflineSync(retryAllData);

  const addDocument = useCallback((document: AppDocument) => {
    setDocuments(prev => [document, ...prev]);
  }, [setDocuments]);


  // Update document function
  const updateDocument = useCallback((document: AppDocument) => {
    setDocuments(prev => prev.map(doc => doc.id === document.id ? document : doc));
  }, [setDocuments]);

  // Audio processing
  const audioProcessing = useAudioProcessing({
    onAddRecording: (rec) => setRecordings(prev => [...prev, rec]),
    onUpdateRecording: (rec) => setRecordings(prev => prev.map(r => r.id === rec.id ? rec : r)),
    onNoteCreated: (note) => setNotes(prev => [note, ...prev]),
    onRefreshNotes: refreshNotes
  });
  const enhancedDataLoading = useMemo(() => ({
    ...appData.dataLoading,
    errors: dataErrors
  }), [appData.dataLoading, dataErrors]);
  // App operations
  const appOperations = useAppOperations({
    notes,
    recordings,
    scheduleItems,
    chatMessages: allChatMessages,
    documents,
    userProfile,
    activeNote,
    setNotes,
    setRecordings,
    setScheduleItems,
    setChatMessages,
    setDocuments,
    setQuizzes,
    setUserProfile,
    setActiveNote,
    setActiveTab,
    setIsAILoading,
    folders,
    setFolders,
    subscriptionTier,
    subscriptionLimits,
    checkSubscriptionAccess,
    refreshSubscription,
    refreshData: retryAllData,
    isAdmin,
  });
  const socialData = useSocialData(userProfile);

  // Education context — loaded once per auth session, skipped during onboarding
  const {
    educationContext,
    isLoading: educationLoading,
    refetch: refetchEducation,
  } = useEducationContext(userProfile?.onboarding_completed);

  // Educator permissions — loaded once per auth session
  const {
    permissions: educatorPermissions,
    isLoading: educatorLoading,
    refetch: refetchEducatorPermissions,
  } = useEducatorPermissions();

  // Wire social refresh into the ref so retryAllData can trigger it
  useEffect(() => {
    socialRefreshRef.current = socialData.throttledRefresh;
  }, [socialData.throttledRefresh]);
  useEffect(() => {
    const handleRefreshQuizzes = () => {
      void refreshQuizzes();
    };
    window.addEventListener('refresh-quizzes', handleRefreshQuizzes);
    return () => window.removeEventListener('refresh-quizzes', handleRefreshQuizzes);
  }, [refreshQuizzes]);
  const navigateToNote = useCallback((noteId: string | null) => {
    if (noteId) {
      navigate(`/notes/${noteId}`, { replace: true });
    } else {
      navigate('/notes', { replace: true });
    }
  }, [navigate]);
  // Theme management
  useEffect(() => {
    if (typeof document !== 'undefined') {
      const html = document.documentElement;
      let theme = state.currentTheme;
      // If no theme is set, use system preference
      if (!theme) {
        theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }
      if (theme === 'dark') {
        html.classList.add('dark');
      } else {
        html.classList.remove('dark');
      }
      localStorage.setItem('theme', theme);
    }
  }, [state.currentTheme]);
  useEffect(() => {
    if (!user) {
      // User logged out, clear cache
      clearCache();
    }
  }, [user]);
  const handleThemeChange = useCallback((theme: 'light' | 'dark') => {
    dispatch({ type: 'SET_THEME', payload: theme });
  }, []);

  // Computed values
  const currentActiveTab = useMemo((): 'notes' | 'recordings' | 'schedule' | 'chat' | 'documents' | 'social' | 'settings' | 'quizzes' | 'analytics' | 'dashboard' | 'podcasts' | 'library' | 'flashcards' => {
    const path = location.pathname.split('/')[1];
    switch (path) {
      case 'notes': return 'notes';
      case 'recordings': return 'recordings';
      case 'schedule': return 'schedule';
      case 'chat': return 'chat';
      case 'documents': return 'documents';
      case 'social': return 'social';
      case 'settings': return 'settings';
      case 'quizzes': return 'quizzes';
      case 'podcasts': return 'podcasts';
      case 'library': return 'library';
      case 'flashcards': return 'flashcards';
      case 'analytics': return 'analytics';
      default: return 'dashboard';
    }
  }, [location.pathname]);

  const sessionIdFromUrl = useMemo(() => {
    const pathParts = location.pathname.split('/');
    if (pathParts[1] === 'chat' && pathParts[2]) {
      return pathParts[2];
    }
    return null;
  }, [location.pathname]);

  const filteredChatMessages = useMemo(() => {
    if (!state.activeChatSessionId) return [];
    return allChatMessages
      .filter(msg => msg.session_id === state.activeChatSessionId)
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  }, [allChatMessages, state.activeChatSessionId]);

  // Helper function to build context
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
      context += 'ATTACHED DOCUMENTS:\n';
      for (const doc of selectedDocs) {
        const docInfo = `Title: ${doc.title}\nFile: ${doc.file_name}\nType: ${doc.type}\n`;
        if (doc.content_extracted) {
          context += docInfo + `Content: ${doc.content_extracted}\n\n`;
        } else {
          context += docInfo + `Content: ${doc.processing_status === 'completed'
            ? 'No extractable content found'
            : `Processing status: ${doc.processing_status || 'pending'}`}\n\n`;
        }
      }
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

  const loadChatSessions = useCallback(async () => {
    try {
      if (!user) return;

      setIsLoadingChatSessions(true);

      const { data, error } = await withTimeout<SupabaseChatSession[]>(
        supabase
          .from('chat_sessions')
          .select('*')
          .eq('user_id', user.id)
          // sort by most recently active, then most recently modified
          .order('last_message_at', { ascending: false })
          .order('updated_at', { ascending: false })
          .range(0, state.chatSessionsLoadedCount - 1),
        API_TIMEOUT,
        'Failed to load chat sessions'
      );

      if (error) {
        if (!navigator.onLine) {
          const offlineSessions = await offlineStorage.getAll<ChatSession>(STORES.CHAT_SESSIONS);
          const userSessions = offlineSessions
            .filter(s => s.user_id === user.id)
            .sort((a, b) => new Date(b.last_message_at).getTime() - new Date(a.last_message_at).getTime());

          dispatch({ type: 'SET_CHAT_SESSIONS', payload: userSessions });
          return;
        }
        throw error;
      }

      const formattedSessions: ChatSession[] = (data || []).map((session: SupabaseChatSession) => ({
        id: session.id,
        title: session.title,
        created_at: session.created_at,
        updated_at: session.updated_at,
        last_message_at: session.last_message_at || new Date().toISOString(),
        document_ids: session.document_ids || [],
        user_id: session.user_id,
        message_count: session.message_count || 0,
      }));

      // Save to offline storage
      await offlineStorage.saveAll(STORES.CHAT_SESSIONS, formattedSessions);

      dispatch({ type: 'SET_CHAT_SESSIONS', payload: formattedSessions });
      dispatch({
        type: 'SET_HAS_MORE_CHAT_SESSIONS',
        payload: formattedSessions.length === state.chatSessionsLoadedCount
      });
    } catch (error) {
      ////console.error('Error loading chat sessions:', error);
      // toast.error('Failed to load chat sessions.');
    } finally {
      setIsLoadingChatSessions(false);
    }
  }, [user, state.chatSessionsLoadedCount, setIsLoadingChatSessions]);

  const handleLoadMoreChatSessions = useCallback(() => {
    dispatch({
      type: 'INCREMENT_CHAT_SESSIONS_LOADED_COUNT',
      payload: CHAT_SESSIONS_PER_PAGE
    });
  }, []);

  const createNewChatSession = useCallback(async (sourceIds = state.selectedDocumentIds): Promise<string | null> => {
    try {
      if (!user) {
        toast.error('Please sign in to create a new chat session.');
        return null;
      }

      // if offline, fall back to local behaviour (same as before)
      if (!navigator.onLine) {
        const offlineId = `offline-${Date.now()}`;
        const newSession: ChatSession = {
          id: offlineId,
          title: 'New Chat (Offline)',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          last_message_at: new Date().toISOString(),
          document_ids: sourceIds,
          message_count: 0,
          user_id: user.id,
        };

        await offlineStorage.save(STORES.CHAT_SESSIONS, newSession);
        await offlineStorage.addPendingSync('create', STORES.CHAT_SESSIONS, {
          user_id: user.id,
          title: 'New Chat',
          document_ids: sourceIds,
          message_count: 0,
        });

        dispatch({ type: 'ADD_CHAT_SESSION', payload: newSession });
        dispatch({ type: 'SET_ACTIVE_CHAT_SESSION', payload: offlineId });
        dispatch({ type: 'SET_SELECTED_DOCUMENT_IDS', payload: sourceIds });
        navigate(`/chat/${offlineId}`, { replace: true });
        return offlineId;
      }

      const sessionData = await chatService.createSession({ document_ids: sourceIds });
      const sessionId = sessionData.id;
      const existing = sessionData.existing;
      if (existing && sessionId) {
        dispatch({
          type: 'UPDATE_CHAT_SESSION',
          payload: { id: sessionId, updates: { document_ids: sourceIds } },
        });
        dispatch({ type: 'SET_ACTIVE_CHAT_SESSION', payload: sessionId });
        dispatch({ type: 'SET_SELECTED_DOCUMENT_IDS', payload: sourceIds });
        navigate(`/chat/${sessionId}`, { replace: true });
        return sessionId;
      }

      const newSession: ChatSession = {
        id: sessionData.id,
        title: sessionData.title,
        created_at: sessionData.created_at,
        updated_at: sessionData.updated_at,
        last_message_at: sessionData.last_message_at || new Date().toISOString(),
        document_ids: sessionData.document_ids || [],
        message_count: sessionData.message_count || 0,
        user_id: sessionData.user_id,
      };

      dispatch({ type: 'ADD_CHAT_SESSION', payload: newSession });
      dispatch({ type: 'SET_ACTIVE_CHAT_SESSION', payload: newSession.id });
      dispatch({ type: 'SET_SELECTED_DOCUMENT_IDS', payload: newSession.document_ids || [] });
      dispatch({ type: 'SET_HAS_MORE_MESSAGES', payload: false });
      dispatch({ type: 'SET_IS_LOADING_SESSION_MESSAGES', payload: false });

      navigate(`/chat/${newSession.id}`, { replace: true });
      toast.success('New chat session created!');
      return newSession.id;
    } catch (error: any) {
      ////console.error('Error creating new session:', error);
      toast.error(`Failed to create new chat session: ${error.message || 'Unknown error'}`);
      return null;
    }
  }, [user, state.selectedDocumentIds, navigate]);

  const deleteChatSession = useCallback(async (sessionId: string) => {
    try {
      if (!user) return;

      const { error } = await withTimeout<null>(
        supabase
          .from('chat_sessions')
          .delete()
          .eq('id', sessionId)
          .eq('user_id', user.id),
        API_TIMEOUT,
        'Failed to delete chat session'
      );

      if (error) throw error;

      dispatch({ type: 'REMOVE_CHAT_SESSION', payload: sessionId });
      dispatch({ type: 'SET_CHAT_SESSIONS_LOADED_COUNT', payload: CHAT_SESSIONS_PER_PAGE });
      await loadChatSessions();

      if (state.activeChatSessionId === sessionId) {
        if (state.chatSessions.length > 1) {
          const remainingSessions = state.chatSessions.filter(s => s.id !== sessionId);
          if (remainingSessions.length > 0) {
            const mostRecent = remainingSessions.sort((a, b) =>
              new Date(b.last_message_at).getTime() - new Date(a.last_message_at).getTime()
            )[0];
            dispatch({ type: 'SET_ACTIVE_CHAT_SESSION', payload: mostRecent.id });
            navigate(`/chat/${mostRecent.id}`, { replace: true });
          } else {
            dispatch({ type: 'SET_ACTIVE_CHAT_SESSION', payload: null });
            dispatch({ type: 'SET_HAS_MORE_MESSAGES', payload: false });
            navigate('/chat', { replace: true });
          }
        } else {
          dispatch({ type: 'SET_ACTIVE_CHAT_SESSION', payload: null });
          dispatch({ type: 'SET_HAS_MORE_MESSAGES', payload: false });
          navigate('/chat', { replace: true });
        }
      }

      toast.success('Chat session deleted.');
    } catch (error: any) {
      ////console.error('Error deleting session:', error);
      toast.error(`Failed to delete chat session: ${error.message || 'Unknown error'}`);
    }
  }, [user, state.chatSessions, state.activeChatSessionId, loadChatSessions, navigate]);

  const renameChatSession = useCallback(async (sessionId: string, newTitle: string) => {
    try {
      if (!user) return;

      const { error } = await withTimeout<null>(
        supabase
          .from('chat_sessions')
          .update({ title: newTitle })
          .eq('id', sessionId)
          .eq('user_id', user.id),
        API_TIMEOUT,
        'Failed to rename chat session'
      );

      if (error) throw error;

      dispatch({
        type: 'UPDATE_CHAT_SESSION',
        payload: { id: sessionId, updates: { title: newTitle } }
      });
      toast.success('Chat session renamed.');
    } catch (error) {
      ////console.error('Error renaming session:', error);
      toast.error('Failed to rename chat session');
    }
  }, [user]);

  // Message management
  const loadSessionMessages = useCallback(async (sessionId: string) => {
    if (!user) return;

    // Prevent multiple simultaneous loads
    if (isLoadingSessionMessages) return;

    setIsLoadingSessionMessages(true);

    try {
      const startTime = Date.now();

      // OPTIMIZATION 1: Use single query with better indexing
      // Only select necessary fields for initial load
      const { data, error } = await withTimeout<SupabaseChatMessage[]>(
        supabase
          .from('chat_messages')
          .select('id, content, role, timestamp, is_error, attached_document_ids, attached_note_ids, session_id, has_been_displayed, files_metadata, thinking_steps, image_url, image_mime_type')
          .eq('session_id', sessionId)
          .order('timestamp', { ascending: false })
          .limit(CHAT_MESSAGES_PER_PAGE),
        API_TIMEOUT,
        'Failed to load session messages'
      );

      const loadTime = Date.now() - startTime;

      if (error) {
        if (!navigator.onLine) {
          const offlineMsgs = await offlineStorage.getAll<Message>(STORES.CHAT_MESSAGES);
          const sessionMsgs = offlineMsgs
            .filter(m => m.session_id === sessionId)
            .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

          setChatMessages(sessionMsgs);
          return;
        }
        throw error;
      }

      const fetchedMessages: Message[] = (data || []).reverse().map((msg: SupabaseChatMessage) => ({
        id: msg.id,
        content: msg.content,
        role: msg.role as 'user' | 'assistant',
        timestamp: msg.timestamp || new Date().toISOString(),
        isError: msg.is_error || false,
        attachedDocumentIds: msg.attached_document_ids || [],
        attachedNoteIds: msg.attached_note_ids || [],
        session_id: msg.session_id,
        has_been_displayed: msg.has_been_displayed || false,
        files_metadata: msg.files_metadata,
        thinking_steps: msg.thinking_steps || undefined,
        image_url: msg.image_url || undefined,
        image_mime_type: msg.image_mime_type || undefined,
        isLoading: false
      }));

      // Save to offline storage
      if (fetchedMessages.length > 0) {
        await offlineStorage.saveAll(STORES.CHAT_MESSAGES, fetchedMessages);
      }

      // OPTIMIZATION 2: Lazy load documents/notes only if needed
      const hasAttachments = fetchedMessages.some(m =>
        (m.attachedDocumentIds?.length || 0) > 0 ||
        (m.attachedNoteIds?.length || 0) > 0
      );

      if (hasAttachments) {
        // Load in background without blocking UI
        setTimeout(() => {
          const allDocIds = [...new Set(fetchedMessages.flatMap(m => m.attachedDocumentIds || []))];
          const allNoteIds = [...new Set(fetchedMessages.flatMap(m => m.attachedNoteIds || []))];

          if (allDocIds.length > 0) {
            loadSpecificDocuments(user.id, allDocIds);
          }
          if (allNoteIds.length > 0) {
            loadSpecificNotes(user.id, allNoteIds);
          }
        }, 100);
      }

      setChatMessages(prevAllMessages => {
        const otherSessionMessages = prevAllMessages.filter(m =>
          m.session_id !== sessionId || !m.id.startsWith('optimistic-')
        );

        const newMessagesForSession = fetchedMessages.filter(
          fm => !otherSessionMessages.some(pm => pm.id === fm.id)
        );

        return [...otherSessionMessages, ...newMessagesForSession].sort(
          (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
        );
      });

      dispatch({ type: 'SET_HAS_MORE_MESSAGES', payload: (data || []).length === CHAT_MESSAGES_PER_PAGE });
    } catch (error) {
      //console.error('Error loading session messages:', error);
      // Don't show error toast - let UI handle it gracefully
    } finally {
      setIsLoadingSessionMessages(false);
    }
  }, [user, setChatMessages, isLoadingSessionMessages, setIsLoadingSessionMessages, loadSpecificDocuments, loadSpecificNotes]);

  const handleLoadOlderChatMessages = useCallback(async () => {
    if (!state.activeChatSessionId || !user || filteredChatMessages.length === 0) return;

    const oldestMessageTimestamp = filteredChatMessages[0].timestamp;

    try {
      setIsLoadingSessionMessages(true);
      const { data, error } = await withTimeout<SupabaseChatMessage[]>(
        supabase
          .from('chat_messages')
          .select('*')
          .eq('session_id', state.activeChatSessionId)
          .lt('timestamp', oldestMessageTimestamp)
          .order('timestamp', { ascending: false })
          .limit(CHAT_MESSAGES_PER_PAGE),
        API_TIMEOUT,
        'Failed to load older messages'
      );

      if (error) throw error;

      const olderMessages: Message[] = (data || []).map((msg: SupabaseChatMessage) => ({
        id: msg.id,
        content: msg.content,
        role: msg.role as 'user' | 'assistant',
        timestamp: msg.timestamp || new Date().toISOString(),
        isError: msg.is_error || false,
        attachedDocumentIds: msg.attached_document_ids || [],
        attachedNoteIds: msg.attached_note_ids || [],
        image_url: msg.image_url || undefined,
        image_mime_type: msg.image_mime_type || undefined,
        session_id: msg.session_id,
        has_been_displayed: msg.has_been_displayed || false,
        thinking_steps: msg.thinking_steps || undefined,
      })).reverse();

      setChatMessages(prevAllMessages => {
        const newMessagesToAdd = olderMessages.filter(
          om => !prevAllMessages.some(pm => pm.id === om.id)
        );
        return [...newMessagesToAdd, ...prevAllMessages].sort(
          (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
        );
      });

      dispatch({ type: 'SET_HAS_MORE_MESSAGES', payload: (data || []).length === CHAT_MESSAGES_PER_PAGE });
    } catch (error) {
      ////console.error('Error loading older messages:', error);
      toast.error('Failed to load older messages.');
    } finally {
      setIsLoadingSessionMessages(false);
    }
  }, [state.activeChatSessionId, user, filteredChatMessages, setChatMessages, setIsLoadingSessionMessages]);

  const handleDeleteMessage = useCallback(async (messageId: string) => {
    try {
      if (!user || !state.activeChatSessionId) {
        toast.error('Authentication required or no active chat session.');
        return;
      }

      setChatMessages(prevMessages =>
        (prevMessages || []).filter(msg => msg.id !== messageId)
      );
      toast.info('Deleting message...');

      const { error } = await withTimeout<null>(
        supabase
          .from('chat_messages')
          .delete()
          .eq('id', messageId)
          .eq('session_id', state.activeChatSessionId)
          .eq('user_id', user.id),
        API_TIMEOUT,
        'Failed to delete message'
      );

      if (error) {
        ////console.error('Error deleting message from DB:', error);
        toast.error('Failed to delete message from database.');
        loadSessionMessages(state.activeChatSessionId);
      } else {
        toast.success('Message deleted successfully.');
      }
    } catch (error: any) {
      ////console.error('Error in handleDeleteMessage:', error);
      toast.error(`Error deleting message: ${error.message || 'Unknown error'}`);
      if (state.activeChatSessionId) {
        loadSessionMessages(state.activeChatSessionId);
      }
    }
  }, [user, state.activeChatSessionId, setChatMessages, loadSessionMessages]);

  const handleRegenerateResponse = useCallback(async (lastUserMessageContent: string) => {
    if (!user || !state.activeChatSessionId) {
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

    if (!lastAssistantMessage) {
      toast.info('No previous AI message to regenerate.');
      return;
    }

    setChatMessages(prevAllMessages =>
      (prevAllMessages || []).map(msg =>
        msg.id === lastAssistantMessage.id
          ? { ...msg, isUpdating: true, isError: false }
          : msg
      )
    );

    toast.info('Regenerating response...');

    try {
      // This would call the message submission handler
      // For now, we'll just show a placeholder implementation
    } catch (error) {
      toast.error('Failed to regenerate response');

      setChatMessages(prevAllMessages =>
        (prevAllMessages || []).map(msg =>
          msg.id === lastAssistantMessage.id
            ? { ...msg, isUpdating: false, isError: true }
            : msg
        )
      );
    }
  }, [user, state.activeChatSessionId, filteredChatMessages, setChatMessages]);

  const handleRetryFailedMessage = useCallback(async (
    originalUserMessageContent: string,
    failedAiMessageId: string
  ) => {
    if (!user || !state.activeChatSessionId) {
      toast.error('Authentication required or no active chat session.');
      return;
    }

    const lastUserMessage = filteredChatMessages.slice().reverse()
      .find(msg => msg.role === 'user' && msg.content === originalUserMessageContent);

    if (!lastUserMessage) {
      toast.error('Could not find original user message to retry.');
      return;
    }

    setChatMessages(prevAllMessages =>
      (prevAllMessages || []).map(msg =>
        msg.id === failedAiMessageId
          ? { ...msg, isUpdating: true, isError: false }
          : msg
      )
    );

    toast.info('Retrying message...');

    try {
      // This would call the message submission handler
      // For now, we'll just show a placeholder implementation
    } catch (error) {
      toast.error('Failed to retry message');

      setChatMessages(prevAllMessages =>
        (prevAllMessages || []).map(msg =>
          msg.id === failedAiMessageId
            ? { ...msg, isUpdating: false, isError: true }
            : msg
        )
      );
    }
  }, [user, state.activeChatSessionId, filteredChatMessages, setChatMessages]);

  const handleMessageUpdate = useCallback((updatedMessage: Message) => {
    setChatMessages(prevMessages =>
      prevMessages.map(msg => {
        if (msg.id !== updatedMessage.id) return msg;
        // Never let a stale callback wipe the text of an assistant message.
        if (msg.role === 'assistant' && msg.content && !updatedMessage.content) {
          return { ...updatedMessage, content: msg.content, thinking_steps: updatedMessage.thinking_steps?.length ? updatedMessage.thinking_steps : msg.thinking_steps };
        }
        return updatedMessage;
      })
    );
  }, [setChatMessages]);

  const handleReplaceOptimisticMessage = useCallback((tempId: string, newMessage: Message) => {
    setChatMessages(prevMessages =>
      prevMessages.map(msg => (msg.id === tempId ? newMessage : msg))
    );
  }, [setChatMessages]);

  // Navigation helpers
  const handleNavigateToTab = useCallback((tab: string) => {
    navigate(`/${tab}`);
    setIsSidebarOpen(false);
  }, [navigate, setIsSidebarOpen]);

  const handleCreateNew = useCallback((type: 'note' | 'recording' | 'schedule' | 'document') => {
    switch (type) {
      case 'note':
        setIsCreateNoteDialogOpen(true);
        break;
      case 'recording':
        handleNavigateToTab('recordings');
        break;
      case 'schedule':
        handleNavigateToTab('schedule');
        break;
      case 'document':
        handleNavigateToTab('documents');
        break;
    }
  }, [handleNavigateToTab]);

  const handleCreateNoteWithData = useCallback(
    (title: string, content: string, category: any) => {
      appOperations.createNoteWithData(title, content, category);
    },
    [appOperations.createNoteWithData]
  );

  // Load data and effects
  useEffect(() => {
    if (user) {
      loadChatSessions();
    }
  }, [user]);
  // Add this effect to handle note ID from URL
  useEffect(() => {
    if (user) {
      const pathParts = location.pathname.split('/');
      const isNotesRoute = pathParts[1] === 'notes' || pathParts[1] === 'note';
      const noteIdFromUrl = isNotesRoute && pathParts[2] ? pathParts[2] : null;

      if (noteIdFromUrl) {
        // Try local state first (user's own notes)
        const noteFromUrl = notes.find(note => note.id === noteIdFromUrl);
        if (noteFromUrl && (!activeNote || activeNote.id !== noteIdFromUrl)) {
          setActiveNote(noteFromUrl);
        } else if (!noteFromUrl) {
          // Note not in local state — could be a course note from another user.
          // Fetch it directly (RLS allows enrolled users to read course notes).
          (async () => {
            try {
              const { data, error } = await supabase
                .from('notes')
                .select('*')
                .eq('id', noteIdFromUrl)
                .maybeSingle();

              if (data && !error) {
                setActiveNote(data as Note);
              } else {
                // Truly not accessible — navigate away
                navigate('/notes', { replace: true });
              }
            } catch {
              navigate('/notes', { replace: true });
            }
          })();
        }
      }
    }
  }, [location.pathname, notes, user, activeNote, setActiveNote, navigate]);
  // Add these declarations with your other state declarations
  const [inputMessage, setInputMessage] = useState('');
  const [attachedFiles, setAttachedFiles] = useState<FileData[]>([]);
  const [expandedMessages, setExpandedMessages] = useState<Set<string>>(new Set());
  const [isCurrentlySending, setIsCurrentlySending] = useLoadingWithTimeout(false);
  const [isAiTyping, setIsAiTyping] = useLoadingWithTimeout(false);
  // Add this with your other state declarations
  const [isLoadingSession, setIsLoadingSession] = useLoadingWithTimeout(false);
  // Add this ref for tracking previous session ID

  // Enhanced session loading with URL session restoration
  useEffect(() => {
    // Handle URL session restoration first
    if (sessionIdFromUrl && sessionIdFromUrl !== state.activeChatSessionId && user) {
      dispatch({ type: 'SET_ACTIVE_CHAT_SESSION', payload: sessionIdFromUrl });
      loadSessionMessages(sessionIdFromUrl);
      return;
    }
  }, [sessionIdFromUrl, state.activeChatSessionId, user]);

  // Load messages for active session
  useEffect(() => {
    if (state.activeChatSessionId && user) {
      const messagesForActiveSession = allChatMessages.filter(m => m.session_id === state.activeChatSessionId);
      const currentSession = state.chatSessions.find(s => s.id === state.activeChatSessionId);

      const shouldLoadMessages = messagesForActiveSession.length === 0 &&
        currentSession &&
        currentSession.message_count !== 0;

      if (shouldLoadMessages) {
        loadSessionMessages(state.activeChatSessionId);
      } else {
        dispatch({ type: 'SET_HAS_MORE_MESSAGES', payload: messagesForActiveSession.length > 0 });
        setIsLoadingSessionMessages(false);
      }
    } else if (!state.activeChatSessionId) {
      dispatch({ type: 'SET_HAS_MORE_MESSAGES', payload: false });
      setIsLoadingSessionMessages(false);
    }
  }, [state.activeChatSessionId, user, allChatMessages.length, state.chatSessions, loadSessionMessages, setIsLoadingSessionMessages]);

  // Realtime sync for AI chat messages and sessions across devices
  useEffect(() => {
    if (!user?.id) return;

    const REALTIME_CLIENT_ID = getRealtimeClientId();
    const activeSessionId = state.activeChatSessionId;

    const mapRealtimeMessage = (row: any): Message => ({
      id: row.id,
      content: row.content ?? '',
      role: row.role as 'user' | 'assistant',
      timestamp: row.timestamp || new Date().toISOString(),
      isError: row.is_error || false,
      attachedDocumentIds: row.attached_document_ids || [],
      attachedNoteIds: row.attached_note_ids || [],
      session_id: row.session_id,
      has_been_displayed: row.has_been_displayed || false,
      files_metadata: row.files_metadata,
      image_url: row.image_url || undefined,
      image_mime_type: row.image_mime_type || undefined,
      thinking_steps: row.thinking_steps || undefined,
      isLoading: false,
      isStreaming: false,
    });

    // Keep local rich fields when a realtime row is lighter than the local copy.
    const preserveRichFields = (existing: Message, incoming: Message): Message => {
      if (existing.role !== 'assistant' || incoming.role !== 'assistant') return incoming;
      const merged = { ...existing, ...incoming };
      if (!incoming.content && existing.content) merged.content = existing.content;
      if ((!incoming.thinking_steps || incoming.thinking_steps.length === 0) && existing.thinking_steps?.length) {
        merged.thinking_steps = existing.thinking_steps;
      }
      if (!incoming.modelLabel && existing.modelLabel) merged.modelLabel = existing.modelLabel;
      return merged;
    };

    const upsertMessage = (incoming: Message) => {
      setChatMessages(prev => {
        let list = prev || [];

        // A saved assistant row replaces any live remote placeholder for this session.
        if (incoming.role === 'assistant') {
          list = list.filter(m => !(
            m.role === 'assistant' &&
            m.id.startsWith(REMOTE_STREAM_PREFIX) &&
            m.session_id === incoming.session_id
          ));
        }

        const existing = list.find(m => m.id === incoming.id);
        if (existing) {
          return list.map(m => m.id === incoming.id ? preserveRichFields(m, incoming) : m);
        }

        // Replace a pending optimistic message from this device with the saved row.
        // Keep the optimistic timestamp so the live list order (user before the
        // generating assistant message) does not flip when the saved row arrives
        // with a later server timestamp.
        const optimisticIndex = list.findIndex(
          m => m.id.startsWith('optimistic-') &&
            m.role === incoming.role &&
            m.session_id === incoming.session_id &&
            (incoming.role === 'user'
              ? (m.content === incoming.content || m.content === '[Files attached]' || !incoming.content)
              : true)
        );
        if (optimisticIndex >= 0) {
          const pending = list[optimisticIndex];
          if (incoming.role === 'assistant' && !incoming.content && !incoming.isError) {
            // Never wipe an active local stream with an empty row.
            if (pending.content || pending.thinking_steps?.length) return list;
            return list.map((m, i) => i === optimisticIndex ? { ...pending, ...incoming, isLoading: false, timestamp: pending.timestamp } : m);
          }
          const replacement = incoming.role === 'assistant' ? preserveRichFields(pending, incoming) : incoming;
          return list.map((m, i) => i === optimisticIndex ? { ...replacement, timestamp: pending.timestamp } : m);
        }
        return [...list, incoming];
      });
    };

    // Live stream broadcast from the device that is generating the reply.
    const handleStreamBroadcast = (payload: any) => {
      if (!payload || payload.senderId === REALTIME_CLIENT_ID) return;
      if (!payload.sessionId || payload.sessionId !== activeSessionId) return;
      if (!payload.streamId) return;
      const remoteId = `${REMOTE_STREAM_PREFIX}${payload.streamId}`;
      const eventType = payload.type;

      if (eventType === 'stream_error' || eventType === 'stream_stop') {
        setChatMessages(prev => (prev || []).filter(m => m.id !== remoteId));
        return;
      }

      setChatMessages(prev => {
        const list = prev || [];
        const index = list.findIndex(m => m.id === remoteId);
        // Do not create a placeholder if the final saved row already exists.
        const hasFinalAssistant = eventType === 'stream_done' && list.some(
          m => m.role === 'assistant' && m.session_id === payload.sessionId && m.id === payload.aiMessageId
        );
        if (hasFinalAssistant) return list.filter(m => m.id !== remoteId);

        const base: Message = index >= 0 ? list[index] : {
          id: remoteId,
          content: '',
          role: 'assistant',
          timestamp: payload.timestamp || new Date().toISOString(),
          isError: false,
          attachedDocumentIds: [],
          attachedNoteIds: [],
          session_id: payload.sessionId,
          has_been_displayed: false,
          isLoading: true,
          isStreaming: true,
          thinking_steps: [],
        };

        let next: Message = base;
        if (eventType === 'stream_start') {
          next = { ...base, isLoading: true, isStreaming: true };
        } else if (eventType === 'thinking_step') {
          next = {
            ...base,
            thinking_steps: Array.isArray(payload.thinkingSteps) ? payload.thinkingSteps : base.thinking_steps,
            isLoading: !base.content,
            isStreaming: true,
          };
        } else if (eventType === 'content_reset') {
          next = {
            ...base,
            content: '',
            isLoading: true,
            isStreaming: true,
          };
        } else if (eventType === 'content_chunk') {
          next = {
            ...base,
            content: typeof payload.content === 'string' ? payload.content : base.content,
            isLoading: false,
            isStreaming: true,
          };
        } else if (eventType === 'stream_done') {
          next = {
            ...base,
            content: typeof payload.response === 'string' && payload.response ? payload.response : base.content,
            thinking_steps: Array.isArray(payload.thinkingSteps) && payload.thinkingSteps.length > 0 ? payload.thinkingSteps : base.thinking_steps,
            isLoading: false,
            isStreaming: false,
            has_been_displayed: true,
            timestamp: payload.timestamp || base.timestamp,
            model: payload.modelUsed || base.model,
            modelLabel: payload.modelLabel || base.modelLabel,
          };
        } else {
          return list;
        }

        if (index >= 0) return list.map((m, i) => i === index ? next : m);
        return [...list, next];
      });
    };

    const messageChannel = supabase
      .channel(`ai_chat_messages_${user.id}_${activeSessionId || 'none'}`)
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'chat_messages',
        filter: `user_id=eq.${user.id}`,
      }, (payload) => {
        const incoming = mapRealtimeMessage(payload.new);
        if (!incoming.session_id || incoming.session_id !== activeSessionId) return;
        upsertMessage(incoming);
      })
      .on('postgres_changes', {
        event: 'UPDATE',
        schema: 'public',
        table: 'chat_messages',
        filter: `user_id=eq.${user.id}`,
      }, (payload) => {
        const incoming = mapRealtimeMessage(payload.new);
        if (!incoming.session_id || incoming.session_id !== activeSessionId) return;
        upsertMessage(incoming);
      })
      .on('postgres_changes', {
        event: 'DELETE',
        schema: 'public',
        table: 'chat_messages',
        filter: `user_id=eq.${user.id}`,
      }, (payload) => {
        const removedId = (payload.old as any)?.id;
        if (!removedId) return;
        setChatMessages(prev => (prev || []).filter(m => m.id !== removedId));
      })
      .subscribe();

    const streamChannel = supabase
      .channel(getStreamChannelName(user.id, activeSessionId || 'none'))
      .on('broadcast', { event: STREAM_BROADCAST_EVENT }, (message) => {
        handleStreamBroadcast((message as any)?.payload);
      })
      .subscribe();

    const sessionChannel = supabase
      .channel(`ai_chat_sessions_${user.id}`)
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'chat_sessions',
        filter: `user_id=eq.${user.id}`,
      }, (payload) => {
        const row = payload.new as any;
        if (!row?.id) return;
        const session: ChatSession = {
          id: row.id,
          title: row.title,
          created_at: row.created_at,
          updated_at: row.updated_at,
          last_message_at: row.last_message_at || new Date().toISOString(),
          document_ids: row.document_ids || [],
          user_id: row.user_id,
          message_count: row.message_count || 0,
          default_folder_id: row.default_folder_id || null,
        };
        dispatch({ type: 'ADD_CHAT_SESSION', payload: session });
      })
      .on('postgres_changes', {
        event: 'UPDATE',
        schema: 'public',
        table: 'chat_sessions',
        filter: `user_id=eq.${user.id}`,
      }, (payload) => {
        const row = payload.new as any;
        if (!row?.id) return;
        dispatch({
          type: 'UPDATE_CHAT_SESSION',
          payload: {
            id: row.id,
            updates: {
              title: row.title,
              updated_at: row.updated_at,
              last_message_at: row.last_message_at || new Date().toISOString(),
              document_ids: row.document_ids || [],
              message_count: row.message_count || 0,
              default_folder_id: row.default_folder_id || null,
            },
          },
        });
      })
      .on('postgres_changes', {
        event: 'DELETE',
        schema: 'public',
        table: 'chat_sessions',
        filter: `user_id=eq.${user.id}`,
      }, (payload) => {
        const removedId = (payload.old as any)?.id;
        if (removedId) dispatch({ type: 'REMOVE_CHAT_SESSION', payload: removedId });
      })
      .subscribe();

    return () => {
      supabase.removeChannel(messageChannel);
      supabase.removeChannel(sessionChannel);
      supabase.removeChannel(streamChannel);
    };
  }, [user?.id, state.activeChatSessionId, setChatMessages]);

  // Update selected document IDs when active session changes
  useEffect(() => {
    if (state.activeChatSessionId && state.chatSessions.length > 0) {
      const currentSession = state.chatSessions.find(s => s.id === state.activeChatSessionId);
      if (currentSession) {
        dispatch({ type: 'SET_SELECTED_DOCUMENT_IDS', payload: currentSession.document_ids || [] });
      }
    } else if (!state.activeChatSessionId) {
      // Only clear if there is NO documentId in the URL (to support "Ask AI" from library)
      const searchParams = new URLSearchParams(location.search);
      if (!searchParams.get('documentId')) {
        dispatch({ type: 'SET_SELECTED_DOCUMENT_IDS', payload: [] });
      }
    }
  }, [state.activeChatSessionId, state.chatSessions, location.search]);

  // Set active tab based on current route
  useEffect(() => {
    return setActiveTab(currentActiveTab);
  }, [currentActiveTab, setActiveTab]);

  // Smart data loading based on tab activation
  useEffect(() => {
    if (!overallLoading) {
      switch (currentActiveTab) {
        case 'dashboard':
          loadDataIfNeeded('notes');
          loadDataIfNeeded('recordings');
          loadDataIfNeeded('documents');
          break;
        case 'recordings':
          loadDataIfNeeded('recordings');
          loadDataIfNeeded('quizzes');
          break;
        case 'schedule':
          loadDataIfNeeded('scheduleItems');
          break;
        case 'documents':
          loadDataIfNeeded('documents');
          break;
        case 'quizzes':
          loadDataIfNeeded('quizzes');
          break;
        case 'settings':
          loadDataIfNeeded('quizzes');
          break;
        case 'chat':
          loadDataIfNeeded('notes');
          loadDataIfNeeded('recordings');
          loadDataIfNeeded('documents');
          break;
        default:
          loadDataIfNeeded('notes');
          break;
      }
    }
  }, [currentActiveTab, loadDataIfNeeded, overallLoading]);

  const contextValue: AppContextType = {
    // State
    ...state,
    setPendingAttachment,

    // Auth & data
    user,
    authLoading,
    dataErrors,
    clearError,
    retryLoading,
    // Data from useAppData
    notes,
    recordings,
    scheduleItems,
    allChatMessages,
    documents,
    userProfile,
    activeNote,
    searchQuery,
    selectedCategory,
    isSidebarOpen,
    isAILoading,
    filteredNotes,
    quizzes,
    dataPagination,

    // Computed values
    currentActiveTab,
    filteredChatMessages,
    sessionIdFromUrl,

    // Actions
    dispatch,

    // Theme
    handleThemeChange,

    // Chat sessions
    loadChatSessions,
    createNewChatSession,
    deleteChatSession,
    renameChatSession,
    handleLoadMoreChatSessions,

    // Messages
    loadSessionMessages,
    handleLoadOlderChatMessages,
    handleDeleteMessage,
    handleRegenerateResponse,
    handleRetryFailedMessage,
    handleMessageUpdate,
    handleReplaceOptimisticMessage,

    // App operations
    appOperations,

    // Audio processing
    audioProcessing,

    // Navigation
    handleNavigateToTab,
    handleCreateNew,
    handleCreateNoteWithData,
    isCreateNoteDialogOpen,
    setIsCreateNoteDialogOpen,

    // Data setters
    setNotes,
    setRecordings,
    setScheduleItems,
    setChatMessages,
    setDocuments,
    setUserProfile,
    setActiveNote,
    setSearchQuery,
    setSelectedCategory,
    setIsSidebarOpen,
    setActiveTab,
    setIsAILoading,
    loadDataIfNeeded,
    loadMoreNotes,
    loadMoreRecordings,
    loadMoreDocuments,
    loadMoreSchedule,
    loadMoreQuizzes,
    addDocument, // Add to context
    updateDocument, // Add to context
    folders,
    folderTree,
    setFolders,
    loadFolders,
    detailedDataLoading: appData.dataLoading,  // ← USE THIS
    inputMessage,
    setInputMessage,
    attachedFiles,
    setAttachedFiles,
    expandedMessages,
    setExpandedMessages,
    isCurrentlySending,
    setIsCurrentlySending,
    isAiTyping,
    setIsAiTyping,
    isLoadingSession,
    setIsLoadingSession,
    socialData,
    refreshNotes,
    refreshQuizzes,
    refreshData: refreshData,
    dataLoading: appData.dataLoading,
    navigateToNote,
    subscription,
    subscriptionLoading,
    subscriptionTier,
    subscriptionLimits,
    checkSubscriptionAccess: checkAccess,
    refreshSubscription,
    daysRemaining,
    bonusAiCredits,
    isAdmin,
    isAdminLoading,
    forceRefreshDocuments,
    educationContext,
    educationLoading,
    refetchEducation,
    educatorPermissions,
    educatorLoading,
    refetchEducatorPermissions,
  };

  return (
    <AppContext.Provider value={contextValue}>
      {children}
    </AppContext.Provider>
  );
}