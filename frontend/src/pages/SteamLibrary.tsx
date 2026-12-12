import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import {
  FolderSync,
  Plus,
  Search,
  Sparkles,
  Layers,
  Image as ImageIcon,
  CheckCircle2,
  HardDrive,
  Cpu,
  Loader2,
  ExternalLink,
  ChevronRight,
  Info,
  Gamepad2,
  FolderOpen,
  ArrowUpRight,
  RefreshCw,
  RotateCcw,
  Folder,
  Trash2,
  X,
  Check,
  FileCode,
  Settings2,
  Edit3,
  ChevronDown,
  ChevronUp,
  Terminal,
  Download,
  AlertTriangle,
  Package,
} from 'lucide-react';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { useConfirm } from '../context/ConfirmContext';
import { formatBytes } from '../components/MetricCharts';
import { SteamShortcut, SteamGridAsset } from '../types';

interface ProtonVersionInfo {
  id: string;
  name: string;
  source: 'custom' | 'official' | 'builtin';
  path?: string;
}

type ProtonSourceKey = 'ge' | 'cachyos';

interface ProtonReleaseItem {
  source: ProtonSourceKey;
  tag: string;
  name: string;
  prerelease: boolean;
  publishedAt: string;
  htmlUrl: string;
  assetName: string;
  assetBaseName: string;
  sizeBytes: number;
  sizeFormatted: string;
  downloadUrl: string;
  sha512Url?: string;
  installed: boolean;
  installedId?: string;
}

interface ProtonReleasesSummary {
  ge: { latestTag: string | null; installedCount: number; hasUpdate: boolean };
  cachyos: { latestTag: string | null; installedCount: number; hasUpdate: boolean };
}

interface ProtonInstallJob {
  jobId: string;
  tag: string;
  source: ProtonSourceKey;
  assetName: string;
  setAsDefault: boolean;
  status: 'downloading' | 'verifying' | 'extracting' | 'completed' | 'error';
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  statusText: string;
  installedId?: string;
  error?: string;
}

interface ArtworkCandidate {
  id: string;
  url: string;
  thumb: string;
  source: 'steam' | 'steamgriddb' | 'exe';
  author?: string;
  width?: number;
  height?: number;
}

type ModalArtworkCategory = 'poster' | 'banner' | 'hero' | 'logo' | 'icon';

const ICON_CHECKER_STYLE: React.CSSProperties = {
  backgroundImage:
    'linear-gradient(45deg, rgba(148,163,184,0.12) 25%, transparent 25%), ' +
    'linear-gradient(-45deg, rgba(148,163,184,0.12) 25%, transparent 25%), ' +
    'linear-gradient(45deg, transparent 75%, rgba(148,163,184,0.12) 75%), ' +
    'linear-gradient(-45deg, transparent 75%, rgba(148,163,184,0.12) 75%)',
  backgroundSize: '14px 14px',
  backgroundPosition: '0 0, 0 7px, 7px -7px, -7px 0px',
};

const LAUNCH_OPTION_PRESETS: Array<{ label: string; token: string; value: string; isEnv?: boolean }> = [
  { label: 'gamemoderun %command%', token: 'gamemoderun', value: 'gamemoderun %command%' },
  { label: 'MANGOHUD=1 %command%', token: 'MANGOHUD=1', value: 'MANGOHUD=1 %command%', isEnv: true },
  { label: 'PROTON_USE_WINED3D=1 %command%', token: 'PROTON_USE_WINED3D=1', value: 'PROTON_USE_WINED3D=1 %command%', isEnv: true },
  { label: 'PROTON_NO_ESYNC=1 %command%', token: 'PROTON_NO_ESYNC=1', value: 'PROTON_NO_ESYNC=1 %command%', isEnv: true },
];

function toggleLaunchOptionPreset(
  current: string,
  preset: { token: string; value: string; isEnv?: boolean }
): string {
  const tokens = current.trim() ? current.trim().split(/\s+/) : [];
  if (tokens.includes(preset.token)) {
    const remaining = tokens.filter((t) => t !== preset.token);
    if (remaining.length === 0 || (remaining.length === 1 && remaining[0] === '%command%')) {
      return '';
    }
    return remaining.join(' ');
  }

  if (tokens.length === 0) {
    return preset.value;
  }

  const cmdIdx = tokens.indexOf('%command%');
  if (cmdIdx !== -1) {
    const beforeCmd = tokens.slice(0, cmdIdx);
    const afterCmd = tokens.slice(cmdIdx + 1);
    const nextBefore = preset.isEnv
      ? [preset.token, ...beforeCmd]
      : [...beforeCmd, preset.token];
    return [...nextBefore, '%command%', ...afterCmd].join(' ');
  }

  return [preset.token, '%command%', ...tokens].join(' ');
}

export const SteamLibrary: React.FC = () => {
  const navigate = useNavigate();
  const { user, isAdmin } = useAuth();
  const { confirm, alert } = useConfirm();

  // Active view tab: installed games vs non-steam shortcuts
  const [activeTab, setActiveTab] = useState<'installed' | 'shortcuts'>('installed');

  // Installed Steam games state
  const [installedGames, setInstalledGames] = useState<any[]>([]);
  const [libraries, setLibraries] = useState<any[]>([]);
  const [loadingInstalled, setLoadingInstalled] = useState(true);
  const [installedSearch, setInstalledSearch] = useState('');
  const [selectedLibraryPath, setSelectedLibraryPath] = useState<string | null>(null);

  // Existing shortcuts
  const [shortcuts, setShortcuts] = useState<SteamShortcut[]>([]);
  const [loadingShortcuts, setLoadingShortcuts] = useState(true);

  // Proton versions & default Proton
  const [protonVersions, setProtonVersions] = useState<ProtonVersionInfo[]>([]);
  const [defaultProton, setDefaultProton] = useState('proton_experimental');
  const [loadingProtons, setLoadingProtons] = useState(false);
  const [savingDefaultProton, setSavingDefaultProton] = useState(false);

  // Edit Shortcut Modal state
  const [editTarget, setEditTarget] = useState<SteamShortcut | null>(null);
  const [editAppName, setEditAppName] = useState('');
  const [editExe, setEditExe] = useState('');
  const [editStartDir, setEditStartDir] = useState('');
  const [editLaunchOptions, setEditLaunchOptions] = useState('');
  const [editCompatTool, setEditCompatTool] = useState('proton_experimental');
  const [editIconMode, setEditIconMode] = useState<'keep' | 'set' | 'clear'>('keep');
  const [editIconValue, setEditIconValue] = useState('');
  const [editSavedIconFailed, setEditSavedIconFailed] = useState(false);
  const [editPreviewIconFailed, setEditPreviewIconFailed] = useState(false);
  const [editGridPickerOpen, setEditGridPickerOpen] = useState(false);
  const [editGridGames, setEditGridGames] = useState<Array<{ id: number; name: string }>>([]);
  const [editGridSelectedGameId, setEditGridSelectedGameId] = useState<number | null>(null);
  const [editGridIcons, setEditGridIcons] = useState<SteamGridAsset[]>([]);
  const [loadingEditGridIcons, setLoadingEditGridIcons] = useState(false);
  const [iconCacheBust, setIconCacheBust] = useState(() => Date.now());
  const [savingEdit, setSavingEdit] = useState(false);

  // Tab 2 manual add collapsible accordion
  const [manualFormOpen, setManualFormOpen] = useState(false);

  // Smart Add to Steam Modal state
  const [smartModalOpen, setSmartModalOpen] = useState(false);
  const [modalGame, setModalGame] = useState<any | null>(null);
  const [modalAppName, setModalAppName] = useState('');
  const [modalGamePath, setModalGamePath] = useState('');
  const [modalSelectedExe, setModalSelectedExe] = useState('');
  const [modalStartDir, setModalStartDir] = useState('');
  const [modalCompatTool, setModalCompatTool] = useState('proton_experimental');
  const [modalLaunchOptions, setModalLaunchOptions] = useState('');
  const [modalInstallArtwork, setModalInstallArtwork] = useState(true);
  const [scanningExes, setScanningExes] = useState(false);
  const [detectedExes, setDetectedExes] = useState<
    Array<{ path: string; displayPath: string; name: string; sizeFormatted: string; isRecommended: boolean }>
  >([]);
  const [submittingSmartAdd, setSubmittingSmartAdd] = useState(false);
  const [showManualExeInput, setShowManualExeInput] = useState(false);

  // Smart Add Modal: Artwork candidates state
  const [modalArtworks, setModalArtworks] = useState<{
    resolvedSteamAppId: number | null;
    posters: ArtworkCandidate[];
    banners: ArtworkCandidate[];
    heroes: ArtworkCandidate[];
    logos: ArtworkCandidate[];
    icons: ArtworkCandidate[];
  }>({
    resolvedSteamAppId: null,
    posters: [],
    banners: [],
    heroes: [],
    logos: [],
    icons: [],
  });
  const [loadingModalArtworks, setLoadingModalArtworks] = useState(false);
  const [artworkSearchQuery, setArtworkSearchQuery] = useState('');
  const [modalArtworkTab, setModalArtworkTab] = useState<ModalArtworkCategory>('poster');
  const [selectedModalPoster, setSelectedModalPoster] = useState<string | null>(null);
  const [selectedModalBanner, setSelectedModalBanner] = useState<string | null>(null);
  const [selectedModalHero, setSelectedModalHero] = useState<string | null>(null);
  const [selectedModalLogo, setSelectedModalLogo] = useState<string | null>(null);
  const [selectedModalIcon, setSelectedModalIcon] = useState<string | null>(null);
  const [failedArtUrls, setFailedArtUrls] = useState<Set<string>>(new Set());
  const lastSyncedExeRef = useRef<string>('');

  // New shortcut wizard form
  const [appName, setAppName] = useState('');
  const [exePath, setExePath] = useState('');
  const [startDir, setStartDir] = useState('');
  const [launchOptions, setLaunchOptions] = useState('');
  const [compatTool, setCompatTool] = useState('proton_experimental');

  // SteamGridDB search & assets
  const [gridSearchTerm, setGridSearchTerm] = useState('');
  const [gridSearchResults, setGridSearchResults] = useState<any[]>([]);
  const [searchingGrid, setSearchingGrid] = useState(false);
  const [selectedGameId, setSelectedGameId] = useState<number | null>(null);

  const [availablePosters, setAvailablePosters] = useState<SteamGridAsset[]>([]);
  const [availableHeroes, setAvailableHeroes] = useState<SteamGridAsset[]>([]);
  const [availableLogos, setAvailableLogos] = useState<SteamGridAsset[]>([]);
  const [availableIcons, setAvailableIcons] = useState<SteamGridAsset[]>([]);
  const [loadingAssets, setLoadingAssets] = useState(false);

  const [selectedPoster, setSelectedPoster] = useState<string | null>(null);
  const [selectedHero, setSelectedHero] = useState<string | null>(null);
  const [selectedLogo, setSelectedLogo] = useState<string | null>(null);
  const [selectedIcon, setSelectedIcon] = useState<string | null>(null);

  // Proton recommendation
  const [protonRecommendation, setProtonRecommendation] = useState<any | null>(null);
  const [loadingProton, setLoadingProton] = useState(false);

  const [saving, setSaving] = useState(false);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Proton Manager Modal & Releases state
  const [protonManagerOpen, setProtonManagerOpen] = useState(false);
  const [protonManagerTab, setProtonManagerTab] = useState<'ge' | 'cachyos' | 'installed'>('ge');
  const [protonReleases, setProtonReleases] = useState<ProtonReleaseItem[]>([]);
  const [protonSummary, setProtonSummary] = useState<ProtonReleasesSummary | null>(null);
  const [protonReleasesWarning, setProtonReleasesWarning] = useState<string | null>(null);
  const [loadingProtonReleases, setLoadingProtonReleases] = useState(false);
  const [setInstalledAsDefault, setSetInstalledAsDefault] = useState(true);
  const [protonJob, setProtonJob] = useState<ProtonInstallJob | null>(null);
  const [startingProtonInstall, setStartingProtonInstall] = useState(false);
  const [deletingProtonId, setDeletingProtonId] = useState<string | null>(null);
  const handledCompletedJobIdsRef = useRef<Set<string>>(new Set());

  const loadProtonVersions = useCallback(async (notify = false) => {
    try {
      setLoadingProtons(true);
      const res = await api.get('/steam/proton-versions');
      const versions: ProtonVersionInfo[] = res.data.versions || [];
      const defVer: string = res.data.defaultVersion || 'proton_experimental';
      setProtonVersions(versions);
      setDefaultProton(defVer);
      setCompatTool((prev) => (prev === 'proton_experimental' ? defVer : prev));
      if (notify) {
        setSuccessMsg(`Найдено версий Proton: ${versions.length}. По умолчанию: ${versions.find((v) => v.id === defVer)?.name || defVer}`);
        setTimeout(() => setSuccessMsg(null), 4000);
      }
    } catch (err) {
      console.error('Failed to load Proton versions', err);
    } finally {
      setLoadingProtons(false);
    }
  }, []);

  const fetchProtonReleases = useCallback(async (refresh = false, silent = true) => {
    try {
      setLoadingProtonReleases(true);
      const res = await api.get('/steam/proton-releases', {
        params: { source: 'all', refresh: refresh ? 'true' : 'false' },
      });
      setProtonReleases(res.data.releases || []);
      setProtonSummary(res.data.summary || null);
      setProtonReleasesWarning(res.data.warning || null);
    } catch (err: any) {
      console.error('Failed to fetch Proton releases', err);
      if (!silent) {
        setProtonReleasesWarning(
          err.response?.data?.error || err.message || 'Не удалось получить список релизов Proton'
        );
      }
    } finally {
      setLoadingProtonReleases(false);
    }
  }, []);

  const handleProtonJobFinished = useCallback(
    async (job: ProtonInstallJob) => {
      if (job.status !== 'completed') return;
      if (handledCompletedJobIdsRef.current.has(job.jobId)) return;
      handledCompletedJobIdsRef.current.add(job.jobId);

      await Promise.all([loadProtonVersions(false), fetchProtonReleases(false, true)]);
      const versionLabel = job.installedId || job.tag;
      setSuccessMsg(
        `Установлена версия ${versionLabel}${job.setAsDefault ? ' (выбрана по умолчанию)' : ''}. Перезапустите Steam, чтобы она применилась!`
      );
      setTimeout(() => setSuccessMsg(null), 6000);
    },
    [loadProtonVersions, fetchProtonReleases]
  );

  const fetchProtonInstallStatus = useCallback(
    async (trackedJobId?: string) => {
      try {
        const res = await api.get('/steam/proton-install/status');
        const activeJob: ProtonInstallJob | null = res.data.activeJob || null;
        const recentJobs: ProtonInstallJob[] = res.data.recentJobs || [];

        if (activeJob) {
          setProtonJob(activeJob);
          return activeJob;
        }

        if (trackedJobId) {
          const finished = recentJobs.find((j) => j.jobId === trackedJobId);
          if (finished) {
            setProtonJob(finished);
            if (finished.status === 'completed') {
              void handleProtonJobFinished(finished);
            }
            return finished;
          }
        }
        return null;
      } catch (err) {
        console.error('Failed to fetch Proton install status', err);
        return null;
      }
    },
    [handleProtonJobFinished]
  );

  const isProtonJobActive = Boolean(
    protonJob &&
      (protonJob.status === 'downloading' ||
        protonJob.status === 'verifying' ||
        protonJob.status === 'extracting')
  );

  useEffect(() => {
    loadInstalledGames();
    loadShortcuts();
    void loadProtonVersions(false);
    void fetchProtonReleases(false, true);
    void fetchProtonInstallStatus();
  }, [loadProtonVersions, fetchProtonReleases, fetchProtonInstallStatus]);

  useEffect(() => {
    if (!isProtonJobActive || !protonJob?.jobId) return;
    const jobId = protonJob.jobId;
    const timer = window.setInterval(() => {
      void fetchProtonInstallStatus(jobId);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isProtonJobActive, protonJob?.jobId, fetchProtonInstallStatus]);

  const openProtonManager = () => {
    if (!protonSummary?.ge.hasUpdate && protonSummary?.cachyos.hasUpdate) {
      setProtonManagerTab('cachyos');
    }
    setProtonManagerOpen(true);
    if (protonReleases.length === 0 && !loadingProtonReleases) {
      void fetchProtonReleases(false, false);
    }
    void fetchProtonInstallStatus(protonJob?.jobId);
  };

  const startProtonInstall = async (release: ProtonReleaseItem, setAsDefaultOverride?: boolean) => {
    if (isProtonJobActive || startingProtonInstall) return;
    const useAsDefault = setAsDefaultOverride !== undefined ? setAsDefaultOverride : setInstalledAsDefault;
    try {
      setStartingProtonInstall(true);
      const res = await api.post('/steam/proton-install', {
        tag: release.tag,
        source: release.source,
        downloadUrl: release.downloadUrl,
        assetName: release.assetName,
        sha512Url: release.sha512Url,
        setAsDefault: useAsDefault,
      });
      if (res.data?.job) {
        setProtonJob(res.data.job);
      }
    } catch (err: any) {
      if (err.response?.status === 409 && err.response?.data?.activeJob) {
        setProtonJob(err.response.data.activeJob);
      }
      await alert({
        title: 'Ошибка запуска установки Proton',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    } finally {
      setStartingProtonInstall(false);
    }
  };

  const handleDeleteCustomProton = async (toolId: string, displayName?: string) => {
    const label = displayName || toolId;
    const res = await confirm({
      title: 'Удаление версии Proton',
      message: `Удалить стороннюю сборку «${label}» из compatibilitytools.d?`,
      description:
        toolId === defaultProton
          ? 'Эта версия сейчас выбрана по умолчанию. После удаления значение по умолчанию будет сброшено на Proton Experimental.'
          : 'Файлы сборки будут удалены с диска. При необходимости ярлыки можно переключить на другую версию Proton.',
      confirmText: 'Удалить',
      cancelText: 'Отмена',
      variant: 'danger',
    });
    if (!res.confirmed) return;

    try {
      setDeletingProtonId(toolId);
      const resp = await api.delete(`/steam/proton-custom/${encodeURIComponent(toolId)}`);
      await Promise.all([loadProtonVersions(false), fetchProtonReleases(false, true)]);
      const msg = resp.data?.resetDefault
        ? `${resp.data?.message || `Версия ${label} удалена`}. Proton по умолчанию сброшен на Proton Experimental.`
        : resp.data?.message || `Версия ${label} удалена`;
      setSuccessMsg(msg);
      setTimeout(() => setSuccessMsg(null), 5000);
    } catch (err: any) {
      await alert({
        title: 'Ошибка удаления Proton',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    } finally {
      setDeletingProtonId(null);
    }
  };

  const handleDefaultProtonChange = async (version: string) => {
    const previous = defaultProton;
    setDefaultProton(version);
    setCompatTool(version);
    try {
      setSavingDefaultProton(true);
      const res = await api.post('/steam/default-proton', { version });
      const saved = res.data.defaultVersion || version;
      setDefaultProton(saved);
      setCompatTool(saved);
      const label = protonVersions.find((v) => v.id === saved)?.name || saved;
      setSuccessMsg(res.data.message || `Версия Proton по умолчанию установлена: ${label}`);
      setTimeout(() => setSuccessMsg(null), 5000);
    } catch (err: any) {
      setDefaultProton(previous);
      await alert({
        title: 'Ошибка сохранения Proton',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    } finally {
      setSavingDefaultProton(false);
    }
  };

  const openEditShortcutModal = (shortcut: SteamShortcut) => {
    const stripQuotes = (val?: string) => (val || '').replace(/^["']+|["']+$/g, '').trim();
    setEditTarget(shortcut);
    setEditAppName(shortcut.AppName || '');
    setEditExe(stripQuotes(shortcut.Exe));
    setEditStartDir(stripQuotes(shortcut.StartDir));
    setEditLaunchOptions(shortcut.LaunchOptions || '');
    setEditCompatTool(shortcut.compat_tool || defaultProton);
    setEditIconMode('keep');
    setEditIconValue('');
    setEditSavedIconFailed(false);
    setEditPreviewIconFailed(false);
    setEditGridPickerOpen(false);
    setEditGridGames([]);
    setEditGridSelectedGameId(null);
    setEditGridIcons([]);
  };

  const loadEditGridIconsForGame = async (gameId: number) => {
    setEditGridSelectedGameId(gameId);
    setLoadingEditGridIcons(true);
    try {
      const res = await api.get(`/steam/grid/assets/${gameId}`);
      setEditGridIcons(res.data.icons || []);
    } catch (err: any) {
      console.warn('Failed to load SteamGridDB icons for edit modal', err);
      setEditGridIcons([]);
    } finally {
      setLoadingEditGridIcons(false);
    }
  };

  const searchEditGridIcons = async () => {
    const term = editAppName.trim();
    if (!term) return;
    setEditGridPickerOpen(true);
    setLoadingEditGridIcons(true);
    try {
      const res = await api.get('/steam/grid/search', { params: { q: term } });
      const games: Array<{ id: number; name: string }> = res.data.games || [];
      setEditGridGames(games);
      if (games.length > 0) {
        await loadEditGridIconsForGame(games[0].id);
      } else {
        setEditGridSelectedGameId(null);
        setEditGridIcons([]);
        setLoadingEditGridIcons(false);
      }
    } catch (err: any) {
      await alert({
        title: 'Ошибка поиска SteamGridDB',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
      setLoadingEditGridIcons(false);
    }
  };

  const handleSaveShortcutEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget?.appid) return;
    if (!editAppName.trim() || !editExe.trim()) {
      await alert({
        title: 'Внимание',
        message: 'Укажите название игры и путь к исполняемому файлу',
        variant: 'warning',
      });
      return;
    }

    try {
      setSavingEdit(true);
      const payload: Record<string, any> = {
        appName: editAppName.trim(),
        exe: editExe.trim(),
        startDir: editStartDir.trim(),
        launchOptions: editLaunchOptions.trim(),
        compatTool: editCompatTool,
      };
      if (editIconMode === 'clear') {
        payload.icon = '';
      } else if (editIconMode === 'set' && editIconValue.trim()) {
        payload.icon = editIconValue.trim();
      }
      await api.put(`/steam/shortcuts/${editTarget.appid}`, payload);
      const updatedName = editAppName.trim();
      setEditTarget(null);
      setIconCacheBust(Date.now());
      await Promise.all([loadShortcuts(), loadInstalledGames()]);
      setSuccessMsg(
        `Настройки ярлыка «${updatedName}» обновлены! Нажмите «Применить в SteamOS» или перезапустите Steam для применения изменений.`
      );
      setTimeout(() => setSuccessMsg(null), 6000);
    } catch (err: any) {
      await alert({
        title: 'Ошибка обновления ярлыка',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    } finally {
      setSavingEdit(false);
    }
  };

  const renderProtonSelectOptions = (currentValue?: string) => {
    const customVersions = protonVersions.filter((v) => v.source === 'custom');
    const steamVersions = protonVersions.filter((v) => v.source !== 'custom');
    const hasCurrent = !currentValue || protonVersions.some((v) => v.id === currentValue);

    return (
      <>
        {!hasCurrent && currentValue && (
          <option value={currentValue}>{currentValue} (текущая)</option>
        )}
        {protonVersions.length === 0 ? (
          <option value="proton_experimental">Proton Experimental (По умолчанию)</option>
        ) : (
          <>
            {customVersions.length > 0 && (
              <optgroup label="Сторонние (compatibilitytools.d)">
                {customVersions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}{v.id === defaultProton ? ' (По умолчанию)' : ''}
                  </option>
                ))}
              </optgroup>
            )}
            {steamVersions.length > 0 && (
              <optgroup label="Официальные / Встроенные Steam">
                {steamVersions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}{v.id === defaultProton ? ' (По умолчанию)' : ''}
                  </option>
                ))}
              </optgroup>
            )}
          </>
        )}
      </>
    );
  };

  const getProtonDisplayName = (id?: string) => {
    const target = id || defaultProton;
    return protonVersions.find((v) => v.id === target)?.name || target;
  };

  const isCustomProton = (id?: string) => {
    const target = id || defaultProton;
    const found = protonVersions.find((v) => v.id === target);
    if (found) return found.source === 'custom';
    return /ge-|wine-ge|cachy|tkg|custom/i.test(target);
  };

  const renderLaunchPresetsBar = (value: string, onChange: (next: string) => void) => {
    const activeTokens = value.trim() ? value.trim().split(/\s+/) : [];
    return (
      <div className="flex flex-wrap items-center gap-1.5 mt-2">
        {LAUNCH_OPTION_PRESETS.map((preset) => {
          const isActive = activeTokens.includes(preset.token);
          return (
            <button
              key={preset.token}
              type="button"
              onClick={() => onChange(toggleLaunchOptionPreset(value, preset))}
              className={`px-2 py-0.5 rounded-md text-[11px] font-mono border transition-colors cursor-pointer ${
                isActive
                  ? 'bg-steam-blue/25 border-steam-blue text-steam-cyan font-semibold'
                  : 'bg-slate-900/70 border-steam-border text-slate-400 hover:text-slate-200 hover:border-slate-500'
              }`}
              title={`Добавить или убрать: ${preset.value}`}
            >
              {isActive ? '✓ ' : '+ '}
              {preset.label}
            </button>
          );
        })}
        {value.trim().length > 0 && (
          <button
            type="button"
            onClick={() => onChange('')}
            className="px-2 py-0.5 rounded-md text-[11px] border border-rose-500/30 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 transition-colors cursor-pointer"
          >
            Очистить
          </button>
        )}
      </div>
    );
  };

  const loadInstalledGames = async () => {
    try {
      setLoadingInstalled(true);
      const res = await api.get('/steam/installed-games');
      setInstalledGames(res.data.games || []);
      setLibraries(res.data.libraries || []);
    } catch (err) {
      console.error('Failed to load installed games', err);
    } finally {
      setLoadingInstalled(false);
    }
  };

  const loadShortcuts = async () => {
    try {
      setLoadingShortcuts(true);
      const res = await api.get('/steam/shortcuts');
      setShortcuts(res.data.shortcuts || []);
    } catch (err) {
      console.error('Failed to load shortcuts', err);
    } finally {
      setLoadingShortcuts(false);
    }
  };

  const [restartingSteam, setRestartingSteam] = useState(false);
  const handleRestartSteam = async () => {
    try {
      setRestartingSteam(true);
      const res = await api.post('/steam/restart-steam');
      setSuccessMsg(res.data.message || 'Команда отправлена. Steam перезапускается...');
      setTimeout(() => setSuccessMsg(null), 6000);
    } catch (err: any) {
      await alert({
        title: 'Ошибка перезапуска',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    } finally {
      setRestartingSteam(false);
    }
  };

  const handleExeChange = (path: string) => {
    setExePath(path);
    if (!startDir && path) {
      // Suggest startDir as folder containing exe
      const lastSlash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
      if (lastSlash > 0) {
        setStartDir(path.substring(0, lastSlash));
      }
    }
  };

  const searchSteamGrid = async () => {
    const term = gridSearchTerm.trim() || appName.trim();
    if (!term) return;

    try {
      setSearchingGrid(true);
      const res = await api.get('/steam/grid/search', { params: { q: term } });
      setGridSearchResults(res.data.games || []);
    } catch (err: any) {
      await alert({
        title: 'Ошибка поиска SteamGridDB',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    } finally {
      setSearchingGrid(false);
    }
  };

  const selectGridGame = async (gameId: number) => {
    setSelectedGameId(gameId);
    setLoadingAssets(true);
    try {
      const res = await api.get(`/steam/grid/assets/${gameId}`);
      const grids: SteamGridAsset[] = res.data.grids || [];
      const heroes: SteamGridAsset[] = res.data.heroes || [];
      const logos: SteamGridAsset[] = res.data.logos || [];
      const icons: SteamGridAsset[] = res.data.icons || [];

      setAvailablePosters(grids);
      setAvailableHeroes(heroes);
      setAvailableLogos(logos);
      setAvailableIcons(icons);

      setSelectedPoster(grids[0]?.url || null);
      setSelectedHero(heroes[0]?.url || null);
      setSelectedLogo(logos[0]?.url || null);
      setSelectedIcon(icons[0]?.url || null);
    } catch (err) {
      console.error('Failed to load game assets', err);
    } finally {
      setLoadingAssets(false);
    }
  };

  const fetchProtonRecommendations = async (appId: string) => {
    try {
      setLoadingProton(true);
      const res = await api.get(`/steam/proton-recommendations/${appId}`);
      setProtonRecommendation(res.data);
      if (res.data.recommendedVersion) {
        setCompatTool(res.data.recommendedVersion);
      }
      if (res.data.launchOptions) {
        setLaunchOptions(res.data.launchOptions);
      }
    } catch (err) {
      console.error('Failed to get Proton recommendations', err);
    } finally {
      setLoadingProton(false);
    }
  };

  const handleSaveToSteam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appName.trim() || !exePath.trim()) {
      await alert({
        title: 'Внимание',
        message: 'Пожалуйста, укажите название игры и путь к исполняемому файлу',
        variant: 'warning',
      });
      return;
    }

    setSaving(true);
    setSuccessMsg(null);

    try {
      // 1. Add shortcut to shortcuts.vdf
      const res = await api.post('/steam/shortcuts', {
        appName: appName.trim(),
        exe: exePath.trim(),
        startDir: startDir.trim() || undefined,
        launchOptions: launchOptions.trim() || undefined,
        compatTool,
      });

      const newAppId = res.data.appId;

      // 2. Download artworks if selected
      const downloads = [];
      if (selectedPoster) {
        downloads.push(
          api.post('/steam/grid/download', {
            appId: newAppId,
            assetType: 'poster',
            imageUrl: selectedPoster,
          })
        );
      }
      if (selectedHero) {
        downloads.push(
          api.post('/steam/grid/download', {
            appId: newAppId,
            assetType: 'hero',
            imageUrl: selectedHero,
          })
        );
      }
      if (selectedLogo) {
        downloads.push(
          api.post('/steam/grid/download', {
            appId: newAppId,
            assetType: 'logo',
            imageUrl: selectedLogo,
          })
        );
      }
      if (selectedIcon) {
        downloads.push(
          api.post('/steam/grid/download', {
            appId: newAppId,
            assetType: 'icon',
            imageUrl: selectedIcon,
          })
        );
      }

      await Promise.allSettled(downloads);
      setIconCacheBust(Date.now());

      setSuccessMsg(
        `Игра «${appName}» успешно добавлена в библиотеку Steam! (AppID: ${newAppId}). Для отображения перезапустите клиент Steam или Steam Deck UI.`
      );

      // Reset form
      setAppName('');
      setExePath('');
      setStartDir('');
      setLaunchOptions('');
      setCompatTool(defaultProton);
      setSelectedPoster(null);
      setSelectedHero(null);
      setSelectedLogo(null);
      setSelectedIcon(null);
      setAvailablePosters([]);
      setAvailableHeroes([]);
      setAvailableLogos([]);
      setAvailableIcons([]);
      setSelectedGameId(null);

      loadShortcuts();
      loadInstalledGames();
    } catch (err: any) {
      await alert({
        title: 'Ошибка добавления в Steam',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    } finally {
      setSaving(false);
    }
  };

  const isGameInSteam = (game: any): boolean => {
    if (game.isAddedToSteam) return true;
    const gDisplay = (game.displayPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const gName = (game.name || '').toLowerCase().trim();

    return shortcuts.some((s) => {
      const sName = (s.AppName || '').toLowerCase().trim();
      const sExe = (s.Exe || '').replace(/^["']+|["']+$/g, '').replace(/^\/host_root/, '').replace(/\\/g, '/').toLowerCase();
      const sStart = (s.StartDir || '').replace(/^["']+|["']+$/g, '').replace(/^\/host_root/, '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (gDisplay && (sExe.startsWith(gDisplay + '/') || sExe === gDisplay || sStart === gDisplay || sStart.startsWith(gDisplay + '/'))) {
        return true;
      }
      return sName !== '' && sName === gName;
    });
  };

  const markArtUrlFailed = (
    thumbUrl: string,
    kind: ModalArtworkCategory,
    fullUrl: string
  ) => {
    setFailedArtUrls((prev) => {
      if (prev.has(thumbUrl)) return prev;
      const next = new Set(prev);
      next.add(thumbUrl);
      return next;
    });
    if (kind === 'poster' && selectedModalPoster === fullUrl) setSelectedModalPoster(null);
    if (kind === 'banner' && selectedModalBanner === fullUrl) setSelectedModalBanner(null);
    if (kind === 'hero' && selectedModalHero === fullUrl) setSelectedModalHero(null);
    if (kind === 'logo' && selectedModalLogo === fullUrl) setSelectedModalLogo(null);
    if (kind === 'icon' && selectedModalIcon === fullUrl) setSelectedModalIcon(null);
  };

  const loadArtworkCandidates = async (query: string, appId?: number | null, exeOverride?: string) => {
    const cleanExe = (exeOverride !== undefined ? exeOverride : modalSelectedExe)
      .replace(/^["']+|["']+$/g, '')
      .trim();
    if (!query.trim() && !appId && !cleanExe) return;
    try {
      setLoadingModalArtworks(true);
      setFailedArtUrls(new Set());
      lastSyncedExeRef.current = cleanExe;
      const res = await api.get('/steam/artwork-candidates', {
        params: {
          name: query.trim() || undefined,
          appId: appId || undefined,
          exe: cleanExe || undefined,
        },
      });
      const data = res.data;
      const nextIcons: ArtworkCandidate[] = data.icons || [];
      setModalArtworks({
        resolvedSteamAppId: data.resolvedSteamAppId || null,
        posters: data.posters || [],
        banners: data.banners || [],
        heroes: data.heroes || [],
        logos: data.logos || [],
        icons: nextIcons,
      });

      // Auto-select first option if none is currently selected
      if (data.posters?.length > 0) {
        setSelectedModalPoster((prev) => prev || data.posters[0].url);
      }
      if (data.banners?.length > 0) {
        setSelectedModalBanner((prev) => prev || data.banners[0].url);
      }
      if (data.heroes?.length > 0) {
        setSelectedModalHero((prev) => prev || data.heroes[0].url);
      }
      if (data.logos?.length > 0) {
        setSelectedModalLogo((prev) => prev || data.logos[0].url);
      }
      if (nextIcons.length > 0) {
        setSelectedModalIcon((prev) => (!prev || prev.startsWith('exe:') ? nextIcons[0].url : prev));
      } else {
        setSelectedModalIcon((prev) => (prev && prev.startsWith('exe:') ? null : prev));
      }
    } catch (err: any) {
      console.warn('Failed to load artwork candidates', err);
    } finally {
      setLoadingModalArtworks(false);
    }
  };

  useEffect(() => {
    if (!smartModalOpen || !modalInstallArtwork) return;
    const cleanExe = modalSelectedExe.replace(/^["']+|["']+$/g, '').trim();
    if (cleanExe === lastSyncedExeRef.current) return;

    const timer = setTimeout(async () => {
      lastSyncedExeRef.current = cleanExe;
      if (!cleanExe || !/\.exe$/i.test(cleanExe)) {
        setModalArtworks((prev) => ({
          ...prev,
          icons: prev.icons.filter((ic) => ic.source !== 'exe'),
        }));
        setSelectedModalIcon((prev) => (prev && prev.startsWith('exe:') ? null : prev));
        return;
      }

      const thumbUrl = `/api/steam/exe-icon?path=${encodeURIComponent(cleanExe)}`;
      try {
        await api.get('/steam/exe-icon', {
          params: { path: cleanExe },
          responseType: 'blob',
        });
        const exeCandidate: ArtworkCandidate = {
          id: 'exe_icon',
          url: `exe:${cleanExe}`,
          thumb: thumbUrl,
          source: 'exe',
        };
        setFailedArtUrls((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const u of next) {
            if (u.startsWith('/api/steam/exe-icon')) {
              next.delete(u);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        setModalArtworks((prev) => ({
          ...prev,
          icons: [exeCandidate, ...prev.icons.filter((ic) => ic.source !== 'exe')],
        }));
        setSelectedModalIcon((prev) => (!prev || prev.startsWith('exe:') ? exeCandidate.url : prev));
      } catch {
        setModalArtworks((prev) => ({
          ...prev,
          icons: prev.icons.filter((ic) => ic.source !== 'exe'),
        }));
        setSelectedModalIcon((prev) => (prev && prev.startsWith('exe:') ? null : prev));
      }
    }, 350);

    return () => clearTimeout(timer);
  }, [smartModalOpen, modalInstallArtwork, modalSelectedExe]);

  const openSmartModal = async (game?: any) => {
    setModalGame(game || null);
    setShowManualExeInput(false);
    const initialName = game ? game.name : '';
    const initialPath = game ? game.fullPath || game.displayPath : '/mnt/game_data/Games';
    setModalAppName(initialName);
    setArtworkSearchQuery(initialName);
    setModalGamePath(initialPath);
    setModalCompatTool(game?.shortcutCompatTool || defaultProton || 'proton_experimental');
    setModalLaunchOptions(game?.shortcutLaunchOptions || '');
    setModalInstallArtwork(true);
    setModalArtworkTab('poster');
    setSelectedModalPoster(null);
    setSelectedModalBanner(null);
    setSelectedModalHero(null);
    setSelectedModalLogo(null);
    setSelectedModalIcon(null);
    setFailedArtUrls(new Set());
    lastSyncedExeRef.current = '';
    setModalArtworks({
      resolvedSteamAppId: null,
      posters: [],
      banners: [],
      heroes: [],
      logos: [],
      icons: [],
    });
    setSmartModalOpen(true);

    let resolvedExe = '';
    if (game) {
      resolvedExe = await scanExecutablesForPath(initialPath, game.shortcutExe, game.shortcutStartDir);
    } else {
      setDetectedExes([]);
      setModalSelectedExe('');
      setModalStartDir('');
    }

    if (initialName || game?.appId || resolvedExe) {
      loadArtworkCandidates(initialName, game?.appId, resolvedExe);
    }
  };

  const scanExecutablesForPath = async (
    dirPath: string,
    preferredExe?: string,
    preferredStartDir?: string
  ): Promise<string> => {
    if (!dirPath || dirPath.trim().length === 0) return '';
    let resolvedExe = '';
    try {
      setScanningExes(true);
      const res = await api.get('/steam/scan-executables', { params: { path: dirPath.trim() } });
      const exes = res.data.executables || [];
      setDetectedExes(exes);
      if (preferredExe) {
        resolvedExe = preferredExe;
      } else if (res.data.recommendedDisplayExe) {
        resolvedExe = res.data.recommendedDisplayExe;
      } else if (exes.length > 0) {
        resolvedExe = exes[0].displayPath;
      } else {
        setShowManualExeInput(true);
      }
      setModalSelectedExe(resolvedExe);
      setModalStartDir(preferredStartDir || res.data.startDir || dirPath);
    } catch (err: any) {
      console.warn('Scan executables error', err);
      if (preferredExe) {
        resolvedExe = preferredExe;
        setModalSelectedExe(preferredExe);
        setModalStartDir(preferredStartDir || dirPath);
      }
      setShowManualExeInput(true);
    } finally {
      setScanningExes(false);
    }
    return resolvedExe;
  };

  const handleSmartAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modalAppName.trim() || !modalSelectedExe.trim()) {
      await alert({
        title: 'Внимание',
        message: 'Укажите название игры и исполняемый файл',
        variant: 'warning',
      });
      return;
    }

    try {
      setSubmittingSmartAdd(true);
      await api.post('/steam/shortcuts/auto-create', {
        appName: modalAppName.trim(),
        gamePath: modalGamePath.trim(),
        exe: modalSelectedExe.trim(),
        startDir: modalStartDir.trim() || undefined,
        compatTool: modalCompatTool,
        launchOptions: modalLaunchOptions,
        installArtwork: modalInstallArtwork,
        resolvedSteamAppId: modalArtworks.resolvedSteamAppId || undefined,
        customArtwork: modalInstallArtwork
          ? {
              poster: selectedModalPoster || undefined,
              banner: selectedModalBanner || undefined,
              hero: selectedModalHero || undefined,
              logo: selectedModalLogo || undefined,
              icon: selectedModalIcon || undefined,
            }
          : undefined,
      });

      setIconCacheBust(Date.now());

      // Automatically restart Steam so SteamOS reloads on the fly
      try {
        await api.post('/steam/restart-steam');
      } catch (restartErr) {
        console.warn('Auto restart steam error:', restartErr);
      }

      setSuccessMsg(`Ярлык «${modalAppName}» и обложки успешно добавлены! Steam перезапускается для обновления библиотеки.`);
      setSmartModalOpen(false);
      loadShortcuts();
      loadInstalledGames();
      setTimeout(() => setSuccessMsg(null), 6000);
    } catch (err: any) {
      await alert({
        title: 'Ошибка добавления в Steam',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    } finally {
      setSubmittingSmartAdd(false);
    }
  };

  const handleDeleteShortcut = async (s: SteamShortcut) => {
    if (!s.appid) return;
    const cleanPath = (s.StartDir || s.Exe || '').replace(/^["]+|["]+$/g, '');
    const cleanLower = cleanPath.toLowerCase();
    const isProtected = cleanLower.includes('steamlibrary') || cleanLower.includes('steamapps') || cleanLower.includes('.local/share/steam');

    const res = await confirm({
      title: 'Удаление ярлыка Steam',
      message: `Удалить ярлык «${s.AppName || s.appid}» из библиотеки Steam?`,
      confirmText: 'Удалить ярлык',
      cancelText: 'Отмена',
      variant: 'danger',
      showCheckbox: !!cleanPath && !isProtected,
      checkboxLabel: `Также удалить папку игры с диска (${cleanPath})`,
    });
    if (!res.confirmed) return;

    try {
      const resp = await api.delete(`/steam/shortcuts/${s.appid}`, {
        params: {
          deleteFiles: res.checked,
          gamePath: cleanPath,
        },
      });
      loadShortcuts();
      loadInstalledGames();
      setSuccessMsg(resp.data?.message || `Ярлык «${s.AppName || s.appid}» удален из shortcuts.vdf`);
      setTimeout(() => setSuccessMsg(null), 5000);
    } catch (err: any) {
      await alert({
        title: 'Ошибка удаления ярлыка',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    }
  };

  const handleDeleteLocalGame = async (game: any) => {
    const pathCheck = (game.fullPath || game.displayPath || '').toLowerCase();
    if (game.isOfficialSteam || pathCheck.includes('steamlibrary') || pathCheck.includes('steamapps') || pathCheck.includes('.local/share/steam')) {
      await alert({
        title: 'Действие запрещено',
        message: 'Удаление официальных игр Steam из библиотеки запрещено.',
        variant: 'warning',
      });
      return;
    }

    const res = await confirm({
      title: 'Удаление сторонней игры',
      message: `Вы действительно хотите полностью удалить стороннюю игру «${game.name}» с накопителя?\n\nКаталог: ${game.displayPath}\nВсе файлы игры будут удалены безвозвратно.`,
      confirmText: 'Удалить игру с диска',
      cancelText: 'Отмена',
      variant: 'danger',
    });
    if (!res.confirmed) return;

    try {
      const resp = await api.post('/steam/delete-local-game', {
        path: game.fullPath || game.displayPath,
        removeShortcuts: true,
      });
      setSuccessMsg(resp.data?.message || `Игра «${game.name}» удалена с диска`);
      loadInstalledGames();
      loadShortcuts();
      setTimeout(() => setSuccessMsg(null), 5000);
    } catch (err: any) {
      await alert({
        title: 'Ошибка удаления игры',
        message: err.response?.data?.error || err.message,
        variant: 'danger',
      });
    }
  };

  const handleImportToShortcut = (game: any) => {
    openSmartModal(game);
  };

  const isTechnicalGame = (game: any): boolean => {
    const name = (game.name || '').toLowerCase().replace(/[\s\-_.]/g, '');
    const dir = (game.installDir || '').toLowerCase().replace(/[\s\-_.]/g, '');
    const technical = [
      'steamlinuxruntime',
      'linuxruntime',
      'steamlinux',
      'sniper',
      'soldier',
      'scout',
      'medic',
      'pressurevessel',
      'pressure-vessel',
      'proton',
      'steamworks',
      'steamcontroller',
      'redistributables',
      'shadercache',
      'steamvr',
    ];
    return technical.some((t) => name.includes(t) || dir.includes(t));
  };

  const filteredInstalled = installedGames.filter((g) => {
    if (isTechnicalGame(g)) return false;

    const matchesSearch =
      g.name.toLowerCase().includes(installedSearch.toLowerCase()) ||
      (g.installDir || '').toLowerCase().includes(installedSearch.toLowerCase());

    const matchesLib =
      !selectedLibraryPath ||
      g.libraryPath === selectedLibraryPath ||
      g.libraryDisplayPath === selectedLibraryPath;

    return matchesSearch && matchesLib;
  });

  const validGamesCount = installedGames.filter((g) => !isTechnicalGame(g)).length;

  const visiblePosters = modalArtworks.posters.filter((item) => !failedArtUrls.has(item.thumb));
  const visibleBanners = modalArtworks.banners.filter((item) => !failedArtUrls.has(item.thumb));
  const visibleHeroes = modalArtworks.heroes.filter((item) => !failedArtUrls.has(item.thumb));
  const visibleLogos = modalArtworks.logos.filter((item) => !failedArtUrls.has(item.thumb));
  const visibleIcons = modalArtworks.icons.filter((item) => !failedArtUrls.has(item.thumb));

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 animate-in fade-in duration-300">
      <div className="flex flex-col gap-4 mb-6">
        {/* Row 1: Title and Primary Actions */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-white flex items-center gap-2.5">
              <Gamepad2 className="w-7 h-7 text-steam-accent" />
              Библиотека Steam & Игры
            </h1>
            <p className="text-sm text-slate-400 mt-1">
              Управление установленными играми Steam на накопителях и быстрая интеграция сторонних игр с Proton и SteamGridDB.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:gap-2.5 w-full md:w-auto">
            <button
              type="button"
              onClick={handleRestartSteam}
              disabled={restartingSteam}
              className="flex-1 md:flex-initial inline-flex items-center justify-center gap-2 px-3 sm:px-3.5 py-2 sm:py-2.5 rounded-xl bg-steam-card hover:bg-steam-cardHover border border-steam-border text-slate-200 hover:text-white text-xs sm:text-sm font-semibold transition-all cursor-pointer shadow-md disabled:opacity-50 whitespace-nowrap"
              title="Перезапустить клиент Steam или обновить Game Mode, чтобы применить новые ярлыки и обложки"
            >
              <RotateCcw className={`w-4 h-4 text-steam-accent ${restartingSteam ? 'animate-spin' : ''}`} />
              <span>{restartingSteam ? 'Применение...' : 'Применить в SteamOS'}</span>
            </button>

            <button
              type="button"
              onClick={() => openSmartModal()}
              className="flex-1 md:flex-initial inline-flex items-center justify-center gap-2 px-3.5 sm:px-4 py-2 sm:py-2.5 rounded-xl bg-gradient-to-r from-steam-blue to-steam-cyan hover:from-blue-500 hover:to-cyan-400 text-white text-xs sm:text-sm font-bold shadow-lg shadow-cyan-500/20 transition-all cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-4 h-4" />
              <span>Добавить стороннюю игру</span>
            </button>
          </div>
        </div>

        {/* Row 2: Clean Storage Filters Bar */}
        {libraries.length > 0 && (
          <div className="flex items-center gap-2 pt-2 border-t border-steam-border/40 overflow-x-auto pb-1">
            <div className="text-xs text-slate-400 flex items-center gap-1.5 font-medium shrink-0 mr-1">
              <HardDrive className="w-3.5 h-3.5 text-steam-accent" />
              <span>Накопители:</span>
            </div>

            <button
              type="button"
              onClick={() => setSelectedLibraryPath(null)}
              className={`px-3 py-1.5 rounded-lg border text-xs font-semibold transition-all cursor-pointer shrink-0 flex items-center gap-1.5 ${
                selectedLibraryPath === null
                  ? 'bg-steam-blue text-white border-steam-blue shadow-sm'
                  : 'bg-steam-card text-slate-300 border-steam-border hover:text-white hover:border-slate-500'
              }`}
              title="Показать игры со всех подключенных накопителей"
            >
              <span>Все ({validGamesCount})</span>
            </button>

            {libraries.map((lib, idx) => {
              const isSelected = selectedLibraryPath === lib.path || selectedLibraryPath === lib.displayPath;
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => setSelectedLibraryPath(isSelected ? null : lib.path)}
                  className={`px-3 py-1.5 rounded-lg border text-xs font-semibold transition-all cursor-pointer shrink-0 flex items-center gap-2 ${
                    isSelected
                      ? 'bg-steam-blue text-white border-steam-blue shadow-sm'
                      : 'bg-steam-card text-slate-300 border-steam-border hover:text-white hover:border-steam-accent'
                  }`}
                  title={`Показать только игры из ${lib.displayPath}`}
                >
                  <span className="font-mono text-[11px] truncate max-w-[260px]">{lib.displayPath}</span>
                  <span
                    className={`text-[10px] font-bold px-1.5 py-0.2 rounded ${
                      isSelected ? 'bg-white/20 text-white' : 'bg-steam-accent/20 text-steam-accent'
                    }`}
                  >
                    {lib.gamesCount}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Row 3: Default Proton Selector & Rescan Bar */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 p-3.5 sm:p-4 rounded-2xl bg-steam-card/80 border border-steam-border/70 shadow-sm">
          <div className="flex items-start sm:items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-purple-500/15 border border-purple-500/30 flex items-center justify-center flex-shrink-0 mt-0.5 sm:mt-0">
              <Cpu className="w-4 h-4 text-purple-300" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-bold text-white flex items-center gap-2 flex-wrap">
                <span>Proton по умолчанию</span>
                {protonVersions.length > 0 && (
                  <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded-md bg-slate-800/90 text-slate-300 border border-steam-border/60">
                    {protonVersions.length} верс.
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-400 leading-snug mt-0.5">
                Для новых ярлыков (включая GE-Proton и compatibilitytools.d)
              </p>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-2 w-full lg:w-auto min-w-0">
            <div className="flex items-center gap-2 w-full sm:w-auto min-w-0">
              <div className="relative flex-1 sm:w-64 min-w-0">
                <select
                  value={defaultProton}
                  onChange={(e) => handleDefaultProtonChange(e.target.value)}
                  disabled={savingDefaultProton || loadingProtons}
                  className="w-full h-9 min-w-0 max-w-full appearance-none bg-steam-nav/90 hover:bg-steam-nav text-slate-100 text-xs font-medium rounded-xl pl-3 pr-8 border border-steam-border/80 hover:border-slate-500/80 focus:outline-none focus:border-steam-cyan/70 focus:ring-1 focus:ring-steam-cyan/25 transition-colors disabled:opacity-60 cursor-pointer truncate"
                  aria-label="Версия Proton по умолчанию"
                >
                  {renderProtonSelectOptions(defaultProton)}
                </select>
                <ChevronDown className="w-3.5 h-3.5 text-slate-400 pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
              </div>

              <button
                type="button"
                onClick={() => loadProtonVersions(true)}
                disabled={loadingProtons}
                className="w-9 h-9 sm:w-auto sm:px-3 rounded-xl bg-steam-nav/90 hover:bg-slate-800 text-slate-200 hover:text-white border border-steam-border/80 hover:border-slate-500/80 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap flex-shrink-0"
                title="Пересканировать установленные версии Proton и GE-Proton в системе"
              >
                <RefreshCw className={`w-3.5 h-3.5 text-steam-cyan ${loadingProtons ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Сканировать</span>
              </button>
            </div>

            <button
              type="button"
              onClick={openProtonManager}
              className="w-full sm:w-auto h-9 px-3.5 rounded-xl bg-steam-blue/15 hover:bg-steam-blue/25 text-steam-cyan border border-steam-cyan/30 hover:border-steam-cyan/50 text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap flex-shrink-0"
              title="Открыть менеджер версий GE-Proton и Proton-CachyOS"
            >
              {isProtonJobActive ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
              ) : (
                <Download className="w-3.5 h-3.5 flex-shrink-0" />
              )}
              <span>Загрузить / Обновить Proton</span>
              {isProtonJobActive && protonJob ? (
                <span className="px-1.5 py-0.5 rounded-md bg-steam-cyan/20 border border-steam-cyan/40 text-steam-cyan font-mono text-[10px] font-bold">
                  {Math.round(protonJob.progress)}%
                </span>
              ) : (protonSummary?.ge.hasUpdate || protonSummary?.cachyos.hasUpdate) ? (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/35 text-emerald-300 text-[10px] font-bold">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  <span>Обновление</span>
                </span>
              ) : null}
            </button>
          </div>
        </div>
      </div>

      {/* Tabs navigation */}
      <div className="flex items-center gap-3 border-b border-steam-border mb-8">
        <button
          type="button"
          onClick={() => setActiveTab('installed')}
          className={`pb-3 px-2 text-sm font-bold flex items-center gap-2 border-b-2 transition-all cursor-pointer ${
            activeTab === 'installed'
              ? 'border-steam-accent text-white'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <Gamepad2 className="w-4 h-4 text-steam-accent" />
          <span>Установленные игры в Steam</span>
          <span className="text-xs px-2 py-0.5 rounded-full bg-steam-accent/15 text-steam-accent font-mono font-bold">
            {validGamesCount}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('shortcuts')}
          className={`pb-3 px-2 text-sm font-bold flex items-center gap-2 border-b-2 transition-all cursor-pointer ${
            activeTab === 'shortcuts'
              ? 'border-steam-cyan text-white'
              : 'border-transparent text-slate-400 hover:text-slate-200'
          }`}
        >
          <Plus className="w-4 h-4 text-steam-cyan" />
          <span>Сторонние ярлыки (Non-Steam)</span>
          <span className="text-xs px-2 py-0.5 rounded-full bg-steam-cyan/15 text-steam-cyan font-mono font-bold">
            {shortcuts.length}
          </span>
        </button>
      </div>

      {successMsg && (
        <div className="p-4 mb-6 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-sm flex items-start gap-3">
          <CheckCircle2 className="w-5 h-5 text-emerald-400 flex-shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold">Готово!</div>
            <div className="text-xs text-emerald-300/90 mt-0.5">{successMsg}</div>
          </div>
        </div>
      )}

      {/* TAB 1: INSTALLED STEAM GAMES */}
      {activeTab === 'installed' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-2xl bg-steam-card border border-steam-border/80">
            <div className="flex items-center gap-2 flex-1 max-w-md">
              <div className="relative w-full">
                <input
                  type="text"
                  value={installedSearch}
                  onChange={(e) => setInstalledSearch(e.target.value)}
                  placeholder="Поиск по установленным играм..."
                  className="w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-sm rounded-xl pl-9 pr-4 py-2 border border-steam-border focus:outline-none focus:border-steam-accent"
                />
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              </div>
            </div>

            <div className="flex items-center gap-3 self-end sm:self-auto">
              <button
                type="button"
                onClick={loadInstalledGames}
                disabled={loadingInstalled}
                className="px-3 py-2 rounded-xl bg-steam-nav hover:bg-slate-800 text-slate-300 hover:text-white border border-steam-border text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                title="Пересканировать директории Steam"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingInstalled ? 'animate-spin' : ''}`} />
                <span>Обновить список</span>
              </button>
            </div>
          </div>

          {loadingInstalled ? (
            <div className="py-24 text-center text-slate-400 text-sm">
              <Loader2 className="w-8 h-8 text-steam-accent animate-spin mx-auto mb-3" />
              <p>Сканирование установленных игр в SteamLibrary...</p>
            </div>
          ) : filteredInstalled.length === 0 ? (
            <div className="py-20 text-center bg-steam-card/40 rounded-2xl border border-steam-border p-8">
              <Gamepad2 className="w-12 h-12 text-slate-600 mx-auto mb-3" />
              <p className="text-sm text-slate-300 font-semibold">Игры не найдены</p>
              <p className="text-xs text-slate-500 mt-1">
                Проверьте путь к библиотеке Steam в Настройках или сбросьте строку поиска.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5">
              {filteredInstalled.map((game, idx) => (
                <div
                  key={idx}
                  className="group rounded-2xl bg-steam-card border border-steam-border/80 hover:border-steam-accent/60 overflow-hidden shadow-xl hover:shadow-steam-accent/10 transition-all flex flex-col justify-between"
                >
                  <div>
                    {/* Header Image */}
                    <div className="aspect-[460/215] bg-slate-900 relative overflow-hidden">
                      {game.headerImage ? (
                        <>
                          <img
                            src={game.headerImage}
                            alt={game.name}
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                            onError={(e) => {
                              (e.currentTarget as HTMLElement).style.display = 'none';
                              const placeholder = e.currentTarget.nextElementSibling as HTMLElement;
                              if (placeholder) placeholder.style.display = 'flex';
                            }}
                          />
                          <div
                            style={{ display: 'none' }}
                            className="w-full h-full flex-col items-center justify-center bg-gradient-to-tr from-slate-950 via-slate-900 to-slate-800 text-slate-400 p-4 text-center"
                          >
                            <Gamepad2 className="w-10 h-10 mb-2 text-steam-accent" />
                            <span className="text-xs font-bold text-white line-clamp-2 px-2">
                              {game.name}
                            </span>
                          </div>
                        </>
                      ) : (
                        <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-tr from-slate-950 via-slate-900 to-slate-800 text-slate-400 p-4 text-center">
                          <Gamepad2 className="w-10 h-10 mb-2 text-steam-accent" />
                          <span className="text-xs font-bold text-white line-clamp-2 px-2">
                            {game.name}
                          </span>
                        </div>
                      )}

                      <div className="absolute top-2 right-2 flex items-center gap-1.5">
                        {game.sizeFormatted && (
                          <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold bg-black/75 text-emerald-300 backdrop-blur-md border border-emerald-500/30">
                            {game.sizeFormatted}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Game Metadata Info */}
                    <div className="p-4 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="font-bold text-sm text-white line-clamp-2 break-words group-hover:text-steam-accent transition-colors" title={game.name}>
                          {game.name}
                        </h3>
                      </div>

                      <div className="text-[11px] font-mono text-slate-400 truncate" title={game.displayPath}>
                        📁 {game.displayPath}
                      </div>

                      <div className="flex items-center gap-2 pt-1 flex-wrap">
                        {game.isOfficialSteam ? (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-steam-blue/20 text-steam-blue border border-steam-blue/30">
                            Steam AppID: {game.appId}
                          </span>
                        ) : game.appId ? (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                            Локальная игра (Steam ID: {game.appId})
                          </span>
                        ) : (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-purple-500/20 text-purple-300 border border-purple-500/30">
                            Локальная игра
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Actions Footer */}
                  <div className="p-3 bg-steam-nav/60 border-t border-steam-border/60 flex items-center justify-between gap-2">
                    {user?.role === 'admin' && (
                      <button
                        type="button"
                        onClick={() => navigate(`/admin/files?path=${encodeURIComponent(game.displayPath)}`)}
                        className="py-1.5 px-2.5 rounded-lg bg-steam-card hover:bg-steam-cardHover text-slate-300 border border-steam-border text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                        title="Открыть каталог игры в файловом менеджере (Администратор)"
                      >
                        <FolderOpen className="w-3.5 h-3.5 text-steam-cyan" />
                        <span>Папка</span>
                      </button>
                    )}

                    {game.isOfficialSteam ? (
                      <div
                        className="flex-1 py-1.5 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 bg-steam-nav/70 text-slate-400 border border-steam-border/60 select-none"
                        title="Официальная игра Steam"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5 text-steam-blue" />
                        <span>Игра Steam</span>
                      </div>
                    ) : (() => {
                      const alreadyInSteam = isGameInSteam(game);
                      return (
                        <button
                          type="button"
                          onClick={() => openSmartModal(game)}
                          className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer shadow-sm ${
                            alreadyInSteam
                              ? 'bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-400 border border-emerald-500/30'
                              : 'bg-steam-blue hover:bg-steam-blueHover text-white shadow-blue-500/20'
                          }`}
                          title={
                            alreadyInSteam
                              ? 'Игра уже добавлена в shortcuts.vdf (нажмите для редактирования или обновления обложек)'
                              : 'Создать ярлык и установить обложки в Steam в 1 клик'
                          }
                        >
                          {alreadyInSteam ? (
                            <>
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                              <span>В Steam</span>
                            </>
                          ) : (
                            <>
                              <Sparkles className="w-3.5 h-3.5 text-steam-cyan" />
                              <span>+ В Steam</span>
                            </>
                          )}
                        </button>
                      );
                    })()}

                    {(() => {
                      const isSteamLib =
                        game.isOfficialSteam ||
                        (game.libraryPath && (game.libraryPath.toLowerCase().includes('steamlibrary') || game.libraryPath.toLowerCase().includes('steamapps'))) ||
                        (game.displayPath && (game.displayPath.toLowerCase().includes('steamlibrary') || game.displayPath.toLowerCase().includes('steamapps')));
                      if (isSteamLib) return null;
                      return (
                        <button
                          type="button"
                          onClick={() => handleDeleteLocalGame(game)}
                          className="py-1.5 px-2.5 rounded-lg bg-steam-card hover:bg-red-500/20 text-slate-400 hover:text-red-400 border border-steam-border hover:border-red-500/40 transition-colors cursor-pointer"
                          title="Удалить стороннюю игру с накопителя"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      );
                    })()}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: NON-STEAM SHORTCUTS WIZARD & TABLE */}
      {activeTab === 'shortcuts' && (
        <div className="space-y-6">
          {/* Collapsible Unified Manual Add Card */}
          <div className="rounded-2xl bg-steam-card border border-steam-border/80 shadow-xl overflow-hidden">
            <button
              type="button"
              onClick={() => setManualFormOpen((prev) => !prev)}
              className="w-full px-5 py-4 flex items-center justify-between gap-3 hover:bg-steam-cardHover/40 transition-colors cursor-pointer text-left"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-steam-blue/15 border border-steam-blue/30 flex items-center justify-center flex-shrink-0">
                  <Plus className="w-5 h-5 text-steam-blue" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm sm:text-base font-bold text-white truncate">
                    Добавить сторонний ярлык вручную
                  </h3>
                  <p className="text-xs text-slate-400 truncate">
                    Ручной ввод пути .exe, параметров запуска, Proton и подбор обложек SteamGridDB
                  </p>
                </div>
              </div>
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-steam-nav border border-steam-border text-xs font-semibold text-slate-200 whitespace-nowrap flex-shrink-0">
                <span>{manualFormOpen ? 'Свернуть' : '+ Добавить ярлык'}</span>
                {manualFormOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </span>
            </button>

            {manualFormOpen && (
              <div className="border-t border-steam-border/70 p-5 sm:p-6">
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
                  {/* Left 7 columns: Manual Shortcut Form */}
                  <form onSubmit={handleSaveToSteam} className="lg:col-span-7 flex flex-col justify-between space-y-4 min-w-0">
                    <div className="space-y-4">
                      <div>
                        <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                          Название игры (в библиотеке Steam) *
                        </label>
                        <input
                          type="text"
                          value={appName}
                          onChange={(e) => setAppName(e.target.value)}
                          placeholder="Например: Cyberpunk 2077"
                          required
                          className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                          Путь к исполняемому файлу (.exe / .sh) *
                        </label>
                        <input
                          type="text"
                          value={exePath}
                          onChange={(e) => handleExeChange(e.target.value)}
                          placeholder="/mnt/game_data/Games/GodOfWar/GoW.exe"
                          required
                          className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div className="min-w-0">
                          <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                            Рабочая папка (StartDir)
                          </label>
                          <input
                            type="text"
                            value={startDir}
                            onChange={(e) => setStartDir(e.target.value)}
                            placeholder="/mnt/game_data/Games/GodOfWar"
                            className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                          />
                        </div>

                        <div className="min-w-0">
                          <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                            Инструмент совместимости Proton
                          </label>
                          <select
                            value={compatTool}
                            onChange={(e) => setCompatTool(e.target.value)}
                            className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 text-sm rounded-xl px-3.5 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue"
                          >
                            {renderProtonSelectOptions(compatTool)}
                          </select>
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                          Параметры запуска (Launch Options)
                        </label>
                        <input
                          type="text"
                          value={launchOptions}
                          onChange={(e) => setLaunchOptions(e.target.value)}
                          placeholder="Опционально (например: gamemoderun %command%)"
                          className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                        />
                        {renderLaunchPresetsBar(launchOptions, setLaunchOptions)}
                      </div>
                    </div>

                    <button
                      type="submit"
                      disabled={saving || !appName.trim() || !exePath.trim()}
                      className="w-full py-3 rounded-xl bg-gradient-to-r from-steam-blue to-blue-600 hover:from-blue-500 hover:to-blue-700 text-white font-bold text-sm shadow-lg shadow-blue-500/25 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {saving ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Сохранение в shortcuts.vdf и загрузка обложек...</span>
                        </>
                      ) : (
                        <>
                          <FolderSync className="w-4 h-4" />
                          <span>Добавить игру в Steam и установить обложки</span>
                        </>
                      )}
                    </button>
                  </form>

                  {/* Right 5 columns: Balanced SteamGridDB Picker */}
                  <div className="lg:col-span-5 bg-steam-nav/60 rounded-xl border border-steam-border/70 p-4 sm:p-5 flex flex-col justify-between gap-4 min-w-0">
                    <div className="space-y-3">
                      <div>
                        <h4 className="text-sm font-bold text-white flex items-center gap-2">
                          <ImageIcon className="w-4 h-4 text-steam-cyan flex-shrink-0" />
                          <span>Обложки SteamGridDB</span>
                        </h4>
                        <p className="text-xs text-slate-400 mt-1">
                          Найдите игру по названию, чтобы привязать постер (600×900), баннер Hero, логотип и значок.
                        </p>
                      </div>

                      <div className="flex gap-2 min-w-0">
                        <input
                          type="text"
                          value={gridSearchTerm}
                          onChange={(e) => setGridSearchTerm(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              searchSteamGrid();
                            }
                          }}
                          placeholder={appName || 'Название игры...'}
                          className="flex-1 min-w-0 bg-steam-card text-slate-100 placeholder-slate-500 text-xs rounded-xl px-3 py-2 border border-steam-border focus:outline-none focus:border-steam-blue"
                        />
                        <button
                          type="button"
                          onClick={searchSteamGrid}
                          disabled={searchingGrid}
                          className="px-3 py-2 rounded-xl bg-steam-blue hover:bg-steam-blueHover text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer flex-shrink-0"
                        >
                          {searchingGrid ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                          <span>Найти</span>
                        </button>
                      </div>

                      {gridSearchResults.length > 0 && (
                        <div className="space-y-1 max-h-36 overflow-y-auto pr-1">
                          {gridSearchResults.map((g) => (
                            <button
                              key={g.id}
                              type="button"
                              onClick={() => selectGridGame(g.id)}
                              className={`w-full text-left px-3 py-2 rounded-lg text-xs font-medium transition-colors flex items-center justify-between cursor-pointer ${
                                selectedGameId === g.id
                                  ? 'bg-steam-blue text-white'
                                  : 'bg-steam-card text-slate-300 hover:bg-steam-cardHover'
                              }`}
                            >
                              <span className="truncate">{g.name}</span>
                              <ChevronRight className="w-3.5 h-3.5 flex-shrink-0" />
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Preview / Balanced Placeholder */}
                    {loadingAssets ? (
                      <div className="flex-1 min-h-[150px] flex flex-col items-center justify-center text-xs text-slate-400 rounded-xl border border-steam-border/50 bg-slate-900/40 p-4">
                        <Loader2 className="w-5 h-5 text-steam-blue animate-spin mb-2" />
                        <span>Загрузка доступных артов...</span>
                      </div>
                    ) : (selectedPoster || selectedHero || selectedLogo || selectedIcon) ? (
                      <div className="space-y-2.5 pt-2 border-t border-steam-border/60">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-semibold text-slate-300">Выбранные обложки:</span>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedPoster(null);
                              setSelectedHero(null);
                              setSelectedLogo(null);
                              setSelectedIcon(null);
                              setSelectedGameId(null);
                            }}
                            className="text-[11px] text-rose-400 hover:text-rose-300 cursor-pointer"
                          >
                            Сбросить
                          </button>
                        </div>
                        <div className="grid grid-cols-2 gap-2.5 items-start">
                          {selectedPoster && (
                            <div className="aspect-[2/3] bg-slate-900 rounded-lg overflow-hidden border border-steam-border">
                              <img src={selectedPoster} alt="Poster" className="w-full h-full object-cover" />
                            </div>
                          )}
                          {(selectedHero || selectedLogo || selectedIcon) && (
                            <div className="space-y-2">
                              {selectedHero && (
                                <div className="aspect-[16/9] bg-slate-900 rounded-lg overflow-hidden border border-steam-border">
                                  <img src={selectedHero} alt="Hero" className="w-full h-full object-cover" />
                                </div>
                              )}
                              {selectedLogo && (
                                <div className="aspect-[16/9] bg-slate-950 rounded-lg overflow-hidden border border-steam-border p-2 flex items-center justify-center">
                                  <img src={selectedLogo} alt="Logo" className="max-w-full max-h-full object-contain" />
                                </div>
                              )}
                              {selectedIcon && (
                                <div className="flex items-center gap-2 p-1.5 rounded-lg bg-slate-950/90 border border-steam-border">
                                  <div
                                    className="w-10 h-10 rounded-md border border-steam-border/70 p-1 flex items-center justify-center flex-shrink-0"
                                    style={ICON_CHECKER_STYLE}
                                  >
                                    <img src={selectedIcon} alt="Icon" className="w-full h-full object-contain" />
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <div className="text-[11px] font-semibold text-slate-200 truncate">Значок</div>
                                    <button
                                      type="button"
                                      onClick={() => setSelectedIcon(null)}
                                      className="text-[10px] text-rose-400 hover:text-rose-300 cursor-pointer"
                                    >
                                      Убрать
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                        {availableIcons.length > 0 && (
                          <div className="pt-2 border-t border-steam-border/50 space-y-1.5">
                            <div className="flex items-center justify-between text-[11px] text-slate-400">
                              <span>Значки ({availableIcons.length}):</span>
                              {selectedIcon && (
                                <button
                                  type="button"
                                  onClick={() => setSelectedIcon(null)}
                                  className="text-[10px] text-slate-400 hover:text-white cursor-pointer"
                                >
                                  Без значка
                                </button>
                              )}
                            </div>
                            <div className="grid grid-cols-5 gap-1.5 max-h-24 overflow-y-auto pr-0.5">
                              {availableIcons.slice(0, 15).map((ic) => {
                                const isSel = selectedIcon === ic.url;
                                return (
                                  <button
                                    key={ic.id}
                                    type="button"
                                    onClick={() => setSelectedIcon(isSel ? null : ic.url)}
                                    style={ICON_CHECKER_STYLE}
                                    className={`aspect-square rounded-lg p-1 bg-slate-950/90 border flex items-center justify-center cursor-pointer transition-all ${
                                      isSel
                                        ? 'border-steam-cyan ring-1 ring-steam-cyan/60'
                                        : 'border-steam-border/70 hover:border-slate-500'
                                    }`}
                                    title="Выбрать значок"
                                  >
                                    <img src={ic.thumb} alt="Icon option" className="w-full h-full object-contain" />
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex-1 min-h-[150px] rounded-xl border border-dashed border-steam-border/70 bg-slate-900/30 p-4 flex flex-col items-center justify-center text-center gap-2">
                        <ImageIcon className="w-7 h-7 text-slate-600" />
                        <p className="text-xs text-slate-400 max-w-xs">
                          Введите название игры выше и нажмите «Найти», чтобы автоматически загрузить обложки из SteamGridDB.
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Existing Non-Steam Shortcuts Section */}
          <div className="bg-steam-card border border-steam-border/80 rounded-2xl p-4 sm:p-6 shadow-xl">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <h3 className="text-base sm:text-lg font-bold text-white flex items-center gap-2">
                <HardDrive className="w-5 h-5 text-steam-cyan flex-shrink-0" />
                <span>Текущие ярлыки в shortcuts.vdf</span>
                <span className="text-xs px-2 py-0.5 rounded-full bg-steam-cyan/15 text-steam-cyan font-mono font-bold">
                  {shortcuts.length}
                </span>
              </h3>

              <button
                type="button"
                onClick={loadShortcuts}
                disabled={loadingShortcuts}
                className="px-3 py-1.5 rounded-xl bg-steam-nav hover:bg-slate-800 text-slate-300 hover:text-white border border-steam-border text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingShortcuts ? 'animate-spin' : ''}`} />
                <span>Обновить</span>
              </button>
            </div>

            {loadingShortcuts ? (
              <div className="py-12 text-center text-slate-400 text-sm">
                <Loader2 className="w-6 h-6 text-steam-blue animate-spin mx-auto mb-2" />
                Чтение файла shortcuts.vdf...
              </div>
            ) : shortcuts.length === 0 ? (
              <div className="py-8 text-center space-y-3">
                <p className="text-sm text-slate-400">
                  Сторонние игры пока не найдены в файле shortcuts.vdf.
                </p>
                {!manualFormOpen && (
                  <button
                    type="button"
                    onClick={() => setManualFormOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-steam-blue hover:bg-steam-blueHover text-white text-xs font-semibold cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Добавить первый ярлык</span>
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* Desktop Table */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left text-sm text-slate-300">
                    <thead className="bg-steam-nav text-xs uppercase text-slate-400 font-semibold border-b border-steam-border">
                      <tr>
                        <th className="px-4 py-3">Название</th>
                        <th className="px-4 py-3">Proton</th>
                        <th className="px-4 py-3">Параметры запуска</th>
                        <th className="px-4 py-3">Исполняемый файл</th>
                        <th className="px-4 py-3">AppID</th>
                        <th className="px-4 py-3 text-right">Действия</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-steam-border/50">
                      {shortcuts.map((s, idx) => {
                        const protonId = s.compat_tool || defaultProton;
                        const customProton = isCustomProton(protonId);
                        return (
                          <tr key={s.appid || idx} className="hover:bg-steam-cardHover/40 transition-colors">
                            <td className="px-4 py-3.5 font-semibold text-slate-100">
                              <div className="flex items-center gap-2.5 min-w-0">
                                {s.appid && (
                                  <img
                                    src={`/api/steam/grid-image/${s.appid}?t=${iconCacheBust}`}
                                    alt={s.AppName}
                                    className="w-12 h-6 rounded object-cover border border-steam-border/70 flex-shrink-0 bg-slate-900"
                                    onError={(e) => {
                                      (e.currentTarget as HTMLElement).style.display = 'none';
                                    }}
                                  />
                                )}
                                {s.appid && s.icon && (
                                  <img
                                    src={`/api/steam/grid-image/${s.appid}?type=icon&t=${iconCacheBust}`}
                                    alt=""
                                    title="Установлен значок"
                                    className="w-6 h-6 rounded object-contain border border-steam-border/70 flex-shrink-0 bg-slate-950 p-0.5"
                                    onError={(e) => {
                                      (e.currentTarget as HTMLElement).style.display = 'none';
                                    }}
                                  />
                                )}
                                <span className="truncate max-w-[200px]" title={s.AppName}>{s.AppName}</span>
                              </div>
                            </td>
                            <td className="px-4 py-3.5 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold border ${
                                  customProton
                                    ? 'bg-purple-500/15 text-purple-300 border-purple-500/30'
                                    : 'bg-steam-blue/15 text-steam-cyan border-steam-blue/30'
                                }`}
                                title={protonId}
                              >
                                <Cpu className="w-3 h-3 flex-shrink-0" />
                                <span className="max-w-[150px] truncate">{getProtonDisplayName(protonId)}</span>
                              </span>
                            </td>
                            <td className="px-4 py-3.5 font-mono text-xs text-slate-300 max-w-[220px]">
                              {s.LaunchOptions ? (
                                <span
                                  className="inline-block max-w-full truncate px-2 py-0.5 rounded bg-slate-900/80 border border-steam-border/60 text-emerald-300"
                                  title={s.LaunchOptions}
                                >
                                  {s.LaunchOptions}
                                </span>
                              ) : (
                                <span className="text-slate-500">—</span>
                              )}
                            </td>
                            <td className="px-4 py-3.5 font-mono text-xs text-slate-400 max-w-[220px] truncate" title={s.Exe}>
                              {s.Exe}
                            </td>
                            <td className="px-4 py-3.5 font-mono text-xs text-steam-accent whitespace-nowrap">
                              {s.appid || '—'}
                            </td>
                            <td className="px-4 py-3.5 whitespace-nowrap text-right">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => openEditShortcutModal(s)}
                                  className="p-1.5 rounded-lg bg-steam-nav hover:bg-steam-blue/20 text-slate-300 hover:text-steam-cyan border border-steam-border hover:border-steam-blue/40 transition-colors cursor-pointer"
                                  title="Редактировать параметры запуска и Proton"
                                >
                                  <Edit3 className="w-4 h-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteShortcut(s)}
                                  className="p-1.5 rounded-lg bg-steam-nav hover:bg-red-500/20 text-slate-400 hover:text-red-400 border border-steam-border hover:border-red-500/40 transition-colors cursor-pointer"
                                  title="Удалить ярлык из Steam"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Cards */}
                <div className="md:hidden space-y-3">
                  {shortcuts.map((s, idx) => {
                    const protonId = s.compat_tool || defaultProton;
                    const customProton = isCustomProton(protonId);
                    return (
                      <div
                        key={s.appid || idx}
                        className="p-3.5 rounded-xl bg-steam-nav/70 border border-steam-border/70 space-y-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2.5 min-w-0">
                            {s.appid && (
                              <img
                                src={`/api/steam/grid-image/${s.appid}?t=${iconCacheBust}`}
                                alt={s.AppName}
                                className="w-12 h-6 rounded object-cover border border-steam-border/70 flex-shrink-0 bg-slate-900"
                                onError={(e) => {
                                  (e.currentTarget as HTMLElement).style.display = 'none';
                                }}
                              />
                            )}
                            {s.appid && s.icon && (
                              <img
                                src={`/api/steam/grid-image/${s.appid}?type=icon&t=${iconCacheBust}`}
                                alt=""
                                title="Установлен значок"
                                className="w-6 h-6 rounded object-contain border border-steam-border/70 flex-shrink-0 bg-slate-950 p-0.5"
                                onError={(e) => {
                                  (e.currentTarget as HTMLElement).style.display = 'none';
                                }}
                              />
                            )}
                            <div className="min-w-0">
                              <div className="font-bold text-sm text-white truncate">{s.AppName}</div>
                              <div className="text-[11px] font-mono text-steam-accent">
                                AppID: {s.appid || '—'}
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 flex-shrink-0">
                            <button
                              type="button"
                              onClick={() => openEditShortcutModal(s)}
                              className="p-1.5 rounded-lg bg-steam-card hover:bg-steam-blue/20 text-slate-300 hover:text-steam-cyan border border-steam-border transition-colors cursor-pointer"
                              title="Редактировать ярлык"
                            >
                              <Edit3 className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteShortcut(s)}
                              className="p-1.5 rounded-lg bg-steam-card hover:bg-red-500/20 text-slate-400 hover:text-red-400 border border-steam-border transition-colors cursor-pointer"
                              title="Удалить ярлык из Steam"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold border ${
                              customProton
                                ? 'bg-purple-500/15 text-purple-300 border-purple-500/30'
                                : 'bg-steam-blue/15 text-steam-cyan border-steam-blue/30'
                            }`}
                          >
                            <Cpu className="w-3 h-3" />
                            <span>{getProtonDisplayName(protonId)}</span>
                          </span>
                        </div>

                        <div className="font-mono text-[11px] text-slate-400 truncate" title={s.Exe}>
                          {s.Exe}
                        </div>

                        {s.LaunchOptions && (
                          <div className="font-mono text-[11px] text-emerald-300 bg-slate-900/80 px-2.5 py-1.5 rounded-lg border border-steam-border/50 break-all">
                            {s.LaunchOptions}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Smart Add to Steam Modal */}
      {smartModalOpen && typeof document !== 'undefined' && createPortal(
        <div
          onClick={() => setSmartModalOpen(false)}
          className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-6 bg-black/85 backdrop-blur-md animate-in fade-in duration-200"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[92vh] flex flex-col my-auto bg-steam-card border border-steam-border/90 rounded-2xl shadow-2xl relative text-left overflow-hidden"
          >
            {/* Header */}
            <div className="p-5 sm:p-6 pb-3 border-b border-steam-border/60 flex items-center justify-between flex-shrink-0">
              <div className="flex items-center gap-3 pr-4">
                <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-steam-blue to-steam-cyan flex items-center justify-center text-white shadow-md shadow-blue-500/25 flex-shrink-0">
                  <Gamepad2 className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="text-base sm:text-lg font-bold text-white tracking-tight">
                    Добавление игры в Steam (Game Mode)
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Создание ярлыка в shortcuts.vdf, автопоиск .exe, настройка Proton и выбор обложек.
                  </p>
                </div>
              </div>
              <button
                onClick={() => setSmartModalOpen(false)}
                className="text-slate-400 hover:text-white p-1 rounded-lg transition-colors cursor-pointer flex-shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSmartAddSubmit} className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-6 space-y-4">
              {/* Game Name */}
              <div className="min-w-0">
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Название игры (в интерфейсе Steam) *
                </label>
                <div className="flex items-center gap-2 min-w-0">
                  <input
                    type="text"
                    value={modalAppName}
                    onChange={(e) => {
                      const newName = e.target.value;
                      if (!artworkSearchQuery || artworkSearchQuery === modalAppName) {
                        setArtworkSearchQuery(newName);
                      }
                      setModalAppName(newName);
                    }}
                    placeholder="Например: Dead Space (2023)"
                    required
                    className="flex-1 min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue"
                  />
                  {modalAppName.trim() && (
                    <button
                      type="button"
                      onClick={() => loadArtworkCandidates(artworkSearchQuery || modalAppName, modalGame?.appId)}
                      disabled={loadingModalArtworks}
                      className="px-3 py-2.5 rounded-xl bg-steam-nav hover:bg-slate-700 text-xs font-medium text-steam-cyan border border-steam-border flex items-center gap-1.5 cursor-pointer disabled:opacity-50 flex-shrink-0"
                      title="Найти обложки для этого названия"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${loadingModalArtworks ? 'animate-spin' : ''}`} />
                      <span className="hidden xs:inline sm:inline">Обложки</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Game Directory & Scanner */}
              <div className="min-w-0">
                <div className="flex items-center justify-between gap-2 mb-1.5 min-w-0">
                  <label className="block text-xs font-semibold text-slate-300 truncate">
                    Каталог с файлами игры *
                  </label>
                  <button
                    type="button"
                    onClick={() => scanExecutablesForPath(modalGamePath)}
                    disabled={scanningExes || !modalGamePath.trim()}
                    className="text-[11px] font-semibold text-steam-cyan hover:underline flex items-center gap-1 cursor-pointer disabled:opacity-50 flex-shrink-0 whitespace-nowrap"
                  >
                    <RefreshCw className={`w-3 h-3 ${scanningExes ? 'animate-spin' : ''}`} />
                    <span>Сканировать .exe</span>
                  </button>
                </div>
                <input
                  type="text"
                  value={modalGamePath}
                  onChange={(e) => setModalGamePath(e.target.value)}
                  onBlur={() => {
                    if (modalGamePath.trim()) scanExecutablesForPath(modalGamePath.trim());
                  }}
                  placeholder="/mnt/game_data/Games/GodOfWar"
                  required
                  className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                />
              </div>

              {/* Detected Executables */}
              <div className="min-w-0">
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Исполняемый файл запуска (.exe / .sh) *
                </label>
                {scanningExes ? (
                  <div className="p-3 rounded-xl bg-steam-nav border border-steam-border text-xs text-slate-400 flex items-center gap-2 min-w-0">
                    <Loader2 className="w-4 h-4 text-steam-cyan animate-spin flex-shrink-0" />
                    <span>Поиск исполняемых файлов (.exe / .sh) в каталоге игры...</span>
                  </div>
                ) : detectedExes.length > 0 && !showManualExeInput ? (
                  <div className="space-y-2 min-w-0">
                    <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-between gap-2 min-w-0">
                      <div className="flex items-center gap-2 overflow-hidden min-w-0">
                        <Check className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                        <span className="text-xs font-medium text-emerald-300 truncate font-mono">
                          {modalSelectedExe.split('/').pop() || modalSelectedExe}
                        </span>
                      </div>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 flex-shrink-0 whitespace-nowrap">
                        Автоопределен
                      </span>
                    </div>

                    {detectedExes.length > 1 && (
                      <div className="min-w-0">
                        <select
                          value={modalSelectedExe}
                          onChange={(e) => setModalSelectedExe(e.target.value)}
                          className="w-full min-w-0 max-w-full bg-steam-nav text-slate-200 text-xs rounded-xl px-3 py-2 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                        >
                          {detectedExes.map((exe, idx) => (
                            <option key={idx} value={exe.displayPath}>
                              {exe.name} ({exe.sizeFormatted}) {exe.isRecommended ? '— Рекомендуется' : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => setShowManualExeInput(true)}
                        className="text-[11px] text-slate-400 hover:text-white underline cursor-pointer"
                      >
                        Указать путь вручную
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="min-w-0">
                    <input
                      type="text"
                      value={modalSelectedExe}
                      onChange={(e) => setModalSelectedExe(e.target.value)}
                      placeholder="/mnt/game_data/Games/GodOfWar/GoW.exe"
                      required
                      className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                    />
                    {detectedExes.length > 0 && (
                      <div className="flex justify-end mt-1">
                        <button
                          type="button"
                          onClick={() => setShowManualExeInput(false)}
                          className="text-[11px] text-steam-cyan hover:underline cursor-pointer"
                        >
                          Вернуться к найденным файлам ({detectedExes.length})
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Compatibility Tool (Proton) & Launch Options */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                <div className="min-w-0">
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Совместимость Proton
                  </label>
                  <select
                    value={modalCompatTool}
                    onChange={(e) => setModalCompatTool(e.target.value)}
                    className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 text-xs rounded-xl px-3 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue"
                  >
                    {renderProtonSelectOptions(modalCompatTool)}
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                    Параметры запуска
                  </label>
                  <input
                    type="text"
                    value={modalLaunchOptions}
                    onChange={(e) => setModalLaunchOptions(e.target.value)}
                    placeholder="Опционально (по умолчанию пусто)"
                    className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-xs rounded-xl px-3 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                  />
                </div>
              </div>

              {/* Quick launch presets */}
              <div className="min-w-0 -mt-1">
                <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
                  <Terminal className="w-3 h-3 text-steam-cyan flex-shrink-0" />
                  <span>Быстрые пресеты параметров запуска:</span>
                </div>
                {renderLaunchPresetsBar(modalLaunchOptions, setModalLaunchOptions)}
              </div>

              {/* Artwork auto-download toggle & Interactive Visual Selector */}
              <div className="p-3 sm:p-3.5 rounded-xl bg-steam-nav border border-steam-border space-y-3 min-w-0 max-w-full">
                <div className="flex items-start justify-between gap-2.5 min-w-0">
                  <label className="flex items-start gap-2.5 cursor-pointer select-none min-w-0 flex-1">
                    <input
                      type="checkbox"
                      checked={modalInstallArtwork}
                      onChange={(e) => setModalInstallArtwork(e.target.checked)}
                      className="mt-0.5 rounded border-steam-border text-steam-blue focus:ring-0 cursor-pointer flex-shrink-0"
                    />
                    <div className="min-w-0">
                      <span className="text-xs font-bold text-slate-100 leading-snug block">
                        <ImageIcon className="w-3.5 h-3.5 text-steam-cyan inline-block mr-1.5 align-text-bottom flex-shrink-0" />
                        Установить и настроить обложки для Steam
                      </span>
                      <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                        Постер (600×900), баннер (460×215), фоновый арт Hero (1920×620), логотип и значок (иконка) в папку grid Steam.
                      </p>
                    </div>
                  </label>

                  {modalInstallArtwork && (
                    <button
                      type="button"
                      onClick={() => loadArtworkCandidates(artworkSearchQuery || modalAppName, modalGame?.appId)}
                      disabled={loadingModalArtworks || (!artworkSearchQuery.trim() && !modalAppName.trim())}
                      className="text-xs px-2.5 py-1 rounded-lg bg-steam-blue/20 text-steam-cyan border border-steam-blue/30 hover:bg-steam-blue/30 flex items-center gap-1.5 flex-shrink-0 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                      <RefreshCw className={`w-3 h-3 ${loadingModalArtworks ? 'animate-spin' : ''}`} />
                      <span>{loadingModalArtworks ? 'Поиск...' : 'Обновить'}</span>
                    </button>
                  )}
                </div>

                {modalInstallArtwork && (
                  <div className="pt-2 border-t border-slate-700/50 space-y-3 min-w-0">
                    {/* Search query override */}
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="relative flex-1 min-w-0">
                        <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={artworkSearchQuery}
                          onChange={(e) => setArtworkSearchQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              loadArtworkCandidates(artworkSearchQuery, modalGame?.appId);
                            }
                          }}
                          placeholder="Поисковый запрос для обложек (например: LEGO Batman)..."
                          className="w-full min-w-0 max-w-full bg-slate-900/80 text-slate-200 placeholder-slate-500 text-xs rounded-lg pl-8 pr-3 py-1.5 border border-steam-border focus:outline-none focus:border-steam-blue"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => loadArtworkCandidates(artworkSearchQuery, modalGame?.appId)}
                        disabled={loadingModalArtworks || !artworkSearchQuery.trim()}
                        className="px-3 py-1.5 text-xs font-medium rounded-lg bg-steam-blue hover:bg-blue-600 text-white flex items-center gap-1 cursor-pointer disabled:opacity-50 flex-shrink-0 whitespace-nowrap"
                      >
                        {loadingModalArtworks ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                        <span>Найти</span>
                      </button>
                    </div>

                    {/* Category tabs */}
                    <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-900/80 rounded-xl border border-steam-border text-xs min-w-0">
                      {([
                        { key: 'poster', label: 'Постер', count: visiblePosters.length, selected: selectedModalPoster },
                        { key: 'banner', label: 'Баннер', count: visibleBanners.length, selected: selectedModalBanner },
                        { key: 'hero', label: 'Hero', count: visibleHeroes.length, selected: selectedModalHero },
                        { key: 'logo', label: 'Лого', count: visibleLogos.length, selected: selectedModalLogo },
                        { key: 'icon', label: 'Значок', count: visibleIcons.length, selected: selectedModalIcon },
                      ] as const).map((tab) => (
                        <button
                          key={tab.key}
                          type="button"
                          onClick={() => setModalArtworkTab(tab.key)}
                          className={`flex-1 min-w-[calc(33%-0.25rem)] sm:min-w-0 py-1.5 px-2 rounded-lg font-medium transition-all text-center flex items-center justify-center gap-1.5 cursor-pointer ${
                            modalArtworkTab === tab.key
                              ? 'bg-steam-blue text-white shadow-sm'
                              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
                          }`}
                        >
                          <span className="truncate">{tab.label}</span>
                          {tab.count > 0 && (
                            <span className={`text-[10px] px-1.5 py-0.2 rounded-full flex-shrink-0 ${modalArtworkTab === tab.key ? 'bg-white/20' : 'bg-slate-800 text-slate-300'}`}>
                              {tab.count}
                            </span>
                          )}
                          {tab.selected && <Check className="w-3 h-3 text-emerald-400 flex-shrink-0" />}
                        </button>
                      ))}
                    </div>

                    {/* Gallery View */}
                    <div className="min-h-[140px] max-h-56 overflow-y-auto overflow-x-hidden p-1.5 rounded-xl bg-slate-900/60 border border-steam-border/60 min-w-0 max-w-full">
                      {loadingModalArtworks ? (
                        <div className="h-32 flex flex-col items-center justify-center gap-2 text-slate-400 text-xs">
                          <Loader2 className="w-5 h-5 text-steam-cyan animate-spin" />
                          <span>Поиск и загрузка обложек из Steam CDN / SteamGridDB...</span>
                        </div>
                      ) : (
                        (() => {
                          const galleryConfig = {
                            poster: {
                              items: visiblePosters,
                              selectedUrl: selectedModalPoster,
                              onSelect: setSelectedModalPoster,
                              emptyText: 'Постеры не найдены. Попробуйте изменить поисковый запрос выше.',
                              gridClass: 'grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-2.5 p-1',
                              cardClass: 'aspect-[2/3] bg-slate-950',
                              cardStyle: undefined as React.CSSProperties | undefined,
                              imgClass: 'w-full h-full object-cover',
                              alt: 'Poster',
                            },
                            banner: {
                              items: visibleBanners,
                              selectedUrl: selectedModalBanner,
                              onSelect: setSelectedModalBanner,
                              emptyText: 'Баннеры не найдены. Попробуйте изменить поисковый запрос выше.',
                              gridClass: 'grid grid-cols-2 sm:grid-cols-3 gap-2.5 p-1',
                              cardClass: 'aspect-[460/215] bg-slate-950',
                              cardStyle: undefined as React.CSSProperties | undefined,
                              imgClass: 'w-full h-full object-cover',
                              alt: 'Banner',
                            },
                            hero: {
                              items: visibleHeroes,
                              selectedUrl: selectedModalHero,
                              onSelect: setSelectedModalHero,
                              emptyText: 'Фоны Hero не найдены. Попробуйте изменить поисковый запрос выше.',
                              gridClass: 'grid grid-cols-2 gap-2.5 p-1',
                              cardClass: 'aspect-[16/9] bg-slate-950',
                              cardStyle: undefined as React.CSSProperties | undefined,
                              imgClass: 'w-full h-full object-cover',
                              alt: 'Hero',
                            },
                            logo: {
                              items: visibleLogos,
                              selectedUrl: selectedModalLogo,
                              onSelect: setSelectedModalLogo,
                              emptyText: 'Логотипы не найдены. Попробуйте изменить поисковый запрос выше.',
                              gridClass: 'grid grid-cols-2 sm:grid-cols-3 gap-2.5 p-1',
                              cardClass: 'aspect-[16/9] bg-slate-950/80 p-2 flex items-center justify-center',
                              cardStyle: undefined as React.CSSProperties | undefined,
                              imgClass: 'max-w-full max-h-full object-contain',
                              alt: 'Logo',
                            },
                            icon: {
                              items: visibleIcons,
                              selectedUrl: selectedModalIcon,
                              onSelect: setSelectedModalIcon,
                              emptyText: 'Значки не найдены. Выберите .exe с иконкой или измените поисковый запрос.',
                              gridClass: 'grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-2.5 p-1',
                              cardClass: 'aspect-square bg-slate-950/90 p-2.5 flex items-center justify-center',
                              cardStyle: ICON_CHECKER_STYLE as React.CSSProperties | undefined,
                              imgClass: 'max-w-full max-h-full w-full h-full object-contain',
                              alt: 'Icon',
                            },
                          }[modalArtworkTab];

                          if (galleryConfig.items.length === 0) {
                            return (
                              <div className="h-28 flex flex-col items-center justify-center text-slate-500 text-xs text-center p-3">
                                <span>{galleryConfig.emptyText}</span>
                              </div>
                            );
                          }

                          return (
                            <div className={galleryConfig.gridClass}>
                              {galleryConfig.items.map((item) => {
                                const isSelected = galleryConfig.selectedUrl === item.url;
                                return (
                                  <div
                                    key={item.id}
                                    data-artwork-card
                                    onClick={() => galleryConfig.onSelect(isSelected ? null : item.url)}
                                    style={galleryConfig.cardStyle}
                                    className={`group relative rounded-lg overflow-hidden border-2 transition-all cursor-pointer min-w-0 max-w-full ${galleryConfig.cardClass} ${
                                      isSelected
                                        ? 'border-steam-cyan ring-2 ring-steam-cyan/50 shadow-md shadow-cyan-500/30'
                                        : 'border-transparent hover:border-slate-500 opacity-85 hover:opacity-100'
                                    }`}
                                  >
                                    <img
                                      src={item.thumb}
                                      alt={galleryConfig.alt}
                                      className={galleryConfig.imgClass}
                                      onError={() => markArtUrlFailed(item.thumb, modalArtworkTab, item.url)}
                                    />
                                    <span
                                      className={`absolute top-1 left-1 text-[9px] px-1 py-0.2 rounded font-semibold uppercase ${
                                        item.source === 'steam'
                                          ? 'bg-steam-blue text-white'
                                          : item.source === 'exe'
                                            ? 'bg-emerald-600/90 text-white'
                                            : 'bg-amber-600/90 text-white'
                                      }`}
                                    >
                                      {item.source === 'steam' ? 'Steam' : item.source === 'exe' ? 'EXE' : 'SGDB'}
                                    </span>
                                    {isSelected && (
                                      <div className="absolute top-1 right-1 w-5 h-5 rounded-full bg-steam-cyan text-slate-950 flex items-center justify-center shadow">
                                        <Check className="w-3.5 h-3.5 stroke-[3]" />
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          );
                        })()
                      )}
                    </div>

                    {/* Active Selected Artworks Summary Strip */}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 bg-slate-900/40 px-2.5 py-2 rounded-lg border border-steam-border/50 min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <span className="font-semibold text-slate-300 mr-0.5">Выбрано:</span>
                        <span className={`px-2 py-0.5 rounded bg-slate-800/80 text-[10px] ${selectedModalPoster ? 'text-emerald-400 font-medium' : 'text-slate-500'}`}>
                          Постер {selectedModalPoster ? '✓' : '—'}
                        </span>
                        <span className={`px-2 py-0.5 rounded bg-slate-800/80 text-[10px] ${selectedModalBanner ? 'text-emerald-400 font-medium' : 'text-slate-500'}`}>
                          Баннер {selectedModalBanner ? '✓' : '—'}
                        </span>
                        <span className={`px-2 py-0.5 rounded bg-slate-800/80 text-[10px] ${selectedModalHero ? 'text-emerald-400 font-medium' : 'text-slate-500'}`}>
                          Hero {selectedModalHero ? '✓' : '—'}
                        </span>
                        <span className={`px-2 py-0.5 rounded bg-slate-800/80 text-[10px] ${selectedModalLogo ? 'text-emerald-400 font-medium' : 'text-slate-500'}`}>
                          Лого {selectedModalLogo ? '✓' : '—'}
                        </span>
                        <span className={`px-2 py-0.5 rounded bg-slate-800/80 text-[10px] ${selectedModalIcon ? 'text-emerald-400 font-medium' : 'text-slate-500'}`}>
                          Значок {selectedModalIcon ? '✓' : '—'}
                        </span>
                      </div>
                      {(selectedModalPoster || selectedModalBanner || selectedModalHero || selectedModalLogo || selectedModalIcon) && (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedModalPoster(null);
                            setSelectedModalBanner(null);
                            setSelectedModalHero(null);
                            setSelectedModalLogo(null);
                            setSelectedModalIcon(null);
                          }}
                          className="text-[10px] text-rose-400 hover:text-rose-300 cursor-pointer whitespace-nowrap flex-shrink-0"
                        >
                          Сбросить все
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Hint */}
              <div className="p-2.5 rounded-xl bg-steam-blue/10 border border-steam-blue/20 text-[11px] text-slate-300 flex items-start gap-2 min-w-0">
                <Info className="w-4 h-4 text-steam-cyan flex-shrink-0 mt-0.5" />
                <span className="min-w-0">
                  После добавления перезапустите клиент Steam или переключитесь в Game Mode, чтобы новая игра появилась в вашей библиотеке.
                </span>
              </div>

              {/* Actions */}
              <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center sm:justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setSmartModalOpen(false)}
                  className="w-full sm:w-auto px-4 py-2.5 rounded-xl text-xs font-medium text-slate-300 bg-steam-nav hover:bg-steam-cardHover text-center cursor-pointer"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={submittingSmartAdd || !modalAppName.trim() || !modalSelectedExe.trim()}
                  className="w-full sm:w-auto px-5 py-2.5 rounded-xl text-xs font-semibold text-white bg-gradient-to-r from-steam-blue to-steam-cyan hover:from-blue-500 hover:to-cyan-400 shadow-lg shadow-cyan-500/20 disabled:opacity-50 text-center flex items-center justify-center gap-2 cursor-pointer"
                >
                  {submittingSmartAdd ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Создание ярлыка и загрузка обложек...</span>
                    </>
                  ) : (
                    <>
                      <Gamepad2 className="w-4 h-4" />
                      <span>Добавить в Steam и применить обложки</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* Edit Existing Shortcut Modal */}
      {editTarget && typeof document !== 'undefined' && createPortal(
        <div
          onClick={() => !savingEdit && setEditTarget(null)}
          className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-6 bg-black/85 backdrop-blur-md animate-in fade-in duration-200"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-xl max-h-[92vh] flex flex-col my-auto bg-steam-card border border-steam-border/90 rounded-2xl shadow-2xl relative text-left overflow-hidden"
          >
            {/* Header */}
            <div className="p-5 sm:p-6 pb-3 border-b border-steam-border/60 flex items-center justify-between flex-shrink-0">
              <div className="flex items-center gap-3 pr-4 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-steam-blue to-purple-500 flex items-center justify-center text-white shadow-md shadow-blue-500/25 flex-shrink-0">
                  <Edit3 className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-base sm:text-lg font-bold text-white tracking-tight truncate">
                    Редактирование ярлыка Steam
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5 font-mono truncate">
                    AppID: {editTarget.appid || '—'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEditTarget(null)}
                disabled={savingEdit}
                className="text-slate-400 hover:text-white p-1 rounded-lg transition-colors cursor-pointer flex-shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveShortcutEdit} className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-6 space-y-4">
              <div className="min-w-0">
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Название игры (AppName) *
                </label>
                <input
                  type="text"
                  value={editAppName}
                  onChange={(e) => setEditAppName(e.target.value)}
                  placeholder="Название игры в Steam"
                  required
                  className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue"
                />
              </div>

              <div className="min-w-0">
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Параметры запуска (Launch Options)
                </label>
                <input
                  type="text"
                  value={editLaunchOptions}
                  onChange={(e) => setEditLaunchOptions(e.target.value)}
                  placeholder="Например: MANGOHUD=1 gamemoderun %command%"
                  className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-xs sm:text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                />
                <div className="mt-1.5">
                  <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
                    <Terminal className="w-3 h-3 text-steam-cyan flex-shrink-0" />
                    <span>Быстрые пресеты параметров запуска:</span>
                  </div>
                  {renderLaunchPresetsBar(editLaunchOptions, setEditLaunchOptions)}
                </div>
              </div>

              <div className="min-w-0">
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Версия Proton
                </label>
                <select
                  value={editCompatTool}
                  onChange={(e) => setEditCompatTool(e.target.value)}
                  className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 text-sm rounded-xl px-3.5 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue"
                >
                  {renderProtonSelectOptions(editCompatTool)}
                </select>
              </div>

              <div className="min-w-0">
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Исполняемый файл (Exe) *
                </label>
                <input
                  type="text"
                  value={editExe}
                  onChange={(e) => setEditExe(e.target.value)}
                  placeholder="/mnt/game_data/Games/Game/game.exe"
                  required
                  className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-xs sm:text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                />
              </div>

              <div className="min-w-0">
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  Рабочая папка (StartDir)
                </label>
                <input
                  type="text"
                  value={editStartDir}
                  onChange={(e) => setEditStartDir(e.target.value)}
                  placeholder="/mnt/game_data/Games/Game"
                  className="w-full min-w-0 max-w-full bg-steam-nav text-slate-100 placeholder-slate-500 text-xs sm:text-sm rounded-xl px-4 py-2.5 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                />
              </div>

              {/* Shortcut Icon Editor */}
              <div className="p-3.5 rounded-xl bg-steam-nav/80 border border-steam-border space-y-3 min-w-0">
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <label className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                    <ImageIcon className="w-3.5 h-3.5 text-steam-cyan flex-shrink-0" />
                    <span>Значок ярлыка (Icon)</span>
                  </label>
                  {editIconMode !== 'keep' && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditIconMode('keep');
                        setEditIconValue('');
                        setEditPreviewIconFailed(false);
                      }}
                      className="text-[11px] text-slate-400 hover:text-white underline cursor-pointer"
                    >
                      Отменить изменение
                    </button>
                  )}
                </div>

                {(() => {
                  const trimmedVal = editIconValue.trim();
                  let previewSrc: string | null = null;
                  let previewFailed = false;
                  if (editIconMode === 'keep' && editTarget.appid) {
                    previewSrc = `/api/steam/grid-image/${editTarget.appid}?type=icon&t=${iconCacheBust}`;
                    previewFailed = editSavedIconFailed;
                  } else if (editIconMode === 'set' && trimmedVal) {
                    previewSrc = trimmedVal.startsWith('exe:')
                      ? `/api/steam/exe-icon?path=${encodeURIComponent(trimmedVal.slice(4).trim())}`
                      : trimmedVal;
                    previewFailed = editPreviewIconFailed;
                  }

                  const statusText =
                    editIconMode === 'clear'
                      ? 'Значок будет удалён при сохранении'
                      : editIconMode === 'set'
                        ? trimmedVal.startsWith('exe:')
                          ? 'Будет извлечён из .exe при сохранении'
                          : 'Будет загружен по указанной ссылке при сохранении'
                        : previewFailed
                          ? 'Значок не установлен'
                          : 'Текущий сохранённый значок';

                  return (
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className="w-14 h-14 rounded-xl border border-steam-border bg-slate-950/90 p-1.5 flex items-center justify-center flex-shrink-0 overflow-hidden"
                        style={ICON_CHECKER_STYLE}
                      >
                        {previewSrc && !previewFailed ? (
                          <img
                            src={previewSrc}
                            alt="Shortcut Icon"
                            className="w-full h-full object-contain"
                            onError={() => {
                              if (editIconMode === 'keep') {
                                setEditSavedIconFailed(true);
                              } else {
                                setEditPreviewIconFailed(true);
                              }
                            }}
                          />
                        ) : (
                          <ImageIcon className="w-6 h-6 text-slate-600" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div
                          className={`text-xs font-medium truncate ${
                            editIconMode === 'clear'
                              ? 'text-rose-300'
                              : editIconMode === 'set'
                                ? 'text-emerald-300'
                                : previewFailed
                                  ? 'text-slate-400'
                                  : 'text-slate-200'
                          }`}
                        >
                          {statusText}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              const cleanExe = editExe.replace(/^["']+|["']+$/g, '').trim();
                              if (!cleanExe) return;
                              setEditIconMode('set');
                              setEditIconValue(`exe:${cleanExe}`);
                              setEditPreviewIconFailed(false);
                            }}
                            disabled={savingEdit || !editExe.trim().toLowerCase().endsWith('.exe')}
                            title={
                              editExe.trim().toLowerCase().endsWith('.exe')
                                ? 'Извлечь встроенную иконку из .exe'
                                : 'Доступно только для .exe файлов'
                            }
                            className="px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 text-[11px] font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            Взять из .exe
                          </button>
                          <button
                            type="button"
                            onClick={searchEditGridIcons}
                            disabled={savingEdit || loadingEditGridIcons || !editAppName.trim()}
                            className="px-2.5 py-1 rounded-lg bg-steam-blue/20 hover:bg-steam-blue/30 text-steam-cyan border border-steam-blue/30 text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-40"
                          >
                            {loadingEditGridIcons ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Search className="w-3 h-3" />
                            )}
                            <span>SteamGridDB</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditIconMode('clear');
                              setEditIconValue('');
                              setEditPreviewIconFailed(false);
                            }}
                            disabled={savingEdit}
                            className="px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/30 text-[11px] font-medium cursor-pointer disabled:opacity-40"
                          >
                            Очистить
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                <input
                  type="text"
                  value={editIconValue}
                  onChange={(e) => {
                    const val = e.target.value;
                    setEditIconValue(val);
                    setEditPreviewIconFailed(false);
                    setEditIconMode(val.trim() ? 'set' : 'keep');
                  }}
                  placeholder="URL значка (https://...) или exe:/путь/к/игре.exe"
                  className="w-full min-w-0 max-w-full bg-slate-900/80 text-slate-100 placeholder-slate-500 text-xs rounded-lg px-3 py-2 border border-steam-border focus:outline-none focus:border-steam-blue font-mono"
                />

                {editGridPickerOpen && (
                  <div className="pt-2 border-t border-steam-border/60 space-y-2 min-w-0">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
                      <span>Значки SteamGridDB:</span>
                      <button
                        type="button"
                        onClick={() => setEditGridPickerOpen(false)}
                        className="text-slate-400 hover:text-white cursor-pointer"
                      >
                        Скрыть
                      </button>
                    </div>
                    {editGridGames.length > 1 && (
                      <select
                        value={editGridSelectedGameId ?? ''}
                        onChange={(e) => {
                          const gid = Number(e.target.value);
                          if (gid) loadEditGridIconsForGame(gid);
                        }}
                        className="w-full bg-slate-900 text-slate-200 text-xs rounded-lg px-2.5 py-1.5 border border-steam-border focus:outline-none focus:border-steam-blue"
                      >
                        {editGridGames.map((g) => (
                          <option key={g.id} value={g.id}>
                            {g.name}
                          </option>
                        ))}
                      </select>
                    )}
                    {loadingEditGridIcons ? (
                      <div className="py-4 flex items-center justify-center gap-2 text-xs text-slate-400">
                        <Loader2 className="w-4 h-4 animate-spin text-steam-cyan" />
                        <span>Загрузка значков...</span>
                      </div>
                    ) : editGridIcons.length === 0 ? (
                      <div className="py-3 text-center text-[11px] text-slate-500">
                        Значки в SteamGridDB не найдены.
                      </div>
                    ) : (
                      <div className="grid grid-cols-5 sm:grid-cols-6 gap-2 max-h-36 overflow-y-auto p-1">
                        {editGridIcons.map((ic) => {
                          const isSelected = editIconMode === 'set' && editIconValue === ic.url;
                          return (
                            <button
                              key={ic.id}
                              type="button"
                              onClick={() => {
                                setEditIconMode('set');
                                setEditIconValue(ic.url);
                                setEditPreviewIconFailed(false);
                              }}
                              style={ICON_CHECKER_STYLE}
                              className={`aspect-square rounded-lg p-1.5 bg-slate-950/90 border flex items-center justify-center cursor-pointer transition-all ${
                                isSelected
                                  ? 'border-steam-cyan ring-2 ring-steam-cyan/50'
                                  : 'border-steam-border/70 hover:border-slate-500'
                              }`}
                              title="Выбрать значок"
                            >
                              <img src={ic.thumb} alt="Icon" className="w-full h-full object-contain" />
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="p-2.5 rounded-xl bg-steam-blue/10 border border-steam-blue/20 text-[11px] text-slate-300 flex items-start gap-2 min-w-0">
                <Info className="w-4 h-4 text-steam-cyan flex-shrink-0 mt-0.5" />
                <span className="min-w-0">
                  Обновление сохранит существующий AppID и обложки. После сохранения нажмите «Применить в SteamOS» или перезапустите Steam.
                </span>
              </div>

              <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center sm:justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setEditTarget(null)}
                  disabled={savingEdit}
                  className="w-full sm:w-auto px-4 py-2.5 rounded-xl text-xs font-medium text-slate-300 bg-steam-nav hover:bg-steam-cardHover text-center cursor-pointer disabled:opacity-50"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={savingEdit || !editAppName.trim() || !editExe.trim()}
                  className="w-full sm:w-auto px-5 py-2.5 rounded-xl text-xs font-semibold text-white bg-gradient-to-r from-steam-blue to-steam-cyan hover:from-blue-500 hover:to-cyan-400 shadow-lg shadow-cyan-500/20 disabled:opacity-50 text-center flex items-center justify-center gap-2 cursor-pointer"
                >
                  {savingEdit ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Сохранение...</span>
                    </>
                  ) : (
                    <>
                      <Check className="w-4 h-4" />
                      <span>Сохранить изменения</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* Proton Versions Manager Modal */}
      {protonManagerOpen && typeof document !== 'undefined' && createPortal(
        (() => {
          const customProtonVersions = protonVersions.filter((v) => v.source === 'custom');
          const activeSourceReleases =
            protonManagerTab === 'ge' || protonManagerTab === 'cachyos'
              ? protonReleases.filter((r) => r.source === protonManagerTab)
              : [];
          const latestStableForActiveTab =
            protonManagerTab === 'ge' || protonManagerTab === 'cachyos'
              ? activeSourceReleases.find((r) => !r.prerelease) || null
              : null;
          const showOneClickBanner = Boolean(
            (protonManagerTab === 'ge' || protonManagerTab === 'cachyos') &&
              protonSummary?.[protonManagerTab]?.hasUpdate &&
              latestStableForActiveTab &&
              !latestStableForActiveTab.installed
          );

          const jobStageLabel = protonJob
            ? protonJob.status === 'downloading'
              ? 'Скачивание'
              : protonJob.status === 'verifying'
              ? 'Проверка SHA-512'
              : protonJob.status === 'extracting'
              ? 'Распаковка'
              : protonJob.status === 'completed'
              ? 'Завершено'
              : 'Ошибка'
            : '';

          return (
            <div
              onClick={() => setProtonManagerOpen(false)}
              className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-6 bg-black/85 backdrop-blur-md animate-in fade-in duration-200"
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-3xl max-h-[90vh] flex flex-col my-auto bg-steam-card border border-steam-border/90 rounded-2xl shadow-2xl relative text-left overflow-hidden"
              >
                {/* Header */}
                <div className="p-4 sm:p-6 pb-3.5 border-b border-steam-border/60 flex items-center justify-between gap-3 flex-shrink-0">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-steam-blue to-steam-cyan flex items-center justify-center text-white shadow-md shadow-cyan-500/20 flex-shrink-0">
                      <Package className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-base sm:text-lg font-bold text-white tracking-tight truncate">
                        Менеджер версий Proton
                      </h3>
                      <p className="text-xs text-slate-400 mt-0.5 truncate">
                        Установка и обновление GE-Proton и Proton-CachyOS в compatibilitytools.d
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setProtonManagerOpen(false)}
                    className="text-slate-400 hover:text-white p-1.5 rounded-lg transition-colors cursor-pointer flex-shrink-0"
                    aria-label="Закрыть менеджер версий Proton"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                {/* Body */}
                <div className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-6 space-y-4">
                  {/* Active / Recent Download Progress Block */}
                  {protonJob && (
                    <div
                      className={`p-4 rounded-xl border space-y-2.5 ${
                        protonJob.status === 'error'
                          ? 'bg-red-500/10 border-red-500/35'
                          : protonJob.status === 'completed'
                          ? 'bg-emerald-500/10 border-emerald-500/35'
                          : 'bg-steam-blue/10 border-steam-cyan/35'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span
                              className={`text-[11px] font-bold px-2 py-0.5 rounded-md border ${
                                protonJob.status === 'error'
                                  ? 'bg-red-500/20 text-red-300 border-red-500/30'
                                  : protonJob.status === 'completed'
                                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
                                  : 'bg-steam-cyan/20 text-steam-cyan border-steam-cyan/30'
                              }`}
                            >
                              {jobStageLabel}
                            </span>
                            <span className="text-sm font-bold text-white truncate">
                              {protonJob.tag}
                            </span>
                            <span className="text-xs font-mono font-bold text-slate-200 ml-auto sm:ml-0">
                              {Math.round(protonJob.progress)}%
                            </span>
                          </div>
                          <p className="text-xs text-slate-300 mt-1 break-words">
                            {protonJob.status === 'error'
                              ? protonJob.error || protonJob.statusText
                              : protonJob.statusText}
                          </p>
                        </div>

                        {!isProtonJobActive && (
                          <button
                            type="button"
                            onClick={() => setProtonJob(null)}
                            className="text-slate-400 hover:text-white p-1 rounded-lg transition-colors cursor-pointer flex-shrink-0"
                            title="Скрыть карточку статуса"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        )}
                      </div>

                      <div className="w-full h-2 rounded-full bg-steam-nav overflow-hidden border border-steam-border/50">
                        <div
                          className={`h-full transition-all duration-300 ${
                            protonJob.status === 'error'
                              ? 'bg-red-500'
                              : protonJob.status === 'completed'
                              ? 'bg-emerald-400'
                              : 'bg-gradient-to-r from-steam-blue to-steam-cyan'
                          }`}
                          style={{ width: `${Math.min(100, Math.max(0, protonJob.progress))}%` }}
                        />
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 font-mono">
                        <span className="truncate max-w-full">
                          {protonJob.totalBytes > 0
                            ? `${formatBytes(protonJob.downloadedBytes)} / ${formatBytes(protonJob.totalBytes)}`
                            : protonJob.downloadedBytes > 0
                            ? formatBytes(protonJob.downloadedBytes)
                            : protonJob.assetName}
                        </span>
                        {protonJob.status === 'downloading' && protonJob.speedBytesPerSec > 0 && (
                          <span className="text-steam-cyan font-semibold">
                            {(protonJob.speedBytesPerSec / (1024 * 1024)).toFixed(2)} MB/s
                          </span>
                        )}
                      </div>

                      {protonJob.status === 'completed' && (
                        <div className="text-xs text-emerald-300 flex items-center gap-1.5 pt-0.5">
                          <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
                          <span>
                            Установлена версия {protonJob.installedId || protonJob.tag}. Перезапустите Steam, чтобы она применилась!
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Warning if GitHub API returned partial warning */}
                  {protonReleasesWarning && (
                    <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                      <span className="min-w-0 break-words">{protonReleasesWarning}</span>
                    </div>
                  )}

                  {/* Tabs + Controls */}
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2 border-b border-steam-border/70 pb-3">
                      <button
                        type="button"
                        onClick={() => setProtonManagerTab('ge')}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 border transition-colors cursor-pointer ${
                          protonManagerTab === 'ge'
                            ? 'bg-steam-blue text-white border-steam-blue shadow-sm'
                            : 'bg-steam-nav text-slate-300 border-steam-border hover:text-white'
                        }`}
                      >
                        <span>GE-Proton (GloriousEggroll)</span>
                        {protonSummary?.ge.hasUpdate && (
                          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" title="Доступно обновление" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => setProtonManagerTab('cachyos')}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 border transition-colors cursor-pointer ${
                          protonManagerTab === 'cachyos'
                            ? 'bg-steam-blue text-white border-steam-blue shadow-sm'
                            : 'bg-steam-nav text-slate-300 border-steam-border hover:text-white'
                        }`}
                      >
                        <span>Proton-CachyOS</span>
                        {protonSummary?.cachyos.hasUpdate && (
                          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" title="Доступно обновление" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => setProtonManagerTab('installed')}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 border transition-colors cursor-pointer ${
                          protonManagerTab === 'installed'
                            ? 'bg-steam-blue text-white border-steam-blue shadow-sm'
                            : 'bg-steam-nav text-slate-300 border-steam-border hover:text-white'
                        }`}
                      >
                        <span>Установленные ({customProtonVersions.length})</span>
                      </button>
                    </div>

                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                      <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={setInstalledAsDefault}
                          onChange={(e) => setSetInstalledAsDefault(e.target.checked)}
                          className="w-4 h-4 rounded border-steam-border bg-steam-nav text-steam-cyan focus:ring-steam-cyan cursor-pointer"
                        />
                        <span>Сразу сделать версией по умолчанию после установки</span>
                      </label>

                      <button
                        type="button"
                        onClick={() => void fetchProtonReleases(true, false)}
                        disabled={loadingProtonReleases}
                        className="self-start sm:self-auto px-3 py-1.5 rounded-xl bg-steam-nav hover:bg-slate-800 text-slate-200 hover:text-white border border-steam-border text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 text-steam-cyan ${loadingProtonReleases ? 'animate-spin' : ''}`} />
                        <span>Проверить релизы</span>
                      </button>
                    </div>
                  </div>

                  {/* 1-Click Update Banner */}
                  {showOneClickBanner && latestStableForActiveTab && (
                    <div className="p-3.5 sm:p-4 rounded-xl bg-gradient-to-r from-emerald-500/15 via-steam-cyan/10 to-steam-blue/15 border border-emerald-500/35 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
                          <Sparkles className="w-4 h-4 flex-shrink-0" />
                          <span>Рекомендуемое обновление</span>
                        </div>
                        <p className="text-sm text-white mt-0.5 break-words">
                          Доступна новая версия <strong className="font-bold text-emerald-300">{latestStableForActiveTab.tag}</strong>
                          <span className="text-xs text-slate-400 ml-2">({latestStableForActiveTab.sizeFormatted})</span>
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void startProtonInstall(latestStableForActiveTab, true)}
                        disabled={isProtonJobActive || startingProtonInstall}
                        className="w-full sm:w-auto px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-500 to-steam-cyan hover:from-emerald-400 hover:to-cyan-400 text-slate-950 text-xs font-bold shadow-md shadow-emerald-500/20 flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-50 whitespace-nowrap flex-shrink-0"
                      >
                        <Download className="w-4 h-4" />
                        <span>Установить и выбрать по умолчанию</span>
                      </button>
                    </div>
                  )}

                  {/* Releases List OR Installed Custom List */}
                  {protonManagerTab === 'installed' ? (
                    customProtonVersions.length === 0 ? (
                      <div className="py-12 text-center rounded-xl bg-steam-nav/60 border border-steam-border/60 p-6">
                        <Package className="w-10 h-10 text-slate-600 mx-auto mb-2.5" />
                        <p className="text-sm font-semibold text-slate-300">
                          Сторонние сборки Proton не найдены
                        </p>
                        <p className="text-xs text-slate-500 mt-1">
                          Установите GE-Proton или Proton-CachyOS на соседних вкладках, чтобы они появились в compatibilitytools.d.
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {customProtonVersions.map((v) => {
                          const isDefault = v.id === defaultProton;
                          const isDeleting = deletingProtonId === v.id;
                          return (
                            <div
                              key={v.id}
                              className="p-3.5 rounded-xl bg-steam-nav/80 border border-steam-border/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-sm font-bold text-white break-all">{v.name}</span>
                                  {isDefault && (
                                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-steam-cyan/20 text-steam-cyan border border-steam-cyan/35">
                                      По умолчанию
                                    </span>
                                  )}
                                </div>
                                {v.path && (
                                  <p className="text-[11px] text-slate-400 font-mono mt-1 break-all">
                                    {v.path}
                                  </p>
                                )}
                              </div>

                              <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap flex-shrink-0">
                                {!isDefault && (
                                  <button
                                    type="button"
                                    onClick={() => void handleDefaultProtonChange(v.id)}
                                    disabled={savingDefaultProton}
                                    className="px-3 py-1.5 rounded-lg bg-steam-card hover:bg-slate-800 text-slate-200 hover:text-white border border-steam-border text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                                  >
                                    По умолчанию
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteCustomProton(v.id, v.name)}
                                  disabled={isDeleting}
                                  className="px-2.5 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                                  title="Удалить эту сборку из compatibilitytools.d"
                                >
                                  {isDeleting ? (
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  ) : (
                                    <Trash2 className="w-3.5 h-3.5" />
                                  )}
                                  <span>Удалить</span>
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )
                  ) : loadingProtonReleases && activeSourceReleases.length === 0 ? (
                    <div className="py-12 text-center text-slate-400 text-xs">
                      <Loader2 className="w-7 h-7 text-steam-cyan animate-spin mx-auto mb-2.5" />
                      <p>Загрузка списка релизов с GitHub...</p>
                    </div>
                  ) : activeSourceReleases.length === 0 ? (
                    <div className="py-12 text-center rounded-xl bg-steam-nav/60 border border-steam-border/60 p-6">
                      <Package className="w-10 h-10 text-slate-600 mx-auto mb-2.5" />
                      <p className="text-sm font-semibold text-slate-300">Релизы не найдены</p>
                      <p className="text-xs text-slate-500 mt-1">
                        Попробуйте нажать «Проверить релизы», чтобы обновить кэш с GitHub.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {activeSourceReleases.map((release) => {
                        const isDefault = Boolean(
                          release.installed &&
                            release.installedId &&
                            (release.installedId === defaultProton ||
                              release.installedId.toLowerCase() === defaultProton.toLowerCase())
                        );
                        const isDeleting = Boolean(release.installedId && deletingProtonId === release.installedId);
                        const publishedDate = release.publishedAt
                          ? new Date(release.publishedAt).toLocaleDateString('ru-RU', {
                              day: '2-digit',
                              month: 'short',
                              year: 'numeric',
                            })
                          : '';

                        return (
                          <div
                            key={`${release.source}-${release.tag}`}
                            className={`p-3.5 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                              release.installed
                                ? 'bg-emerald-500/5 border-emerald-500/25'
                                : 'bg-steam-nav/80 border-steam-border/80'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-sm font-bold text-white break-all">
                                  {release.name || release.tag}
                                </span>
                                {release.prerelease && (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/35">
                                    Pre-release
                                  </span>
                                )}
                                {release.installed && (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/35">
                                    Установлена
                                  </span>
                                )}
                                {isDefault && (
                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-steam-cyan/20 text-steam-cyan border border-steam-cyan/35">
                                    По умолчанию
                                  </span>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-[11px] text-slate-400">
                                {publishedDate && <span>{publishedDate}</span>}
                                <span className="font-semibold text-slate-300">{release.sizeFormatted}</span>
                                <span className="font-mono text-slate-400 truncate max-w-full">
                                  {release.assetName}
                                </span>
                                {release.htmlUrl && (
                                  <a
                                    href={release.htmlUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 text-steam-cyan hover:underline"
                                  >
                                    <span>GitHub</span>
                                    <ExternalLink className="w-3 h-3" />
                                  </a>
                                )}
                              </div>
                            </div>

                            <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap flex-shrink-0">
                              {!release.installed ? (
                                <button
                                  type="button"
                                  onClick={() => void startProtonInstall(release)}
                                  disabled={isProtonJobActive || startingProtonInstall}
                                  className="w-full sm:w-auto px-3.5 py-1.5 rounded-lg bg-steam-blue hover:bg-blue-500 text-white text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                                >
                                  <Download className="w-3.5 h-3.5" />
                                  <span>Установить</span>
                                </button>
                              ) : (
                                <>
                                  {release.installedId && !isDefault && (
                                    <button
                                      type="button"
                                      onClick={() => void handleDefaultProtonChange(release.installedId!)}
                                      disabled={savingDefaultProton}
                                      className="px-3 py-1.5 rounded-lg bg-steam-card hover:bg-slate-800 text-slate-200 hover:text-white border border-steam-border text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                                    >
                                      По умолчанию
                                    </button>
                                  )}
                                  {release.installedId && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleDeleteCustomProton(release.installedId!, release.tag)
                                      }
                                      disabled={isDeleting}
                                      className="px-2.5 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30 text-xs font-semibold flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                                      title="Удалить эту сборку из compatibilitytools.d"
                                    >
                                      {isDeleting ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <Trash2 className="w-3.5 h-3.5" />
                                      )}
                                      <span>Удалить</span>
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })(),
        document.body
      )}
  </div>
  );
};
