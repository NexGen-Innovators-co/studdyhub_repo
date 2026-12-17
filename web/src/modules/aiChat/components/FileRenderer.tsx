import React, { memo, useEffect, useState } from 'react';
import { Loader2, ExternalLink, Download, FileText } from 'lucide-react';
import DocumentMarkdownRenderer from './DocumentMarkdownRenderer';
import { PlainTextRenderer } from './PlainTexRenderer';

interface FileRendererProps {
    url?: string;
    name?: string;
    mimeType?: string;
    content?: string | null;
}

type FileKind = 'image' | 'pdf' | 'video' | 'audio' | 'text' | 'markdown' | 'other';

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif', 'heic', 'heif'];
const VIDEO_EXTS = ['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv', 'avi'];
const AUDIO_EXTS = ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus', 'webm'];
const TEXT_EXTS = [
    'txt', 'log', 'csv', 'tsv', 'json', 'xml', 'yaml', 'yml', 'ini', 'conf',
    'js', 'jsx', 'ts', 'tsx', 'py', 'java', 'c', 'cpp', 'h', 'cs', 'go', 'rs',
    'rb', 'php', 'swift', 'kt', 'sql', 'html', 'htm', 'css', 'scss', 'sh',
];
const MARKDOWN_EXTS = ['md', 'markdown'];

const getExtension = (nameOrUrl?: string): string => {
    if (!nameOrUrl) return '';
    const clean = nameOrUrl.split('?')[0].split('#')[0];
    const last = clean.split('/').pop() || '';
    const dot = last.lastIndexOf('.');
    return dot >= 0 ? last.slice(dot + 1).toLowerCase() : '';
};

export const getFileKind = (name?: string, mimeType?: string, url?: string): FileKind => {
    const mime = (mimeType || '').toLowerCase();
    const ext = getExtension(name) || getExtension(url);

    if (mime.startsWith('image/') || IMAGE_EXTS.includes(ext)) return 'image';
    if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
    if (mime.startsWith('video/') || VIDEO_EXTS.includes(ext)) return 'video';
    if (mime.startsWith('audio/') || AUDIO_EXTS.includes(ext)) return 'audio';
    if (ext === 'md' || ext === 'markdown' || mime === 'text/markdown') return 'markdown';
    if (mime.startsWith('text/') || TEXT_EXTS.includes(ext)) return 'text';
    return 'other';
};

export const FileRenderer = memo(({ url, name, mimeType, content }: FileRendererProps) => {
    const kind = getFileKind(name, mimeType, url);
    const [fetchedText, setFetchedText] = useState<string | null>(null);
    const [textLoading, setTextLoading] = useState(false);

    useEffect(() => {
        let cancelled = false;
        setFetchedText(null);

        if (url && (kind === 'text' || kind === 'markdown')) {
            setTextLoading(true);
            fetch(url)
                .then(res => (res.ok ? res.text() : Promise.reject(new Error('Failed to fetch file'))))
                .then(text => { if (!cancelled) setFetchedText(text); })
                .catch(() => { if (!cancelled) setFetchedText(null); })
                .finally(() => { if (!cancelled) setTextLoading(false); });
        }

        return () => { cancelled = true; };
    }, [url, kind]);

    const openInNewTab = () => {
        if (url) window.open(url, '_blank', 'noopener,noreferrer');
    };

    const fallbackText = fetchedText ?? content ?? null;

    if (!url) {
        if (!content) {
            return (
                <div className="flex flex-col items-center justify-center gap-2 p-8 text-sm text-gray-500 dark:text-gray-400">
                    <FileText className="h-8 w-8" />
                    <span>No preview available for this file.</span>
                </div>
            );
        }
        return (
            <div className="w-full h-full overflow-auto">
                <DocumentMarkdownRenderer content={content} />
            </div>
        );
    }

    if (kind === 'image') {
        return (
            <div className="w-full h-full flex items-center justify-center overflow-auto p-2">
                <img
                    src={url}
                    alt={name || 'Image preview'}
                    className="max-w-full max-h-full object-contain rounded-lg shadow-md"
                />
            </div>
        );
    }

    if (kind === 'pdf') {
        return (
            <iframe
                src={`${url}#view=FitH`}
                title={name || 'PDF preview'}
                className="w-full h-full border-0 bg-white"
            />
        );
    }

    if (kind === 'video') {
        return (
            <div className="w-full h-full flex items-center justify-center bg-black/90 p-2">
                <video
                    src={url}
                    controls
                    preload="metadata"
                    className="max-w-full max-h-full rounded-lg"
                >
                    Your browser cannot play this video.
                </video>
            </div>
        );
    }

    if (kind === 'audio') {
        return (
            <div className="w-full h-full flex flex-col items-center justify-center gap-4 p-6">
                <FileText className="h-10 w-10 text-blue-500" />
                <span className="text-sm font-medium text-gray-700 dark:text-gray-200 break-all text-center">
                    {name || 'Audio file'}
                </span>
                <audio src={url} controls preload="metadata" className="w-full max-w-md">
                    Your browser cannot play this audio.
                </audio>
            </div>
        );
    }

    if (kind === 'text' || kind === 'markdown') {
        if (textLoading) {
            return (
                <div className="w-full h-full flex items-center justify-center gap-2 text-sm text-gray-500">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Loading file...</span>
                </div>
            );
        }
        if (fallbackText) {
            return (
                <div className="w-full h-full overflow-auto">
                    {kind === 'markdown' ? (
                        <DocumentMarkdownRenderer content={fallbackText} />
                    ) : (
                        <PlainTextRenderer textContent={fallbackText} />
                    )}
                </div>
            );
        }
        // Fetch failed or empty: let the browser view the raw text file
        return (
            <iframe src={url} title={name || 'Text preview'} className="w-full h-full border-0 bg-white" />
        );
    }

    // Office documents and other formats the browser cannot render directly.
    return (
        <div className="w-full h-full overflow-auto flex flex-col">
            <div className="flex items-center justify-between gap-3 px-4 py-2 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 flex-shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                    <FileText className="h-4 w-4 text-blue-600 dark:text-blue-400 flex-shrink-0" />
                    <span className="text-sm font-medium text-gray-800 dark:text-gray-200 truncate">
                        {name || 'Document'}
                    </span>
                    <span className="text-xs text-gray-500 dark:text-gray-400 flex-shrink-0">
                        Preview not supported for this file type
                    </span>
                </div>
                <div className="flex items-center gap-1 flex-shrink-0">
                    <button
                        type="button"
                        onClick={openInNewTab}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/40"
                    >
                        <ExternalLink className="h-3.5 w-3.5" />
                        Open
                    </button>
                    <a
                        href={url}
                        download={name || undefined}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/40"
                    >
                        <Download className="h-3.5 w-3.5" />
                        Download
                    </a>
                </div>
            </div>
            {content ? (
                <div className="flex-1 overflow-auto">
                    <DocumentMarkdownRenderer content={content} />
                </div>
            ) : (
                <div className="flex-1 flex items-center justify-center p-8 text-sm text-gray-500 dark:text-gray-400 text-center">
                    This file type cannot be shown in the browser. Use Open or Download above.
                </div>
            )}
        </div>
    );
});

FileRenderer.displayName = 'FileRenderer';
