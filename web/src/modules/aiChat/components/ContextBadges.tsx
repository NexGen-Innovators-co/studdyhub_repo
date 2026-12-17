import { Badge } from '../../ui/components/badge';
import { X, Paperclip, Image as ImageIcon, BookOpen, StickyNote, FileText, Mic, Loader2, Check, AlertTriangle, RotateCw } from 'lucide-react';
import { Document } from '../../../types/Document';
import { ClassRecording } from '../../../types/Class';
import { AttachedFile } from './AiChat';
import { Note } from '@/types';
import { cn } from '@/lib/utils';

interface ContextBadgesProps {
  attachedFiles: AttachedFile[];
  selectedImageDocuments: Document[];
  selectedDocumentTitles: string[];
  selectedNoteTitles: string[];
  handleRemoveAllFiles: () => void;
  onSelectionChange: (ids: string[]) => void;
  selectedDocumentIds: string[];
  documents: Document[];
  recordings: ClassRecording[];
  notes: Note[];
  handleRemoveFile: (fileId: string) => void;
  onRetryFile?: (fileId: string) => void;
  onViewContent: (type: 'image' | 'text' | 'document-text' | 'file', content: string | null, language?: string, imageUrl?: string, fileMeta?: { url?: string; name?: string; mimeType?: string }) => void;
}

export const ContextBadges = ({
  attachedFiles,
  onSelectionChange,
  selectedDocumentIds,
  documents,
  recordings,
  notes,
  handleRemoveFile,
  onRetryFile,
  onViewContent
}: ContextBadgesProps) => {

  const handleRemoveDocOrNote = (id: string) => {
    onSelectionChange(selectedDocumentIds.filter(existingId => existingId !== id));
  };

  const getDocOrNote = (id: string) => {
    // Check notes first to preserve Note identification (Icon, etc.)
    const note = notes.find(n => n.id === id);
    if (note) return { type: 'note', item: note };

    // Then check documents (which might include merged docs/notes if passed that way, but we caught notes above)
    const doc = documents.find(d => d.id === id);
    if (doc) return { type: 'document', item: doc };
    
    return null;
  };

  return (
    <div className="flex flex-wrap gap-2 mb-2 max-h-[100px] overflow-y-auto modern-scrollbar">
      {/* Attached Files */}
      {attachedFiles.map((file) => {
        const status = file.status;
        const busy = status === 'uploading' || status === 'registering' || status === 'extracting';
        const failed = status === 'failed';
        const ready = status === 'ready';
        const statusLabel = failed
          ? (file.error || 'Failed')
          : busy
            ? `${file.detail || 'Processing'}${typeof file.percent === 'number' ? ` (${Math.round(file.percent)}%)` : ''}`
            : ready
              ? 'Ready'
              : '';
        return (
          <Badge
            key={file.id}
            variant="secondary"
            className={cn(
              "bg-orange-100 text-orange-800 border-orange-200 flex items-center gap-1.5 py-1 pl-2 pr-1.5 dark:bg-orange-950/40 dark:text-orange-300 dark:border-orange-800 cursor-pointer hover:bg-orange-200 dark:hover:bg-orange-950/60 transition-colors",
              failed && "bg-red-100 text-red-800 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800"
            )}
            title={statusLabel || file.file.name}
            onClick={() => {
               if (file.type === 'image' && file.preview) {
                  onViewContent('image', null, undefined, file.preview);
               }
            }}
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : failed ? (
              <AlertTriangle className="h-3.5 w-3.5" />
            ) : ready ? (
              <Check className="h-3.5 w-3.5 text-green-600 dark:text-green-400" />
            ) : file.type === 'image' ? <ImageIcon className="h-3.5 w-3.5" /> : <Paperclip className="h-3.5 w-3.5" />}
            <span className="max-w-[150px] truncate">{file.file.name}</span>
            {busy && typeof file.percent === 'number' && (
              <span className="text-[10px] opacity-75">{Math.round(file.percent)}%</span>
            )}
            {failed && onRetryFile && (
              <button
                type="button"
                aria-label={`Retry ${file.file.name}`}
                className="rounded-full p-0.5 hover:bg-red-300/50 dark:hover:bg-red-800/50"
                onClick={(e) => {
                  e.stopPropagation();
                  onRetryFile(file.id);
                }}
              >
                <RotateCw className="h-3 w-3" />
              </button>
            )}
            <div
              role="button"
              className="rounded-full p-0.5 hover:bg-orange-300/50 dark:hover:bg-orange-800/50 ml-1"
              onClick={(e) => {
                e.stopPropagation();
                handleRemoveFile(file.id);
              }}
            >
              <X className="h-3 w-3" />
            </div>
          </Badge>
        );
      })}

      {/* Selected Documents & Notes */}
      {selectedDocumentIds.map(id => {
         const recording = recordings.find(item => item.id === id);
         if (recording) {
            return (
              <Badge
                key={id}
                variant="secondary"
                className="flex items-center gap-1.5 py-1 pl-2 pr-1.5 border bg-violet-100 text-violet-800 border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-800"
              >
                <Mic className="h-3.5 w-3.5" />
                <span className="max-w-[150px] truncate" title={recording.title}>{recording.title || 'Untitled recording'}</span>
                <button
                  type="button"
                  aria-label={`Remove ${recording.title || 'recording'} from chat context`}
                  className="rounded-full p-0.5 ml-1 hover:bg-violet-300/50 dark:hover:bg-violet-800/50"
                  onClick={() => handleRemoveDocOrNote(id)}
                >
                  <X className="h-3 w-3" />
                </button>
              </Badge>
            );
         }

         const result = getDocOrNote(id);
         if (!result) return null;
         
         const { type, item } = result;

         let Icon = FileText;
         let variantClasses = "bg-blue-100 text-blue-800 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800";
         let hoverClasses = "hover:bg-blue-200 dark:hover:bg-blue-950/60";
         let closeHoverClasses = "hover:bg-blue-300/50 dark:hover:bg-blue-800/50";
         let contentHandler = () => {};

         if (type === 'document') {
            const doc = item as Document;
            if (doc.type === 'image') {
                Icon = ImageIcon;
            } else {
                Icon = BookOpen;
            }
            contentHandler = () => {
                 if (doc.file_url) {
                      onViewContent('file', doc.content_extracted || null, undefined, undefined, {
                           url: doc.file_url,
                           name: doc.title || doc.file_name,
                           mimeType: doc.file_type || doc.type,
                      });
                 } else if (doc.content_extracted) {
                      onViewContent('document-text', doc.content_extracted, 'markdown');
                 }
            };
         } else {
            // Note
            Icon = StickyNote;
            variantClasses = "bg-green-100 text-green-800 border-green-200 dark:bg-green-950/40 dark:text-green-300 dark:border-green-800";
            hoverClasses = "hover:bg-green-200 dark:hover:bg-green-950/60";
            closeHoverClasses = "hover:bg-green-300/50 dark:hover:bg-green-800/50";
            const note = item as Note;
             contentHandler = () => {
                  onViewContent('document-text', note.content, 'markdown');
             };
         }

         const title = (item as any).title || (item as any).file_name || 'Untitled';

         return (
            <Badge
                key={id}
                variant="secondary"
                className={cn("flex items-center gap-1.5 py-1 pl-2 pr-1.5 cursor-pointer transition-colors border", variantClasses, hoverClasses)}
                onClick={contentHandler}
            >
                <Icon className="h-3.5 w-3.5" />
                <span className="max-w-[150px] truncate" title={title}>{title}</span>
                <div
                    role="button"
                    className={cn("rounded-full p-0.5 ml-1 transition-colors", closeHoverClasses)}
                    onClick={(e) => {
                        e.stopPropagation();
                        handleRemoveDocOrNote(id);
                    }}
                >
                    <X className="h-3 w-3" />
                </div>
            </Badge>
         );
      })}
    </div>
  );
};