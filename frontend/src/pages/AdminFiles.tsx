import React, { useState, useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { createPortal } from 'react-dom';
import {
  FolderTree,
  Folder,
  FileText,
  FileCode,
  FileArchive,
  FileImage,
  File,
  ArrowLeft,
  Upload,
  FolderPlus,
  Trash2,
  Edit3,
  Download,
  Save,
  X,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  Gamepad,
  Gamepad2,
  DownloadCloud,
  HardDrive,
  Copy,
  Scissors,
  ClipboardCheck,
} from 'lucide-react';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useConfirm } from '../context/ConfirmContext';
import { FileItem } from '../types';

interface ClipboardItem {
  path: string;
  name: string;
  isDirectory: boolean;
}

interface ClipboardState {
  action: 'copy' | 'move';
  items: ClipboardItem[];
}

type ConflictResolution = 'replace' | 'replace_all' | 'skip' | 'cancel';

interface PasteConflictState {
  itemName: string;
  message: string;
  totalItems: number;
  remainingCount: number;
  resolve: (choice: ConflictResolution) => void;
}

export const AdminFiles: React.FC = () => {
  const [searchParams] = useSearchParams();
  const { isAdmin: authIsAdmin } = useAuth();
  const { alert } = useConfirm();

  const [isAdmin, setIsAdmin] = useState<boolean>(authIsAdmin);
  const [roots, setRoots] = useState<Array<{ name: string; path: string; isDefault?: boolean }>>([]);
  const [defaultPath, setDefaultPath] = useState<string>('');
  const [rootsLoaded, setRootsLoaded] = useState(false);

  const [currentPath, setCurrentPath] = useState<string>('');
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [rootPath, setRootPath] = useState<string>('');
  const [items, setItems] = useState<FileItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Clipboard state for Copy & Move
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
  const [pasting, setPasting] = useState(false);
  const [pasteProgress, setPasteProgress] = useState<{ current: number; total: number } | null>(null);
  const [pasteConflict, setPasteConflict] = useState<PasteConflictState | null>(null);

  // Multi-select state
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  // Editor modal state
  const [editingFile, setEditingFile] = useState<{ path: string; name: string; content: string } | null>(null);
  const [savingFile, setSavingFile] = useState(false);

  // New folder state
  const [showMkdir, setShowMkdir] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');

  // Rename state
  const [renamingItem, setRenamingItem] = useState<{ oldPath: string; oldName: string } | null>(null);
  const [newFileName, setNewFileName] = useState('');

  // Delete state
  const [deleteTarget, setDeleteTarget] = useState<FileItem | null>(null);
  const [bulkDeleteTargets, setBulkDeleteTargets] = useState<FileItem[] | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  // Drag and Drop Upload state
  const [isDragging, setIsDragging] = useState(false);
  const [uploading, setUploading] = useState(false);

  // Fetch roots on mount
  useEffect(() => {
    let isMounted = true;
    const fetchRoots = async () => {
      try {
        const res = await api.get('/files/roots');
        if (!isMounted) return;
        setIsAdmin(res.data.isAdmin);
        setRoots(res.data.roots || []);
        setDefaultPath(res.data.defaultPath);
        setRootsLoaded(true);

        const initialPath = searchParams.get('path');
        loadFiles(initialPath || res.data.defaultPath || '/');
      } catch (err: any) {
        if (!isMounted) return;
        setRootsLoaded(true);
        const initialPath = searchParams.get('path');
        loadFiles(initialPath || '/');
      }
    };

    fetchRoots();
    return () => {
      isMounted = false;
    };
  }, []);

  // Handle URL searchParams changes after initial mount
  useEffect(() => {
    if (!rootsLoaded) return;
    const pathFromUrl = searchParams.get('path');
    if (pathFromUrl && pathFromUrl !== currentPath) {
      loadFiles(pathFromUrl);
    }
  }, [searchParams, rootsLoaded]);

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate =
        selectedPaths.length > 0 && selectedPaths.length < items.length;
    }
  }, [selectedPaths, items.length]);

  const loadFiles = async (targetPath: string) => {
    setSelectedPaths([]);
    try {
      setLoading(true);
      const res = await api.get('/files/list', { params: { path: targetPath || undefined } });
      setCurrentPath(res.data.currentPath);
      setParentPath(res.data.parentPath);
      setRootPath(res.data.root);
      setItems(res.data.items || []);
    } catch (err: any) {
      await alert({
        title: 'Ошибка чтения директории',
        message: err.response?.data?.message || err.message,
        variant: 'danger',
      });
    } finally {
      setLoading(false);
    }
  };

  const selectedItems = items.filter((item) => selectedPaths.includes(item.path));

  const toggleSelectAll = () => {
    if (items.length === 0) return;
    if (selectedPaths.length === items.length) {
      setSelectedPaths([]);
    } else {
      setSelectedPaths(items.map((item) => item.path));
    }
  };

  const toggleSelectItem = (path: string) => {
    setSelectedPaths((prev) =>
      prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]
    );
  };

  const handleBulkClipboard = (action: 'copy' | 'move') => {
    if (selectedItems.length === 0) return;
    setClipboard({
      action,
      items: selectedItems.map((item) => ({
        path: item.path,
        name: item.name,
        isDirectory: item.isDirectory,
      })),
    });
  };

  const openItem = (item: FileItem) => {
    if (item.isDirectory) {
      loadFiles(item.path);
    } else {
      openEditor(item.path, item.name);
    }
  };

  const openEditor = async (filePath: string, fileName: string) => {
    try {
      const res = await api.get('/files/read', { params: { path: filePath } });
      setEditingFile({
        path: filePath,
        name: fileName,
        content: res.data.content,
      });
    } catch (err: any) {
      await alert({
        title: 'Ошибка открытия файла',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    }
  };

  const saveFile = async () => {
    if (!editingFile) return;
    try {
      setSavingFile(true);
      await api.post('/files/write', {
        path: editingFile.path,
        content: editingFile.content,
      });
      setEditingFile(null);
      loadFiles(currentPath);
    } catch (err: any) {
      await alert({
        title: 'Ошибка сохранения файла',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    } finally {
      setSavingFile(false);
    }
  };

  const handleMkdir = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    try {
      const newPath = `${currentPath}/${newFolderName.trim()}`.replace(/\/+/g, '/');
      await api.post('/files/mkdir', { path: newPath });
      setNewFolderName('');
      setShowMkdir(false);
      loadFiles(currentPath);
    } catch (err: any) {
      await alert({
        title: 'Ошибка создания папки',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    }
  };

  const handleRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingItem || !newFileName.trim()) return;
    try {
      const parentDir = currentPath;
      const targetNewPath = `${parentDir}/${newFileName.trim()}`.replace(/\/+/g, '/');
      await api.post('/files/rename', {
        oldPath: renamingItem.oldPath,
        newPath: targetNewPath,
      });
      setRenamingItem(null);
      setNewFileName('');
      loadFiles(currentPath);
    } catch (err: any) {
      await alert({
        title: 'Ошибка переименования',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await api.delete('/files', { params: { path: deleteTarget.path } });
      setDeleteTarget(null);
      loadFiles(currentPath);
    } catch (err: any) {
      await alert({
        title: 'Ошибка удаления',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    }
  };

  const handleBulkDelete = async () => {
    if (!bulkDeleteTargets || bulkDeleteTargets.length === 0) return;
    setBulkDeleting(true);
    const errors: string[] = [];
    try {
      for (const item of bulkDeleteTargets) {
        try {
          await api.delete('/files', { params: { path: item.path } });
        } catch (err: any) {
          errors.push(`${item.name}: ${err.response?.data?.message || err.response?.data?.error || err.message}`);
        }
      }
      setBulkDeleteTargets(null);
      await loadFiles(currentPath);
      if (errors.length > 0) {
        await alert({
          title: 'Некоторые элементы не удалось удалить',
          message: errors.slice(0, 5).join('\n'),
          variant: 'danger',
        });
      }
    } finally {
      setBulkDeleting(false);
    }
  };

  const askPasteConflict = (
    itemName: string,
    message: string,
    totalItems: number,
    remainingCount: number
  ): Promise<ConflictResolution> => {
    return new Promise((resolve) => {
      setPasteConflict({
        itemName,
        message,
        totalItems,
        remainingCount,
        resolve,
      });
    });
  };

  const resolvePasteConflict = (choice: ConflictResolution) => {
    if (!pasteConflict) return;
    const { resolve } = pasteConflict;
    setPasteConflict(null);
    resolve(choice);
  };

  const handlePaste = async () => {
    if (!clipboard || clipboard.items.length === 0) return;
    const endpoint = clipboard.action === 'copy' ? '/files/copy' : '/files/move';
    const itemsToPaste = [...clipboard.items];
    const total = itemsToPaste.length;
    const movedPaths = new Set<string>();
    let replaceAll = false;
    let anyChanged = false;

    setPasting(true);
    setPasteProgress({ current: 1, total });

    try {
      for (let i = 0; i < total; i++) {
        const item = itemsToPaste[i];
        setPasteProgress({ current: i + 1, total });

        const payload = {
          source: item.path,
          destination: currentPath,
        };

        try {
          await api.post(endpoint, replaceAll ? { ...payload, overwrite: true } : payload);
          anyChanged = true;
          if (clipboard.action === 'move') {
            movedPaths.add(item.path);
          }
        } catch (err: any) {
          if (err.response?.status === 409) {
            const choice = await askPasteConflict(
              item.name,
              err.response?.data?.message ||
                `Элемент «${item.name}» уже существует в этой папке. Заменить его?`,
              total,
              total - i
            );

            if (choice === 'cancel') {
              break;
            }

            if (choice === 'skip') {
              continue;
            }

            if (choice === 'replace_all') {
              replaceAll = true;
            }

            try {
              await api.post(endpoint, { ...payload, overwrite: true });
              anyChanged = true;
              if (clipboard.action === 'move') {
                movedPaths.add(item.path);
              }
            } catch (overwriteErr: any) {
              await alert({
                title: 'Ошибка замены',
                message:
                  overwriteErr.response?.data?.message ||
                  overwriteErr.response?.data?.error ||
                  overwriteErr.message,
                variant: 'danger',
              });
              break;
            }
          } else {
            await alert({
              title: clipboard.action === 'copy' ? 'Ошибка копирования' : 'Ошибка перемещения',
              message: err.response?.data?.message || err.response?.data?.error || err.message,
              variant: 'danger',
            });
            break;
          }
        }
      }

      if (clipboard.action === 'move' && movedPaths.size > 0) {
        const remaining = clipboard.items.filter((item) => !movedPaths.has(item.path));
        setClipboard(remaining.length > 0 ? { ...clipboard, items: remaining } : null);
      }

      if (anyChanged) {
        await loadFiles(currentPath);
      }
    } finally {
      setPasting(false);
      setPasteProgress(null);
    }
  };

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('targetDir', currentPath);
      for (let i = 0; i < files.length; i++) {
        formData.append('files', files[i]);
      }
      await api.post('/files/upload', formData);
      loadFiles(currentPath);
    } catch (err: any) {
      await alert({
        title: 'Ошибка загрузки файлов',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    } finally {
      setUploading(false);
    }
  };

  const formatBytes = (bytes: number) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const getFileIcon = (item: FileItem) => {
    if (item.isDirectory) return <Folder className="w-5 h-5 flex-shrink-0 text-amber-400 fill-amber-400/20" />;
    const ext = item.name.split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'json':
      case 'js':
      case 'ts':
      case 'sh':
      case 'py':
      case 'yaml':
      case 'yml':
      case 'conf':
      case 'service':
      case 'container':
        return <FileCode className="w-5 h-5 flex-shrink-0 text-steam-cyan" />;
      case 'zip':
      case 'tar':
      case 'gz':
      case 'xz':
      case '7z':
      case 'iso':
        return <FileArchive className="w-5 h-5 flex-shrink-0 text-amber-500" />;
      case 'png':
      case 'jpg':
      case 'jpeg':
      case 'webp':
      case 'svg':
        return <FileImage className="w-5 h-5 flex-shrink-0 text-pink-400" />;
      case 'txt':
      case 'log':
      case 'md':
      case 'vdf':
        return <FileText className="w-5 h-5 flex-shrink-0 text-slate-300" />;
      default:
        return <File className="w-5 h-5 flex-shrink-0 text-slate-400" />;
    }
  };

  const getRootMeta = (name: string) => {
    switch (name) {
      case 'Игры':
        return {
          icon: Gamepad2,
          inactive:
            'text-slate-300 bg-steam-card/80 hover:bg-steam-cardHover hover:text-amber-400 border border-steam-border/80',
          active:
            'text-amber-300 bg-amber-500/20 border border-amber-500/60 shadow-md shadow-amber-500/10 font-bold',
          iconInactive: 'text-amber-400/80',
          iconActive: 'text-amber-400',
        };
      case 'Загрузки':
        return {
          icon: DownloadCloud,
          inactive:
            'text-slate-300 bg-steam-card/80 hover:bg-steam-cardHover hover:text-emerald-400 border border-steam-border/80',
          active:
            'text-emerald-300 bg-emerald-500/20 border border-emerald-500/60 shadow-md shadow-emerald-500/10 font-bold',
          iconInactive: 'text-emerald-400/80',
          iconActive: 'text-emerald-400',
        };
      case 'Steam common':
        return {
          icon: Gamepad,
          inactive:
            'text-slate-300 bg-steam-card/80 hover:bg-steam-cardHover hover:text-steam-accent border border-steam-border/80',
          active:
            'text-steam-accent bg-steam-accent/20 border border-steam-accent/60 shadow-md shadow-steam-accent/10 font-bold',
          iconInactive: 'text-steam-accent/80',
          iconActive: 'text-steam-accent',
        };
      case 'Steam Userdata':
        return {
          icon: HardDrive,
          inactive:
            'text-slate-300 bg-steam-card/80 hover:bg-steam-cardHover hover:text-indigo-300 border border-steam-border/80',
          active:
            'text-indigo-300 bg-indigo-500/20 border border-indigo-500/60 shadow-md shadow-indigo-500/10 font-bold',
          iconInactive: 'text-indigo-300/80',
          iconActive: 'text-indigo-300',
        };
      case 'Корень':
        return {
          icon: Folder,
          inactive:
            'text-slate-300 bg-steam-card/80 hover:bg-steam-cardHover hover:text-white border border-steam-border/80',
          active:
            'text-white bg-slate-700/50 border border-slate-400/60 shadow-md font-bold',
          iconInactive: 'text-slate-400',
          iconActive: 'text-white',
        };
      default:
        return {
          icon: FolderTree,
          inactive:
            'text-slate-300 bg-steam-card/80 hover:bg-steam-cardHover hover:text-white border border-steam-border/80',
          active:
            'text-white bg-slate-700/50 border border-slate-400/60 shadow-md font-bold',
          iconInactive: 'text-slate-400',
          iconActive: 'text-white',
        };
    }
  };

  return (
    <div
      className={`max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 animate-in fade-in duration-300 ${
        clipboard ? 'pb-28' : 'pb-8'
      }`}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        handleUploadFiles(e.dataTransfer.files);
      }}
    >
      {/* Title & Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-white flex items-center gap-2.5">
            <FolderTree className="w-7 h-7 text-steam-cyan" />
            {isAdmin ? 'Root Файловый менеджер' : 'Файловый менеджер'}
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            {isAdmin
              ? 'Прямой доступ к файловой системе хоста и накопителям: просмотр, создание, редактирование и загрузка.'
              : 'Управление файлами игр и загрузок: просмотр, копирование, перемещение и загрузка файлов.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:gap-3 w-full sm:w-auto">
          {clipboard && clipboard.items.length > 0 && (
            <button
              onClick={handlePaste}
              disabled={pasting}
              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-steam-blue hover:bg-steam-blueHover text-white text-xs font-semibold shadow-md shadow-blue-500/20 cursor-pointer disabled:opacity-50 transition-all"
              title={
                clipboard.items.length === 1
                  ? `Вставить "${clipboard.items[0].name}" в ${currentPath || '/'}`
                  : `Вставить ${clipboard.items.length} эл. в ${currentPath || '/'}`
              }
            >
              {pasting ? <Loader2 className="w-4 h-4 animate-spin" /> : <ClipboardCheck className="w-4 h-4" />}
              <span>
                {pasting
                  ? pasteProgress && pasteProgress.total > 1
                    ? `Вставка ${pasteProgress.current}/${pasteProgress.total}...`
                    : 'Вставить сюда'
                  : 'Вставить сюда'}
              </span>
            </button>
          )}

          <label className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-steam-card hover:bg-steam-cardHover text-slate-200 border border-steam-border text-xs font-semibold cursor-pointer shadow-sm">
            <Upload className="w-4 h-4 text-steam-cyan" />
            <span>Загрузить файлы</span>
            <input
              type="file"
              multiple
              onChange={(e) => handleUploadFiles(e.target.files)}
              className="hidden"
            />
          </label>

          <button
            onClick={() => setShowMkdir(true)}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-steam-blue hover:bg-steam-blueHover text-white text-xs font-semibold shadow-md shadow-blue-500/20 cursor-pointer"
          >
            <FolderPlus className="w-4 h-4" />
            <span>Новая папка</span>
          </button>
        </div>
      </div>

      {/* Quick Navigation Bookmarks Bar */}
      {roots.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-2 mb-3 scrollbar-none text-xs">
          <span className="text-slate-500 font-semibold uppercase text-[10px] tracking-wider flex-shrink-0">
            Быстрый переход:
          </span>
          {roots.map((bm) => {
            const meta = getRootMeta(bm.name);
            const Icon = meta.icon;
            const isExact = currentPath === bm.path;
            const isInside =
              bm.path === '/'
                ? !roots.some(
                    (r) =>
                      r.path !== '/' &&
                      (currentPath === r.path ||
                        currentPath.startsWith(r.path.endsWith('/') ? r.path : r.path + '/'))
                  )
                : currentPath.startsWith(bm.path.endsWith('/') ? bm.path : bm.path + '/');
            const isActive = isExact || isInside;
            return (
              <button
                key={bm.path + bm.name}
                type="button"
                onClick={() => loadFiles(bm.path)}
                className={`px-3 py-1.5 rounded-xl flex items-center gap-1.5 font-medium transition-colors duration-150 cursor-pointer whitespace-nowrap focus:outline-none ${
                  isActive ? meta.active : meta.inactive
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${isActive ? meta.iconActive : meta.iconInactive}`} />
                <span>{bm.name}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Drag & Drop Alert Overlay */}
      {isDragging && (
        <div className="mb-6 p-8 border-2 border-dashed border-steam-cyan bg-steam-cyan/10 rounded-2xl text-center text-steam-cyan font-bold animate-pulse">
          Отпустите файлы для загрузки в текущую директорию: {(currentPath || rootPath).replace(/^\/host_root/, '') || '/'}
        </div>
      )}

      {/* Breadcrumb Path Bar */}
      <div className="flex items-center gap-2 p-3 bg-steam-card border border-steam-border rounded-xl mb-6 min-w-0 text-xs font-mono">
        {parentPath !== null && (
          <button
            onClick={() => loadFiles(parentPath)}
            className="p-1.5 rounded-lg bg-steam-nav hover:bg-steam-cardHover text-slate-300 hover:text-white mr-1 transition-colors cursor-pointer flex-shrink-0"
            title="Наверх"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
        )}
        <span className="text-slate-400 flex-shrink-0">Путь:</span>
        <span className="flex-1 min-w-0 break-all text-steam-accent font-semibold">
          {(currentPath || rootPath).replace(/^\/host_root/, '') || '/'}
        </span>
      </div>

      {/* Bulk Actions Toolbar */}
      {selectedPaths.length > 0 && !loading && !uploading && (
        <div className="mb-4 p-3 bg-steam-card/95 border border-steam-blue/40 rounded-xl shadow-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 animate-in fade-in duration-150">
          <div className="flex items-center justify-between sm:justify-start gap-3">
            <span className="px-2.5 py-1 rounded-lg bg-steam-blue/20 text-steam-cyan border border-steam-blue/40 text-xs font-bold">
              Выбрано: {selectedPaths.length}
            </span>
            <button
              type="button"
              onClick={() => setSelectedPaths([])}
              className="text-xs text-slate-400 hover:text-white underline underline-offset-2 cursor-pointer transition-colors"
            >
              Снять выделение
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleBulkClipboard('copy')}
              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-steam-nav hover:bg-steam-cardHover text-slate-200 hover:text-white border border-steam-border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              <Copy className="w-3.5 h-3.5 text-blue-400" />
              <span>Копировать ({selectedPaths.length})</span>
            </button>

            <button
              type="button"
              onClick={() => handleBulkClipboard('move')}
              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-steam-nav hover:bg-steam-cardHover text-slate-200 hover:text-white border border-steam-border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              <Scissors className="w-3.5 h-3.5 text-amber-400" />
              <span>Переместить ({selectedPaths.length})</span>
            </button>

            <button
              type="button"
              onClick={() => setBulkDeleteTargets(selectedItems)}
              className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600/20 hover:bg-red-600/30 text-red-300 hover:text-red-200 border border-red-500/40 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Удалить ({selectedPaths.length})</span>
            </button>
          </div>
        </div>
      )}

      {/* Directory Content Table */}
      {loading || uploading ? (
        <div className="flex flex-col items-center justify-center py-24 text-slate-400">
          <Loader2 className="w-8 h-8 text-steam-cyan animate-spin mb-3" />
          <p className="text-sm">{uploading ? 'Загрузка файлов на сервер...' : 'Чтение каталога...'}</p>
        </div>
      ) : items.length === 0 ? (
        <div className="text-center py-20 bg-steam-card/40 rounded-2xl border border-steam-border p-8">
          <Folder className="w-12 h-12 text-slate-500 mx-auto mb-3" />
          <p className="text-sm text-slate-400">Директория пуста. Перетащите файлы сюда или создайте новую папку.</p>
        </div>
      ) : (
        <div className="bg-steam-card border border-steam-border/80 rounded-2xl overflow-hidden shadow-xl">
          <div className="w-full max-w-full overflow-x-auto custom-scrollbar">
            <table className="w-full text-left text-sm text-slate-300">
              <thead className="bg-steam-nav text-xs uppercase text-slate-400 font-semibold border-b border-steam-border">
                <tr>
                  <th className="pl-2.5 pr-1 sm:pl-5 sm:pr-2 py-3 sm:py-3.5 w-8 sm:w-10">
                    <label className="flex items-center justify-center p-1 -m-1 cursor-pointer">
                      <input
                        ref={selectAllRef}
                        type="checkbox"
                        checked={items.length > 0 && selectedPaths.length === items.length}
                        onChange={toggleSelectAll}
                        aria-label="Выбрать все"
                        className="w-4 h-4 rounded border-slate-500 bg-steam-nav text-steam-blue focus:ring-steam-cyan/40 cursor-pointer accent-steam-blue"
                      />
                    </label>
                  </th>
                  <th className="px-2.5 sm:px-5 py-3 sm:py-3.5">Имя</th>
                  <th className="px-2.5 sm:px-5 py-3 sm:py-3.5 hidden sm:table-cell">Размер</th>
                  <th className="px-2.5 sm:px-5 py-3 sm:py-3.5 hidden sm:table-cell">Права</th>
                  <th className="px-2.5 sm:px-5 py-3 sm:py-3.5 hidden md:table-cell">Изменен</th>
                  <th className="px-2.5 sm:px-5 py-3 sm:py-3.5 text-right">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-steam-border/50">
                {items.map((item) => {
                  const isSelected = selectedPaths.includes(item.path);
                  const isCopied =
                    clipboard?.action === 'copy' &&
                    clipboard.items.some((ci) => ci.path === item.path);
                  const isCut =
                    clipboard?.action === 'move' &&
                    clipboard.items.some((ci) => ci.path === item.path);

                  return (
                    <tr
                      key={item.path}
                      className={`transition-colors group cursor-pointer ${
                        isSelected
                          ? 'bg-steam-blue/10 hover:bg-steam-blue/15'
                          : 'hover:bg-steam-cardHover/60'
                      }`}
                      onClick={() => openItem(item)}
                    >
                      <td
                        className="pl-2.5 pr-1 sm:pl-5 sm:pr-2 py-3 sm:py-3.5 w-8 sm:w-10"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <label
                          onClick={(e) => e.stopPropagation()}
                          className="flex items-center justify-center p-1 -m-1 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleSelectItem(item.path)}
                            onClick={(e) => e.stopPropagation()}
                            aria-label={`Выбрать ${item.name}`}
                            className="w-4 h-4 rounded border-slate-500 bg-steam-nav text-steam-blue focus:ring-steam-cyan/40 cursor-pointer accent-steam-blue"
                          />
                        </label>
                      </td>
                      <td className="px-2.5 sm:px-5 py-3 sm:py-3.5 min-w-0">
                        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
                          {getFileIcon(item)}
                          <div className="min-w-0 flex-1">
                            <span className="block font-medium text-slate-100 group-hover:text-steam-accent transition-colors min-w-0 break-words [overflow-wrap:anywhere]">
                              {item.name}
                            </span>
                            {!item.isDirectory && (
                              <div className="sm:hidden text-[11px] font-mono text-slate-400 mt-0.5">
                                {formatBytes(item.size)}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-2.5 sm:px-5 py-3 sm:py-3.5 font-mono text-xs text-slate-400 whitespace-nowrap hidden sm:table-cell">
                        {item.isDirectory ? '—' : formatBytes(item.size)}
                      </td>
                      <td className="px-2.5 sm:px-5 py-3 sm:py-3.5 font-mono text-xs text-slate-400 whitespace-nowrap hidden sm:table-cell">
                        {item.permissions}
                      </td>
                      <td className="px-2.5 sm:px-5 py-3 sm:py-3.5 text-xs text-slate-400 whitespace-nowrap hidden md:table-cell">
                        {new Date(item.mtime).toLocaleString('ru-RU')}
                      </td>
                      <td className="px-2.5 sm:px-5 py-3 sm:py-3.5 text-right whitespace-nowrap">
                        <div
                          className="flex items-center justify-end gap-1 sm:gap-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setClipboard({
                                action: 'copy',
                                items: [
                                  {
                                    path: item.path,
                                    name: item.name,
                                    isDirectory: item.isDirectory,
                                  },
                                ],
                              })
                            }
                            className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                              isCopied
                                ? 'bg-blue-500/25 text-blue-300 border border-blue-500/50 ring-1 ring-blue-500/50'
                                : 'bg-steam-nav hover:bg-steam-cardHover text-slate-300 hover:text-white'
                            }`}
                            title="Копировать"
                          >
                            <Copy className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              setClipboard({
                                action: 'move',
                                items: [
                                  {
                                    path: item.path,
                                    name: item.name,
                                    isDirectory: item.isDirectory,
                                  },
                                ],
                              })
                            }
                            className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                              isCut
                                ? 'bg-amber-500/25 text-amber-300 border border-amber-500/50 ring-1 ring-amber-500/50'
                                : 'bg-steam-nav hover:bg-steam-cardHover text-slate-300 hover:text-white'
                            }`}
                            title="Переместить (вырезать)"
                          >
                            <Scissors className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                          </button>

                          {!item.isDirectory && (
                            <a
                              href={`/api/files/download?path=${encodeURIComponent(item.path)}`}
                              download
                              className="p-1.5 rounded-lg bg-steam-nav hover:bg-steam-cardHover text-slate-300 hover:text-white transition-colors cursor-pointer"
                              title="Скачать"
                            >
                              <Download className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                            </a>
                          )}

                          <button
                            type="button"
                            onClick={() => {
                              setRenamingItem({ oldPath: item.path, oldName: item.name });
                              setNewFileName(item.name);
                            }}
                            className="p-1.5 rounded-lg bg-steam-nav hover:bg-steam-cardHover text-slate-300 hover:text-white transition-colors cursor-pointer"
                            title="Переименовать"
                          >
                            <Edit3 className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                          </button>

                          <button
                            type="button"
                            onClick={() => setDeleteTarget(item)}
                            className="p-1.5 rounded-lg bg-steam-nav hover:bg-red-500/20 text-slate-300 hover:text-red-400 transition-colors cursor-pointer"
                            title="Удалить"
                          >
                            <Trash2 className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Sticky / Floating Clipboard Bar */}
      {clipboard && clipboard.items.length > 0 && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 w-[calc(100%-2rem)] max-w-3xl z-40 animate-in slide-in-from-bottom-5 duration-200">
          <div className="bg-steam-nav/95 backdrop-blur-xl border border-steam-border/90 rounded-2xl p-3 sm:p-4 shadow-2xl shadow-black/80 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
            {/* Left side: Action badge + Item name/count + Target */}
            <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
              {clipboard.action === 'copy' ? (
                <span className="px-2.5 py-1 rounded-lg text-xs font-bold uppercase tracking-wider bg-blue-500/20 text-blue-400 border border-blue-500/30 flex items-center gap-1.5 flex-shrink-0">
                  <Copy className="w-3.5 h-3.5" /> Копирование
                </span>
              ) : (
                <span className="px-2.5 py-1 rounded-lg text-xs font-bold uppercase tracking-wider bg-amber-500/20 text-amber-400 border border-amber-500/30 flex items-center gap-1.5 flex-shrink-0">
                  <Scissors className="w-3.5 h-3.5" /> Перемещение
                </span>
              )}

              <div className="flex items-center gap-1.5 min-w-0 text-xs sm:text-sm">
                {clipboard.items.length === 1 ? (
                  <>
                    {clipboard.items[0].isDirectory ? (
                      <Folder className="w-4 h-4 text-amber-400 flex-shrink-0" />
                    ) : (
                      <File className="w-4 h-4 text-slate-400 flex-shrink-0" />
                    )}
                    <span
                      className="font-semibold text-white truncate max-w-[130px] sm:max-w-[200px]"
                      title={clipboard.items[0].name}
                    >
                      {clipboard.items[0].name}
                    </span>
                  </>
                ) : (
                  <>
                    <span
                      className="px-2 py-0.5 rounded-md bg-steam-card border border-steam-border text-white font-bold flex-shrink-0"
                      title={clipboard.items.map((i) => i.name).join(', ')}
                    >
                      {clipboard.items.length} эл.
                    </span>
                    <span
                      className="text-slate-300 truncate max-w-[110px] sm:max-w-[180px]"
                      title={clipboard.items.map((i) => i.name).join(', ')}
                    >
                      {clipboard.items
                        .slice(0, 2)
                        .map((i) => i.name)
                        .join(', ')}
                      {clipboard.items.length > 2 ? '…' : ''}
                    </span>
                  </>
                )}
                <span className="text-slate-500 hidden sm:inline">→</span>
                <span className="text-[11px] sm:text-xs text-slate-400 truncate max-w-[140px] sm:max-w-[220px] font-mono hidden sm:inline" title={currentPath}>
                  папка: <span className="text-steam-accent">{currentPath || '/'}</span>
                </span>
              </div>
            </div>

            {/* Right side: Paste + Cancel buttons */}
            <div className="flex items-center justify-end gap-2 flex-shrink-0">
              <button
                type="button"
                onClick={handlePaste}
                disabled={pasting}
                className="flex-1 sm:flex-initial flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-steam-blue hover:bg-steam-blueHover text-white text-xs sm:text-sm font-bold shadow-lg shadow-blue-500/25 active:scale-95 disabled:opacity-50 transition-all cursor-pointer whitespace-nowrap"
              >
                {pasting ? <Loader2 className="w-4 h-4 animate-spin" /> : <ClipboardCheck className="w-4 h-4" />}
                <span>
                  {pasting
                    ? pasteProgress && pasteProgress.total > 1
                      ? `Вставка ${pasteProgress.current}/${pasteProgress.total}...`
                      : 'Вставка...'
                    : 'Вставить сюда'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setClipboard(null)}
                disabled={pasting}
                className="p-2 rounded-xl bg-steam-card hover:bg-steam-cardHover text-slate-400 hover:text-white border border-steam-border transition-colors cursor-pointer flex-shrink-0"
                title="Отмена"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* File Editor Modal */}
      {editingFile && typeof document !== 'undefined' && createPortal(
        <div
          onClick={() => setEditingFile(null)}
          className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-4xl h-[88vh] my-auto bg-steam-nav border border-steam-border/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-left"
          >
            <div className="p-3.5 sm:p-4 border-b border-steam-border/80 flex items-center justify-between bg-steam-card/90">
              <div className="flex items-center gap-2 overflow-hidden mr-2">
                <FileCode className="w-5 h-5 text-steam-cyan flex-shrink-0" />
                <span className="font-bold text-white text-xs sm:text-sm font-mono truncate max-w-xs sm:max-w-md">
                  {editingFile.name}
                </span>
              </div>
              <div className="flex items-center gap-2 flex-shrink-0">
                <button
                  onClick={saveFile}
                  disabled={savingFile}
                  className="flex items-center gap-1.5 px-3 sm:px-4 py-1.5 rounded-xl bg-steam-blue hover:bg-steam-blueHover text-white text-xs font-semibold shadow-md transition-all cursor-pointer"
                >
                  <Save className="w-4 h-4" />
                  <span>{savingFile ? 'Сохранение...' : 'Сохранить'}</span>
                </button>
                <button
                  onClick={() => setEditingFile(null)}
                  className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 cursor-pointer"
                  title="Закрыть"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="flex-1 p-2 bg-[#090d13] overflow-hidden">
              <textarea
                value={editingFile.content}
                onChange={(e) => setEditingFile({ ...editingFile, content: e.target.value })}
                className="w-full h-full bg-transparent text-slate-200 font-mono text-xs sm:text-sm p-3 focus:outline-none resize-none selection:bg-steam-blue selection:text-white"
                spellCheck={false}
              />
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* New Folder Modal */}
      {showMkdir && typeof document !== 'undefined' && createPortal(
        <div
          onClick={() => setShowMkdir(false)}
          className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md my-auto bg-steam-nav border border-steam-border/90 rounded-2xl p-5 sm:p-6 shadow-2xl text-left"
          >
            <h3 className="text-base font-bold text-white mb-4 flex items-center gap-2">
              <FolderPlus className="w-5 h-5 text-steam-blue" />
              Создание новой папки
            </h3>
            <form onSubmit={handleMkdir} className="space-y-4">
              <input
                type="text"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="Имя папки"
                autoFocus
                required
                className="w-full bg-steam-card text-slate-100 text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue"
              />
              <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5 sm:gap-3">
                <button
                  type="button"
                  onClick={() => setShowMkdir(false)}
                  className="px-4 py-2.5 rounded-xl text-xs font-semibold text-slate-300 bg-steam-card hover:bg-steam-cardHover transition-colors cursor-pointer text-center"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  className="px-5 py-2.5 rounded-xl text-xs font-semibold text-white bg-steam-blue hover:bg-steam-blueHover shadow-md shadow-blue-500/20 transition-all cursor-pointer text-center"
                >
                  Создать
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* Rename Modal */}
      {renamingItem && typeof document !== 'undefined' && createPortal(
        <div
          onClick={() => setRenamingItem(null)}
          className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md my-auto bg-steam-nav border border-steam-border/90 rounded-2xl p-5 sm:p-6 shadow-2xl text-left"
          >
            <h3 className="text-base font-bold text-white mb-4 flex items-center gap-2">
              <Edit3 className="w-5 h-5 text-steam-cyan" />
              Переименование
            </h3>
            <form onSubmit={handleRename} className="space-y-4">
              <input
                type="text"
                value={newFileName}
                onChange={(e) => setNewFileName(e.target.value)}
                autoFocus
                required
                className="w-full bg-steam-card text-slate-100 text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue"
              />
              <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5 sm:gap-3">
                <button
                  type="button"
                  onClick={() => setRenamingItem(null)}
                  className="px-4 py-2.5 rounded-xl text-xs font-semibold text-slate-300 bg-steam-card hover:bg-steam-cardHover transition-colors cursor-pointer text-center"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  className="px-5 py-2.5 rounded-xl text-xs font-semibold text-white bg-steam-blue hover:bg-steam-blueHover shadow-md shadow-blue-500/20 transition-all cursor-pointer text-center"
                >
                  Сохранить
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && typeof document !== 'undefined' && createPortal(
        <div
          onClick={() => setDeleteTarget(null)}
          className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md my-auto bg-steam-nav border border-steam-border/90 rounded-2xl p-5 sm:p-6 shadow-2xl text-left"
          >
            <h3 className="text-base font-bold text-white mb-2 flex items-center gap-2">
              <AlertTriangle className="w-5 h-5 text-red-400" />
              Подтверждение удаления
            </h3>
            <p className="text-sm text-slate-300 mb-5 leading-relaxed">
              Вы действительно хотите безвозвратно удалить <strong className="text-white">{deleteTarget.name}</strong>?
            </p>
            <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5 sm:gap-3">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2.5 rounded-xl text-xs font-semibold text-slate-300 bg-steam-card hover:bg-steam-cardHover transition-colors cursor-pointer text-center"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={handleDelete}
                className="px-5 py-2.5 rounded-xl text-xs font-semibold text-white bg-red-600 hover:bg-red-700 shadow-md shadow-red-500/20 transition-all cursor-pointer text-center"
              >
                Удалить навсегда
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Bulk Delete Confirmation Modal */}
      {bulkDeleteTargets && bulkDeleteTargets.length > 0 && typeof document !== 'undefined' && createPortal(
        <div
          onClick={() => !bulkDeleting && setBulkDeleteTargets(null)}
          className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md my-auto bg-steam-nav border border-steam-border/90 rounded-2xl p-5 sm:p-6 shadow-2xl text-left"
          >
            <h3 className="text-base font-bold text-white mb-2 flex items-center gap-2">
              <AlertTriangle className="w-5 h-5 text-red-400 flex-shrink-0" />
              Массовое удаление ({bulkDeleteTargets.length})
            </h3>
            <p className="text-sm text-slate-300 mb-3 leading-relaxed">
              Вы действительно хотите безвозвратно удалить выбранные элементы ({bulkDeleteTargets.length} шт.)?
            </p>
            <ul className="mb-5 space-y-1.5 bg-steam-card/70 border border-steam-border/80 rounded-xl p-3 text-xs text-slate-200">
              {bulkDeleteTargets.slice(0, 5).map((item) => (
                <li key={item.path} className="flex items-center gap-2 min-w-0">
                  {item.isDirectory ? (
                    <Folder className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" />
                  ) : (
                    <File className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                  )}
                  <span className="truncate font-medium">{item.name}</span>
                </li>
              ))}
              {bulkDeleteTargets.length > 5 && (
                <li className="text-slate-400 pt-1 border-t border-steam-border/50">
                  и еще {bulkDeleteTargets.length - 5}...
                </li>
              )}
            </ul>
            <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5 sm:gap-3">
              <button
                type="button"
                onClick={() => setBulkDeleteTargets(null)}
                disabled={bulkDeleting}
                className="px-4 py-2.5 rounded-xl text-xs font-semibold text-slate-300 bg-steam-card hover:bg-steam-cardHover transition-colors cursor-pointer text-center disabled:opacity-50"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={handleBulkDelete}
                disabled={bulkDeleting}
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold text-white bg-red-600 hover:bg-red-700 shadow-md shadow-red-500/20 transition-all cursor-pointer text-center disabled:opacity-50"
              >
                {bulkDeleting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Удалить ({bulkDeleteTargets.length})</span>
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Paste Conflict Resolution Modal (409 Conflict) */}
      {pasteConflict && typeof document !== 'undefined' && createPortal(
        <div
          onClick={() => resolvePasteConflict('cancel')}
          className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md my-auto bg-steam-nav border border-amber-500/40 rounded-2xl p-5 sm:p-6 shadow-2xl text-left"
          >
            <h3 className="text-base font-bold text-white mb-2 flex items-center gap-2">
              <AlertTriangle className="w-5 h-5 text-amber-400 flex-shrink-0" />
              Конфликт при вставке
            </h3>
            <p className="text-sm text-slate-300 mb-2 leading-relaxed">
              Объект <strong className="text-white break-all">{pasteConflict.itemName}</strong> уже существует в целевой директории.
            </p>
            <p className="text-xs text-slate-400 mb-5 leading-relaxed">
              {pasteConflict.message}
            </p>
            <div className="flex flex-col gap-2">
              <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => resolvePasteConflict('cancel')}
                  className="px-4 py-2.5 rounded-xl text-xs font-semibold text-slate-300 bg-steam-card hover:bg-steam-cardHover border border-steam-border/80 transition-colors cursor-pointer text-center"
                >
                  Отмена
                </button>
                {pasteConflict.totalItems > 1 && (
                  <button
                    type="button"
                    onClick={() => resolvePasteConflict('skip')}
                    className="px-4 py-2.5 rounded-xl text-xs font-semibold text-slate-200 bg-steam-card hover:bg-steam-cardHover border border-steam-border transition-colors cursor-pointer text-center"
                  >
                    Пропустить
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => resolvePasteConflict('replace')}
                  className="px-4 py-2.5 rounded-xl text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 shadow-md shadow-amber-500/20 transition-all cursor-pointer text-center"
                >
                  Заменить
                </button>
                {pasteConflict.remainingCount > 1 && (
                  <button
                    type="button"
                    onClick={() => resolvePasteConflict('replace_all')}
                    className="px-4 py-2.5 rounded-xl text-xs font-semibold text-white bg-steam-blue hover:bg-steam-blueHover shadow-md shadow-blue-500/20 transition-all cursor-pointer text-center"
                  >
                    Заменить все
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
