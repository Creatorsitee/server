import React, { useEffect, useMemo, useRef, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import {
  Archive,
  Check,
  Copy,
  Download,
  File,
  FileArchive,
  FileCode,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  Image as ImageIcon,
  Lock,
  MoreHorizontal,
  Pencil,
  Save,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiRequest, getAuthToken, type FileEntry } from '../api/client';
import { detectLanguageId, LANGUAGE_OPTIONS, type LanguageId } from '../utils/languageDetect';
import { cmntyEditorTheme, getCodeMirrorExtensions } from '../utils/codeMirrorSetup';

interface FileExplorerProps {
  uuid: string;
}

type ModalState =
  | { type: 'create_dir'; input: string }
  | { type: 'rename'; target: FileEntry; input: string }
  | { type: 'move'; targets: string[]; input: string }
  | { type: 'chmod'; target: FileEntry; mode: string }
  | { type: 'archive'; targets: string[]; format: 'tar.gz' | 'zip' }
  | { type: 'delete'; targets: string[] }
  | null;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return 'a few seconds ago';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin === 1 ? '1 minute ago' : `${diffMin} minutes ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return diffHr === 1 ? '1 hour ago' : `${diffHr} hours ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return diffDay === 1 ? '1 day ago' : `${diffDay} days ago`;
  return new Date(iso).toLocaleDateString();
}

function getEntryIcon(entry: FileEntry) {
  if (entry.type === 'directory') {
    return <Folder className="w-5 h-5 text-neutral-300 fill-neutral-500/30 shrink-0" />;
  }
  if (entry.isArchive) {
    return <FileArchive className="w-5 h-5 text-neutral-400 shrink-0" />;
  }
  const lower = entry.name.toLowerCase();
  if (/\.(png|jpe?g|gif|webp|svg|ico)$/.test(lower)) {
    return <ImageIcon className="w-5 h-5 text-neutral-400 shrink-0" />;
  }
  if (/\.(ts|tsx|js|jsx|mjs|cjs|html|htm|css|scss|json|php|py|sh|yml|yaml|go|rs|java|sql|cpp|c|rb)$/.test(lower)) {
    return <FileCode className="w-5 h-5 text-neutral-400 shrink-0" />;
  }
  if (entry.editable) {
    return <FileText className="w-5 h-5 text-neutral-400 shrink-0" />;
  }
  return <File className="w-5 h-5 text-neutral-400 shrink-0" />;
}

function parseOctalToBits(modeStr: string): number {
  const clean = modeStr.trim();
  if (!/^[0-7]{3,4}$/.test(clean)) return 0o644;
  return Number.parseInt(clean.length === 4 ? clean.slice(1) : clean, 8);
}

export default function FileExplorer({ uuid }: FileExplorerProps) {
  const [currentPath, setCurrentPath] = useState('');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [openMenuPath, setOpenMenuPath] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [modalSubmitting, setModalSubmitting] = useState(false);

  // Pterodactyl-style CodeMirror Editor (supports Edit Existing & Create New File)
  const [editorState, setEditorState] = useState<{
    mode: 'edit' | 'create';
    path: string;
    fileNameInput: string;
    content: string;
    languageId: LanguageId;
    manualLanguage: boolean;
  } | null>(null);
  const [savingFile, setSavingFile] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadDirectory = (dirPath = currentPath) => {
    setLoading(true);
    setSelectedPaths([]);
    setOpenMenuPath(null);
    apiRequest<{ currentPath: string; entries: FileEntry[] }>(
      `/api/servers/${uuid}/files?path=${encodeURIComponent(dirPath)}`
    )
      .then((res) => {
        setCurrentPath(res.currentPath);
        setEntries(res.entries);
        setError(null);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to load directory.');
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    setEditorState(null);
    loadDirectory('');
  }, [uuid]);

  // Close row action dropdown when clicking outside or pressing Escape
  useEffect(() => {
    if (!openMenuPath) return;
    const onDocClick = () => setOpenMenuPath(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenuPath(null);
    };
    window.addEventListener('click', onDocClick);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', onDocClick);
      window.removeEventListener('keydown', onKey);
    };
  }, [openMenuPath]);

  const handleOpenEntry = (entry: FileEntry) => {
    setOpenMenuPath(null);
    if (entry.type === 'directory') {
      loadDirectory(entry.path);
      return;
    }
    if (entry.isArchive) {
      setNotice(`"${entry.name}" is an archive. Open menu (•••) → Unarchive to extract.`);
      return;
    }
    if (!entry.editable) {
      setError('Binary file cannot be edited in inline text editor. Use Download instead.');
      return;
    }
    setError(null);
    apiRequest<{ path: string; content: string }>(
      `/api/servers/${uuid}/files/content?path=${encodeURIComponent(entry.path)}`
    )
      .then((res) => {
        setEditorState({
          mode: 'edit',
          path: res.path,
          fileNameInput: entry.name,
          content: res.content,
          languageId: detectLanguageId(entry.name),
          manualLanguage: false,
        });
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to open file.'));
  };

  const handleSaveEditor = async () => {
    if (!editorState) return;
    const targetPath =
      editorState.mode === 'create'
        ? currentPath
          ? `${currentPath}/${editorState.fileNameInput.trim().replace(/^\/+/, '')}`
          : editorState.fileNameInput.trim().replace(/^\/+/, '')
        : editorState.path;

    if (!targetPath || targetPath.endsWith('/')) {
      setError('Please enter a valid file name.');
      return;
    }

    setSavingFile(true);
    setError(null);
    try {
      await apiRequest(`/api/servers/${uuid}/files/content`, {
        method: 'PUT',
        body: JSON.stringify({ path: targetPath, content: editorState.content }),
      });
      setNotice(`Saved ${targetPath}`);
      if (editorState.mode === 'create') {
        const cleanName = targetPath.split('/').pop() || targetPath;
        setEditorState({
          mode: 'edit',
          path: targetPath,
          fileNameInput: cleanName,
          content: editorState.content,
          languageId: editorState.manualLanguage ? editorState.languageId : detectLanguageId(cleanName),
          manualLanguage: editorState.manualLanguage,
        });
      }
      loadDirectory(currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save file.');
    } finally {
      setSavingFile(false);
    }
  };

  const saveHandlerRef = useRef<() => Promise<void>>(handleSaveEditor);
  saveHandlerRef.current = handleSaveEditor;

  // Keyboard Ctrl+S / Cmd+S support in CodeMirror editor
  const hasOpenEditor = editorState !== null;
  useEffect(() => {
    if (!hasOpenEditor) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveHandlerRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasOpenEditor]);

  const cmExtensions = useMemo(
    () => getCodeMirrorExtensions(editorState?.languageId || 'plaintext'),
    [editorState?.languageId]
  );

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    setError(null);
    setNotice(null);
    const form = new FormData();
    form.append('targetDir', currentPath);
    for (let i = 0; i < fileList.length; i += 1) {
      form.append('files', fileList[i]);
    }
    try {
      const res = await apiRequest<{ uploaded: string[] }>(`/api/servers/${uuid}/files/upload`, {
        method: 'POST',
        body: form,
      });
      setNotice(`Uploaded ${res.uploaded.length} file(s): ${res.uploaded.join(', ')}`);
      loadDirectory(currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDownload = async (entry: FileEntry) => {
    setOpenMenuPath(null);
    try {
      const token = getAuthToken();
      const res = await fetch(
        `/api/servers/${uuid}/files/download?path=${encodeURIComponent(entry.path)}`,
        {
          credentials: 'include',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        }
      );
      if (!res.ok) throw new Error('Download failed.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = entry.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    }
  };

  const handleCopy = async (entry: FileEntry) => {
    setOpenMenuPath(null);
    setBusyMessage(`Duplicating ${entry.name}...`);
    setError(null);
    try {
      const res = await apiRequest<{ path: string }>(`/api/servers/${uuid}/files/copy`, {
        method: 'POST',
        body: JSON.stringify({ location: entry.path }),
      });
      setNotice(`Created copy: ${res.path}`);
      loadDirectory(currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Copy failed.');
    } finally {
      setBusyMessage(null);
    }
  };

  const handleUnarchive = async (entry: FileEntry) => {
    setOpenMenuPath(null);
    setBusyMessage(`Extracting ${entry.name}...`);
    setError(null);
    try {
      const res = await apiRequest<{ extractedCount: number }>(`/api/servers/${uuid}/files/decompress`, {
        method: 'POST',
        body: JSON.stringify({ file: entry.path }),
      });
      setNotice(`Extracted ${res.extractedCount} item(s) from ${entry.name}.`);
      loadDirectory(currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to extract archive.');
    } finally {
      setBusyMessage(null);
    }
  };

  const handleModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modal) return;
    setModalSubmitting(true);
    setError(null);

    try {
      if (modal.type === 'create_dir') {
        const clean = modal.input.trim().replace(/^\/+/, '');
        if (!clean) return;
        const target = currentPath ? `${currentPath}/${clean}` : clean;
        await apiRequest(`/api/servers/${uuid}/files/folder`, {
          method: 'POST',
          body: JSON.stringify({ path: target }),
        });
        setNotice(`Directory "${clean}" created.`);
      } else if (modal.type === 'rename') {
        const clean = modal.input.trim();
        if (!clean) return;
        const parent = modal.target.path.includes('/')
          ? modal.target.path.slice(0, modal.target.path.lastIndexOf('/'))
          : '';
        const dest = clean.includes('/') ? clean.replace(/^\/+/, '') : parent ? `${parent}/${clean}` : clean;
        await apiRequest(`/api/servers/${uuid}/files/rename`, {
          method: 'POST',
          body: JSON.stringify({ from: modal.target.path, to: dest }),
        });
        setNotice(`Renamed to "${dest}".`);
      } else if (modal.type === 'move') {
        const destDir = modal.input.trim().replace(/^\/+/, '');
        await apiRequest(`/api/servers/${uuid}/files/move`, {
          method: 'POST',
          body: JSON.stringify({ files: modal.targets, destination: destDir }),
        });
        setNotice(`Moved ${modal.targets.length} item(s) to /${destDir || ''}`);
      } else if (modal.type === 'chmod') {
        const res = await apiRequest<{ mode: string }>(`/api/servers/${uuid}/files/chmod`, {
          method: 'POST',
          body: JSON.stringify({ file: modal.target.path, mode: modal.mode }),
        });
        setNotice(`Updated permissions for ${modal.target.name} to ${res.mode}.`);
      } else if (modal.type === 'archive') {
        const res = await apiRequest<{ name: string }>(`/api/servers/${uuid}/files/compress`, {
          method: 'POST',
          body: JSON.stringify({
            root: currentPath,
            files: modal.targets,
            format: modal.format,
          }),
        });
        setNotice(`Created archive ${res.name}.`);
      } else if (modal.type === 'delete') {
        await apiRequest(`/api/servers/${uuid}/files/delete`, {
          method: 'POST',
          body: JSON.stringify({ files: modal.targets }),
        });
        setNotice(`Deleted ${modal.targets.length} item(s).`);
      }

      setModal(null);
      loadDirectory(currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Operation failed.');
    } finally {
      setModalSubmitting(false);
    }
  };

  const toggleSelectAll = () => {
    if (entries.length === 0) return;
    if (selectedPaths.length === entries.length) {
      setSelectedPaths([]);
    } else {
      setSelectedPaths(entries.map((e) => e.path));
    }
  };

  const toggleSelectOne = (itemPath: string) => {
    setSelectedPaths((prev) =>
      prev.includes(itemPath) ? prev.filter((p) => p !== itemPath) : [...prev, itemPath]
    );
  };

  const pathSegments = currentPath ? currentPath.split('/').filter(Boolean) : [];
  const allSelected = entries.length > 0 && selectedPaths.length === entries.length;

  // --- Pterodactyl CodeMirror File Editor ---
  if (editorState !== null) {
    return (
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-neutral-800 border border-neutral-700 rounded p-3.5">
          <nav aria-label="Editor file path" className="flex items-center gap-1 min-w-0 flex-1 flex-wrap font-mono text-xs sm:text-sm">
            <span className="text-neutral-500">/ home /</span>
            <button
              type="button"
              onClick={() => {
                setEditorState(null);
                loadDirectory('');
              }}
              className="px-1 rounded text-neutral-300 hover:text-white hover:underline underline-offset-2 transition-colors"
            >
              container
            </button>
            {pathSegments.map((seg, idx) => {
              const target = pathSegments.slice(0, idx + 1).join('/');
              return (
                <React.Fragment key={target}>
                  <span className="text-neutral-600">/</span>
                  <button
                    type="button"
                    onClick={() => {
                      setEditorState(null);
                      loadDirectory(target);
                    }}
                    className="px-1 rounded text-neutral-300 hover:text-white hover:underline underline-offset-2 transition-colors"
                  >
                    {seg}
                  </button>
                </React.Fragment>
              );
            })}
            <span className="text-neutral-600">/</span>
            {editorState.mode === 'create' ? (
              <input
                type="text"
                aria-label="New file name"
                value={editorState.fileNameInput}
                onChange={(e) => {
                  const val = e.target.value;
                  setEditorState((prev) =>
                    prev
                      ? {
                          ...prev,
                          fileNameInput: val,
                          languageId: prev.manualLanguage ? prev.languageId : detectLanguageId(val),
                        }
                      : null
                  );
                }}
                placeholder="index.html"
                className="flex-1 min-w-[140px] max-w-[240px] bg-neutral-900 border border-neutral-600 rounded px-2.5 py-1 font-mono text-xs sm:text-sm text-neutral-100 focus:outline-none focus:border-blue-500"
                autoFocus
              />
            ) : (
              <span className="text-neutral-100 font-semibold truncate max-w-full">
                {editorState.path.split('/').pop()}
              </span>
            )}
          </nav>

          <div className="flex items-center gap-2 w-full sm:w-auto shrink-0">
            <select
              aria-label="Syntax highlight language"
              value={editorState.languageId}
              onChange={(e) =>
                setEditorState((prev) =>
                  prev
                    ? {
                        ...prev,
                        languageId: e.target.value as LanguageId,
                        manualLanguage: true,
                      }
                    : null
                )
              }
              className="flex-1 sm:flex-initial min-w-0 min-h-[38px] bg-neutral-900 border border-neutral-600 rounded px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:border-blue-500"
            >
              {LANGUAGE_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              disabled={savingFile}
              onClick={handleSaveEditor}
              className="min-h-[38px] px-4 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs font-semibold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5 shrink-0" />
              {savingFile
                ? 'Saving...'
                : editorState.mode === 'create'
                ? 'Create File'
                : 'Save Content'}
            </button>
          </div>
        </div>

        {error && (
          <div role="alert" className="p-3 bg-red-900/50 border border-red-500 text-red-200 rounded text-sm">
            {error}
          </div>
        )}
        {notice && (
          <div className="p-3 bg-green-900/40 border border-green-600 text-green-200 rounded text-sm">
            {notice}
          </div>
        )}

        <div
          data-testid="codemirror-container"
          className="rounded border border-neutral-700 overflow-hidden bg-neutral-950"
        >
          <div className="px-4 py-2 bg-neutral-900 border-b border-neutral-800 flex items-center justify-between gap-2 text-xs text-neutral-500 font-mono">
            <span className="truncate">{editorState.mode === 'create' ? 'New File' : `/${editorState.path}`}</span>
            <span className="whitespace-nowrap shrink-0">Ctrl+S to save</span>
          </div>
          <CodeMirror
            value={editorState.content}
            height="clamp(340px, 60vh, 560px)"
            theme={cmntyEditorTheme}
            extensions={cmExtensions}
            onChange={(value) =>
              setEditorState((prev) => (prev ? { ...prev, content: value } : null))
            }
            basicSetup={{
              lineNumbers: true,
              foldGutter: true,
              highlightActiveLine: true,
              highlightActiveLineGutter: true,
              bracketMatching: true,
              autocompletion: true,
              closeBrackets: true,
              indentOnInput: true,
              tabSize: 2,
            }}
          />
        </div>
      </div>
    );
  }

  // --- Pterodactyl File Manager Main Layout ---
  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        handleUploadFiles(e.dataTransfer.files);
      }}
      className="space-y-4 pb-16"
    >
      {/* Top Bar: Select-All + /home/container Breadcrumb & Pterodactyl Action Trio */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0 flex-wrap">
          <label className="inline-flex items-center justify-center p-1.5 rounded bg-neutral-800 border border-neutral-700 cursor-pointer hover:border-neutral-600">
            <input
              type="checkbox"
              aria-label="Select all files"
              checked={allSelected}
              onChange={toggleSelectAll}
              disabled={entries.length === 0}
              className="w-4 h-4 rounded border-neutral-600 bg-neutral-900 text-blue-600 focus:ring-blue-500 cursor-pointer"
            />
          </label>

          <nav aria-label="Directory breadcrumb" className="flex items-center gap-1 text-sm font-mono flex-wrap">
            <span className="text-neutral-500">/ home /</span>
            <button
              type="button"
              onClick={() => loadDirectory('')}
              className={`px-1 rounded transition-colors ${
                pathSegments.length === 0
                  ? 'text-neutral-100 font-semibold'
                  : 'text-neutral-300 hover:text-white'
              }`}
            >
              container
            </button>
            {pathSegments.map((seg, idx) => {
              const target = pathSegments.slice(0, idx + 1).join('/');
              const isLast = idx === pathSegments.length - 1;
              return (
                <React.Fragment key={target}>
                  <span className="text-neutral-600">/</span>
                  <button
                    type="button"
                    onClick={() => loadDirectory(target)}
                    className={`px-1 rounded transition-colors ${
                      isLast ? 'text-neutral-100 font-semibold' : 'text-neutral-300 hover:text-white'
                    }`}
                  >
                    {seg}
                  </button>
                </React.Fragment>
              );
            })}
          </nav>
        </div>

        <div className="grid grid-cols-2 sm:flex sm:flex-wrap sm:items-center gap-2 w-full lg:w-auto shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => handleUploadFiles(e.target.files)}
          />
          <button
            type="button"
            onClick={() => setModal({ type: 'create_dir', input: '' })}
            className="col-span-2 sm:col-span-1 min-h-[40px] px-3.5 py-2 bg-neutral-800 hover:bg-neutral-700 border border-neutral-600 text-neutral-200 rounded text-xs sm:text-sm font-medium whitespace-nowrap"
          >
            Create Directory
          </button>
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="min-h-[40px] px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50"
          >
            <Upload className="w-3.5 h-3.5 shrink-0" />
            {uploading ? 'Uploading...' : 'Upload'}
          </button>
          <button
            type="button"
            onClick={() =>
              setEditorState({
                mode: 'create',
                path: '',
                fileNameInput: '',
                content: '',
                languageId: 'plaintext',
                manualLanguage: false,
              })
            }
            className="min-h-[40px] px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs sm:text-sm font-medium whitespace-nowrap"
          >
            New File
          </button>
        </div>
      </div>

      {busyMessage && (
        <div className="p-3 bg-neutral-800 border border-neutral-600 text-neutral-200 rounded text-sm">
          {busyMessage}
        </div>
      )}
      {error && (
        <div role="alert" className="p-3 bg-red-900/50 border border-red-500 text-red-200 rounded text-sm">
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3 bg-green-900/40 border border-green-600 text-green-200 rounded text-sm">
          {notice}
        </div>
      )}

      {/* Drag & Drop + Pterodactyl File List */}
      <div
        className={`rounded border transition ${
          dragActive
            ? 'border-blue-500 bg-neutral-800/90 ring-1 ring-blue-500/40'
            : 'border-neutral-700/70 bg-neutral-800/80'
        }`}
      >
        {loading ? (
          <div className="py-12 text-center text-sm text-neutral-400">Loading files...</div>
        ) : entries.length === 0 ? (
          <div className="py-14 px-4 text-center space-y-2">
            <FolderOpen className="w-8 h-8 text-neutral-500 mx-auto" />
            <p className="text-sm text-neutral-400">
              This directory seems to be empty.
            </p>
            <p className="text-xs text-neutral-500">
              Drag and drop files here (including .zip / .tar.gz archives) or click Upload.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-neutral-700/50">
            {entries.map((entry) => {
              const checked = selectedPaths.includes(entry.path);
              const menuOpen = openMenuPath === entry.path;

              return (
                <div
                  key={entry.path}
                  className={`relative flex items-center justify-between px-3 sm:px-4 py-2.5 gap-3 transition-colors ${
                    checked ? 'bg-neutral-700/40' : 'hover:bg-neutral-700/30'
                  }`}
                >
                  {/* Checkbox + Icon + Name */}
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <input
                      type="checkbox"
                      aria-label={`Select ${entry.name}`}
                      checked={checked}
                      onChange={() => toggleSelectOne(entry.path)}
                      className="w-4 h-4 rounded border-neutral-600 bg-neutral-900 text-blue-600 focus:ring-blue-500 cursor-pointer shrink-0"
                    />
                    {getEntryIcon(entry)}
                    <button
                      type="button"
                      onClick={() => handleOpenEntry(entry)}
                      className="text-sm text-neutral-200 hover:text-white truncate text-left font-medium min-w-0"
                    >
                      <span className="block truncate">{entry.name}</span>
                      {entry.type === 'file' && (
                        <span className="sm:hidden block text-[11px] font-mono tabular-nums text-neutral-500">
                          {formatBytes(entry.size)}
                        </span>
                      )}
                    </button>
                  </div>

                  {/* Mode + Size + Relative Timestamp + Three-dots Menu */}
                  <div className="flex items-center gap-3 sm:gap-6 shrink-0">
                    {entry.mode && (
                      <span className="hidden lg:inline font-mono text-xs text-neutral-500">
                        {entry.mode}
                      </span>
                    )}
                    <span className="hidden sm:inline text-xs font-mono tabular-nums text-neutral-400 w-20 text-right">
                      {entry.type === 'directory' ? '' : formatBytes(entry.size)}
                    </span>
                    <span
                      title={new Date(entry.modifiedAt).toLocaleString()}
                      className="hidden md:inline text-xs text-neutral-400 w-32 text-right"
                    >
                      {formatRelativeTime(entry.modifiedAt)}
                    </span>

                    <div className="relative">
                      <button
                        type="button"
                        aria-label={`Actions for ${entry.name}`}
                        aria-expanded={menuOpen}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenMenuPath(menuOpen ? null : entry.path);
                        }}
                        className="p-1.5 text-neutral-400 hover:text-white rounded hover:bg-neutral-700/80 transition"
                      >
                        <MoreHorizontal className="w-4 h-4" />
                      </button>

                      {menuOpen && (
                        <div
                          role="menu"
                          onClick={(e) => e.stopPropagation()}
                          className="absolute right-0 mt-1 w-48 bg-neutral-900 border border-neutral-700 rounded-md shadow-2xl py-1 z-40 text-xs sm:text-sm"
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setOpenMenuPath(null);
                              setModal({ type: 'rename', target: entry, input: entry.name });
                            }}
                            className="w-full px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                          >
                            <Pencil className="w-3.5 h-3.5 text-neutral-400" />
                            Rename
                          </button>

                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setOpenMenuPath(null);
                              setModal({
                                type: 'move',
                                targets: [entry.path],
                                input: currentPath,
                              });
                            }}
                            className="w-full px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                          >
                            <FolderInput className="w-3.5 h-3.5 text-neutral-400" />
                            Move
                          </button>

                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setOpenMenuPath(null);
                              setModal({
                                type: 'chmod',
                                target: entry,
                                mode: entry.mode || '0644',
                              });
                            }}
                            className="w-full px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                          >
                            <Lock className="w-3.5 h-3.5 text-neutral-400" />
                            Permissions
                          </button>

                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => handleCopy(entry)}
                            className="w-full px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                          >
                            <Copy className="w-3.5 h-3.5 text-neutral-400" />
                            Copy
                          </button>

                          {entry.isArchive ? (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => handleUnarchive(entry)}
                              className="w-full px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                            >
                              <FileArchive className="w-3.5 h-3.5 text-neutral-400" />
                              Unarchive
                            </button>
                          ) : (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setOpenMenuPath(null);
                                setModal({
                                  type: 'archive',
                                  targets: [entry.path],
                                  format: 'tar.gz',
                                });
                              }}
                              className="w-full px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                            >
                              <Archive className="w-3.5 h-3.5 text-neutral-400" />
                              Archive
                            </button>
                          )}

                          {entry.type === 'file' && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => handleDownload(entry)}
                              className="w-full px-3 py-2 text-left text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
                            >
                              <Download className="w-3.5 h-3.5 text-neutral-400" />
                              Download
                            </button>
                          )}

                          <div className="my-1 border-t border-neutral-800" />
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setOpenMenuPath(null);
                              setModal({ type: 'delete', targets: [entry.path] });
                            }}
                            className="w-full px-3 py-2 text-left text-red-400 hover:bg-red-950/50 flex items-center gap-2.5"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Floating Pterodactyl Mass Actions Bar */}
      {selectedPaths.length > 0 && (
        <div
          role="region"
          aria-label="Mass file actions"
          data-testid="mass-actions-bar"
          className="fixed bottom-5 left-1/2 -translate-x-1/2 z-40 w-[calc(100%-2rem)] max-w-xl bg-neutral-900 border border-neutral-700 rounded-lg shadow-2xl px-4 py-3 grid grid-cols-[1fr_auto] sm:flex sm:items-center sm:justify-between gap-2.5 sm:gap-3"
        >
          <span className="text-xs sm:text-sm font-medium text-neutral-200 self-center whitespace-nowrap">
            {selectedPaths.length} selected
          </span>
          <div className="col-span-2 sm:col-span-1 order-3 sm:order-2 flex items-center gap-2 sm:ml-auto">
            <button
              type="button"
              onClick={() => setModal({ type: 'move', targets: selectedPaths, input: currentPath })}
              className="flex-1 sm:flex-initial px-3 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-100 rounded text-xs font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
            >
              <FolderInput className="w-3.5 h-3.5 shrink-0" />
              Move
            </button>
            <button
              type="button"
              onClick={() => setModal({ type: 'archive', targets: selectedPaths, format: 'tar.gz' })}
              className="flex-1 sm:flex-initial px-3 py-1.5 bg-neutral-700 hover:bg-neutral-600 text-neutral-100 rounded text-xs font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
            >
              <Archive className="w-3.5 h-3.5 shrink-0" />
              Archive
            </button>
            <button
              type="button"
              onClick={() => setModal({ type: 'delete', targets: selectedPaths })}
              className="flex-1 sm:flex-initial px-3 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded text-xs font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              Delete
            </button>
          </div>
          <button
            type="button"
            onClick={() => setSelectedPaths([])}
            aria-label="Clear selection"
            title="Clear selection"
            className="order-2 sm:order-3 justify-self-end self-center p-1.5 bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-300 hover:text-white rounded inline-flex items-center justify-center transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Pterodactyl Modals */}
      {modal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="explorer-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
        >
          <div className="bg-neutral-800 border border-neutral-700 rounded-lg shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between p-4 border-b border-neutral-700">
              <h3 id="explorer-modal-title" className="text-base font-semibold text-neutral-200">
                {modal.type === 'create_dir'
                  ? 'Create Directory'
                  : modal.type === 'rename'
                  ? 'Rename File or Directory'
                  : modal.type === 'move'
                  ? 'Move Files'
                  : modal.type === 'chmod'
                  ? `Permissions (${modal.target.name})`
                  : modal.type === 'archive'
                  ? 'Create Archive'
                  : 'Delete Files'}
              </h3>
              <button
                type="button"
                aria-label="Close dialog"
                onClick={() => setModal(null)}
                className="text-neutral-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleModalSubmit} className="p-5 space-y-4">
              {modal.type === 'create_dir' && (
                <div>
                  <label htmlFor="dir-name-input" className="block text-xs font-bold text-neutral-400 uppercase mb-2">
                    Directory Name
                  </label>
                  <input
                    id="dir-name-input"
                    type="text"
                    value={modal.input}
                    onChange={(e) => setModal({ ...modal, input: e.target.value })}
                    placeholder="assets"
                    className="w-full bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
                    required
                    autoFocus
                  />
                  <p className="text-xs text-neutral-500 mt-1.5 font-mono">
                    Will be created at /home/container/{currentPath ? `${currentPath}/` : ''}
                    {modal.input.trim() || 'assets'}
                  </p>
                </div>
              )}

              {modal.type === 'rename' && (
                <div>
                  <label htmlFor="rename-input" className="block text-xs font-bold text-neutral-400 uppercase mb-2">
                    File Name
                  </label>
                  <input
                    id="rename-input"
                    type="text"
                    value={modal.input}
                    onChange={(e) => setModal({ ...modal, input: e.target.value })}
                    className="w-full bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
                    required
                    autoFocus
                  />
                </div>
              )}

              {modal.type === 'move' && (
                <div>
                  <label htmlFor="move-dest-input" className="block text-xs font-bold text-neutral-400 uppercase mb-2">
                    Destination Folder (relative to /home/container)
                  </label>
                  <input
                    id="move-dest-input"
                    type="text"
                    value={modal.input}
                    onChange={(e) => setModal({ ...modal, input: e.target.value })}
                    placeholder="Leave empty for root (/home/container)"
                    className="w-full bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
                    autoFocus
                  />
                  <p className="text-xs text-neutral-500 mt-1.5">
                    Moving {modal.targets.length} item(s). Target: /home/container/{modal.input.trim().replace(/^\/+/, '')}
                  </p>
                </div>
              )}

              {modal.type === 'chmod' && (() => {
                const bits = parseOctalToBits(modal.mode);
                const roles = [
                  { label: 'Owner', shift: 6 },
                  { label: 'Group', shift: 3 },
                  { label: 'Public', shift: 0 },
                ];
                const perms = [
                  { label: 'Read', bit: 4 },
                  { label: 'Write', bit: 2 },
                  { label: 'Execute', bit: 1 },
                ];
                const toggleBit = (mask: number) => {
                  const nextBits = bits ^ mask;
                  setModal({
                    ...modal,
                    mode: (nextBits & 0o777).toString(8).padStart(4, '0'),
                  });
                };

                return (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      {roles.map((role) => (
                        <div key={role.label} className="bg-neutral-900 border border-neutral-700 rounded p-3 space-y-2">
                          <p className="text-xs font-semibold text-neutral-300">{role.label}</p>
                          {perms.map((p) => {
                            const mask = p.bit << role.shift;
                            const active = (bits & mask) !== 0;
                            return (
                              <label key={p.label} className="flex items-center gap-2 text-xs text-neutral-400 cursor-pointer">
                                <button
                                  type="button"
                                  role="checkbox"
                                  aria-checked={active}
                                  onClick={() => toggleBit(mask)}
                                  className={`w-4 h-4 rounded border flex items-center justify-center ${
                                    active
                                      ? 'bg-blue-600 border-blue-500 text-white'
                                      : 'bg-neutral-800 border-neutral-600'
                                  }`}
                                >
                                  {active && <Check className="w-3 h-3" />}
                                </button>
                                {p.label}
                              </label>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                    <div>
                      <label htmlFor="chmod-input" className="block text-xs font-bold text-neutral-400 uppercase mb-1.5">
                        File Mode (Octal)
                      </label>
                      <input
                        id="chmod-input"
                        type="text"
                        value={modal.mode}
                        onChange={(e) => setModal({ ...modal, mode: e.target.value })}
                        className="w-full bg-neutral-900 border border-neutral-600 rounded px-3 py-2 font-mono text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
                        required
                      />
                    </div>
                  </div>
                );
              })()}

              {modal.type === 'archive' && (
                <div className="space-y-3">
                  <p className="text-sm text-neutral-300">
                    Archive {modal.targets.length} item(s) inside{' '}
                    <span className="font-mono text-neutral-100">/home/container/{currentPath}</span>
                  </p>
                  <div>
                    <label htmlFor="archive-format" className="block text-xs font-bold text-neutral-400 uppercase mb-2">
                      Archive Format
                    </label>
                    <select
                      id="archive-format"
                      value={modal.format}
                      onChange={(e) =>
                        setModal({ ...modal, format: e.target.value === 'zip' ? 'zip' : 'tar.gz' })
                      }
                      className="w-full bg-neutral-900 border border-neutral-600 rounded px-3 py-2 text-sm text-neutral-200 focus:outline-none focus:border-blue-500"
                    >
                      <option value="tar.gz">.tar.gz</option>
                      <option value="zip">.zip</option>
                    </select>
                  </div>
                </div>
              )}

              {modal.type === 'delete' && (
                <div className="space-y-2">
                  <p className="text-sm text-neutral-300">
                    Are you sure you want to permanently delete{' '}
                    <span className="font-semibold text-white">{modal.targets.length}</span> item(s)?
                  </p>
                  <div className="max-h-32 overflow-y-auto bg-neutral-900 border border-neutral-700 rounded p-2.5 font-mono text-xs text-neutral-400 space-y-1">
                    {modal.targets.map((p) => (
                      <div key={p} className="truncate">
                        /{p}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModal(null)}
                  className="px-4 py-2 bg-neutral-700 hover:bg-neutral-600 text-neutral-200 rounded text-sm font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={modalSubmitting}
                  className={`px-4 py-2 text-white rounded text-sm font-medium disabled:opacity-50 ${
                    modal.type === 'delete'
                      ? 'bg-red-600 hover:bg-red-500'
                      : 'bg-blue-600 hover:bg-blue-500'
                  }`}
                >
                  {modalSubmitting
                    ? 'Processing...'
                    : modal.type === 'create_dir'
                    ? 'Create Directory'
                    : modal.type === 'rename'
                    ? 'Rename'
                    : modal.type === 'move'
                    ? 'Move'
                    : modal.type === 'chmod'
                    ? 'Update'
                    : modal.type === 'archive'
                    ? 'Archive'
                    : 'Delete'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
