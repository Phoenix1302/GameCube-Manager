import { FastifyInstance } from 'fastify';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execSync, execFileSync, spawn } from 'child_process';
import axios from 'axios';
import { pipeline } from 'stream/promises';
import { settingsQueries } from '../db/index.js';
import { config } from '../config.js';
import { authenticate, getAuthUser } from '../middleware/auth.js';
import {
  parseBinaryVdf,
  serializeBinaryVdf,
  generateSteamAppId,
  SteamShortcut,
} from '../utils/vdf.js';

function getSteamUserdataDir(): string {
  const configured = settingsQueries.get('steam_userdata_path', config.steamUserDataPath);
  if (fs.existsSync(configured)) return configured;
  const internal = toInternalPath(configured);
  if (fs.existsSync(internal)) return internal;

  const hostRoot = settingsQueries.get('host_root', config.hostRoot);
  const candidates: string[] = [
    path.join(hostRoot, 'home/gamecube/.local/share/Steam/userdata'),
    path.join(hostRoot, 'home/gamecube/.steam/steam/userdata'),
    path.join(hostRoot, 'home/deck/.local/share/Steam/userdata'),
    path.join(hostRoot, 'home/deck/.steam/steam/userdata'),
  ];

  try {
    const homeDir = path.join(hostRoot, 'home');
    if (fs.existsSync(homeDir)) {
      const users = fs.readdirSync(homeDir, { withFileTypes: true });
      for (const u of users) {
        if (u.isDirectory()) {
          candidates.push(path.join(homeDir, u.name, '.local/share/Steam/userdata'));
          candidates.push(path.join(homeDir, u.name, '.steam/steam/userdata'));
          candidates.push(path.join(homeDir, u.name, '.var/app/com.valvesoftware.Steam/.local/share/Steam/userdata'));
        }
      }
    }
  } catch {}

  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      try {
        settingsQueries.set('steam_userdata_path', cand);
      } catch {}
      return cand;
    }
  }

  return configured;
}

function getSteamGridDbKey(userId?: number): string {
  if (userId) {
    return settingsQueries.getUserSetting(userId, 'steamgriddb_api_key', config.steamGridDbApiKey).trim();
  }
  return settingsQueries.get('steamgriddb_api_key', config.steamGridDbApiKey).trim();
}

export function toCleanPath(p: string): string {
  if (p.startsWith('/host_root')) {
    const stripped = p.slice('/host_root'.length);
    return stripped.startsWith('/') ? stripped : '/' + stripped;
  }
  return p;
}

export function toInternalPath(p: string): string {
  if (fs.existsSync(p)) return p;
  if (!p.startsWith('/host_root') && fs.existsSync('/host_root' + p)) {
    return '/host_root' + p;
  }
  return p;
}

/**
 * Resolves host desktop user (e.g. 'gamecube') UID/GID when backend runs as root in system container
 */
function resolveSteamUidGid(referenceDir?: string): { uid: number; gid: number } | null {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() !== 0)) {
    return null;
  }
  try {
    let uid = process.env.STEAM_UID ? parseInt(process.env.STEAM_UID, 10) : NaN;
    let gid = process.env.STEAM_GID ? parseInt(process.env.STEAM_GID, 10) : NaN;
    if ((isNaN(uid) || isNaN(gid)) && referenceDir && fs.existsSync(referenceDir)) {
      const st = fs.statSync(referenceDir);
      uid = st.uid;
      gid = st.gid;
    }
    if (isNaN(uid) || isNaN(gid)) {
      const userdata = getSteamUserdataDir();
      const internalUserdata = userdata ? toInternalPath(userdata) : '';
      if (internalUserdata && fs.existsSync(internalUserdata)) {
        const st = fs.statSync(internalUserdata);
        uid = st.uid;
        gid = st.gid;
      }
    }
    if (isNaN(uid) || isNaN(gid)) {
      for (const fallback of ['/host_root/home/gamecube', '/home/gamecube']) {
        if (fs.existsSync(fallback)) {
          const st = fs.statSync(fallback);
          uid = st.uid;
          gid = st.gid;
          break;
        }
      }
    }
    if (!isNaN(uid) && !isNaN(gid) && uid > 0) {
      return { uid, gid };
    }
  } catch {}
  return null;
}

/**
 * Preserves host desktop user (e.g. 'gamecube') ownership when backend runs as root in system container
 */
function preserveSteamOwnership(targetPath: string, referenceDir?: string): void {
  const owner = resolveSteamUidGid(referenceDir);
  if (!owner || !fs.existsSync(targetPath)) {
    return;
  }
  try {
    fs.chownSync(targetPath, owner.uid, owner.gid);
  } catch {}
}

/**
 * Recursively preserves host desktop user ownership on an extracted directory tree
 */
function preserveTreeOwnership(targetPath: string, referenceDir?: string): void {
  const owner = resolveSteamUidGid(referenceDir);
  if (!owner || !fs.existsSync(targetPath)) {
    return;
  }
  try {
    execFileSync('chown', ['-R', `${owner.uid}:${owner.gid}`, targetPath], {
      stdio: 'ignore',
      timeout: 60000,
    });
    return;
  } catch {
    const stack: string[] = [targetPath];
    while (stack.length > 0) {
      const current = stack.pop()!;
      try {
        const lst = fs.lstatSync(current);
        if (lst.isSymbolicLink()) {
          if (typeof fs.lchownSync === 'function') {
            fs.lchownSync(current, owner.uid, owner.gid);
          }
        } else {
          fs.chownSync(current, owner.uid, owner.gid);
          if (lst.isDirectory()) {
            for (const entry of fs.readdirSync(current)) {
              stack.push(path.join(current, entry));
            }
          }
        }
      } catch {}
    }
  }
}

function ensureSteamDirSync(dirPath: string, referenceDir?: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
    preserveSteamOwnership(dirPath, referenceDir);
  }
}

function writeSteamFileSync(filePath: string, data: Buffer | string, referenceDir?: string): void {
  fs.writeFileSync(filePath, data);
  preserveSteamOwnership(filePath, referenceDir);
}

// Set of official Steam / Valve utility & runtime AppIDs to exclude from game list
const STEAM_TOOL_APPIDS = new Set<number>([
  1070560, // Steam Linux Runtime
  1391110, // Steam Linux Runtime 3.0 (sniper)
  1628350, // Steam Linux Runtime 2.0 (soldier)
  228980,  // Steamworks Common Redistributables
  1493710, // Proton Experimental
  2180070, // Proton 8.0
  2805730, // Proton 9.0
  2230260, // Proton Hotfix
  894760,  // Proton 3.7
  961940,  // Proton 4.2
  1054050, // Proton 5.0
  1580130, // Proton 6.3
  1887720, // Proton 7.0
  1826330, // Proton EasyAntiCheat Runtime
  1826340, // Proton BattlEye Runtime
  247080,  // SteamVR
  250820,  // SteamVR
]);

function isTechnicalOrJunk(name?: string, installDir?: string, appId?: number | null): boolean {
  if (appId && STEAM_TOOL_APPIDS.has(appId)) {
    return true;
  }

  const check = (str?: string): boolean => {
    if (!str) return false;
    const lower = str.toLowerCase().trim();
    const squashed = lower.replace(/[\s\-_.]/g, '');

    const junkKeywords = [
      'steamcontrollerconfigs',
      'steamcontroller',
      'steamworks',
      'steamlinuxruntime',
      'linuxruntime',
      'commonredistributables',
      'redistributables',
      'proton',
      'shadercache',
      'directx',
      'vcredist',
      'vc_redist',
      'ue4prereq',
      'ueprereq',
      'oalinst',
      'dotnet',
      'mono',
      'depotcache',
      'sourcemods',
      'steamaudio',
      'workshop',
      '.tools',
      'openvr',
      'steamvr',
      'steamlinux',
      'sniper',
      'soldier',
      'scout',
      'medic',
      'pressurevessel',
      'pressure-vessel',
    ];

    return junkKeywords.some((kw) => squashed.includes(kw) || lower.includes(kw));
  };

  return check(name) || check(installDir);
}

// Well-known popular game titles mapped to official Steam AppIDs for instant cover art
const KNOWN_GAME_APPIDS: Record<string, number> = {
  'dead space (2023)': 1693980,
  'dead space': 1693980,
  'helldivers 2': 553850,
  'helldivers™ 2': 553850,
  'space marine 2': 1943950,
  'warhammer 40,000: space marine 2': 1943950,
  'warhammer 40000 space marine 2': 1943950,
  'metro 2033 redux': 286690,
  'metro last light redux': 287390,
  'metro exodus': 412020,
  'escape the backrooms': 2180100,
  'escapethebackrooms': 2180100,
  'the witcher 3': 292030,
  'the witcher 3: wild hunt': 292030,
  'the witcher 3 wild hunt': 292030,
  'monster hunter: world': 582010,
  'monster hunter world': 582010,
  'warframe': 230410,
  'cyberpunk 2077': 1091500,
  'baldurs gate 3': 1086940,
  "baldur's gate 3": 1086940,
  'elden ring': 1245620,
  'hogwarts legacy': 990080,
  'starfield': 1716740,
  'black myth: wukong': 2358720,
  'black myth wukong': 2358720,
  'forza horizon 5': 1551360,
  'red dead redemption 2': 1174180,
  'grand theft auto v': 271590,
  'gta v': 271590,
  'god of war': 1593500,
  'god of war ragnarok': 2322010,
  'ghost of tsushima': 2215430,
  'spider-man remastered': 1817070,
  'marvel’s spider-man remastered': 1817070,
  'horizon zero dawn': 1151640,
  'horizon forbidden west': 2420110,
  'the last of us part i': 1888930,
  'palworld': 1623730,
  'dota 2': 570,
  'counter-strike 2': 730,
  'team fortress 2': 440,
  'apex legends': 1172470,
  'sifu': 2138710,
  'stardew valley': 413150,
  'hades': 1145360,
  'hades ii': 1145350,
  'lies of p': 1627720,
  'armored core vi': 1888160,
  'resident evil 4': 2050650,
  'resident evil 2': 883710,
  'resident evil 3': 952060,
  'resident evil 7': 418370,
  'resident evil 7 biohazard': 418370,
  'resident evil village': 1196590,
  'atomic heart': 668580,
  'silent hill 2': 2124490,
  's.t.a.l.k.e.r. 2': 1643320,
  'stalker 2': 1643320,
  'kingdom come deliverance ii': 1771300,
  'kingdom come deliverance 2': 1771300,
  'expedition 33': 1903340,
  'clair obscur expedition 33': 1903340,
  'doom the dark ages': 3017860,
  'indianajones': 2677660,
  'indiana jones and the great circle': 2677660,
  'fallout 4': 377160,
  'skyrim special edition': 489830,
  'the elder scrolls v: skyrim': 72850,
  'lego batman': 21000,
  'lego batman: the videogame': 21000,
  'lego batman the videogame': 21000,
  'lego batman 2': 213330,
  'lego batman 2: dc super heroes': 213330,
  'lego batman 2 dc super heroes': 213330,
  'lego batman 3': 313690,
  'lego batman 3: beyond gotham': 313690,
  'lego batman 3 beyond gotham': 313690,
  'lego batman legacy of the dark knight': 21000,
  'batman arkham asylum': 35140,
  'batman arkham city': 200260,
  'batman arkham origins': 209000,
  'batman arkham knight': 208650,
};

export function cleanGameTitle(folderName: string): string {
  if (!folderName) return '';
  let title = folderName
    .replace(/[._]/g, ' ')
    .replace(/-?(InsaneRamZes|DODI|FitGirl|CODEX|RUNE|TENOKE|ElAmigos|SKIDROW|FLT|RELOADED|CPY|GOG|Razor1911|EMPRESS|XATAB|R\.?G\.?\s*Mechanics)\b/gi, '')
    .replace(/\b(Steam[\s\-_]*Rip|Pre[\s\-_]*Installed|Full[\s\-_]*Unlock)\b/gi, '')
    .replace(/\b(Deluxe|Ultimate|Complete|Special|Enhanced|Standard|Definitive|Game of the Year|GOTY|Gold|Premium|Collectors?)\s*(Edition|Edit|Ed)?\b/gi, '')
    .replace(/\b(Build\s*\d+|v\s*\d+(\.\d+)*|Repack|Multi\d+|Portable)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return title || folderName;
}

// Cache Steam Store AppID lookups in memory so repeated /installed-games requests are instant
const steamStoreAppIdCache = new Map<string, number | null>();

async function resolveAppIdAsync(name: string): Promise<number | null> {
  if (!name) return null;
  const syncId = resolveAppIdByName(name);
  if (syncId) return syncId;

  const normalized = cleanGameTitle(name).toLowerCase().trim();
  if (!normalized || normalized.length < 2) return null;

  if (steamStoreAppIdCache.has(normalized)) {
    return steamStoreAppIdCache.get(normalized) ?? null;
  }

  try {
    const res = await axios.get(
      `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(normalized)}&l=english&cc=US`,
      { timeout: 2500 }
    );
    const items: any[] = res.data?.items || [];
    const first = items.find((it) => it?.id && typeof it.id === 'number');
    const resolved = first?.id || null;
    steamStoreAppIdCache.set(normalized, resolved);
    return resolved;
  } catch {
    return null;
  }
}

function resolveAppIdByName(name: string): number | null {
  if (!name) return null;
  const clean = name.toLowerCase().trim().replace(/[®™]/g, '');
  if (KNOWN_GAME_APPIDS[clean]) return KNOWN_GAME_APPIDS[clean];

  const withoutParens = clean.replace(/\s*\([^)]*\)/g, '').trim();
  if (KNOWN_GAME_APPIDS[withoutParens]) return KNOWN_GAME_APPIDS[withoutParens];

  const noPunct = clean.replace(/[:\-_\.]/g, ' ').replace(/\s+/g, ' ').trim();
  if (KNOWN_GAME_APPIDS[noPunct]) return KNOWN_GAME_APPIDS[noPunct];

  const cleanedTitle = cleanGameTitle(name).toLowerCase();
  if (KNOWN_GAME_APPIDS[cleanedTitle]) return KNOWN_GAME_APPIDS[cleanedTitle];

  return null;
}

function parseAcfFile(filePath: string): Record<string, string> {
  try {
    const text = fs.readFileSync(filePath, 'utf-8');
    const result: Record<string, string> = {};
    const lines = text.split(/\r?\n/);
    let depth = 0;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed === '{') {
        depth++;
        continue;
      }
      if (trimmed === '}') {
        depth--;
        continue;
      }

      // Root AppState properties are strictly at depth 1
      if (depth === 1) {
        const match = trimmed.match(/^"([^"]+)"\s+"([^"]*)"/);
        if (match) {
          result[match[1]] = match[2];
        }
      }
    }
    return result;
  } catch {
    return {};
  }
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

export function findSteamLibraryFolders(): string[] {
  const seenClean = new Set<string>();
  const libraries: string[] = [];

  const addLib = (rawPath: string) => {
    if (!rawPath) return;
    let target = '';
    if (fs.existsSync(rawPath)) {
      target = rawPath;
    } else if (fs.existsSync('/host_root' + rawPath)) {
      target = '/host_root' + rawPath;
    } else if (rawPath.startsWith('/host_root') && fs.existsSync(rawPath.replace(/^\/host_root/, ''))) {
      target = rawPath.replace(/^\/host_root/, '');
    }

    if (!target) return;
    const clean = toCleanPath(target).toLowerCase();
    if (!seenClean.has(clean)) {
      seenClean.add(clean);
      libraries.push(target);
    }
  };

// Primary direct mount
  addLib('/mnt/game_data/SteamLibrary');

  // Configured path
  const configured = settingsQueries.get('steam_library_path', '');
  if (configured) addLib(configured);

  // Scan libraryfolders.vdf
  const vdfCandidates = [
    '/host_root/home/gamecube/.local/share/Steam/steamapps/libraryfolders.vdf',
    '/host_root/home/gamecube/.steam/steam/steamapps/libraryfolders.vdf',
    '/home/gamecube/.local/share/Steam/steamapps/libraryfolders.vdf',
    '/host_root/mnt/game_data/SteamLibrary/libraryfolder.vdf',
    '/mnt/game_data/SteamLibrary/libraryfolder.vdf',
  ];

  const userdata = getSteamUserdataDir();
  if (userdata) {
    const steamRoot = path.dirname(userdata);
    vdfCandidates.unshift(path.join(steamRoot, 'steamapps', 'libraryfolders.vdf'));
  }

  for (const vdfPath of vdfCandidates) {
    if (fs.existsSync(vdfPath)) {
      try {
        const content = fs.readFileSync(vdfPath, 'utf-8');
        const pathMatches = content.matchAll(/"path"\s+"([^"]+)"/g);
        for (const m of pathMatches) {
          addLib(m[1]);
        }
      } catch (err) {
        console.warn(`[Steam] Failed to parse libraryfolders at ${vdfPath}:`, err);
      }
    }
  }

  return libraries;
}

export function getCustomGamesDirs(): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();

  const add = (candidate: string) => {
    if (!candidate) return;
    const clean = toCleanPath(candidate).trim();
    if (!clean) return;
    const internal = toInternalPath(clean);
    let target = '';
    if (fs.existsSync(internal)) {
      target = internal;
    } else if (fs.existsSync(clean)) {
      target = clean;
    } else if (fs.existsSync('/host_root' + clean)) {
      target = '/host_root' + clean;
    }

    if (!target) return;
    const cleanKey = toCleanPath(target).toLowerCase();
    if (!seen.has(cleanKey)) {
      seen.add(cleanKey);
      dirs.push(target);
    }
  };

  // 1. Configured custom games path in settings
  const configured = settingsQueries.get('custom_games_path', config.customGamesPath);
  if (configured) add(configured);

  // 2. Default high-speed NVMe Games mount
  add('/mnt/game_data/Games');
  add('/host_root/mnt/game_data/Games');

  // 3. Environment variable if set
  if (process.env.CUSTOM_GAMES_PATH) add(process.env.CUSTOM_GAMES_PATH);

  return dirs;
}

export interface InstalledGameInfo {
  appId: number | null;
  shortcutAppId?: number | null;
  isAddedToSteam?: boolean;
  shortcutExe?: string;
  shortcutStartDir?: string;
  shortcutLaunchOptions?: string;
  shortcutCompatTool?: string;
  name: string;
  installDir: string;
  fullPath: string;
  displayPath: string;
  sizeBytes: number;
  sizeFormatted: string;
  headerImage: string;
  isOfficialSteam: boolean;
  libraryPath: string;
  libraryDisplayPath: string;
  lastUpdated?: string;
}

interface ParsedShortcutEntry extends SteamShortcut {
  cleanExe: string;
  cleanStartDir: string;
  unsignedAppId: number | null;
}

function normalizeMatchPath(rawPath: string): string {
  return toCleanPath(String(rawPath || '').replace(/^["']+|["']+$/g, '').trim())
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function readAllParsedShortcuts(): ParsedShortcutEntry[] {
  const results: ParsedShortcutEntry[] = [];
  const seenKeys = new Set<string>();
  const primary = findSteamUserConfigDir();
  const allDirs = findAllSteamUserConfigDirs();
  const orderedDirs = primary
    ? [primary, ...allDirs.filter((d) => d.userId !== primary.userId)]
    : allDirs;

  const compatMappings = readCompatToolMappings();
  const defaultProton = normalizeCompatTool(
    settingsQueries.get('default_proton_version', 'proton_experimental')
  );

  for (const dir of orderedDirs) {
    if (!fs.existsSync(dir.shortcutsFile)) continue;
    try {
      const buf = fs.readFileSync(dir.shortcutsFile);
      const parsed = parseBinaryVdf(buf);
      const rawShortcuts = parsed.shortcuts || {};
      for (const s of Object.values(rawShortcuts) as SteamShortcut[]) {
        if (!s || (!s.AppName && !s.Exe)) continue;
        const cleanExe = toCleanPath(String(s.Exe || '').replace(/^["']+|["']+$/g, '').trim());
        const cleanStartDir = toCleanPath(String(s.StartDir || '').replace(/^["']+|["']+$/g, '').trim());
        const unsignedAppId = s.appid !== undefined && s.appid !== null ? (Number(s.appid) >>> 0) : null;
        const mappedTool = unsignedAppId !== null ? compatMappings[String(unsignedAppId)] : undefined;
        const resolvedCompatTool =
          mappedTool || (s.compat_tool ? normalizeCompatTool(s.compat_tool) : '') || defaultProton;
        const dedupeKey = `${unsignedAppId ?? ''}_${cleanExe.toLowerCase()}`;
        if (!seenKeys.has(dedupeKey)) {
          seenKeys.add(dedupeKey);
          results.push({
            ...s,
            compat_tool: resolvedCompatTool,
            cleanExe,
            cleanStartDir,
            unsignedAppId,
          });
        }
      }
    } catch {}
  }

  return results;
}

export type GridArtworkType = 'banner' | 'hero' | 'poster' | 'logo' | 'icon';

function findLocalGridArtworkFile(
  appId: number,
  preferredType?: GridArtworkType
): { filePath: string; type: GridArtworkType; mtimeMs: number } | null {
  const numId = Number(appId) >>> 0;
  if (!numId) return null;

  const shortId = String(numId);
  const longId = ((BigInt(numId) << 32n) | 0x02000000n).toString();
  const defaultOrder: GridArtworkType[] = ['banner', 'hero', 'poster', 'logo', 'icon'];
  const typesOrder: GridArtworkType[] = preferredType
    ? [preferredType, ...defaultOrder.filter((t) => t !== preferredType)]
    : defaultOrder;

  const suffixMap: Record<GridArtworkType, string> = {
    banner: '',
    hero: '_hero',
    poster: 'p',
    logo: '_logo',
    icon: '_icon',
  };
  const defaultExts = ['.jpg', '.png', '.jpeg', '.webp'];
  const iconExts = ['.png', '.ico', '.jpg', '.jpeg', '.webp'];

  const primary = findSteamUserConfigDir();
  const allDirs = findAllSteamUserConfigDirs();
  const orderedDirs = primary
    ? [primary, ...allDirs.filter((d) => d.userId !== primary.userId)]
    : allDirs;

  for (const dir of orderedDirs) {
    if (!fs.existsSync(dir.gridDir)) continue;
    for (const type of typesOrder) {
      const suffix = suffixMap[type];
      const exts = type === 'icon' ? iconExts : defaultExts;
      for (const idPrefix of [shortId, longId]) {
        for (const ext of exts) {
          const candidate = path.join(dir.gridDir, `${idPrefix}${suffix}${ext}`);
          try {
            if (fs.existsSync(candidate)) {
              const stat = fs.statSync(candidate);
              if (stat.isFile() && stat.size > 0) {
                return { filePath: candidate, type, mtimeMs: stat.mtimeMs };
              }
            }
          } catch {}
        }
      }
    }
  }

  return null;
}

function getBestGridImageUrlForShortcut(appId: number | null): string {
  if (!appId) return '';
  const found = findLocalGridArtworkFile(appId);
  if (!found) return '';
  const numId = Number(appId) >>> 0;
  return `/api/steam/grid-image/${numId}?type=${found.type}&v=${Math.floor(found.mtimeMs)}`;
}

function buildCustomGameEntry(params: {
  folderName: string;
  gameFullPath: string;
  libDir: string;
  sizeFormatted: string;
  parsedShortcuts: ParsedShortcutEntry[];
}): InstalledGameInfo {
  const { folderName, gameFullPath, libDir, sizeFormatted, parsedShortcuts } = params;
  const displayPath = toCleanPath(gameFullPath);
  const normGamePath = normalizeMatchPath(displayPath);

  const matchedShortcut = parsedShortcuts.find((s) => {
    const normExe = normalizeMatchPath(s.cleanExe);
    const normStart = normalizeMatchPath(s.cleanStartDir);
    if (normStart && (normStart === normGamePath || normStart.startsWith(normGamePath + '/'))) {
      return true;
    }
    if (normExe && (normExe === normGamePath || normExe.startsWith(normGamePath + '/'))) {
      return true;
    }
    return false;
  });

  const cleanedFolderTitle = cleanGameTitle(folderName);
  const displayName = matchedShortcut?.AppName?.trim() || cleanedFolderTitle;
  const shortcutAppId = matchedShortcut?.unsignedAppId ?? null;
  const resolvedAppId =
    (matchedShortcut?.AppName ? resolveAppIdByName(matchedShortcut.AppName) : null) ||
    resolveAppIdByName(folderName) ||
    resolveAppIdByName(cleanedFolderTitle);

  const localGridUrl = getBestGridImageUrlForShortcut(shortcutAppId);
  const headerImage =
    localGridUrl ||
    (resolvedAppId ? `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${resolvedAppId}/header.jpg` : '');

  return {
    appId: resolvedAppId,
    shortcutAppId,
    isAddedToSteam: Boolean(matchedShortcut),
    shortcutExe: matchedShortcut?.cleanExe || undefined,
    shortcutStartDir: matchedShortcut?.cleanStartDir || undefined,
    shortcutLaunchOptions: matchedShortcut?.LaunchOptions || undefined,
    shortcutCompatTool: matchedShortcut?.compat_tool || undefined,
    name: displayName,
    installDir: folderName,
    fullPath: gameFullPath,
    displayPath,
    sizeBytes: 0,
    sizeFormatted,
    headerImage,
    isOfficialSteam: false,
    libraryPath: libDir,
    libraryDisplayPath: toCleanPath(libDir),
  };
}

export function scanInstalledGames(): { libraries: Array<{ path: string; displayPath: string; gamesCount: number }>; games: InstalledGameInfo[] } {
  const libraryDirs = findSteamLibraryFolders();
  const parsedShortcuts = readAllParsedShortcuts();
  const allGames: InstalledGameInfo[] = [];
  const librariesSummary: Array<{ path: string; displayPath: string; gamesCount: number }> = [];
  const seenGameKeys = new Set<string>();

  for (const libDir of libraryDirs) {
    const steamappsDir = path.join(libDir, 'steamapps');
    const commonDir = path.join(steamappsDir, 'common');
    let libGameCount = 0;

    const matchedCommonDirs = new Set<string>();

    // 1. Read appmanifest_*.acf files if steamapps exists
    if (fs.existsSync(steamappsDir)) {
      try {
        const files = fs.readdirSync(steamappsDir);
        for (const file of files) {
          if (file.startsWith('appmanifest_') && file.endsWith('.acf')) {
            const manifestPath = path.join(steamappsDir, file);
            const data = parseAcfFile(manifestPath);
            const appId = data['appid'] ? parseInt(data['appid'], 10) : null;
            const name = data['name'] || data['installdir'];
            const installDir = data['installdir'];
            const sizeBytes = data['SizeOnDisk'] ? parseInt(data['SizeOnDisk'], 10) : 0;
            const lastUpdated = data['LastUpdated'];

            if (installDir && !isTechnicalOrJunk(name, installDir, appId)) {
              matchedCommonDirs.add(installDir.toLowerCase());
              matchedCommonDirs.add(installDir.toLowerCase().replace(/[\s\-_]/g, ''));

              const gameFullPath = path.join(commonDir, installDir);
              const exists = fs.existsSync(gameFullPath);

              if (exists || sizeBytes > 0) {
                const uniqueKey = appId ? `steam_${appId}` : `dir_${installDir.toLowerCase()}`;
                if (!seenGameKeys.has(uniqueKey)) {
                  seenGameKeys.add(uniqueKey);
                  libGameCount++;
                  allGames.push({
                    appId,
                    name: name || installDir,
                    installDir,
                    fullPath: gameFullPath,
                    displayPath: toCleanPath(gameFullPath),
                    sizeBytes,
                    sizeFormatted: formatBytes(sizeBytes),
                    headerImage: appId ? `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg` : '',
                    isOfficialSteam: true,
                    libraryPath: libDir,
                    libraryDisplayPath: toCleanPath(libDir),
                    lastUpdated,
                  });
                }
              }
            }
          }
        }
      } catch (err) {
        console.warn(`[Steam] Error reading manifests in ${steamappsDir}:`, err);
      }
    }

    // 2. Scan commonDir for folders that weren't in manifests (custom/pirated games)
    if (fs.existsSync(commonDir)) {
      try {
        const entries = fs.readdirSync(commonDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const folderName = entry.name;
            if (isTechnicalOrJunk(folderName, folderName)) continue;

            const normalizedFolder = folderName.toLowerCase();
            const squashedFolder = normalizedFolder.replace(/[\s\-_]/g, '');

            if (!matchedCommonDirs.has(normalizedFolder) && !matchedCommonDirs.has(squashedFolder)) {
              const gameFullPath = path.join(commonDir, folderName);
              const entryObj = buildCustomGameEntry({
                folderName,
                gameFullPath,
                libDir,
                sizeFormatted: 'Локальная папка',
                parsedShortcuts,
              });
              const uniqueKey = `dir_${toCleanPath(gameFullPath).toLowerCase()}`;

              if (!seenGameKeys.has(uniqueKey)) {
                seenGameKeys.add(uniqueKey);
                libGameCount++;
                allGames.push(entryObj);
              }
            }
          }
        }
      } catch (err) {
        console.warn(`[Steam] Error scanning common dir in ${commonDir}:`, err);
      }
    }

    librariesSummary.push({
      path: libDir,
      displayPath: toCleanPath(libDir),
      gamesCount: libGameCount,
    });
  }

  // 3. Scan Custom Games Directories (Default: /mnt/game_data/Games)
  const customDirs = getCustomGamesDirs();
  for (const customDir of customDirs) {
    let customGameCount = 0;
    if (fs.existsSync(customDir)) {
      try {
        const entries = fs.readdirSync(customDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const folderName = entry.name;
            if (isTechnicalOrJunk(folderName, folderName)) continue;

            const gameFullPath = path.join(customDir, folderName);
            const uniqueKey = `custom_${toCleanPath(gameFullPath).toLowerCase()}`;

            if (!seenGameKeys.has(uniqueKey)) {
              seenGameKeys.add(uniqueKey);
              customGameCount++;
              allGames.push(
                buildCustomGameEntry({
                  folderName,
                  gameFullPath,
                  libDir: customDir,
                  sizeFormatted: 'Сторонняя игра',
                  parsedShortcuts,
                })
              );
            }
          }
        }
      } catch (err) {
        console.warn(`[Steam] Error scanning custom games dir in ${customDir}:`, err);
      }
    }

    const cleanCustom = toCleanPath(customDir);
    if (!librariesSummary.some((l) => l.displayPath.toLowerCase() === cleanCustom.toLowerCase())) {
      librariesSummary.push({
        path: customDir,
        displayPath: cleanCustom,
        gamesCount: customGameCount,
      });
    }
  }

  // Sort games by name
  allGames.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  return {
    libraries: librariesSummary,
    games: allGames,
  };
}

export interface SteamUserConfigDir {
  userId: string;
  userDir: string;
  configDir: string;
  gridDir: string;
  shortcutsFile: string;
}

export function findAllSteamUserConfigDirs(): SteamUserConfigDir[] {
  const rawUserdataDir = getSteamUserdataDir();
  const internalUserdataDir = toInternalPath(rawUserdataDir);
  if (!fs.existsSync(internalUserdataDir)) {
    return [];
  }

  const entries = fs.readdirSync(internalUserdataDir, { withFileTypes: true });
  // Filter numeric directories
  const numericDirs = entries.filter((e) => e.isDirectory() && /^\d+$/.test(e.name));
  // Prefer real user IDs (!== '0')
  const nonZero = numericDirs.filter((e) => e.name !== '0');
  const targetDirs = nonZero.length > 0 ? nonZero : numericDirs;

  return targetDirs.map((e) => {
    const userDir = path.join(internalUserdataDir, e.name);
    const configDir = path.join(userDir, 'config');
    const gridDir = path.join(configDir, 'grid');
    const shortcutsFile = path.join(configDir, 'shortcuts.vdf');
    return {
      userId: e.name,
      userDir,
      configDir,
      gridDir,
      shortcutsFile,
    };
  });
}

/**
 * Finds the most active valid Steam user ID directory under Steam userdata
 */
function findSteamUserConfigDir(): SteamUserConfigDir | null {
  const allDirs = findAllSteamUserConfigDirs();
  if (allDirs.length === 0) {
    return null;
  }

  // Sort by most recently modified localconfig.vdf or user directory
  allDirs.sort((a, b) => {
    let mtimeA = 0;
    let mtimeB = 0;
    try {
      const fA = path.join(a.configDir, 'localconfig.vdf');
      mtimeA = fs.existsSync(fA) ? fs.statSync(fA).mtimeMs : fs.statSync(a.userDir).mtimeMs;
    } catch {}
    try {
      const fB = path.join(b.configDir, 'localconfig.vdf');
      mtimeB = fs.existsSync(fB) ? fs.statSync(fB).mtimeMs : fs.statSync(b.userDir).mtimeMs;
    } catch {}
    return mtimeB - mtimeA;
  });

  return allDirs[0];
}

export function normalizeCompatTool(tool?: string): string {
  if (!tool || !tool.trim()) return 'proton_experimental';
  const trimmed = tool.trim();
  const lower = trimmed.toLowerCase();

  const exactOfficialMap: Record<string, string> = {
    'proton_experimental': 'proton_experimental',
    'proton - experimental': 'proton_experimental',
    'proton experimental': 'proton_experimental',
    'proton_hotfix': 'proton_hotfix',
    'proton hotfix': 'proton_hotfix',
    'proton - hotfix': 'proton_hotfix',
    'proton_10': 'proton_10',
    'proton 10': 'proton_10',
    'proton 10.0': 'proton_10',
    'proton - 10.0': 'proton_10',
    'proton_9': 'proton_9',
    'proton 9': 'proton_9',
    'proton 9.0': 'proton_9',
    'proton - 9.0': 'proton_9',
    'proton_8': 'proton_8',
    'proton 8': 'proton_8',
    'proton 8.0': 'proton_8',
    'proton - 8.0': 'proton_8',
    'proton_7': 'proton_7',
    'proton 7': 'proton_7',
    'proton 7.0': 'proton_7',
    'proton - 7.0': 'proton_7',
  };

  if (exactOfficialMap[lower]) {
    return exactOfficialMap[lower];
  }

  // Keep third-party / custom compatibility tools untouched (GE-Proton, Proton-CachyOS, Wine-GE, Kron4ek, Proton-EM, etc.)
  const isThirdParty = /(?:ge|cachy|wine|kron4ek|\bem\b|em-|_em|tkg|umu|ulwgl|steamtinker|luxtorpeda|boxtron|roberta)/i.test(lower);
  if (isThirdParty) {
    return trimmed;
  }

  if (/^proton[\s_-]+experimental\b/i.test(lower)) return 'proton_experimental';
  if (/^proton[\s_-]+hotfix\b/i.test(lower)) return 'proton_hotfix';
  if (/^proton[\s_-]+10(?:\.\d+)?(?:\s*\(.*\))?$/i.test(lower)) return 'proton_10';
  if (/^proton[\s_-]+9(?:\.\d+)?(?:\s*\(.*\))?$/i.test(lower)) return 'proton_9';
  if (/^proton[\s_-]+8(?:\.\d+)?(?:\s*\(.*\))?$/i.test(lower)) return 'proton_8';
  if (/^proton[\s_-]+7(?:\.\d+)?(?:\s*\(.*\))?$/i.test(lower)) return 'proton_7';

  return trimmed;
}

export interface ProtonVersionInfo {
  id: string;
  name: string;
  source: 'custom' | 'official' | 'builtin';
  path?: string;
}

function addUniqueExistingDir(rawDir: string, seenRealPaths: Set<string>, out: string[]): void {
  if (!rawDir) return;
  try {
    if (!fs.existsSync(rawDir)) return;
    const real = fs.realpathSync(rawDir);
    const stat = fs.statSync(real);
    if (!stat.isDirectory()) return;
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (!seenRealPaths.has(key)) {
      seenRealPaths.add(key);
      out.push(real);
    }
  } catch {}
}

/**
 * Extracts the inner body of a named KeyValues VDF block ("<sectionName>" { ... }),
 * handling quoted strings, escapes, comments, and nested braces.
 */
function extractVdfSectionBody(content: string, sectionName: string): string | null {
  const targetLower = sectionName.toLowerCase();
  const len = content.length;
  let i = 0;

  const skipWhitespaceAndComments = () => {
    while (i < len) {
      const ch = content[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++;
      } else if (ch === '/' && content[i + 1] === '/') {
        while (i < len && content[i] !== '\n') i++;
      } else {
        break;
      }
    }
  };

  const readQuoted = (): string => {
    i++; // skip opening "
    let val = '';
    while (i < len) {
      const ch = content[i];
      if (ch === '\\' && i + 1 < len) {
        val += content[i + 1];
        i += 2;
      } else if (ch === '"') {
        i++;
        break;
      } else {
        val += ch;
        i++;
      }
    }
    return val;
  };

  while (i < len) {
    skipWhitespaceAndComments();
    if (i >= len) break;

    if (content[i] === '"') {
      const key = readQuoted();
      skipWhitespaceAndComments();
      if (key.toLowerCase() === targetLower && content[i] === '{') {
        i++; // skip opening {
        const bodyStart = i;
        let depth = 1;
        while (i < len && depth > 0) {
          const ch = content[i];
          if (ch === '"') {
            readQuoted();
          } else if (ch === '/' && content[i + 1] === '/') {
            while (i < len && content[i] !== '\n') i++;
          } else if (ch === '{') {
            depth++;
            i++;
          } else if (ch === '}') {
            depth--;
            if (depth === 0) {
              return content.slice(bodyStart, i);
            }
            i++;
          } else {
            i++;
          }
        }
        return null;
      }
    } else {
      i++;
    }
  }

  return null;
}

/**
 * Iterates top-level sub-blocks ("<key>" { ... }) inside a VDF section body.
 */
function parseVdfSubBlocks(sectionBody: string): Array<{ key: string; body: string }> {
  const blocks: Array<{ key: string; body: string }> = [];
  const len = sectionBody.length;
  let i = 0;

  const skipWhitespaceAndComments = () => {
    while (i < len) {
      const ch = sectionBody[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++;
      } else if (ch === '/' && sectionBody[i + 1] === '/') {
        while (i < len && sectionBody[i] !== '\n') i++;
      } else {
        break;
      }
    }
  };

  const readQuoted = (): string => {
    i++; // skip opening "
    let val = '';
    while (i < len) {
      const ch = sectionBody[i];
      if (ch === '\\' && i + 1 < len) {
        val += sectionBody[i + 1];
        i += 2;
      } else if (ch === '"') {
        i++;
        break;
      } else {
        val += ch;
        i++;
      }
    }
    return val;
  };

  while (i < len) {
    skipWhitespaceAndComments();
    if (i >= len) break;

    if (sectionBody[i] !== '"') {
      i++;
      continue;
    }

    const key = readQuoted();
    skipWhitespaceAndComments();

    if (sectionBody[i] === '"') {
      // Top-level scalar key-value pair, skip value
      readQuoted();
    } else if (sectionBody[i] === '{') {
      i++; // skip opening {
      const bodyStart = i;
      let depth = 1;
      while (i < len && depth > 0) {
        const ch = sectionBody[i];
        if (ch === '"') {
          readQuoted();
        } else if (ch === '/' && sectionBody[i + 1] === '/') {
          while (i < len && sectionBody[i] !== '\n') i++;
        } else if (ch === '{') {
          depth++;
          i++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            blocks.push({ key, body: sectionBody.slice(bodyStart, i) });
            i++;
            break;
          }
          i++;
        } else {
          i++;
        }
      }
    }
  }

  return blocks;
}

function parseCompatibilityToolVdf(vdfPath: string): Array<{ id: string; displayName?: string }> {
  try {
    if (!fs.existsSync(vdfPath)) return [];
    const content = fs.readFileSync(vdfPath, 'utf-8');
    const compatToolsBody = extractVdfSectionBody(content, 'compat_tools');
    if (!compatToolsBody) return [];

    const tools: Array<{ id: string; displayName?: string }> = [];
    for (const block of parseVdfSubBlocks(compatToolsBody)) {
      const id = block.key.trim();
      if (!id) continue;
      const displayMatch = block.body.match(/"display_name"\s+"([^"]*)"/i);
      const displayName = displayMatch?.[1]?.trim() || undefined;
      tools.push({ id, displayName });
    }
    return tools;
  } catch {
    return [];
  }
}

function collectSteamHomeUsers(): string[] {
  const hostRoot = settingsQueries.get('host_root', config.hostRoot);
  const homeUsers: string[] = [];
  const seenHomeUsers = new Set<string>();
  const homeRoots = new Set<string>([
    path.join(hostRoot, 'home'),
    '/host_root/home',
    ...(config.isWindows ? [] : ['/home']),
  ]);
  for (const hRoot of homeRoots) {
    try {
      if (!fs.existsSync(hRoot)) continue;
      const entries = fs.readdirSync(hRoot, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory() || e.isSymbolicLink()) {
          addUniqueExistingDir(path.join(hRoot, e.name), seenHomeUsers, homeUsers);
        }
      }
    } catch {}
  }
  return homeUsers;
}

function getUserCompatToolsCandidates(): { steamRoot: string; candidates: string[]; homeUsers: string[] } {
  const hostRoot = settingsQueries.get('host_root', config.hostRoot);
  const rawUserdata = getSteamUserdataDir();
  const internalUserdata = rawUserdata ? toInternalPath(rawUserdata) : '';
  const steamRoot = internalUserdata ? path.dirname(internalUserdata) : '';
  const homeUsers = collectSteamHomeUsers();

  const candidates: string[] = [];
  if (steamRoot) {
    candidates.push(path.join(steamRoot, 'compatibilitytools.d'));
  }

  candidates.push(
    path.join(hostRoot, 'home/gamecube/.local/share/Steam/compatibilitytools.d'),
    path.join(hostRoot, 'home/gamecube/.steam/steam/compatibilitytools.d'),
    path.join(hostRoot, 'home/gamecube/.steam/root/compatibilitytools.d'),
    '/host_root/home/gamecube/.local/share/Steam/compatibilitytools.d',
    '/host_root/home/gamecube/.steam/steam/compatibilitytools.d',
    path.join(hostRoot, 'home/deck/.local/share/Steam/compatibilitytools.d'),
    path.join(hostRoot, 'home/deck/.steam/steam/compatibilitytools.d')
  );

  if (!config.isWindows) {
    candidates.push(
      '/home/gamecube/.local/share/Steam/compatibilitytools.d',
      '/home/gamecube/.steam/steam/compatibilitytools.d'
    );
  }

  for (const userHome of homeUsers) {
    candidates.push(
      path.join(userHome, '.local/share/Steam/compatibilitytools.d'),
      path.join(userHome, '.steam/steam/compatibilitytools.d'),
      path.join(userHome, '.steam/root/compatibilitytools.d'),
      path.join(userHome, '.var/app/com.valvesoftware.Steam/.local/share/Steam/compatibilitytools.d')
    );
  }

  return { steamRoot, candidates, homeUsers };
}

function getExistingUserCompatToolsDirs(): string[] {
  const { candidates } = getUserCompatToolsCandidates();
  const compatDirs: string[] = [];
  const seenCompatDirs = new Set<string>();
  for (const cand of candidates) {
    addUniqueExistingDir(cand, seenCompatDirs, compatDirs);
  }
  return compatDirs;
}

export function getTargetCompatToolsDir(): string {
  const { steamRoot, candidates } = getUserCompatToolsCandidates();
  const existing = getExistingUserCompatToolsDirs();
  if (existing.length > 0) {
    return existing[0];
  }

  const hostRoot = settingsQueries.get('host_root', config.hostRoot);
  const fallbackDir =
    steamRoot && (fs.existsSync(steamRoot) || fs.existsSync(path.dirname(steamRoot)))
      ? path.join(steamRoot, 'compatibilitytools.d')
      : candidates.find((cand) => fs.existsSync(path.dirname(cand))) ||
        path.join(hostRoot, 'home/gamecube/.local/share/Steam/compatibilitytools.d');

  ensureSteamDirSync(fallbackDir, steamRoot || path.dirname(fallbackDir));
  try {
    return fs.realpathSync(fallbackDir);
  } catch {
    return fallbackDir;
  }
}

export function scanAvailableProtonVersions(): ProtonVersionInfo[] {
  const results: ProtonVersionInfo[] = [];
  const seenIds = new Set<string>();
  const { homeUsers } = getUserCompatToolsCandidates();

  // 1. Scan custom compatibilitytools.d directories (GE-Proton, Proton-CachyOS, etc.)
  const compatDirs: string[] = getExistingUserCompatToolsDirs();
  const seenCompatDirs = new Set<string>(
    compatDirs.map((d) => (process.platform === 'win32' ? d.toLowerCase() : d))
  );

  addUniqueExistingDir('/host_root/usr/share/steam/compatibilitytools.d', seenCompatDirs, compatDirs);
  addUniqueExistingDir('/host_root/usr/local/share/steam/compatibilitytools.d', seenCompatDirs, compatDirs);
  if (!config.isWindows) {
    addUniqueExistingDir('/usr/share/steam/compatibilitytools.d', seenCompatDirs, compatDirs);
    addUniqueExistingDir('/usr/local/share/steam/compatibilitytools.d', seenCompatDirs, compatDirs);
  }

  for (const compatDir of compatDirs) {
    try {
      const entries = fs.readdirSync(compatDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const subDir = path.join(compatDir, entry.name);
        try {
          if (!entry.isDirectory() && !(entry.isSymbolicLink() && fs.statSync(subDir).isDirectory())) {
            continue;
          }
        } catch {
          continue;
        }

        const vdfPath = path.join(subDir, 'compatibilitytool.vdf');
        const vdfTools = parseCompatibilityToolVdf(vdfPath);

        if (vdfTools.length > 0) {
          for (const t of vdfTools) {
            if (!seenIds.has(t.id)) {
              seenIds.add(t.id);
              results.push({
                id: t.id,
                name: t.displayName || t.id,
                source: 'custom',
                path: toCleanPath(subDir),
              });
            }
          }
        } else {
          const hasProtonBin = fs.existsSync(path.join(subDir, 'proton'));
          const hasManifest = fs.existsSync(path.join(subDir, 'toolmanifest.vdf'));
          if (hasProtonBin || hasManifest) {
            const id = entry.name.trim();
            if (id && !seenIds.has(id)) {
              seenIds.add(id);
              results.push({
                id,
                name: id,
                source: 'custom',
                path: toCleanPath(subDir),
              });
            }
          }
        }
      }
    } catch {}
  }

  // 2. Scan official Steam Proton installations in steamapps/common
  const commonDirs: string[] = [];
  const seenCommonDirs = new Set<string>();

  for (const libDir of findSteamLibraryFolders()) {
    addUniqueExistingDir(path.join(libDir, 'steamapps', 'common'), seenCommonDirs, commonDirs);
  }
  for (const userHome of homeUsers) {
    addUniqueExistingDir(path.join(userHome, '.local/share/Steam/steamapps/common'), seenCommonDirs, commonDirs);
  }

  for (const commonDir of commonDirs) {
    try {
      const entries = fs.readdirSync(commonDir, { withFileTypes: true });
      for (const entry of entries) {
        const folderName = entry.name;
        const lower = folderName.toLowerCase();
        if (!lower.startsWith('proton')) continue;
        if (lower.includes('easyanticheat') || lower.includes('battleye')) continue;

        const fullDir = path.join(commonDir, folderName);
        try {
          if (!entry.isDirectory() && !(entry.isSymbolicLink() && fs.statSync(fullDir).isDirectory())) {
            continue;
          }
        } catch {
          continue;
        }

        const hasProtonBin = fs.existsSync(path.join(fullDir, 'proton'));
        const vdfPath = path.join(fullDir, 'compatibilitytool.vdf');
        const hasVdf = fs.existsSync(vdfPath);
        if (!hasProtonBin && !hasVdf) continue;

        let id = '';
        let name = '';

        if (lower.includes('experimental')) {
          id = 'proton_experimental';
          name = 'Proton Experimental';
        } else if (lower.includes('hotfix')) {
          id = 'proton_hotfix';
          name = 'Proton Hotfix';
        } else if (/^proton[\s_-]+10\b/i.test(lower)) {
          id = 'proton_10';
          name = 'Proton 10.0';
        } else if (/^proton[\s_-]+9\b/i.test(lower)) {
          id = 'proton_9';
          name = 'Proton 9.0';
        } else if (/^proton[\s_-]+8\b/i.test(lower)) {
          id = 'proton_8';
          name = 'Proton 8.0';
        } else if (/^proton[\s_-]+7\b/i.test(lower)) {
          id = 'proton_7';
          name = 'Proton 7.0';
        } else {
          const vdfTools = parseCompatibilityToolVdf(vdfPath);
          if (vdfTools.length > 0) {
            id = vdfTools[0].id;
            name = vdfTools[0].displayName || folderName;
          } else {
            id = normalizeCompatTool(folderName);
            name = folderName;
          }
        }

        if (id && !seenIds.has(id)) {
          seenIds.add(id);
          results.push({
            id,
            name,
            source: 'official',
            path: toCleanPath(fullDir),
          });
        }
      }
    } catch {}
  }

  // 3. Builtin fallback set (guarantee proton_experimental is always present)
  const builtinFallbacks: ProtonVersionInfo[] = [
    { id: 'proton_experimental', name: 'Proton Experimental', source: 'builtin' },
    { id: 'proton_hotfix', name: 'Proton Hotfix', source: 'builtin' },
    { id: 'proton_10', name: 'Proton 10.0', source: 'builtin' },
    { id: 'proton_9', name: 'Proton 9.0', source: 'builtin' },
    { id: 'proton_8', name: 'Proton 8.0', source: 'builtin' },
  ];

  if (!seenIds.has('proton_experimental')) {
    for (const b of builtinFallbacks) {
      if (!seenIds.has(b.id)) {
        seenIds.add(b.id);
        results.push(b);
      }
    }
  }

  // 4. Sort: custom (natural descending) -> official -> builtin
  const sourceOrder: Record<ProtonVersionInfo['source'], number> = {
    custom: 0,
    official: 1,
    builtin: 2,
  };
  const officialOrder: Record<string, number> = {
    proton_experimental: 0,
    proton_hotfix: 1,
    proton_10: 2,
    proton_9: 3,
    proton_8: 4,
    proton_7: 5,
  };

  results.sort((a, b) => {
    const sDiff = sourceOrder[a.source] - sourceOrder[b.source];
    if (sDiff !== 0) return sDiff;

    if (a.source === 'custom') {
      return b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' });
    }

    const oA = officialOrder[a.id] ?? 99;
    const oB = officialOrder[b.id] ?? 99;
    if (oA !== oB) return oA - oB;
    return b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  return results;
}

export function readCompatToolMappings(): Record<string, string> {
  const mappings: Record<string, string> = {};
  const files = getSteamConfigFiles();

  // Sort oldest -> newest by mtime so the most recently updated Steam config wins
  const orderedFiles = [...files].sort((a, b) => {
    try {
      return fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs;
    } catch {
      return 0;
    }
  });

  for (const file of orderedFiles) {
    try {
      const content = fs.readFileSync(file, 'utf-8');
      const mappingBody = extractVdfSectionBody(content, 'CompatToolMapping');
      if (!mappingBody) continue;

      for (const appBlock of parseVdfSubBlocks(mappingBody)) {
        const rawAppId = appBlock.key.trim();
        if (!rawAppId) continue;

        const nameMatch = appBlock.body.match(/"name"\s+"([^"]*)"/i);
        const rawToolName = nameMatch?.[1]?.trim();
        if (!rawToolName) continue;

        const normalizedTool = normalizeCompatTool(rawToolName);
        mappings[rawAppId] = normalizedTool;
        if (/^-?\d+$/.test(rawAppId)) {
          const unsignedKey = String(Number(rawAppId) >>> 0);
          mappings[unsignedKey] = normalizedTool;
        }
      }
    } catch {}
  }

  return mappings;
}

function getSteamConfigFiles(): string[] {
  const rawUserdataDir = getSteamUserdataDir();
  const internalUserdata = toInternalPath(rawUserdataDir);
  const internalSteamDir = path.dirname(internalUserdata);

  const files = new Set<string>();

  // Global config.vdf
  files.add(path.join(internalSteamDir, 'config', 'config.vdf'));
  files.add('/host_root/home/gamecube/.local/share/Steam/config/config.vdf');
  files.add('/host_root/home/gamecube/.steam/steam/config/config.vdf');
  files.add('/home/gamecube/.local/share/Steam/config/config.vdf');
  files.add('/host_root/home/deck/.local/share/Steam/config/config.vdf');

  // User-specific config and localconfig
  const allUserDirs = findAllSteamUserConfigDirs();
  for (const u of allUserDirs) {
    files.add(path.join(u.configDir, 'localconfig.vdf'));
    files.add(path.join(u.configDir, 'config.vdf'));
  }

  return Array.from(files).filter((f) => fs.existsSync(f));
}

function updateCompatToolInVdf(filePath: string, appId: number, toolName: string) {
  try {
    let content = fs.readFileSync(filePath, 'utf-8');
    const appIdStr = String(appId);

    // Global cleanup of invalid display names in existing CompatToolMapping
    content = content.replace(/"name"\s+"Proton Experimental"/g, '"name"\t\t"proton_experimental"');
    content = content.replace(/"name"\s+"Proton 10\.0"/g, '"name"\t\t"proton_10"');
    content = content.replace(/"name"\s+"Proton 9\.0"/g, '"name"\t\t"proton_9"');
    content = content.replace(/"name"\s+"Proton 8\.0"/g, '"name"\t\t"proton_8"');
    content = content.replace(/"name"\s+"Proton 7\.0"/g, '"name"\t\t"proton_7"');
    content = content.replace(/"name"\s+"Proton Hotfix"/g, '"name"\t\t"proton_hotfix"');

    // 1. If this appId already exists in a CompatToolMapping entry, update its "name" property (stay within its { ... } block)
    const appRegex = new RegExp(`("${appIdStr}"\\s*\\{[^}]*?"name"\\s+")[^"]*(")`);
    if (appRegex.test(content)) {
      content = content.replace(appRegex, `$1${toolName}$2`);
      fs.writeFileSync(filePath, content, 'utf-8');
      return;
    }

    // 2. Otherwise insert new entry into CompatToolMapping
    const newEntry = `\n\t\t\t\t\t"${appIdStr}"\n\t\t\t\t\t{\n\t\t\t\t\t\t"name"\t\t"${toolName}"\n\t\t\t\t\t\t"config"\t\t""\n\t\t\t\t\t\t"priority"\t\t"250"\n\t\t\t\t\t}`;

    if (/"CompatToolMapping"\s*\{/i.test(content)) {
      content = content.replace(/("CompatToolMapping"\s*\{)/i, `$1${newEntry}`);
      fs.writeFileSync(filePath, content, 'utf-8');
    } else if (/"Steam"\s*\{/i.test(content)) {
      content = content.replace(
        /("Steam"\s*\{)/i,
        `$1\n\t\t\t\t"CompatToolMapping"\n\t\t\t\t{${newEntry}\n\t\t\t\t}`
      );
      fs.writeFileSync(filePath, content, 'utf-8');
    }
  } catch (err: any) {
    console.warn(`[Steam] Failed to write Proton mapping to ${filePath}:`, err.message);
  }
}

function applyCompatToolMapping(appId: number, toolName: string) {
  const normalizedTool = normalizeCompatTool(toolName);
  const files = getSteamConfigFiles();
  for (const file of files) {
    updateCompatToolInVdf(file, appId, normalizedTool);
  }
}

function removeCompatToolMapping(appId: number) {
  const appIdStr = String(appId);
  const files = getSteamConfigFiles();
  const appBlockRegex = new RegExp(`[\\t ]*"${appIdStr}"\\s*\\{[\\s\\S]*?\\}\\r?\\n?`, 'g');

  for (const file of files) {
    try {
      let content = fs.readFileSync(file, 'utf-8');
      if (content.includes(`"${appIdStr}"`)) {
        content = content.replace(appBlockRegex, '');
        fs.writeFileSync(file, content, 'utf-8');
      }
    } catch {}
  }
}

export interface DetectedExecutable {
  path: string;
  displayPath: string;
  name: string;
  sizeBytes: number;
  sizeFormatted: string;
  score: number;
  isRecommended: boolean;
}

export function scanGameExecutables(gameDir: string): {
  executables: DetectedExecutable[];
  recommendedExe: string | null;
  recommendedDisplayExe: string | null;
  startDir: string;
} {
  const internalDir = toInternalPath(gameDir);
  if (!fs.existsSync(internalDir)) {
    return {
      executables: [],
      recommendedExe: null,
      recommendedDisplayExe: null,
      startDir: toCleanPath(gameDir),
    };
  }

  const folderName = path.basename(gameDir).toLowerCase().replace(/[\s\-_()]/g, '');
  const found: DetectedExecutable[] = [];

  const ignoredDirs = new Set([
    '_commonredist',
    'directx',
    'redist',
    'support',
    'installers',
    'prerequisites',
    'dotnet',
    'crashreporter',
    'crashhandler',
    '.steam',
    '.git',
    'mono',
    'easyanticheat',
    'battleye',
  ]);

  const ignoredExePatterns = [
    'unins',
    'uninstall',
    'dxsetup',
    'dxwebsetup',
    'oalinst',
    'unitycrashhandler',
    'crashreport',
    'ue4prereq',
    'ueprereq',
    'easyanticheat',
    'beservice',
    '7z.exe',
    'zip.exe',
    'vcredist',
    'vc_redist',
  ];

  function traverse(currentDir: string, depth: number) {
    if (depth > 4) return;
    try {
      const entries = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          const lowerName = entry.name.toLowerCase();
          if (!ignoredDirs.has(lowerName)) {
            traverse(fullPath, depth + 1);
          }
        } else if (entry.isFile()) {
          const lowerName = entry.name.toLowerCase();
          const ext = path.extname(lowerName);
          const isBinary = ['.exe', '.x86_64', '.sh', '.bin', '.appimage'].includes(ext);

          if (isBinary) {
            const isIgnored = ignoredExePatterns.some((ign) => lowerName.includes(ign));
            if (!isIgnored) {
              let sizeBytes = 0;
              try {
                sizeBytes = fs.statSync(fullPath).size;
              } catch {}

              let score = 0;
              const cleanExe = lowerName.replace(/\.[^/.]+$/, '').replace(/[\s\-_()]/g, '');

              // Match with folder name
              if (cleanExe.includes(folderName) || folderName.includes(cleanExe)) {
                score += 100;
              }

              if (lowerName.includes('shipping')) score += 40;
              if (lowerName.includes('game')) score += 20;
              if (lowerName.includes('launcher')) score += 10;

              // Priority by depth
              if (depth === 0) score += 30;
              if (currentDir.toLowerCase().includes('bin') || currentDir.toLowerCase().includes('x64')) {
                score += 25;
              }

              // Negative scoring for config/setup
              if (lowerName.includes('config') || lowerName.includes('setup') || lowerName.includes('server')) {
                score -= 50;
              }

              // Size bonus
              if (sizeBytes > 10 * 1024 * 1024) score += 30;
              else if (sizeBytes > 2 * 1024 * 1024) score += 15;
              else if (sizeBytes < 500 * 1024) score -= 20;

              found.push({
                path: fullPath,
                displayPath: toCleanPath(fullPath),
                name: entry.name,
                sizeBytes,
                sizeFormatted: formatBytes(sizeBytes),
                score,
                isRecommended: false,
              });
            }
          }
        }
      }
    } catch {}
  }

  traverse(internalDir, 0);

  // Sort candidates by score descending
  found.sort((a, b) => b.score - a.score);

  if (found.length > 0) {
    found[0].isRecommended = true;
  }

  const recommended = found.length > 0 ? found[0] : null;
  const startDir = recommended ? path.dirname(recommended.displayPath) : toCleanPath(gameDir);

  return {
    executables: found,
    recommendedExe: recommended ? recommended.path : null,
    recommendedDisplayExe: recommended ? recommended.displayPath : null,
    startDir,
  };
}

export interface ExtractedExeIcon {
  buffer: Buffer;
  ext: 'png' | 'ico';
  mime: 'image/png' | 'image/x-icon';
}

const MAX_PE_RSRC_READ = 16 * 1024 * 1024; // 16 MB safety limit

function readFileSliceSync(fd: number, offset: number, length: number, fileSize: number): Buffer | null {
  if (offset < 0 || length <= 0 || offset >= fileSize || length > MAX_PE_RSRC_READ) {
    return null;
  }
  const toRead = Math.min(length, fileSize - offset);
  if (toRead <= 0) return null;
  const buf = Buffer.allocUnsafe(toRead);
  let totalRead = 0;
  while (totalRead < toRead) {
    const bytesRead = fs.readSync(fd, buf, totalRead, toRead - totalRead, offset + totalRead);
    if (bytesRead <= 0) break;
    totalRead += bytesRead;
  }
  return totalRead > 0 ? (totalRead === toRead ? buf : buf.subarray(0, totalRead)) : null;
}

export function extractExeIconBuffer(exeInternalPath: string): ExtractedExeIcon | null {
  if (!exeInternalPath) return null;
  let fd: number | null = null;
  try {
    fd = fs.openSync(exeInternalPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 64) {
      return null;
    }

    const dosHdr = readFileSliceSync(fd, 0, 64, stat.size);
    if (!dosHdr || dosHdr.length < 64 || dosHdr.readUInt16LE(0) !== 0x5a4d) {
      return null;
    }

    const peOffset = dosHdr.readUInt32LE(0x3c);
    if (peOffset < 64 || peOffset + 24 > stat.size) {
      return null;
    }

    const peHdr = readFileSliceSync(fd, peOffset, 24, stat.size);
    if (!peHdr || peHdr.length < 24 || peHdr.readUInt32LE(0) !== 0x00004550) {
      return null;
    }

    const numberOfSections = peHdr.readUInt16LE(6);
    const sizeOfOptionalHeader = peHdr.readUInt16LE(20);
    if (numberOfSections === 0 || numberOfSections > 128 || sizeOfOptionalHeader < 96) {
      return null;
    }

    const optOffset = peOffset + 24;
    if (optOffset + sizeOfOptionalHeader > stat.size) {
      return null;
    }

    const optHdr = readFileSliceSync(fd, optOffset, sizeOfOptionalHeader, stat.size);
    if (!optHdr || optHdr.length < sizeOfOptionalHeader) {
      return null;
    }

    const magic = optHdr.readUInt16LE(0);
    let numRvaOffset = 0;
    let dataDirOffset = 0;
    if (magic === 0x010b) {
      // PE32
      numRvaOffset = 92;
      dataDirOffset = 96;
    } else if (magic === 0x020b) {
      // PE32+
      numRvaOffset = 108;
      dataDirOffset = 112;
    } else {
      return null;
    }

    if (sizeOfOptionalHeader < dataDirOffset + 24) {
      return null;
    }
    const numberOfRvaAndSizes = optHdr.readUInt32LE(numRvaOffset);
    if (numberOfRvaAndSizes < 3) {
      return null;
    }

    const resRva = optHdr.readUInt32LE(dataDirOffset + 16);
    const resSize = optHdr.readUInt32LE(dataDirOffset + 20);
    if (!resRva || !resSize) {
      return null;
    }

    const secTableOffset = optOffset + sizeOfOptionalHeader;
    const secTableSize = numberOfSections * 40;
    const secTable = readFileSliceSync(fd, secTableOffset, secTableSize, stat.size);
    if (!secTable || secTable.length < secTableSize) {
      return null;
    }

    interface PeSection {
      virtualSize: number;
      virtualAddress: number;
      sizeOfRawData: number;
      pointerToRawData: number;
    }
    const sections: PeSection[] = [];
    for (let i = 0; i < numberOfSections; i++) {
      const base = i * 40;
      sections.push({
        virtualSize: secTable.readUInt32LE(base + 8),
        virtualAddress: secTable.readUInt32LE(base + 12),
        sizeOfRawData: secTable.readUInt32LE(base + 16),
        pointerToRawData: secTable.readUInt32LE(base + 20),
      });
    }

    const rvaToFileOffset = (rva: number): number | null => {
      for (const s of sections) {
        const span = Math.max(s.virtualSize, s.sizeOfRawData);
        if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
          const delta = rva - s.virtualAddress;
          if (delta < s.sizeOfRawData && s.pointerToRawData > 0) {
            return s.pointerToRawData + delta;
          }
        }
      }
      return null;
    };

    // Ensure .rsrc region exists in file
    if (rvaToFileOffset(resRva) === null) {
      return null;
    }

    interface ResourceDirEntry {
      isNamed: boolean;
      id: number;
      isDir: boolean;
      offsetToData: number;
    }

    const readResourceDirEntries = (dirRelOffset: number): ResourceDirEntry[] => {
      const dirFileOffset = rvaToFileOffset(resRva + dirRelOffset);
      if (dirFileOffset === null) return [];
      const hdr = readFileSliceSync(fd!, dirFileOffset, 16, stat.size);
      if (!hdr || hdr.length < 16) return [];
      const numNamed = hdr.readUInt16LE(12);
      const numId = hdr.readUInt16LE(14);
      const total = Math.min(numNamed + numId, 4096);
      if (total === 0) return [];
      const entriesBuf = readFileSliceSync(fd!, dirFileOffset + 16, total * 8, stat.size);
      if (!entriesBuf) return [];
      const count = Math.floor(entriesBuf.length / 8);
      const entries: ResourceDirEntry[] = [];
      for (let i = 0; i < count; i++) {
        const nameRaw = entriesBuf.readUInt32LE(i * 8);
        const dataRaw = entriesBuf.readUInt32LE(i * 8 + 4);
        const isNamed = (nameRaw & 0x80000000) !== 0;
        const isDir = (dataRaw & 0x80000000) !== 0;
        entries.push({
          isNamed,
          id: isNamed ? 0 : nameRaw & 0xffff,
          isDir,
          offsetToData: dataRaw & 0x7fffffff,
        });
      }
      return entries;
    };

    const readResourceData = (dataEntryRelOffset: number): Buffer | null => {
      const entryFileOffset = rvaToFileOffset(resRva + dataEntryRelOffset);
      if (entryFileOffset === null) return null;
      const entryBuf = readFileSliceSync(fd!, entryFileOffset, 16, stat.size);
      if (!entryBuf || entryBuf.length < 16) return null;
      const dataRva = entryBuf.readUInt32LE(0);
      const dataSize = entryBuf.readUInt32LE(4);
      if (!dataRva || dataSize === 0 || dataSize > MAX_PE_RSRC_READ) return null;
      const dataFileOffset = rvaToFileOffset(dataRva);
      if (dataFileOffset === null) return null;
      return readFileSliceSync(fd!, dataFileOffset, dataSize, stat.size);
    };

    const readLeafData = (entry: ResourceDirEntry): Buffer | null => {
      if (!entry.isDir) {
        return readResourceData(entry.offsetToData);
      }
      const langEntries = readResourceDirEntries(entry.offsetToData);
      for (const lang of langEntries) {
        if (!lang.isDir) {
          const data = readResourceData(lang.offsetToData);
          if (data && data.length > 0) return data;
        }
      }
      return null;
    };

    const rootEntries = readResourceDirEntries(0);
    const groupIconDir = rootEntries.find((e) => !e.isNamed && e.id === 14 && e.isDir);
    const iconDir = rootEntries.find((e) => !e.isNamed && e.id === 3 && e.isDir);
    if (!groupIconDir || !iconDir) {
      return null;
    }

    const groupNameEntries = readResourceDirEntries(groupIconDir.offsetToData);
    const iconIdEntries = readResourceDirEntries(iconDir.offsetToData);

    for (const groupEntry of groupNameEntries) {
      const groupData = readLeafData(groupEntry);
      if (!groupData || groupData.length < 20) continue;
      const idType = groupData.readUInt16LE(2);
      const idCount = groupData.readUInt16LE(4);
      if (idType !== 1 || idCount === 0) continue;

      const validCount = Math.min(idCount, Math.floor((groupData.length - 6) / 14));
      const candidates: Array<{
        bWidth: number;
        bHeight: number;
        bColorCount: number;
        wPlanes: number;
        wBitCount: number;
        dwBytesInRes: number;
        nID: number;
        dimScore: number;
      }> = [];

      for (let i = 0; i < validCount; i++) {
        const off = 6 + i * 14;
        const bWidth = groupData.readUInt8(off);
        const bHeight = groupData.readUInt8(off + 1);
        const bColorCount = groupData.readUInt8(off + 2);
        const wPlanes = groupData.readUInt16LE(off + 4);
        const wBitCount = groupData.readUInt16LE(off + 6);
        const dwBytesInRes = groupData.readUInt32LE(off + 8);
        const nID = groupData.readUInt16LE(off + 12);
        const width = bWidth === 0 ? 256 : bWidth;
        const height = bHeight === 0 ? 256 : bHeight;
        candidates.push({
          bWidth,
          bHeight,
          bColorCount,
          wPlanes,
          wBitCount,
          dwBytesInRes,
          nID,
          dimScore: Math.max(width, height),
        });
      }

      candidates.sort((a, b) => {
        if (b.dimScore !== a.dimScore) return b.dimScore - a.dimScore;
        if (b.wBitCount !== a.wBitCount) return b.wBitCount - a.wBitCount;
        return b.dwBytesInRes - a.dwBytesInRes;
      });

      for (const cand of candidates) {
        const rtIconEntry = iconIdEntries.find((e) => !e.isNamed && e.id === cand.nID);
        if (!rtIconEntry) continue;
        const iconBytes = readLeafData(rtIconEntry);
        if (!iconBytes || iconBytes.length < 8) continue;

        // PNG signature: 89 50 4E 47 0D 0A 1A 0A
        if (
          iconBytes[0] === 0x89 &&
          iconBytes[1] === 0x50 &&
          iconBytes[2] === 0x4e &&
          iconBytes[3] === 0x47 &&
          iconBytes[4] === 0x0d &&
          iconBytes[5] === 0x0a &&
          iconBytes[6] === 0x1a &&
          iconBytes[7] === 0x0a
        ) {
          return { buffer: iconBytes, ext: 'png', mime: 'image/png' };
        }

        // Wrap raw DIB/icon data in a valid .ico container (6-byte ICONDIR + 16-byte ICONDIRENTRY)
        const icoDir = Buffer.alloc(6);
        icoDir.writeUInt16LE(0, 0); // Reserved
        icoDir.writeUInt16LE(1, 2); // Type = 1 (ICO)
        icoDir.writeUInt16LE(1, 4); // Count = 1

        let bitCount = cand.wBitCount;
        if (!bitCount && iconBytes.length >= 16 && iconBytes.readUInt32LE(0) === 40) {
          bitCount = iconBytes.readUInt16LE(14);
        }

        const icoEntry = Buffer.alloc(16);
        icoEntry.writeUInt8(cand.bWidth, 0);
        icoEntry.writeUInt8(cand.bHeight, 1);
        icoEntry.writeUInt8(cand.bColorCount, 2);
        icoEntry.writeUInt8(0, 3);
        icoEntry.writeUInt16LE(cand.wPlanes || 1, 4);
        icoEntry.writeUInt16LE(bitCount || 32, 6);
        icoEntry.writeUInt32LE(iconBytes.length, 8);
        icoEntry.writeUInt32LE(22, 12);

        return {
          buffer: Buffer.concat([icoDir, icoEntry, iconBytes]),
          ext: 'ico',
          mime: 'image/x-icon',
        };
      }
    }

    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function isAllowedGameExePath(internalPath: string): boolean {
  try {
    if (!internalPath || path.extname(internalPath).toLowerCase() !== '.exe') {
      return false;
    }
    if (!fs.existsSync(internalPath)) {
      return false;
    }
    const stat = fs.statSync(internalPath);
    if (!stat.isFile()) {
      return false;
    }

    const realFile = fs.realpathSync(internalPath);
    const cleanFile = toCleanPath(realFile);

    const candidateRoots = [
      ...getCustomGamesDirs(),
      ...findSteamLibraryFolders(),
      '/mnt/game_data',
      '/host_root/mnt/game_data',
    ];

    const isInsideRoot = (target: string, root: string): boolean => {
      const resolvedTarget = path.resolve(target);
      const resolvedRoot = path.resolve(root);
      const rel = path.relative(
        process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot,
        process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget
      );
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    };

    for (const rawRoot of candidateRoots) {
      if (!rawRoot) continue;
      const rootsToCheck = [rawRoot, toCleanPath(rawRoot), toInternalPath(rawRoot)];
      if (fs.existsSync(rawRoot)) {
        try {
          const realRoot = fs.realpathSync(rawRoot);
          rootsToCheck.push(realRoot, toCleanPath(realRoot));
        } catch {}
      }
      for (const r of rootsToCheck) {
        if (isInsideRoot(realFile, r) || isInsideRoot(cleanFile, r)) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function saveIconToSteamGrid(
  allGridDirs: string[],
  primaryGridDir: string,
  appId: number,
  iconSource: string
): Promise<string | null> {
  if (!iconSource || !iconSource.trim()) return null;
  const trimmed = iconSource.trim();
  const shortId = String(appId >>> 0);

  let iconBuffer: Buffer | null = null;
  let ext: 'png' | 'ico' | 'jpg' | 'webp' = 'png';

  try {
    if (trimmed.startsWith('exe:')) {
      const rawExe = trimmed.slice(4).trim();
      if (!rawExe) return null;
      const extracted = extractExeIconBuffer(toInternalPath(rawExe));
      if (!extracted) return null;
      iconBuffer = extracted.buffer;
      ext = extracted.ext;
    } else if (trimmed.includes('/api/steam/exe-icon')) {
      const urlObj = new URL(trimmed, 'http://localhost');
      const rawExe = urlObj.searchParams.get('path');
      if (!rawExe) return null;
      const extracted = extractExeIconBuffer(toInternalPath(rawExe));
      if (!extracted) return null;
      iconBuffer = extracted.buffer;
      ext = extracted.ext;
    } else if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      const res = await axios.get(trimmed, { responseType: 'arraybuffer', timeout: 8000 });
      if (res.status !== 200 || !res.data || res.data.length === 0) {
        return null;
      }
      iconBuffer = Buffer.from(res.data);

      const contentType = String(res.headers?.['content-type'] || '').toLowerCase();
      const urlPath = trimmed.split('?')[0].toLowerCase();

      if (
        iconBuffer.length >= 8 &&
        iconBuffer[0] === 0x89 &&
        iconBuffer[1] === 0x50 &&
        iconBuffer[2] === 0x4e &&
        iconBuffer[3] === 0x47
      ) {
        ext = 'png';
      } else if (
        iconBuffer.length >= 4 &&
        iconBuffer[0] === 0x00 &&
        iconBuffer[1] === 0x00 &&
        iconBuffer[2] === 0x01 &&
        iconBuffer[3] === 0x00
      ) {
        ext = 'ico';
      } else if (
        iconBuffer.length >= 3 &&
        iconBuffer[0] === 0xff &&
        iconBuffer[1] === 0xd8 &&
        iconBuffer[2] === 0xff
      ) {
        ext = 'jpg';
      } else if (
        iconBuffer.length >= 12 &&
        iconBuffer.toString('ascii', 0, 4) === 'RIFF' &&
        iconBuffer.toString('ascii', 8, 12) === 'WEBP'
      ) {
        ext = 'webp';
      } else if (contentType.includes('icon')) {
        ext = 'ico';
      } else if (contentType.includes('jpeg') || contentType.includes('jpg')) {
        ext = 'jpg';
      } else if (contentType.includes('webp')) {
        ext = 'webp';
      } else if (contentType.includes('png')) {
        ext = 'png';
      } else if (urlPath.endsWith('.ico')) {
        ext = 'ico';
      } else if (urlPath.endsWith('.jpg') || urlPath.endsWith('.jpeg')) {
        ext = 'jpg';
      } else if (urlPath.endsWith('.webp')) {
        ext = 'webp';
      } else {
        ext = 'png';
      }
    } else {
      return null;
    }

    if (!iconBuffer || iconBuffer.length === 0) {
      return null;
    }

    const dirs = allGridDirs.length > 0 ? allGridDirs : [primaryGridDir];
    const filename = `${shortId}_icon.${ext}`;

    for (const dir of dirs) {
      const userDirRef = path.dirname(path.dirname(dir));
      ensureSteamDirSync(dir, fs.existsSync(userDirRef) ? userDirRef : dir);
      // Remove stale icon files of different extensions so findLocalGridArtworkFile finds the updated one
      for (const oldExt of ['.png', '.ico', '.jpg', '.jpeg', '.webp']) {
        if (oldExt !== `.${ext}`) {
          const stalePath = path.join(dir, `${shortId}_icon${oldExt}`);
          try {
            if (fs.existsSync(stalePath)) fs.unlinkSync(stalePath);
          } catch {}
        }
      }
      writeSteamFileSync(path.join(dir, filename), iconBuffer, fs.existsSync(userDirRef) ? userDirRef : dir);
    }

    return toCleanPath(path.join(primaryGridDir, filename));
  } catch (err: any) {
    console.warn(`[SteamGrid] Failed to save icon from ${iconSource}:`, err.message);
    return null;
  }
}

function updateShortcutIconInVdf(allUserDirs: SteamUserConfigDir[], appId: number, iconPath: string): void {
  const targetAppId = appId >>> 0;
  for (const steamPaths of allUserDirs) {
    if (!fs.existsSync(steamPaths.shortcutsFile)) continue;
    try {
      const buf = fs.readFileSync(steamPaths.shortcutsFile);
      const parsed = parseBinaryVdf(buf);
      if (!parsed.shortcuts) continue;
      let modified = false;
      for (const [k, v] of Object.entries(parsed.shortcuts)) {
        const entry = v as SteamShortcut;
        if (!entry || entry.appid === undefined || entry.appid === null) continue;
        if ((Number(entry.appid) >>> 0) === targetAppId) {
          parsed.shortcuts[k] = { ...entry, icon: iconPath };
          modified = true;
        }
      }
      if (modified) {
        writeSteamFileSync(steamPaths.shortcutsFile, serializeBinaryVdf(parsed), steamPaths.userDir);
      }
    } catch (err: any) {
      console.warn(`[Steam] Failed to update shortcut icon for user ${steamPaths.userId}:`, err.message);
    }
  }
}

async function saveArtworkToSteamGrid(
  gridDirs: string | string[],
  appId: number,
  type: 'poster' | 'banner' | 'hero' | 'logo',
  sourceUrl: string
): Promise<boolean> {
  const dirs = Array.isArray(gridDirs) ? gridDirs : [gridDirs];
  const shortId = String(appId);
  const longId = ((BigInt(appId) << 32n) | 0x02000000n).toString();

  let baseSuffix = '';
  switch (type) {
    case 'poster':
      baseSuffix = 'p';
      break;
    case 'banner':
      baseSuffix = '';
      break;
    case 'hero':
      baseSuffix = '_hero';
      break;
    case 'logo':
      baseSuffix = '_logo';
      break;
  }

  try {
    const res = await axios.get(sourceUrl, { responseType: 'arraybuffer', timeout: 8000 });
    if (res.status === 200 && res.data && res.data.length > 0) {
      const buf = Buffer.from(res.data);
      for (const dir of dirs) {
        ensureSteamDirSync(dir);
        for (const ext of ['.png', '.jpg']) {
          try {
            writeSteamFileSync(path.join(dir, `${shortId}${baseSuffix}${ext}`), buf, dir);
            writeSteamFileSync(path.join(dir, `${longId}${baseSuffix}${ext}`), buf, dir);
          } catch {}
        }
      }
      return true;
    }
  } catch (err: any) {
    console.warn(`[SteamGrid] Failed to download ${type} from ${sourceUrl}:`, err.message);
  }
  return false;
}

export interface ArtworkCandidate {
  id: string;
  url: string;
  thumb: string;
  source: 'steam' | 'steamgriddb' | 'exe';
  author?: string;
  width?: number;
  height?: number;
}

export interface ArtworkCandidatesResponse {
  resolvedSteamAppId: number | null;
  posters: ArtworkCandidate[];
  banners: ArtworkCandidate[];
  heroes: ArtworkCandidate[];
  logos: ArtworkCandidate[];
  icons: ArtworkCandidate[];
}

export async function getArtworkCandidates(
  name: string,
  providedAppId?: number | null,
  exePath?: string | null,
  userId?: number
): Promise<ArtworkCandidatesResponse> {
  const result: ArtworkCandidatesResponse = {
    resolvedSteamAppId: null,
    posters: [],
    banners: [],
    heroes: [],
    logos: [],
    icons: [],
  };

  if (exePath && exePath.trim()) {
    const cleanExe = toCleanPath(exePath.replace(/^["']+|["']+$/g, '').trim());
    if (cleanExe && extractExeIconBuffer(toInternalPath(cleanExe))) {
      result.icons.unshift({
        id: 'exe_icon',
        url: 'exe:' + cleanExe,
        thumb: '/api/steam/exe-icon?path=' + encodeURIComponent(cleanExe),
        source: 'exe',
      });
    }
  }

  const candidateSteamAppIds: number[] = [];
  if (providedAppId) {
    candidateSteamAppIds.push(providedAppId);
    result.resolvedSteamAppId = providedAppId;
  }

  const directMapped = resolveAppIdByName(name);
  if (directMapped && !candidateSteamAppIds.includes(directMapped)) {
    candidateSteamAppIds.push(directMapped);
    if (!result.resolvedSteamAppId) result.resolvedSteamAppId = directMapped;
  }

  // If no or few known Steam AppIDs, search Steam store by name
  if (name && name.trim().length > 0) {
    try {
      const cleanTerm = name.replace(/\s*\([^)]*\)/g, '').replace(/[:\-_\.]/g, ' ').trim();
      const searchRes = await axios.get(
        `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(cleanTerm)}&l=russian&cc=KZ`,
        { timeout: 5000 }
      );
      const items = searchRes.data?.items || [];
      for (const item of items.slice(0, 3)) {
        if (item.id && !candidateSteamAppIds.includes(item.id)) {
          candidateSteamAppIds.push(item.id);
          if (!result.resolvedSteamAppId) result.resolvedSteamAppId = item.id;
        }
      }
    } catch {}
  }

  // 1. For each resolved Steam AppID, fetch official Steam Store artwork
  for (const steamAppId of candidateSteamAppIds) {
    result.posters.push({
      id: `steam_poster_${steamAppId}`,
      url: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/library_600x900.jpg`,
      thumb: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/library_600x900.jpg`,
      source: 'steam',
      width: 600,
      height: 900,
    });

    result.posters.push({
      id: `steam_capsule_${steamAppId}`,
      url: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/capsule_616x353.jpg`,
      thumb: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/capsule_616x353.jpg`,
      source: 'steam',
      width: 616,
      height: 353,
    });

    result.banners.push({
      id: `steam_banner_${steamAppId}`,
      url: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/header.jpg`,
      thumb: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/header.jpg`,
      source: 'steam',
      width: 460,
      height: 215,
    });

    result.heroes.push({
      id: `steam_hero_${steamAppId}`,
      url: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/library_hero.jpg`,
      thumb: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/library_hero.jpg`,
      source: 'steam',
      width: 1920,
      height: 620,
    });

    result.logos.push({
      id: `steam_logo_${steamAppId}`,
      url: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/logo.png`,
      thumb: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/logo.png`,
      source: 'steam',
    });
  }

  // 2. If SteamGridDB API key is configured, search and append community artworks
  const sgdbKey = getSteamGridDbKey(userId);
  if (sgdbKey && name && name.trim().length > 0) {
    try {
      const cleanTerm = name.replace(/\s*\([^)]*\)/g, '').replace(/[:\-_\.]/g, ' ').trim();
      const searchRes = await axios.get(
        `https://www.steamgriddb.com/api/v2/search/autocomplete/${encodeURIComponent(cleanTerm)}`,
        { headers: { Authorization: `Bearer ${sgdbKey}` }, timeout: 5000 }
      );

      const games = (searchRes.data?.data || []).slice(0, 2);
      for (const game of games) {
        const gameId = game.id;
        const headers = { Authorization: `Bearer ${sgdbKey}` };

        const [gridsRes, bannersRes, heroesRes, logosRes, iconsRes] = await Promise.allSettled([
          axios.get(`https://www.steamgriddb.com/api/v2/grids/game/${gameId}?dimensions=600x900`, { headers, timeout: 5000 }),
          axios.get(`https://www.steamgriddb.com/api/v2/grids/game/${gameId}?dimensions=460x215,920x430`, { headers, timeout: 5000 }),
          axios.get(`https://www.steamgriddb.com/api/v2/heroes/game/${gameId}`, { headers, timeout: 5000 }),
          axios.get(`https://www.steamgriddb.com/api/v2/logos/game/${gameId}`, { headers, timeout: 5000 }),
          axios.get(`https://www.steamgriddb.com/api/v2/icons/game/${gameId}`, { headers, timeout: 5000 }),
        ]);

        if (gridsRes.status === 'fulfilled') {
          for (const g of (gridsRes.value.data?.data || []).slice(0, 8)) {
            result.posters.push({
              id: `sgdb_grid_${g.id}`,
              url: g.url,
              thumb: g.thumb || g.url,
              source: 'steamgriddb',
              author: g.author?.name,
              width: g.width,
              height: g.height,
            });
          }
        }

        if (bannersRes.status === 'fulfilled') {
          for (const b of (bannersRes.value.data?.data || []).slice(0, 8)) {
            result.banners.push({
              id: `sgdb_banner_${b.id}`,
              url: b.url,
              thumb: b.thumb || b.url,
              source: 'steamgriddb',
              author: b.author?.name,
              width: b.width,
              height: b.height,
            });
          }
        }

        if (heroesRes.status === 'fulfilled') {
          for (const h of (heroesRes.value.data?.data || []).slice(0, 6)) {
            result.heroes.push({
              id: `sgdb_hero_${h.id}`,
              url: h.url,
              thumb: h.thumb || h.url,
              source: 'steamgriddb',
              author: h.author?.name,
              width: h.width,
              height: h.height,
            });
          }
        }

        if (logosRes.status === 'fulfilled') {
          for (const l of (logosRes.value.data?.data || []).slice(0, 6)) {
            result.logos.push({
              id: `sgdb_logo_${l.id}`,
              url: l.url,
              thumb: l.thumb || l.url,
              source: 'steamgriddb',
              author: l.author?.name,
            });
          }
        }

        if (iconsRes.status === 'fulfilled') {
          for (const ic of (iconsRes.value.data?.data || []).slice(0, 8)) {
            result.icons.push({
              id: `sgdb_icon_${ic.id}`,
              url: ic.url,
              thumb: ic.thumb || ic.url,
              source: 'steamgriddb',
              author: ic.author?.name,
              width: ic.width,
              height: ic.height,
            });
          }
        }
      }
    } catch (err: any) {
      console.warn('[SteamGridDB] Failed to fetch candidates:', err.message);
    }
  }

  return result;
}

async function autoCreateShortcut(params: {
  appName: string;
  gamePath: string;
  exe?: string;
  startDir?: string;
  compatTool?: string;
  launchOptions?: string;
  installArtwork?: boolean;
  resolvedSteamAppId?: number;
  userId?: number;
  customArtwork?: {
    poster?: string;
    banner?: string;
    hero?: string;
    logo?: string;
    icon?: string;
  };
}) {
  const allUserDirs = findAllSteamUserConfigDirs();
  if (allUserDirs.length === 0) {
    throw new Error('Каталог Steam userdata не найден. Укажите путь в Настройках.');
  }

  // 1. Resolve executable and working directory
  let cleanExe = params.exe;
  let cleanStartDir = params.startDir;

  if (!cleanExe) {
    const scanResult = scanGameExecutables(params.gamePath);
    if (!scanResult.recommendedDisplayExe) {
      throw new Error(`Исполняемый файл (.exe / .sh) не найден в каталоге игры: ${params.gamePath}`);
    }
    cleanExe = scanResult.recommendedDisplayExe;
    if (!cleanStartDir) {
      cleanStartDir = scanResult.startDir;
    }
  }

  if (!cleanStartDir) {
    cleanStartDir = path.dirname(cleanExe);
  }

  const appId = generateSteamAppId(cleanExe, params.appName);
  const defaultProton = settingsQueries.get('default_proton_version', 'proton_experimental');
  const compatTool = normalizeCompatTool(params.compatTool || defaultProton);

  const newShortcut: SteamShortcut = {
    appid: appId,
    AppName: params.appName,
    Exe: `"${cleanExe}"`,
    StartDir: `"${cleanStartDir}"`,
    icon: '',
    ShortcutPath: '',
    LaunchOptions: params.launchOptions || '',
    IsHidden: 0,
    AllowDesktopConfig: 1,
    AllowOverlay: 1,
    OpenVR: 0,
    Devkit: 0,
    DevkitGameID: '',
    DevkitOverrideAppID: 0,
    LastPlayTime: 0,
    FlatpakAppID: '',
    tags: { '0': 'GameCube' },
    compat_tool: compatTool,
  };

  // 2. Write shortcut to EVERY discovered Steam user directory
  let hasExistingIcon = false;
  for (const steamPaths of allUserDirs) {
    try {
      ensureSteamDirSync(steamPaths.configDir, steamPaths.userDir);
      ensureSteamDirSync(steamPaths.gridDir, steamPaths.userDir);

      let parsed: Record<string, any> = { shortcuts: {} };
      if (fs.existsSync(steamPaths.shortcutsFile)) {
        try {
          const buf = fs.readFileSync(steamPaths.shortcutsFile);
          parsed = parseBinaryVdf(buf);
          if (!parsed.shortcuts) parsed.shortcuts = {};
          fs.copyFileSync(steamPaths.shortcutsFile, `${steamPaths.shortcutsFile}.bak`);
          preserveSteamOwnership(`${steamPaths.shortcutsFile}.bak`, steamPaths.userDir);
        } catch (err) {
          console.warn(`[Steam] Could not parse existing shortcuts.vdf for user ${steamPaths.userId}, starting fresh`);
        }
      }

      const normTargetExe = normalizeMatchPath(cleanExe);
      const normTargetStart = normalizeMatchPath(cleanStartDir);
      let existingKey: string | null = null;
      for (const [k, v] of Object.entries(parsed.shortcuts)) {
        const entry = v as any;
        const entryAppId = entry.appid !== undefined ? Number(entry.appid) >>> 0 : null;
        const entryExe = normalizeMatchPath(entry.Exe || '');
        const entryStart = normalizeMatchPath(entry.StartDir || '');
        if (
          entryAppId === (appId >>> 0) ||
          (entryExe && entryExe === normTargetExe) ||
          (entryStart && normTargetStart && entryStart === normTargetStart && !normTargetStart.endsWith('/games')) ||
          entry.AppName === params.appName
        ) {
          existingKey = k;
          break;
        }
      }

      const existingEntry = existingKey ? (parsed.shortcuts[existingKey] as SteamShortcut | undefined) : undefined;
      const existingIcon = existingEntry?.icon ? String(existingEntry.icon).trim() : '';
      const preservedIcon =
        params.customArtwork?.icon === '' ? '' : existingIcon;
      if (preservedIcon) {
        hasExistingIcon = true;
      }

      const targetKey = existingKey || String(Object.keys(parsed.shortcuts).length);
      parsed.shortcuts[targetKey] = {
        ...newShortcut,
        icon: preservedIcon,
      };
      writeSteamFileSync(steamPaths.shortcutsFile, serializeBinaryVdf(parsed), steamPaths.userDir);
    } catch (err: any) {
      console.warn(`[Steam] Failed to write shortcuts.vdf for user ${steamPaths.userId}:`, err.message);
    }
  }

  // 3. Apply Proton compatibility mapping in config/config.vdf
  applyCompatToolMapping(appId, compatTool);

  // 4. Download and install artwork to all user grid directories if requested
  const primaryUserDir = findSteamUserConfigDir();
  const primaryGridDir = primaryUserDir?.gridDir || allUserDirs[0].gridDir;
  const allGridDirs = allUserDirs.map((u) => u.gridDir);
  const artworkStatus = {
    poster: false,
    banner: false,
    hero: false,
    logo: false,
    icon: false,
  };
  let savedIconCleanPath: string | null = null;

  if (params.installArtwork !== false) {
    // 4.1 First priority: Apply user-selected custom artwork if provided
    if (params.customArtwork) {
      if (params.customArtwork.poster) {
        if (await saveArtworkToSteamGrid(allGridDirs, appId, 'poster', params.customArtwork.poster)) {
          artworkStatus.poster = true;
        }
      }
      if (params.customArtwork.banner) {
        if (await saveArtworkToSteamGrid(allGridDirs, appId, 'banner', params.customArtwork.banner)) {
          artworkStatus.banner = true;
        }
      }
      if (params.customArtwork.hero) {
        if (await saveArtworkToSteamGrid(allGridDirs, appId, 'hero', params.customArtwork.hero)) {
          artworkStatus.hero = true;
        }
      }
      if (params.customArtwork.logo) {
        if (await saveArtworkToSteamGrid(allGridDirs, appId, 'logo', params.customArtwork.logo)) {
          artworkStatus.logo = true;
        }
      }
      if (params.customArtwork.icon) {
        const saved = await saveIconToSteamGrid(allGridDirs, primaryGridDir, appId, params.customArtwork.icon);
        if (saved) {
          artworkStatus.icon = true;
          savedIconCleanPath = saved;
        }
      }
    }

    // 4.2 For any artwork slot not chosen manually, try official Steam Store CDN assets
    let steamAppId = params.resolvedSteamAppId || resolveAppIdByName(params.appName);
    if (!steamAppId && params.appName && (!artworkStatus.poster || !artworkStatus.banner || !artworkStatus.hero || !artworkStatus.logo)) {
      try {
        const cleanTerm = params.appName.replace(/\s*\([^)]*\)/g, '').replace(/[:\-_\.]/g, ' ').trim();
        const searchRes = await axios.get(
          `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(cleanTerm)}&l=russian&cc=KZ`,
          { timeout: 4000 }
        );
        const first = searchRes.data?.items?.[0];
        if (first?.id) steamAppId = first.id;
      } catch {}
    }

    if (steamAppId) {
      if (!artworkStatus.poster) {
        const posterCandidates = [
          `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/library_600x900.jpg`,
          `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/library_600x900.jpg`,
          `https://cdn.cloudflare.steamstatic.com/steam/apps/${steamAppId}/library_600x900.jpg`,
          `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/capsule_616x353.jpg`,
        ];
        for (const url of posterCandidates) {
          if (await saveArtworkToSteamGrid(allGridDirs, appId, 'poster', url)) {
            artworkStatus.poster = true;
            break;
          }
        }
      }

      if (!artworkStatus.banner) {
        const bannerCandidates = [
          `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/header.jpg`,
          `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/header.jpg`,
          `https://cdn.cloudflare.steamstatic.com/steam/apps/${steamAppId}/header.jpg`,
        ];
        for (const url of bannerCandidates) {
          if (await saveArtworkToSteamGrid(allGridDirs, appId, 'banner', url)) {
            artworkStatus.banner = true;
            break;
          }
        }
      }

      if (!artworkStatus.hero) {
        const heroCandidates = [
          `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/library_hero.jpg`,
          `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/library_hero.jpg`,
          `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/header.jpg`,
        ];
        for (const url of heroCandidates) {
          if (await saveArtworkToSteamGrid(allGridDirs, appId, 'hero', url)) {
            artworkStatus.hero = true;
            break;
          }
        }
      }

      if (!artworkStatus.logo) {
        const logoCandidates = [
          `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/logo.png`,
          `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${steamAppId}/logo.png`,
        ];
        for (const url of logoCandidates) {
          if (await saveArtworkToSteamGrid(allGridDirs, appId, 'logo', url)) {
            artworkStatus.logo = true;
            break;
          }
        }
      }
    }

    // Try SteamGridDB if API key is present and any artwork is still missing
    const needAutoIcon = !artworkStatus.icon && !hasExistingIcon && params.customArtwork?.icon !== '';
    const sgdbKey = getSteamGridDbKey(params.userId);
    if (
      sgdbKey &&
      (!artworkStatus.poster || !artworkStatus.banner || !artworkStatus.hero || !artworkStatus.logo || needAutoIcon)
    ) {
      try {
        const cleanQuery = params.appName.replace(/\s*\([^)]*\)/g, '').trim();
        const searchRes = await axios.get(
          `https://www.steamgriddb.com/api/v2/search/autocomplete/${encodeURIComponent(cleanQuery)}`,
          {
            headers: { Authorization: `Bearer ${sgdbKey}` },
            timeout: 5000,
          }
        );

        const firstGame = searchRes.data?.data?.[0];
        if (firstGame?.id) {
          const gameId = firstGame.id;
          const headers = { Authorization: `Bearer ${sgdbKey}` };

          if (!artworkStatus.poster) {
            try {
              const gridsRes = await axios.get(
                `https://www.steamgriddb.com/api/v2/grids/game/${gameId}?dimensions=600x900`,
                { headers, timeout: 5000 }
              );
              const imgUrl = gridsRes.data?.data?.[0]?.url;
              if (imgUrl && (await saveArtworkToSteamGrid(allGridDirs, appId, 'poster', imgUrl))) {
                artworkStatus.poster = true;
              }
            } catch {}
          }

          if (!artworkStatus.banner) {
            try {
              const bannersRes = await axios.get(
                `https://www.steamgriddb.com/api/v2/grids/game/${gameId}?dimensions=460x215,920x430`,
                { headers, timeout: 5000 }
              );
              const imgUrl = bannersRes.data?.data?.[0]?.url;
              if (imgUrl && (await saveArtworkToSteamGrid(allGridDirs, appId, 'banner', imgUrl))) {
                artworkStatus.banner = true;
              }
            } catch {}
          }

          if (!artworkStatus.hero) {
            try {
              const heroesRes = await axios.get(`https://www.steamgriddb.com/api/v2/heroes/game/${gameId}`, {
                headers,
                timeout: 5000,
              });
              const imgUrl = heroesRes.data?.data?.[0]?.url;
              if (imgUrl && (await saveArtworkToSteamGrid(allGridDirs, appId, 'hero', imgUrl))) {
                artworkStatus.hero = true;
              }
            } catch {}
          }

          if (!artworkStatus.logo) {
            try {
              const logosRes = await axios.get(`https://www.steamgriddb.com/api/v2/logos/game/${gameId}`, {
                headers,
                timeout: 5000,
              });
              const imgUrl = logosRes.data?.data?.[0]?.url;
              if (imgUrl && (await saveArtworkToSteamGrid(allGridDirs, appId, 'logo', imgUrl))) {
                artworkStatus.logo = true;
              }
            } catch {}
          }

          if (needAutoIcon) {
            try {
              const iconsRes = await axios.get(`https://www.steamgriddb.com/api/v2/icons/game/${gameId}`, {
                headers,
                timeout: 5000,
              });
              const imgUrl = iconsRes.data?.data?.[0]?.url;
              if (imgUrl) {
                const saved = await saveIconToSteamGrid(allGridDirs, primaryGridDir, appId, imgUrl);
                if (saved) {
                  artworkStatus.icon = true;
                  savedIconCleanPath = saved;
                }
              }
            } catch {}
          }
        }
      } catch {}
    }

    // Fallback: extract icon from the game's .exe if still no icon
    if (!artworkStatus.icon && !hasExistingIcon && params.customArtwork?.icon !== '' && cleanExe) {
      const savedExeIcon = await saveIconToSteamGrid(allGridDirs, primaryGridDir, appId, `exe:${cleanExe}`);
      if (savedExeIcon) {
        artworkStatus.icon = true;
        savedIconCleanPath = savedExeIcon;
      }
    }

    if (savedIconCleanPath) {
      updateShortcutIconInVdf(allUserDirs, appId, savedIconCleanPath);
    }
  }

  return {
    success: true,
    appId,
    appName: params.appName,
    exe: cleanExe,
    startDir: cleanStartDir,
    compatTool,
    artwork: artworkStatus,
    message: `Ярлык «${params.appName}» и все обложки успешно добавлены в Steam!`,
  };
}

const GAMECUBE_HELPER_SCRIPT_CONTENT = `#!/usr/bin/env bash
# ==============================================================================
# GameCube-Manager - Universal SteamOS / Gamescope & Desktop Session Manager
# ==============================================================================
# Seamlessly handles:
#   1. restart / reload: soft restart of Steam inside Gamescope (no greeter drop)
#   2. plasma / desktop / 1: clean switch to KDE Plasma Desktop
#   3. gamescope / steam / 0: clean return to Gaming Mode (Gamescope)
# Compatible with both Plasma Login Manager (plasmalogin) and SDDM.
# ==============================================================================

set -uo pipefail


ACTION="\${1:-restart}"
echo "[GameCube-Session] Requested action: \${ACTION}"

# 1. Determine active non-root desktop user and environment
ACTIVE_USER="\${SUDO_USER:-}"
if [ -z "$ACTIVE_USER" ] || [ "$ACTIVE_USER" = "root" ]; then
    ACTIVE_USER=$(who 2>/dev/null | awk '{print $1}' | head -n1 || true)
fi

if [ -z "$ACTIVE_USER" ] || [ "$ACTIVE_USER" = "root" ]; then
    if [ -d "/run/user" ]; then
        for u in /run/user/[0-9]*; do
            if [ -d "$u" ]; then
                uid_num=$(basename "$u")
                uid_name=$(id -nu "$uid_num" 2>/dev/null || true)
                if [ -n "$uid_name" ] && [ "$uid_name" != "root" ]; then
                    ACTIVE_USER="$uid_name"
                    break
                fi
            fi
        done
    fi
fi

if [ -z "$ACTIVE_USER" ] || [ "$ACTIVE_USER" = "root" ]; then
    if [ -d "/home/gamecube" ]; then
        ACTIVE_USER="gamecube"
    elif [ -d "/home/deck" ]; then
        ACTIVE_USER="deck"
    else
        ACTIVE_USER=$(ls -1 /home 2>/dev/null | head -n1 || echo "gamecube")
    fi
fi

ACTIVE_UID=$(id -u "$ACTIVE_USER" 2>/dev/null || echo "1000")
USER_HOME=$(eval echo "~$ACTIVE_USER")

export XDG_RUNTIME_DIR="/run/user/\${ACTIVE_UID}"
export DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/\${ACTIVE_UID}/bus"

echo "[GameCube-Session] Target desktop user: \${ACTIVE_USER} (UID: \${ACTIVE_UID})"

can_sudo() {
    command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null
}

# Helper to run commands cleanly as the desktop user (works in rootless podman and on host)
run_as_user() {
    env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" "$@" 2>/dev/null && return 0
    if [ "$(id -u)" -eq 0 ] && command -v sudo >/dev/null 2>&1; then
        sudo -u "$ACTIVE_USER" env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" "$@" 2>/dev/null && return 0
    fi
    if command -v runuser >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
        runuser -u "$ACTIVE_USER" -- env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" "$@" 2>/dev/null && return 0
    fi
    env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" "$@" 2>/dev/null || true
}

# Helper to run systemctl --user commands cleanly for the target user
user_systemctl() {
    run_as_user systemctl --user "$@"
}

# 2. Detect available session .desktop files
GAMESCOPE_SESSION=""
for candidate in \\
    "gamescope-session-steam.desktop" \\
    "gamescope-wayland.desktop" \\
    "gamescope-session.desktop" \\
    "steam.desktop" \\
    "steamos.desktop"; do
    if [ -f "/usr/share/wayland-sessions/\${candidate}" ] || [ -f "/usr/share/xsessions/\${candidate}" ]; then
        GAMESCOPE_SESSION="\${candidate}"
        break
    fi
done
[ -z "$GAMESCOPE_SESSION" ] && GAMESCOPE_SESSION="gamescope-session-steam.desktop"

DESKTOP_SESSION=""
for candidate in \\
    "plasma.desktop" \\
    "plasmawayland.desktop" \\
    "gnome.desktop" \\
    "gnome-wayland.desktop"; do
    if [ -f "/usr/share/wayland-sessions/\${candidate}" ] || [ -f "/usr/share/xsessions/\${candidate}" ]; then
        DESKTOP_SESSION="\${candidate}"
        break
    fi
done
[ -z "$DESKTOP_SESSION" ] && DESKTOP_SESSION="plasma.desktop"

# Helper function to write autologin config for plasmalogin and SDDM
set_autologin_session() {
    local target_session="$1"
    echo "[GameCube-Session] Configuring autologin for session: \${target_session}..."

    # Clean up legacy / conflicting drop-ins that break desktop switching
    rm -f /etc/sddm.conf.d/zz-gamecube-session.conf 2>/dev/null || sudo rm -f /etc/sddm.conf.d/zz-gamecube-session.conf 2>/dev/null || true
    rm -f /etc/plasmalogin.conf.d/zz-gamecube-session.conf 2>/dev/null || sudo rm -f /etc/plasmalogin.conf.d/zz-gamecube-session.conf 2>/dev/null || true

    # A. Plasma Login Manager (/etc/plasmalogin.conf.d/)
    if [ -d "/etc/plasmalogin.conf.d" ] || command -v plasmalogin >/dev/null 2>&1 || systemctl is-active --quiet plasmalogin.service 2>/dev/null; then
        mkdir -p "/etc/plasmalogin.conf.d" 2>/dev/null || sudo mkdir -p "/etc/plasmalogin.conf.d" 2>/dev/null || true
        cat << EOF > /etc/plasmalogin.conf.d/autologin.conf 2>/dev/null || printf "[Autologin]\\nUser=\${ACTIVE_USER}\\nSession=\${target_session}\\n" | sudo tee /etc/plasmalogin.conf.d/autologin.conf >/dev/null 2>&1 || true
[Autologin]
User=\${ACTIVE_USER}
Session=\${target_session}
EOF
        echo "[GameCube-Session] Updated /etc/plasmalogin.conf.d/autologin.conf"
    fi

    # B. SDDM (/etc/sddm.conf.d/)
    if [ -d "/etc/sddm.conf.d" ] || command -v sddm >/dev/null 2>&1 || systemctl is-active --quiet sddm.service 2>/dev/null; then
        mkdir -p "/etc/sddm.conf.d" 2>/dev/null || sudo mkdir -p "/etc/sddm.conf.d" 2>/dev/null || true
        cat << EOF > /etc/sddm.conf.d/autologin.conf 2>/dev/null || printf "[Autologin]\\nUser=\${ACTIVE_USER}\\nSession=\${target_session}\\nRelogin=true\\n" | sudo tee /etc/sddm.conf.d/autologin.conf >/dev/null 2>&1 || true
[Autologin]
User=\${ACTIVE_USER}
Session=\${target_session}
Relogin=true
EOF
        echo "[GameCube-Session] Updated /etc/sddm.conf.d/autologin.conf"
    fi

    # C. Update SDDM state.conf
    if [ -d "/var/lib/sddm" ]; then
        local sess_path="/usr/share/wayland-sessions/\${target_session}"
        [ ! -f "$sess_path" ] && sess_path="/usr/share/xsessions/\${target_session}"
        cat << EOF > /var/lib/sddm/state.conf 2>/dev/null || printf "[Last]\\nSession=\${sess_path}\\nUser=\${ACTIVE_USER}\\n" | sudo tee /var/lib/sddm/state.conf >/dev/null 2>&1 || true
[Last]
Session=\${sess_path}
User=\${ACTIVE_USER}
EOF
    fi
}

# 3. Handle Actions
case "$ACTION" in
    plasma|desktop|1|*plasma*|*desktop*)
        # SWITCH TO DESKTOP MODE (Called by Steam Power menu "Switch to Desktop")
        echo "[GameCube-Session] Switching to Desktop Mode (\${DESKTOP_SESSION})..."
        set_autologin_session "\${DESKTOP_SESSION}"

        # Cleanly stop gamescope systemd user services
        user_systemctl stop gamescope-session-plus@steam.service
        user_systemctl stop gamescope-session.service

        # Graceful shutdown of Steam client
        run_as_user steam -shutdown
        sleep 1

        # If gamescope process is still lingering, terminate gently
        pkill -u "$ACTIVE_UID" -x gamescope 2>/dev/null || true

        # Trigger display manager to pick up new desktop session immediately
        if systemctl is-active --quiet plasmalogin.service 2>/dev/null; then
            systemctl restart plasmalogin.service 2>/dev/null || sudo systemctl restart plasmalogin.service 2>/dev/null || true
        elif systemctl is-active --quiet sddm.service 2>/dev/null; then
            systemctl restart sddm.service 2>/dev/null || sudo systemctl restart sddm.service 2>/dev/null || true
        fi
        ;;

    gamescope|game|steam|0|*gamescope*|*steam*)
        # RETURN TO GAMING MODE (Called by Desktop "Return to Gaming Mode" icon)
        echo "[GameCube-Session] Switching to Gaming Mode (\${GAMESCOPE_SESSION})..."
        set_autologin_session "\${GAMESCOPE_SESSION}"

        # Close Plasma session gracefully via DBus
        run_as_user qdbus org.kde.Shutdown /Shutdown logout
        sleep 1

        # Fallback termination of plasma if still alive
        if pgrep -u "$ACTIVE_UID" -x plasmashell >/dev/null 2>&1; then
            pkill -u "$ACTIVE_UID" -x plasmashell 2>/dev/null || true
            pkill -u "$ACTIVE_UID" -x ksmserver 2>/dev/null || true
            pkill -u "$ACTIVE_UID" -x kwin_wayland 2>/dev/null || true
        fi

        # Trigger display manager
        if systemctl is-active --quiet plasmalogin.service 2>/dev/null; then
            systemctl restart plasmalogin.service 2>/dev/null || sudo systemctl restart plasmalogin.service 2>/dev/null || true
        elif systemctl is-active --quiet sddm.service 2>/dev/null; then
            systemctl restart sddm.service 2>/dev/null || sudo systemctl restart sddm.service 2>/dev/null || true
        fi
        ;;

    restart|reload|soft-restart|*)
        # SEAMLESS SOFT RESTART (Called by GameCube-Manager after shortcut changes)
        echo "[GameCube-Session] Performing seamless Gamescope session restart..."
        set_autologin_session "\${GAMESCOPE_SESSION}"

        RESTARTED=false

        # A. Priority: Restart gamescope-session-plus@steam.service (Fedora 44 / Bazzite / ChimeraOS)
        if run_as_user systemctl --user is-active --quiet gamescope-session-plus@steam.service; then
            echo "[GameCube-Session] Restarting systemd user service: gamescope-session-plus@steam.service..."
            user_systemctl restart gamescope-session-plus@steam.service
            RESTARTED=true
        fi

        # B. Fallback: Restart standard gamescope-session.service
        if [ "$RESTARTED" = false ] && run_as_user systemctl --user is-active --quiet gamescope-session.service; then
            echo "[GameCube-Session] Restarting systemd user service: gamescope-session.service..."
            user_systemctl restart gamescope-session.service
            RESTARTED=true
        fi

        # C. Fallback: Signal Steam client cleanly
        if [ "$RESTARTED" = false ]; then
            echo "[GameCube-Session] Restarting Steam client cleanly inside compositor..."
            run_as_user steam -shutdown
            sleep 2
            pkill -u "$ACTIVE_UID" -x steam 2>/dev/null || true
        fi
        ;;
esac

echo "[GameCube-Session] Operation completed successfully."
exit 0
`;

/**
 * Cleans up any conflicting static session overrides that break desktop switching.
 */
function cleanupLegacySessionOverrides() {
  try {
    const sddmConfD = '/host_root/etc/sddm.conf.d';
    const plasmaloginConfD = '/host_root/etc/plasmalogin.conf.d';
    if (fs.existsSync(path.join(sddmConfD, 'zz-gamecube-session.conf'))) {
      fs.unlinkSync(path.join(sddmConfD, 'zz-gamecube-session.conf'));
      console.log('[Steam] Removed conflicting /etc/sddm.conf.d/zz-gamecube-session.conf');
    }
    if (fs.existsSync(path.join(plasmaloginConfD, 'zz-gamecube-session.conf'))) {
      fs.unlinkSync(path.join(plasmaloginConfD, 'zz-gamecube-session.conf'));
      console.log('[Steam] Removed conflicting /etc/plasmalogin.conf.d/zz-gamecube-session.conf');
    }
  } catch (err: any) {
    console.warn('[Steam] Could not clean legacy session overrides:', err.message);
  }
}

/**
 * Ensures the seamless GameCube restart helper is present on the host filesystem.
 */
function ensureGamecubeRestartHelperInstalled() {
  try {
    const targetDir = '/host_root/usr/local/bin';
    const targetPath = path.join(targetDir, 'gamecube-restart-steam');
    if (fs.existsSync(targetDir)) {
      fs.writeFileSync(targetPath, GAMECUBE_HELPER_SCRIPT_CONTENT, { mode: 0o755 });
      console.log(`[Steam] Auto-installed seamless helper script to ${targetPath}`);

      // Ensure steamos-session-select symlink points to gamecube-restart-steam
      const sessionSelectPath = path.join(targetDir, 'steamos-session-select');
      try {
        if (!fs.existsSync(sessionSelectPath) || fs.lstatSync(sessionSelectPath).isSymbolicLink()) {
          if (fs.existsSync(sessionSelectPath)) fs.unlinkSync(sessionSelectPath);
          fs.symlinkSync('/usr/local/bin/gamecube-restart-steam', sessionSelectPath);
          console.log(`[Steam] Symlinked ${sessionSelectPath} -> /usr/local/bin/gamecube-restart-steam`);
        }
      } catch {}
    }
  } catch (err: any) {
    console.warn('[Steam] Could not auto-install gamecube-restart-steam:', err.message);
  }
}

function findSteamOsHelperScripts(): string[] {
  const found: string[] = [];
  const check = (p: string) => {
    try {
      if (fs.existsSync(p) && !found.includes(p)) {
        found.push(p);
      }
    } catch {}
  };

  // 1. Dedicated GameCube restart helper script (highest priority)
  check('/host_root/usr/local/bin/gamecube-restart-steam');
  check('/host_root/usr/bin/gamecube-restart-steam');

  // 2. Manually configured helper script path in settings
  const configured = settingsQueries.get('steamos_helper_script', '');
  if (configured) {
    check(toInternalPath(configured));
    check(configured);
  }

  // 3. Standard SteamOS / Bazzite system scripts
  const standard = [
    '/host_root/usr/local/bin/restart-gamescope',
    '/host_root/usr/bin/restart-gamescope',
    '/host_root/usr/local/bin/restart-steam',
    '/host_root/usr/bin/restart-steam',
    '/host_root/usr/bin/steamos-session-select',
    '/host_root/usr/local/bin/steamos-session-select',
    '/host_root/usr/bin/steamosctl',
  ];
  standard.forEach(check);

  return found;
}

export function reloadSteamGameMode(): { success: boolean; methods: string[]; message: string } {
  if (config.isWindows) {
    return {
      success: true,
      methods: ['windows'],
      message: 'Windows: перезапустите Steam вручную для применения изменений',
    };
  }

  const executed: string[] = [];

  // Find active desktop user from /run/user/ (e.g. 1000 -> gamecube / deck)
  let activeUid = '1000';
  let activeUser = 'gamecube';

  try {
    const runUserDir = '/host_root/run/user';
    if (fs.existsSync(runUserDir)) {
      const uids = fs.readdirSync(runUserDir).filter((d) => /^\d+$/.test(d) && d !== '0');
      if (uids.length > 0) {
        activeUid = uids[0];
      }
    }
  } catch {}

  try {
    const passwdPath = '/host_root/etc/passwd';
    if (fs.existsSync(passwdPath)) {
      const lines = fs.readFileSync(passwdPath, 'utf-8').split('\n');
      for (const line of lines) {
        const parts = line.split(':');
        if (parts[2] === activeUid) {
          activeUser = parts[0];
          break;
        }
      }
    }
  } catch {}

  // 1. Clean up legacy / conflicting session overrides
  cleanupLegacySessionOverrides();

  // 2. Ensure GameCube helper script is deployed on host
  ensureGamecubeRestartHelperInstalled();

  // 3. Priority: Run dedicated GameCube restart helper if present
  const helpers = findSteamOsHelperScripts();
  console.log(`[Steam] Found helper scripts on host (user: ${activeUser}, UID: ${activeUid}):`, helpers);

  const configured = settingsQueries.get('steamos_helper_script', '');
  for (const script of helpers) {
    const hostPath = toCleanPath(script);
    const basename = path.basename(script);

    if (basename === 'gamecube-restart-steam' || (configured && script === toInternalPath(configured))) {
      try {
        console.log(`[Steam] Executing primary seamless helper: ${hostPath} restart`);
        const out = execSync(
          `chroot /host_root env XDG_RUNTIME_DIR=/run/user/${activeUid} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${activeUid}/bus ${hostPath} restart 2>&1 || chroot /host_root runuser -u ${activeUser} -- env XDG_RUNTIME_DIR=/run/user/${activeUid} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${activeUid}/bus ${hostPath} restart 2>&1 || true`,
          { timeout: 8000 }
        ).toString();
        console.log(`[Steam] Helper output:\n${out.trim()}`);
        executed.push(basename);
        return {
          success: true,
          methods: executed,
          message: `Выполнен бесшовный перезапуск через ${basename}. Сессия Gamescope обновится автоматически без выхода в экран входа.`,
        };
      } catch (err: any) {
        console.warn(`[Steam] Primary helper ${basename} failed:`, err.message);
      }
    }
  }

  // Fallback if dedicated helper did not run:
  for (const script of helpers) {
    const hostPath = toCleanPath(script);
    const basename = path.basename(script);

    try {
      if (basename === 'steamos-session-select') {
        console.log(`[Steam] Executing: steamos-session-select gamescope`);
        execSync(`chroot /host_root ${hostPath} gamescope 2>/dev/null || true`, { timeout: 4000, stdio: 'ignore' });
        executed.push(`steamos-session-select gamescope`);
      } else if (basename !== 'gamescope-session-steam' && basename !== 'gamescope-session') {
        console.log(`[Steam] Executing helper: ${hostPath}`);
        execSync(
          `chroot /host_root runuser -u ${activeUser} -- ${hostPath} 2>/dev/null || chroot /host_root ${hostPath} 2>/dev/null || true`,
          { timeout: 5000, stdio: 'ignore' }
        );
        executed.push(basename);
      }
    } catch (err: any) {
      console.warn(`[Steam] Helper script ${basename} failed:`, err.message);
    }
  }

  // Restart Gamescope session cleanly through user systemd (including gamescope-session-plus on Fedora/Bazzite)
  try {
    console.log(`[Steam] Restarting gamescope session via systemd --user for ${activeUser}...`);
    execSync(
      `chroot /host_root env XDG_RUNTIME_DIR=/run/user/${activeUid} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${activeUid}/bus systemctl --user restart gamescope-session-plus@steam 2>/dev/null || ` +
      `chroot /host_root env XDG_RUNTIME_DIR=/run/user/${activeUid} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${activeUid}/bus systemctl --user restart gamescope-session 2>/dev/null || ` +
      `chroot /host_root env XDG_RUNTIME_DIR=/run/user/${activeUid} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${activeUid}/bus systemctl --user restart gamescope-session-steam 2>/dev/null || ` +
      `chroot /host_root runuser -u ${activeUser} -- env XDG_RUNTIME_DIR=/run/user/${activeUid} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${activeUid}/bus systemctl --user restart gamescope-session-plus@steam 2>/dev/null || true`,
      { timeout: 4000, stdio: 'ignore' }
    );
    executed.push('systemctl --user restart gamescope-session');
  } catch {}

  // Ensure Gamescope is the selected session for SteamOS
  const hasSessionSelect = fs.existsSync('/host_root/usr/bin/steamos-session-select') || fs.existsSync('/host_root/usr/local/bin/steamos-session-select');
  if (hasSessionSelect) {
    try {
      execSync('chroot /host_root steamos-session-select gamescope 2>/dev/null || true', { timeout: 3000, stdio: 'ignore' });
      executed.push('steamos-session-select gamescope');
    } catch {}
  }

  // Graceful steam -shutdown
  try {
    execSync(`chroot /host_root runuser -u ${activeUser} -- steam -shutdown 2>/dev/null || chroot /host_root steam -shutdown 2>/dev/null || true`, {
      timeout: 3000,
      stdio: 'ignore',
    });
    executed.push('steam -shutdown');
  } catch {}

  return {
    success: true,
    methods: executed,
    message: `Команда отправлена через композитор Gamescope (${executed.join(', ') || 'steam -shutdown'}). Интерфейс перезапустится в Game Mode без вылета в экран входа.`,
  };
}

export function isSafeGameFolderToDelete(targetPath: string): { safe: boolean; reason?: string; resolvedPath?: string } {
  if (!targetPath || typeof targetPath !== 'string') {
    return { safe: false, reason: 'Не указан путь к каталогу' };
  }

  const clean = toCleanPath(targetPath.trim().replace(/^["]+|["]+$/g, ''));
  const cleanLower = clean.toLowerCase();

  // Forbid deleting games and folders inside official Steam libraries
  if (
    cleanLower.includes('steamlibrary') ||
    cleanLower.includes('steamapps') ||
    cleanLower.includes('.local/share/steam') ||
    cleanLower.includes('steam/steamapps')
  ) {
    return { safe: false, reason: 'Удаление официальных игр или файлов из директории Steam Library запрещено' };
  }

  try {
    const steamLibs = findSteamLibraryFolders();
    for (const lib of steamLibs) {
      const libClean = toCleanPath(lib).toLowerCase();
      if (cleanLower === libClean || cleanLower.startsWith(libClean + '/')) {
        return { safe: false, reason: 'Удаление официальных игр или файлов из директории Steam Library запрещено' };
      }
    }
  } catch {}

  const internal = toInternalPath(clean);

  // Normalize path
  const normalized = path.resolve(internal).toLowerCase();

  // Guard against dangerous root or system folders
  const dangerous = [
    '/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/media',
    '/mnt', '/opt', '/proc', '/root', '/run', '/sbin', '/srv', '/sys', '/tmp', '/usr', '/var',
    '/host_root', '/host_root/home', '/host_root/mnt', '/host_root/usr',
    '/host_root/home/gamecube', '/host_root/home/deck',
    '/home/gamecube', '/home/deck',
    '/mnt/game_data',
    '/mnt/game_data/games',
    '/mnt/game_data/downloads',
    '/mnt/game_data/steamlibrary',
    '/mnt/game_data/steamlibrary/steamapps',
    '/mnt/game_data/steamlibrary/steamapps/common',
  ];

  for (const d of dangerous) {
    if (normalized === path.resolve(d).toLowerCase() || normalized === path.resolve(toInternalPath(d)).toLowerCase()) {
      return { safe: false, reason: `Запрещено удалять системный или корневой каталог: ${clean}` };
    }
  }

  // Must have at least 3 path segments
  const parts = clean.split(/[/\\]/).filter(Boolean);
  if (parts.length < 3) {
    return { safe: false, reason: 'Слишком короткий путь каталога для безопасного удаления' };
  }

  return { safe: true, resolvedPath: internal };
}

export type ProtonSourceKey = 'ge' | 'cachyos';

export interface ProtonReleaseItem {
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

type CachedProtonRelease = Omit<ProtonReleaseItem, 'installed' | 'installedId'>;

export type ProtonInstallJobStatus =
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'completed'
  | 'error';

export interface ProtonInstallJob {
  jobId: string;
  tag: string;
  source: ProtonSourceKey;
  assetName: string;
  downloadUrl: string;
  sha512Url?: string;
  setAsDefault: boolean;
  status: ProtonInstallJobStatus;
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  statusText: string;
  installedId?: string;
  installedPath?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

const PROTON_REPOS: Record<ProtonSourceKey, { owner: string; repo: string; apiUrl: string }> = {
  ge: {
    owner: 'GloriousEggroll',
    repo: 'proton-ge-custom',
    apiUrl: 'https://api.github.com/repos/GloriousEggroll/proton-ge-custom/releases?per_page=15',
  },
  cachyos: {
    owner: 'CachyOS',
    repo: 'proton-cachyos',
    apiUrl: 'https://api.github.com/repos/CachyOS/proton-cachyos/releases?per_page=12',
  },
};

const ALLOWED_PROTON_URL_PREFIXES = [
  'https://github.com/GloriousEggroll/proton-ge-custom/releases/download/',
  'https://github.com/CachyOS/proton-cachyos/releases/download/',
];

const PROTON_RELEASES_CACHE_TTL_MS = 10 * 60 * 1000;
const protonReleasesCache = new Map<ProtonSourceKey, { fetchedAt: number; releases: CachedProtonRelease[] }>();
const protonInstallJobs = new Map<string, ProtonInstallJob>();

export function isAllowedProtonDownloadUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname !== 'github.com') return false;
    if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '') return false;
    if (/\.\./.test(parsed.pathname) || /%2f|%5c/i.test(parsed.pathname)) return false;
    return ALLOWED_PROTON_URL_PREFIXES.some((prefix) => parsed.href.startsWith(prefix));
  } catch {
    return false;
  }
}

export function isSafeAssetName(name: string): boolean {
  if (!name || typeof name !== 'string') return false;
  if (name.includes('..') || name.startsWith('.')) return false;
  return /^[A-Za-z0-9._-]+\.tar\.(gz|xz)$/.test(name);
}

function assertAllowedGitHubRedirect(options: Record<string, any>): void {
  const host = String(options.hostname || options.host || '').toLowerCase();
  const proto = String(options.protocol || 'https:').toLowerCase();
  const allowed =
    host === 'github.com' ||
    host === 'githubusercontent.com' ||
    host.endsWith('.githubusercontent.com');
  if (proto !== 'https:' || !allowed) {
    throw new Error(`Заблокирован небезопасный редирект при загрузке Proton: ${proto}//${host}`);
  }
}

function selectReleaseArchiveAsset(
  source: ProtonSourceKey,
  assets: any[]
): { archive: any; sha512?: any } | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;

  const validArchives = assets.filter((a) => {
    const name = String(a?.name || '');
    const url = String(a?.browser_download_url || '');
    if (!isSafeAssetName(name) || !isAllowedProtonDownloadUrl(url)) return false;
    if (/(arm64|aarch64)/i.test(name)) return false;
    if (source === 'ge') {
      return /^GE-Proton.*\.tar\.gz$/i.test(name);
    }
    return /^proton-cachyos-.*\.tar\.xz$/i.test(name);
  });

  if (validArchives.length === 0) return null;

  let archive = validArchives[0];
  if (source === 'cachyos' && validArchives.length > 1) {
    archive =
      validArchives.find((a) => /x86_64_v3/i.test(a.name)) ||
      validArchives.find((a) => /x86_64(?![_-]?v4)/i.test(a.name)) ||
      validArchives.find((a) => /x86_64/i.test(a.name)) ||
      validArchives[0];
  }

  const archiveName = String(archive.name);
  const assetBaseName = archiveName.replace(/\.tar\.(gz|xz)$/i, '');
  const shaCandidates = assets.filter((a) => {
    const name = String(a?.name || '');
    const url = String(a?.browser_download_url || '');
    return isAllowedProtonDownloadUrl(url) && /\.(sha512sum|sha512)$/i.test(name);
  });

  const sha512 =
    shaCandidates.find((a) => a.name === `${archiveName}.sha512sum`) ||
    shaCandidates.find((a) => a.name === `${assetBaseName}.sha512sum`) ||
    shaCandidates.find((a) => a.name === `${archiveName}.sha512`) ||
    shaCandidates.find((a) => a.name === `${assetBaseName}.sha512`) ||
    shaCandidates.find((a) => String(a.name).toLowerCase().includes(assetBaseName.toLowerCase())) ||
    (shaCandidates.length === 1 ? shaCandidates[0] : undefined);

  return { archive, sha512 };
}

async function fetchProtonReleasesForSource(
  source: ProtonSourceKey,
  forceRefresh: boolean
): Promise<{ releases: CachedProtonRelease[]; warning?: string }> {
  const cached = protonReleasesCache.get(source);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < PROTON_RELEASES_CACHE_TTL_MS) {
    return { releases: cached.releases };
  }

  const repoCfg = PROTON_REPOS[source];
  try {
    const res = await axios.get(repoCfg.apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'GameCube-Manager',
      },
      timeout: 8000,
    });

    const rawReleases = Array.isArray(res.data) ? res.data : [];
    const parsed: CachedProtonRelease[] = [];

    for (const rel of rawReleases) {
      if (rel?.draft) continue;
      const selected = selectReleaseArchiveAsset(source, rel?.assets || []);
      if (!selected) continue;

      const assetName = String(selected.archive.name);
      const assetBaseName = assetName.replace(/\.tar\.(gz|xz)$/i, '');
      const sizeBytes = Number(selected.archive.size) || 0;

      parsed.push({
        source,
        tag: String(rel.tag_name || assetBaseName),
        name: String(rel.name || rel.tag_name || assetBaseName),
        prerelease: Boolean(rel.prerelease),
        publishedAt: String(rel.published_at || ''),
        htmlUrl: String(rel.html_url || ''),
        assetName,
        assetBaseName,
        sizeBytes,
        sizeFormatted: formatBytes(sizeBytes),
        downloadUrl: String(selected.archive.browser_download_url),
        sha512Url: selected.sha512?.browser_download_url
          ? String(selected.sha512.browser_download_url)
          : undefined,
      });
    }

    protonReleasesCache.set(source, { fetchedAt: Date.now(), releases: parsed });
    return { releases: parsed };
  } catch (err: any) {
    const status = err?.response?.status;
    const reason =
      status === 403 || status === 429
        ? 'превышен лимит запросов GitHub API'
        : err?.message || 'GitHub API недоступен';

    if (cached) {
      return {
        releases: cached.releases,
        warning: `Не удалось обновить список релизов ${repoCfg.repo} (${reason}) — показаны кэшированные данные.`,
      };
    }

    return {
      releases: [],
      warning: `Не удалось получить релизы ${repoCfg.repo}: ${reason}.`,
    };
  }
}

function buildProtonMatchVariants(raw: string): string[] {
  const trimmed = String(raw || '').trim().toLowerCase();
  if (!trimmed) return [];
  const variants = new Set<string>([
    trimmed,
    trimmed.replace(/[-_]+/g, '-'),
    trimmed.replace(/[-_]+/g, '_'),
    trimmed.replace(/[-_\s]+/g, ''),
  ]);
  return Array.from(variants);
}

function findInstalledProtonMatch(
  release: CachedProtonRelease,
  customVersions: ProtonVersionInfo[]
): ProtonVersionInfo | undefined {
  const releaseKeys = new Set<string>([
    ...buildProtonMatchVariants(release.tag),
    ...buildProtonMatchVariants(release.assetBaseName),
  ]);

  for (const v of customVersions) {
    const candidates = [v.id, v.name, v.path ? path.basename(v.path) : ''];
    for (const cand of candidates) {
      for (const variant of buildProtonMatchVariants(cand)) {
        if (releaseKeys.has(variant)) {
          return v;
        }
      }
    }
  }

  return undefined;
}

function enrichReleasesWithInstalled(
  releases: CachedProtonRelease[],
  customVersions: ProtonVersionInfo[]
): ProtonReleaseItem[] {
  return releases.map((rel) => {
    const match = findInstalledProtonMatch(rel, customVersions);
    return {
      ...rel,
      installed: Boolean(match),
      installedId: match?.id,
    };
  });
}

function getActiveProtonInstallJob(): ProtonInstallJob | null {
  for (const job of protonInstallJobs.values()) {
    if (job.status === 'downloading' || job.status === 'verifying' || job.status === 'extracting') {
      return job;
    }
  }
  return null;
}

function pruneOldProtonJobs(): void {
  if (protonInstallJobs.size <= 20) return;
  const sorted = Array.from(protonInstallJobs.values()).sort((a, b) => a.createdAt - b.createdAt);
  for (const job of sorted) {
    if (protonInstallJobs.size <= 20) break;
    if (job.status === 'completed' || job.status === 'error') {
      protonInstallJobs.delete(job.jobId);
    }
  }
}

function parseExpectedSha512(content: string, assetName: string): string | null {
  const lines = String(content || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return null;

  const targetLine =
    lines.find((l) => l.toLowerCase().includes(assetName.toLowerCase())) ||
    (lines.length === 1 ? lines[0] : null);

  if (!targetLine) return null;
  const match = targetLine.match(/\b([a-fA-F0-9]{128})\b/);
  return match ? match[1].toLowerCase() : null;
}

async function computeFileSha512(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha512');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex').toLowerCase();
}

function peekTarTopLevelDir(archivePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const child = spawn('tar', ['-tf', archivePath], { stdio: ['ignore', 'pipe', 'ignore'] });

    const finish = (dir: string | null) => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {}
      resolve(dir);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        const cleaned = line.trim().replace(/^\.\//, '');
        if (!cleaned || cleaned.startsWith('/') || cleaned.includes('..')) continue;
        const firstSeg = cleaned.split('/')[0];
        if (firstSeg && firstSeg !== '.' && firstSeg !== '..') {
          finish(firstSeg);
          return;
        }
      }
    });

    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
  });
}

function extractTarArchive(archivePath: string, targetDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-xf', archivePath, '-C', targetDir], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2048) {
        stderr += chunk.toString('utf-8');
      }
    });

    child.on('error', (err) => {
      reject(new Error(`Не удалось запустить tar: ${err.message}`));
    });

    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Ошибка распаковки архива (tar код ${code}): ${stderr.trim() || 'неизвестная ошибка'}`));
      }
    });
  });
}

async function runProtonInstallJob(job: ProtonInstallJob): Promise<void> {
  let tmpArchivePath = '';
  try {
    const compatDir = getTargetCompatToolsDir();
    tmpArchivePath = path.join(compatDir, `.tmp_${job.jobId}_${job.assetName}`);

    // 1. Streaming download (0-80%)
    job.status = 'downloading';
    job.statusText = `Загрузка ${job.assetName}...`;
    job.updatedAt = Date.now();

    const response = await axios({
      method: 'GET',
      url: job.downloadUrl,
      responseType: 'stream',
      maxRedirects: 5,
      timeout: 60000,
      headers: { 'User-Agent': 'GameCube-Manager' },
      beforeRedirect: assertAllowedGitHubRedirect,
    });

    const totalBytes = parseInt(String(response.headers['content-length'] || '0'), 10) || 0;
    job.totalBytes = totalBytes;

    let lastSampleTime = Date.now();
    let lastSampleBytes = 0;

    response.data.on('data', (chunk: Buffer) => {
      job.downloadedBytes += chunk.length;
      const now = Date.now();
      const elapsedMs = now - lastSampleTime;
      if (elapsedMs >= 350) {
        const deltaBytes = job.downloadedBytes - lastSampleBytes;
        job.speedBytesPerSec = Math.round((deltaBytes * 1000) / elapsedMs);
        lastSampleTime = now;
        lastSampleBytes = job.downloadedBytes;
      }
      if (totalBytes > 0) {
        job.progress = Math.min(80, Math.floor((job.downloadedBytes / totalBytes) * 80));
      } else {
        job.progress = Math.min(75, Math.floor((job.downloadedBytes / (1024 * 1024)) * 0.15));
      }
      job.updatedAt = now;
    });

    await pipeline(response.data, fs.createWriteStream(tmpArchivePath));
    job.progress = 80;
    job.speedBytesPerSec = 0;
    job.updatedAt = Date.now();

    // 2. Optional SHA-512 verification (80-85%)
    if (job.sha512Url) {
      job.status = 'verifying';
      job.statusText = 'Проверка контрольной суммы SHA-512...';
      job.updatedAt = Date.now();

      const shaRes = await axios.get(job.sha512Url, {
        responseType: 'text',
        maxRedirects: 5,
        timeout: 15000,
        headers: { 'User-Agent': 'GameCube-Manager' },
        beforeRedirect: assertAllowedGitHubRedirect,
      });

      const expectedHash = parseExpectedSha512(String(shaRes.data || ''), job.assetName);
      if (!expectedHash) {
        throw new Error('Не удалось извлечь контрольную сумму SHA-512 из файла проверки');
      }

      const actualHash = await computeFileSha512(tmpArchivePath);
      if (actualHash !== expectedHash) {
        throw new Error(
          `Контрольная сумма SHA-512 не совпадает (ожидалось ${expectedHash.slice(0, 12)}..., получено ${actualHash.slice(0, 12)}...)`
        );
      }

      job.progress = 85;
      job.updatedAt = Date.now();
    } else {
      job.progress = 85;
    }

    // 3. Extraction (85-95%)
    job.status = 'extracting';
    job.statusText = `Распаковка ${job.assetName}...`;
    job.updatedAt = Date.now();

    const beforeDirs = new Set(fs.readdirSync(compatDir));
    const archiveTopDir = await peekTarTopLevelDir(tmpArchivePath);
    await extractTarArchive(tmpArchivePath, compatDir);

    job.progress = 95;
    job.updatedAt = Date.now();

    // 4. Identify extracted directory & fix ownership
    const afterEntries = fs.readdirSync(compatDir, { withFileTypes: true });
    const newDirEntry = afterEntries.find(
      (e) =>
        !beforeDirs.has(e.name) &&
        !e.name.startsWith('.') &&
        (e.isDirectory() || (e.isSymbolicLink() && fs.statSync(path.join(compatDir, e.name)).isDirectory()))
    );

    const assetBaseName = job.assetName.replace(/\.tar\.(gz|xz)$/i, '');
    const candidateNames = [newDirEntry?.name, archiveTopDir, assetBaseName].filter(
      (n): n is string => Boolean(n && !n.startsWith('.') && !n.includes('..') && !n.includes('/'))
    );

    let extractedDir = '';
    for (const dirName of candidateNames) {
      const candPath = path.join(compatDir, dirName);
      try {
        if (fs.existsSync(candPath) && fs.statSync(candPath).isDirectory()) {
          extractedDir = candPath;
          break;
        }
      } catch {}
    }

    if (!extractedDir) {
      throw new Error('Не удалось определить распакованный каталог Proton');
    }

    job.statusText = 'Настройка прав доступа (gamecube)...';
    job.updatedAt = Date.now();
    preserveTreeOwnership(extractedDir, compatDir);

    // 5. Resolve real installedId and optionally set as default
    const vdfTools = parseCompatibilityToolVdf(path.join(extractedDir, 'compatibilitytool.vdf'));
    const installedId = vdfTools.length > 0 ? vdfTools[0].id : path.basename(extractedDir);

    if (job.setAsDefault) {
      settingsQueries.set('default_proton_version', normalizeCompatTool(installedId));
    }

    // 6. Complete
    job.installedId = installedId;
    job.installedPath = toCleanPath(extractedDir);
    job.status = 'completed';
    job.progress = 100;
    job.statusText = `Установлено: ${installedId}`;
    job.completedAt = Date.now();
    job.updatedAt = Date.now();
  } catch (err: any) {
    job.status = 'error';
    job.error = err?.message || 'Ошибка при установке Proton';
    job.statusText = job.error || 'Ошибка при установке Proton';
    job.speedBytesPerSec = 0;
    job.completedAt = Date.now();
    job.updatedAt = Date.now();
  } finally {
    if (tmpArchivePath) {
      await fs.promises.rm(tmpArchivePath, { force: true }).catch(() => {});
    }
  }
}

export async function steamRoutes(fastify: FastifyInstance) {
  fastify.addHook('preHandler', async (request, reply) => {
    // Allow unauthenticated image loading for <img> tags displaying local Steam grid covers and .exe icons
    if (
      request.url.startsWith('/api/steam/grid-image/') ||
      request.routeOptions?.url === '/grid-image/:appId' ||
      request.url === '/api/steam/exe-icon' ||
      request.url.startsWith('/api/steam/exe-icon?') ||
      request.routeOptions?.url === '/exe-icon'
    ) {
      return;
    }
    return authenticate(request, reply);
  });

  // Extract and serve embedded icon from a game's .exe file
  fastify.get('/exe-icon', async (request, reply) => {
    const { path: exePath } = request.query as { path?: string };
    if (!exePath || !exePath.trim()) {
      return reply.status(400).send({ error: 'path parameter is required' });
    }

    const internalPath = toInternalPath(exePath.replace(/^["']+|["']+$/g, '').trim());
    if (!isAllowedGameExePath(internalPath)) {
      return reply.status(403).send({ error: 'Forbidden: invalid or unauthorized executable path' });
    }

    const extracted = extractExeIconBuffer(internalPath);
    if (!extracted) {
      return reply.status(404).send({ error: 'Executable icon not found' });
    }

    reply.header('Content-Type', extracted.mime);
    reply.header('Cache-Control', 'public, max-age=3600');
    return reply.send(extracted.buffer);
  });

  // Serve local Steam grid artwork saved in userdata/<userId>/config/grid/
  fastify.get('/grid-image/:appId', async (request, reply) => {
    const { appId } = request.params as { appId: string };
    const { type } = request.query as { type?: string };

    if (!appId || !/^\d+$/.test(appId)) {
      return reply.status(400).send({ error: 'Invalid appId' });
    }

    const allowedTypes: GridArtworkType[] = ['banner', 'hero', 'poster', 'logo', 'icon'];
    const preferredType = type && allowedTypes.includes(type as GridArtworkType) ? (type as GridArtworkType) : undefined;

    const numId = Number(appId) >>> 0;
    const found = findLocalGridArtworkFile(numId, preferredType);
    if (!found) {
      return reply.status(404).send({ error: 'Grid artwork not found' });
    }

    try {
      const buf = fs.readFileSync(found.filePath);
      let contentType = 'image/png';
      if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
        contentType = 'image/x-icon';
      } else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        contentType = 'image/jpeg';
      } else if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        contentType = 'image/webp';
      } else if (found.filePath.endsWith('.ico')) {
        contentType = 'image/x-icon';
      } else if (found.filePath.endsWith('.jpg') || found.filePath.endsWith('.jpeg')) {
        contentType = 'image/jpeg';
      }
      reply.header('Content-Type', contentType);
      reply.header('Cache-Control', 'public, max-age=300');
      return reply.send(buf);
    } catch (err: any) {
      return reply.status(500).send({ error: 'Failed to read grid image', details: err.message });
    }
  });

  // List real installed Steam games from discovered libraries (e.g. /mnt/game_data/SteamLibrary)
  fastify.get('/installed-games', async (request, reply) => {
    try {
      const data = scanInstalledGames();

      // Enrich custom/non-official games that don't yet have a Steam AppID or headerImage via cached Steam Store lookup
      const unresolved = data.games.filter((g) => !g.isOfficialSteam && (!g.appId || !g.headerImage));
      if (unresolved.length > 0) {
        await Promise.allSettled(
          unresolved.map(async (g) => {
            const resolved = await resolveAppIdAsync(g.name);
            if (resolved) {
              g.appId = resolved;
              if (!g.headerImage) {
                g.headerImage = `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${resolved}/header.jpg`;
              }
            }
          })
        );
      }

      return data;
    } catch (err: any) {
      return reply.status(500).send({
        error: 'Failed to scan installed Steam games',
        details: err.message,
      });
    }
  });

  // List discovered Steam libraries & Custom Games directories
  fastify.get('/libraries', async (request, reply) => {
    try {
      const rawLibs = findSteamLibraryFolders();
      const customLibs = getCustomGamesDirs();
      const list: Array<{ path: string; displayPath: string; commonPath: string; exists: boolean; type: string }> = rawLibs.map((p) => ({
        path: p,
        displayPath: toCleanPath(p),
        commonPath: toCleanPath(path.join(p, 'steamapps', 'common')),
        exists: fs.existsSync(p),
        type: 'steam',
      }));

      for (const c of customLibs) {
        const cleanC = toCleanPath(c);
        if (!list.some((l) => l.displayPath.toLowerCase() === cleanC.toLowerCase())) {
          list.push({
            path: c,
            displayPath: cleanC,
            commonPath: cleanC,
            exists: fs.existsSync(c),
            type: 'custom',
          });
        }
      }

      return {
        libraries: list,
        defaultCustomGamesPath: '/mnt/game_data/Games',
      };
    } catch (err: any) {
      return reply.status(500).send({
        error: 'Failed to get Steam libraries',
        details: err.message,
      });
    }
  });

  // List existing shortcuts
  fastify.get('/shortcuts', async (request, reply) => {
    const steamPaths = findSteamUserConfigDir();
    if (!steamPaths || !fs.existsSync(steamPaths.shortcutsFile)) {
      return {
        found: false,
        shortcutsFile: steamPaths?.shortcutsFile || null,
        shortcuts: [],
      };
    }

    try {
      const buffer = fs.readFileSync(steamPaths.shortcutsFile);
      const parsed = parseBinaryVdf(buffer);
      const rawShortcuts = parsed.shortcuts || {};

      // Auto-repair / normalize any existing CompatToolMapping entries in config.vdf & localconfig.vdf
      const files = getSteamConfigFiles();
      for (const file of files) {
        try {
          let content = fs.readFileSync(file, 'utf-8');
          let modified = false;
          if (content.includes('"Proton Experimental"')) {
            content = content.replace(/"name"\s+"Proton Experimental"/g, '"name"\t\t"proton_experimental"');
            modified = true;
          }
          if (content.includes('"Proton 9.0"')) {
            content = content.replace(/"name"\s+"Proton 9\.0"/g, '"name"\t\t"proton_9"');
            modified = true;
          }
          if (modified) {
            fs.writeFileSync(file, content, 'utf-8');
          }
        } catch {}
      }

      const compatMappings = readCompatToolMappings();
      const defaultProton = normalizeCompatTool(
        settingsQueries.get('default_proton_version', 'proton_experimental')
      );
      const shortcuts: SteamShortcut[] = (Object.values(rawShortcuts) as SteamShortcut[]).map((s) => {
        const unsignedAppId = s.appid !== undefined && s.appid !== null ? (Number(s.appid) >>> 0) : null;
        const mappedTool = unsignedAppId !== null ? compatMappings[String(unsignedAppId)] : undefined;
        const resolvedCompatTool =
          mappedTool || (s.compat_tool ? normalizeCompatTool(s.compat_tool) : '') || defaultProton;
        return {
          ...s,
          compat_tool: resolvedCompatTool,
        };
      });

      return {
        found: true,
        shortcutsFile: steamPaths.shortcutsFile,
        gridDir: steamPaths.gridDir,
        shortcuts,
      };
    } catch (err: any) {
      return reply.status(500).send({
        error: 'Failed to read or parse shortcuts.vdf',
        details: err.message,
      });
    }
  });

  // Add or update shortcut
  fastify.post('/shortcuts', async (request, reply) => {
    const {
      appName,
      exe,
      startDir,
      launchOptions,
      tags,
      compatTool,
    } = request.body as {
      appName?: string;
      exe?: string;
      startDir?: string;
      launchOptions?: string;
      tags?: string[];
      compatTool?: string;
    };

    if (!appName || !exe) {
      return reply.status(400).send({ error: 'appName and exe are required' });
    }

    const steamPaths = findSteamUserConfigDir();
    if (!steamPaths) {
      return reply.status(404).send({
        error: 'Steam userdata directory not found. Please configure path in Settings.',
      });
    }

    // Ensure config & grid directories exist
    if (!fs.existsSync(steamPaths.configDir)) {
      fs.mkdirSync(steamPaths.configDir, { recursive: true });
    }
    ensureSteamDirSync(steamPaths.gridDir, steamPaths.userDir);

    let parsed: Record<string, any> = { shortcuts: {} };
    if (fs.existsSync(steamPaths.shortcutsFile)) {
      try {
        const buf = fs.readFileSync(steamPaths.shortcutsFile);
        parsed = parseBinaryVdf(buf);
        if (!parsed.shortcuts) parsed.shortcuts = {};
        // Backup
        fs.copyFileSync(steamPaths.shortcutsFile, `${steamPaths.shortcutsFile}.bak`);
      } catch (err) {
        console.warn('[Steam] Could not parse existing shortcuts.vdf, starting fresh');
      }
    }

    const appId = generateSteamAppId(exe, appName);
    const existingIndex = Object.keys(parsed.shortcuts).length;

    const formattedTags: Record<string, string> = {};
    if (tags && Array.isArray(tags)) {
      tags.forEach((t, i) => {
        formattedTags[String(i)] = t;
      });
    }

    const defaultProton = settingsQueries.get('default_proton_version', 'proton_experimental');
    const chosenTool = normalizeCompatTool(compatTool || defaultProton);

    const newShortcut: SteamShortcut = {
      appid: appId,
      AppName: appName,
      Exe: `"${exe}"`,
      StartDir: startDir ? `"${startDir}"` : `"${path.dirname(exe)}"`,
      icon: '',
      ShortcutPath: '',
      LaunchOptions: launchOptions || '',
      IsHidden: 0,
      AllowDesktopConfig: 1,
      AllowOverlay: 1,
      OpenVR: 0,
      Devkit: 0,
      DevkitGameID: '',
      DevkitOverrideAppID: 0,
      LastPlayTime: 0,
      FlatpakAppID: '',
      tags: formattedTags,
      compat_tool: chosenTool,
    };

    parsed.shortcuts[String(existingIndex)] = newShortcut;

    const newBuffer = serializeBinaryVdf(parsed);
    ensureSteamDirSync(steamPaths.configDir, steamPaths.userDir);
    writeSteamFileSync(steamPaths.shortcutsFile, newBuffer, steamPaths.userDir);

    // Apply Proton compatibility mapping
    applyCompatToolMapping(appId, chosenTool);

    return {
      message: 'Shortcut added successfully',
      appId,
      shortcut: newShortcut,
      shortcutsFile: steamPaths.shortcutsFile,
    };
  });

  // Scan folder for executable candidates (.exe, .sh, .bin, .AppImage)
  fastify.get('/scan-executables', async (request, reply) => {
    const { path: dirPath } = request.query as { path?: string };
    if (!dirPath) {
      return reply.status(400).send({ error: 'path parameter is required' });
    }

    try {
      const result = scanGameExecutables(dirPath);
      return result;
    } catch (err: any) {
      return reply.status(500).send({ error: `Failed to scan executables: ${err.message}` });
    }
  });

  // Get artwork candidates (posters, banners, heroes, logos, icons) from Steam CDN, SteamGridDB & .exe
  fastify.get('/artwork-candidates', async (request, reply) => {
    const { name, appId, exe } = request.query as { name?: string; appId?: string; exe?: string };
    if (!name && !appId && !exe) {
      return reply.status(400).send({ error: 'name, appId or exe parameter is required' });
    }

    const numAppId = appId ? parseInt(appId, 10) : null;
    const authUser = getAuthUser(request);
    try {
      const candidates = await getArtworkCandidates(name || '', numAppId, exe, authUser?.id);
      return candidates;
    } catch (err: any) {
      return reply.status(500).send({ error: `Failed to fetch artwork candidates: ${err.message}` });
    }
  });

  // 1-Click Auto Add Shortcut With Artwork (Posters, Banners, Heroes, Logos, Icons)
  fastify.post('/shortcuts/auto-create', async (request, reply) => {
    const {
      appName,
      gamePath,
      exe,
      startDir,
      compatTool,
      launchOptions,
      installArtwork = true,
      resolvedSteamAppId,
      customArtwork,
    } = request.body as {
      appName?: string;
      gamePath?: string;
      exe?: string;
      startDir?: string;
      compatTool?: string;
      launchOptions?: string;
      installArtwork?: boolean;
      resolvedSteamAppId?: number;
      customArtwork?: {
        poster?: string;
        banner?: string;
        hero?: string;
        logo?: string;
        icon?: string;
      };
    };

    if (!appName && !gamePath) {
      return reply.status(400).send({ error: 'appName or gamePath is required' });
    }

    const resolvedAppName = appName || (gamePath ? path.basename(gamePath) : 'Unknown Game');
    const resolvedGamePath = gamePath || (exe ? path.dirname(exe) : '');

    const authUser = getAuthUser(request);

    try {
      const result = await autoCreateShortcut({
        appName: resolvedAppName,
        gamePath: resolvedGamePath,
        exe,
        startDir,
        compatTool,
        launchOptions,
        installArtwork,
        resolvedSteamAppId,
        userId: authUser?.id,
        customArtwork,
      });

      // Automatically trigger safe reload in SteamOS on the fly via compositor
      if (!config.isWindows) {
        try {
          reloadSteamGameMode();
        } catch (e: any) {
          console.warn('[Steam] Auto reload game mode failed:', e.message);
        }
      }

      return result;
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // Update an existing shortcut across all user shortcuts.vdf files (preserving appid & grid artwork)
  fastify.put('/shortcuts/:appId', async (request, reply) => {
    const { appId } = request.params as { appId: string };
    const {
      appName,
      exe,
      startDir,
      launchOptions,
      compatTool,
      icon,
    } = (request.body || {}) as {
      appName?: string;
      exe?: string;
      startDir?: string;
      launchOptions?: string;
      compatTool?: string;
      icon?: string;
    };

    const parsedAppId = Number(appId);
    if (!appId || !/^-?\d+$/.test(appId.trim()) || !Number.isFinite(parsedAppId)) {
      return reply.status(400).send({ error: 'Некорректный appId ярлыка' });
    }

    const numAppId = parsedAppId >>> 0;
    const allUserDirs = findAllSteamUserConfigDirs();
    if (allUserDirs.length === 0) {
      return reply.status(404).send({ error: 'Каталоги пользователей Steam не найдены' });
    }

    const primary = findSteamUserConfigDir();
    const normalizedCompatTool = compatTool !== undefined ? normalizeCompatTool(compatTool) : undefined;

    let resolvedIconPath: string | undefined;
    if (icon !== undefined) {
      if (icon === '') {
        resolvedIconPath = '';
      } else if (icon.trim()) {
        const primaryGridDir = primary?.gridDir || allUserDirs[0].gridDir;
        const allGridDirs = allUserDirs.map((u) => u.gridDir);
        const saved = await saveIconToSteamGrid(allGridDirs, primaryGridDir, numAppId, icon.trim());
        if (saved) {
          resolvedIconPath = saved;
        }
      }
    }

    let updatedAny = false;
    let updatedEntry: SteamShortcut | null = null;

    for (const steamPaths of allUserDirs) {
      if (!fs.existsSync(steamPaths.shortcutsFile)) continue;
      try {
        const buf = fs.readFileSync(steamPaths.shortcutsFile);
        const parsed = parseBinaryVdf(buf);
        if (!parsed.shortcuts) continue;

        let modified = false;
        for (const [k, v] of Object.entries(parsed.shortcuts)) {
          const entry = v as SteamShortcut;
          if (!entry || entry.appid === undefined || entry.appid === null) continue;
          if ((Number(entry.appid) >>> 0) === numAppId) {
            const nextEntry: SteamShortcut = { ...entry };
            if (appName !== undefined && appName.trim()) {
              nextEntry.AppName = appName.trim();
            }
            if (exe !== undefined) {
              const cleanExe = exe.replace(/^["']+|["']+$/g, '').trim();
              if (cleanExe) {
                nextEntry.Exe = `"${cleanExe}"`;
              }
            }
            if (startDir !== undefined) {
              const cleanStartDir = startDir.replace(/^["']+|["']+$/g, '').trim();
              if (cleanStartDir) {
                nextEntry.StartDir = `"${cleanStartDir}"`;
              }
            }
            if (launchOptions !== undefined) {
              nextEntry.LaunchOptions = launchOptions;
            }
            if (normalizedCompatTool !== undefined) {
              nextEntry.compat_tool = normalizedCompatTool;
            }
            if (resolvedIconPath !== undefined) {
              nextEntry.icon = resolvedIconPath;
            }

            parsed.shortcuts[k] = nextEntry;
            modified = true;
            updatedAny = true;

            if (!updatedEntry || (primary && steamPaths.userId === primary.userId)) {
              updatedEntry = nextEntry;
            }
          }
        }

        if (modified) {
          try {
            fs.copyFileSync(steamPaths.shortcutsFile, `${steamPaths.shortcutsFile}.bak`);
            preserveSteamOwnership(`${steamPaths.shortcutsFile}.bak`, steamPaths.userDir);
          } catch {}
          writeSteamFileSync(steamPaths.shortcutsFile, serializeBinaryVdf(parsed), steamPaths.userDir);
        }
      } catch (err: any) {
        console.warn(`[Steam] Error updating shortcut in ${steamPaths.shortcutsFile}:`, err.message);
      }
    }

    if (!updatedAny || !updatedEntry) {
      return reply.status(404).send({ error: 'Ярлык не найден в shortcuts.vdf' });
    }

    if (normalizedCompatTool !== undefined) {
      applyCompatToolMapping(numAppId, normalizedCompatTool);
    }

    return {
      message: 'Ярлык успешно обновлен',
      shortcut: updatedEntry,
    };
  });

  // List available Proton versions (custom from compatibilitytools.d, official, and builtin fallback)
  fastify.get('/proton-versions', async (request, reply) => {
    try {
      const versions = scanAvailableProtonVersions();
      const defaultVersion = normalizeCompatTool(
        settingsQueries.get('default_proton_version', 'proton_experimental')
      );
      return {
        versions,
        defaultVersion,
      };
    } catch (err: any) {
      return reply.status(500).send({
        error: 'Failed to scan Proton versions',
        details: err.message,
      });
    }
  });

  // Set default Proton version
  fastify.post('/default-proton', async (request, reply) => {
    const { version } = (request.body || {}) as { version?: string };
    const defaultVersion = normalizeCompatTool(version);
    settingsQueries.set('default_proton_version', defaultVersion);
    return {
      defaultVersion,
      message: `Версия Proton по умолчанию установлена: ${defaultVersion}`,
    };
  });

  // List available third-party Proton releases from GitHub (GE-Proton & Proton-CachyOS)
  fastify.get('/proton-releases', async (request) => {
    const { source = 'all', refresh = 'false' } = request.query as {
      source?: string;
      refresh?: string;
    };
    const forceRefresh = refresh === 'true';
    const requestedSources: ProtonSourceKey[] =
      source === 'ge' ? ['ge'] : source === 'cachyos' ? ['cachyos'] : ['ge', 'cachyos'];

    const fetchedResults = await Promise.all(
      requestedSources.map(async (src) => ({
        source: src,
        ...(await fetchProtonReleasesForSource(src, forceRefresh)),
      }))
    );

    const installedVersions = scanAvailableProtonVersions();
    const customVersions = installedVersions.filter((v) => v.source === 'custom');

    const warnings: string[] = [];
    const enrichedBySource: Record<ProtonSourceKey, ProtonReleaseItem[]> = {
      ge: enrichReleasesWithInstalled(protonReleasesCache.get('ge')?.releases || [], customVersions),
      cachyos: enrichReleasesWithInstalled(protonReleasesCache.get('cachyos')?.releases || [], customVersions),
    };

    const releases: ProtonReleaseItem[] = [];
    for (const item of fetchedResults) {
      if (item.warning) warnings.push(item.warning);
      const enriched = enrichReleasesWithInstalled(item.releases, customVersions);
      enrichedBySource[item.source] = enriched;
      releases.push(...enriched);
    }

    const geInstalledCount = customVersions.filter(
      (v) =>
        /(^|[-_])ge[-_]?proton/i.test(v.id) ||
        /(^|[-_])ge[-_]?proton/i.test(v.name) ||
        enrichedBySource.ge.some((r) => r.installedId === v.id)
    ).length;

    const cachyosInstalledCount = customVersions.filter(
      (v) =>
        /cachyos/i.test(v.id) ||
        /cachyos/i.test(v.name) ||
        enrichedBySource.cachyos.some((r) => r.installedId === v.id)
    ).length;

    const geLatest = enrichedBySource.ge.find((r) => !r.prerelease) || null;
    const cachyosLatest = enrichedBySource.cachyos.find((r) => !r.prerelease) || null;

    return {
      releases,
      summary: {
        ge: {
          latestTag: geLatest?.tag || null,
          installedCount: geInstalledCount,
          hasUpdate: Boolean(geLatest && !geLatest.installed),
        },
        cachyos: {
          latestTag: cachyosLatest?.tag || null,
          installedCount: cachyosInstalledCount,
          hasUpdate: Boolean(cachyosLatest && !cachyosLatest.installed),
        },
      },
      ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
    };
  });

  // Start background download & installation of a third-party Proton release
  fastify.post('/proton-install', async (request, reply) => {
    const body = (request.body || {}) as {
      tag?: string;
      source?: 'ge' | 'cachyos';
      downloadUrl?: string;
      assetName?: string;
      sha512Url?: string;
      setAsDefault?: boolean;
    };

    const downloadUrl = typeof body.downloadUrl === 'string' ? body.downloadUrl.trim() : '';
    const assetName = typeof body.assetName === 'string' ? body.assetName.trim() : '';
    const sha512Url = typeof body.sha512Url === 'string' ? body.sha512Url.trim() : '';

    if (!isAllowedProtonDownloadUrl(downloadUrl) || !isSafeAssetName(assetName)) {
      return reply.status(400).send({
        error: 'Недопустимый URL загрузки или имя файла архива Proton (разрешены только официальные релизы GE-Proton и Proton-CachyOS на GitHub).',
      });
    }

    if (sha512Url && !isAllowedProtonDownloadUrl(sha512Url)) {
      return reply.status(400).send({
        error: 'Недопустимый URL файла контрольной суммы SHA-512.',
      });
    }

    const activeJob = getActiveProtonInstallJob();
    if (activeJob) {
      return reply.status(409).send({
        error: 'Уже выполняется загрузка или установка другой версии Proton',
        activeJob,
      });
    }

    const inferredSource: ProtonSourceKey =
      body.source === 'cachyos' || downloadUrl.includes('/CachyOS/proton-cachyos/') ? 'cachyos' : 'ge';

    const jobId = crypto.randomUUID();
    const now = Date.now();
    const job: ProtonInstallJob = {
      jobId,
      tag: (body.tag || assetName.replace(/\.tar\.(gz|xz)$/i, '')).trim(),
      source: inferredSource,
      assetName,
      downloadUrl,
      ...(sha512Url ? { sha512Url } : {}),
      setAsDefault: Boolean(body.setAsDefault),
      status: 'downloading',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      statusText: 'Подготовка к загрузке...',
      createdAt: now,
      updatedAt: now,
    };

    protonInstallJobs.set(jobId, job);
    pruneOldProtonJobs();

    void runProtonInstallJob(job);

    return {
      jobId,
      message: 'Загрузка запущена',
      job,
    };
  });

  // Get active and recent Proton installation jobs
  fastify.get('/proton-install/status', async () => {
    const allJobs = Array.from(protonInstallJobs.values()).sort((a, b) => b.createdAt - a.createdAt);
    const activeJob =
      allJobs.find((j) => j.status === 'downloading' || j.status === 'verifying' || j.status === 'extracting') || null;
    const recentJobs = allJobs.slice(0, 5);

    return {
      activeJob,
      recentJobs,
    };
  });

  // Safely delete a third-party Proton installation from user compatibilitytools.d
  fastify.delete('/proton-custom/:toolId', async (request, reply) => {
    const { toolId } = request.params as { toolId: string };
    if (!toolId || toolId.includes('..') || /[/\\\0]/.test(toolId)) {
      return reply.status(400).send({ error: 'Некорректный идентификатор версии Proton' });
    }

    const versions = scanAvailableProtonVersions();
    const found = versions.find((v) => v.id === toolId);
    if (!found) {
      return reply.status(404).send({ error: `Версия Proton «${toolId}» не найдена` });
    }

    if (found.source !== 'custom' || !found.path) {
      return reply.status(400).send({
        error: 'Удаление разрешено только для сторонних версий Proton из compatibilitytools.d',
      });
    }

    const internalPath = toInternalPath(found.path);
    if (!fs.existsSync(internalPath)) {
      return reply.status(404).send({ error: `Каталог версии Proton не найден на диске: ${found.path}` });
    }

    let realTarget = '';
    try {
      realTarget = fs.realpathSync(internalPath);
      if (!fs.statSync(realTarget).isDirectory()) {
        return reply.status(400).send({ error: 'Указанный путь Proton не является каталогом' });
      }
    } catch (err: any) {
      return reply.status(500).send({ error: `Ошибка проверки пути: ${err.message}` });
    }

    const allowedCompatDirs = getExistingUserCompatToolsDirs();
    const parentReal = path.dirname(realTarget);
    const baseName = path.basename(realTarget);
    const isDirectChild =
      Boolean(baseName && baseName !== '.' && baseName !== '..') &&
      allowedCompatDirs.some((allowedDir) =>
        process.platform === 'win32'
          ? allowedDir.toLowerCase() === parentReal.toLowerCase()
          : allowedDir === parentReal
      );

    if (!isDirectChild) {
      return reply.status(403).send({
        error: 'Удаление заблокировано: каталог не является непосредственным дочерним каталогом разрешенной директории compatibilitytools.d',
      });
    }

    await fs.promises.rm(realTarget, { recursive: true, force: true });

    const currentDefault = normalizeCompatTool(
      settingsQueries.get('default_proton_version', 'proton_experimental')
    );
    let resetDefault = false;
    if (currentDefault === found.id || currentDefault.toLowerCase() === found.id.toLowerCase()) {
      settingsQueries.set('default_proton_version', 'proton_experimental');
      resetDefault = true;
    }

    return {
      message: `Версия ${found.name} удалена`,
      resetDefault,
    };
  });

  // Delete shortcut from shortcuts.vdf across all user directories (with optional disk deletion)
  fastify.delete('/shortcuts/:appId', async (request, reply) => {
    const { appId } = request.params as { appId: string };
    const { deleteFiles, gamePath } = request.query as { deleteFiles?: string; gamePath?: string };
    const shouldDeleteFiles = deleteFiles === 'true' || deleteFiles === '1';
    const targetId = parseInt(appId, 10);
    const allUserDirs = findAllSteamUserConfigDirs();
    if (allUserDirs.length === 0) {
      return reply.status(404).send({ error: 'Каталоги пользователей Steam не найдены' });
    }

    let deletedAny = false;
    let candidateDir: string | null = gamePath || null;

    for (const steamPaths of allUserDirs) {
      if (!fs.existsSync(steamPaths.shortcutsFile)) continue;
      try {
        const buf = fs.readFileSync(steamPaths.shortcutsFile);
        const parsed = parseBinaryVdf(buf);
        const rawShortcuts = parsed.shortcuts || {};

        let found = false;
        const newShortcuts: Record<string, any> = {};
        let newIdx = 0;

        for (const [k, v] of Object.entries(rawShortcuts)) {
          if ((v as any).appid === targetId) {
            found = true;
            deletedAny = true;
            if (!candidateDir) {
              const startDir = ((v as any).StartDir || '').replace(/^["]+|["]+$/g, '');
              const exe = ((v as any).Exe || '').replace(/^["]+|["]+$/g, '');
              candidateDir = startDir || (exe ? path.dirname(exe) : null);
            }
            continue;
          }
          newShortcuts[String(newIdx++)] = v;
        }

        if (found) {
          parsed.shortcuts = newShortcuts;
          fs.writeFileSync(steamPaths.shortcutsFile, serializeBinaryVdf(parsed));
        }

        // Clean up grid artwork files
        if (fs.existsSync(steamPaths.gridDir)) {
          const shortId = String(targetId);
          const longId = ((BigInt(targetId) << 32n) | 0x02000000n).toString();
          const gridFiles = fs.readdirSync(steamPaths.gridDir);
          for (const gf of gridFiles) {
            if (gf.startsWith(shortId) || gf.startsWith(longId)) {
              try {
                fs.unlinkSync(path.join(steamPaths.gridDir, gf));
              } catch {}
            }
          }
        }
      } catch (err: any) {
        console.warn(`[Steam] Error removing shortcut from ${steamPaths.shortcutsFile}:`, err.message);
      }
    }

    // Also remove from CompatToolMapping in config.vdf and localconfig.vdf
    removeCompatToolMapping(targetId);

    // If requested, delete game folder completely from disk
    let diskMessage = '';
    if (shouldDeleteFiles && candidateDir) {
      const check = isSafeGameFolderToDelete(candidateDir);
      if (check.safe && check.resolvedPath && fs.existsSync(check.resolvedPath)) {
        try {
          console.log(`[Steam] User deleting game directory from disk: ${check.resolvedPath}`);
          fs.rmSync(check.resolvedPath, { recursive: true, force: true });
          diskMessage = ` и каталог «${toCleanPath(candidateDir)}» удален с накопителя`;
        } catch (e: any) {
          console.warn(`[Steam] Failed to delete directory ${candidateDir}:`, e.message);
          diskMessage = ` (не удалось удалить файлы с диска: ${e.message})`;
        }
      }
    }

    // Auto-reload Game Mode
    try {
      reloadSteamGameMode();
    } catch {}

    if (!deletedAny) {
      return reply.status(404).send({ error: 'Ярлык не найден в shortcuts.vdf' });
    }

    return { message: `Ярлык и обложки успешно удалены из Steam${diskMessage}`, appId: targetId };
  });

  // Delete non-Steam local game folder directly from disk
  fastify.post('/delete-local-game', async (request, reply) => {
    const { path: rawPath, removeShortcuts = true } = request.body as {
      path: string;
      removeShortcuts?: boolean;
    };

    if (!rawPath) {
      return reply.status(400).send({ error: 'Путь к каталогу игры обязателен' });
    }

    const check = isSafeGameFolderToDelete(rawPath);
    if (!check.safe || !check.resolvedPath) {
      return reply.status(400).send({ error: check.reason || 'Недопустимый каталог для удаления' });
    }

    if (!fs.existsSync(check.resolvedPath)) {
      return reply.status(404).send({ error: `Каталог игры не найден на диске: ${rawPath}` });
    }

    try {
      console.log(`[Steam] Deleting local game folder from disk: ${check.resolvedPath}`);
      fs.rmSync(check.resolvedPath, { recursive: true, force: true });

      // Clean up shortcuts pointing to this folder
      if (removeShortcuts) {
        const cleanTarget = toCleanPath(rawPath).toLowerCase();
        const allUserDirs = findAllSteamUserConfigDirs();
        for (const steamPaths of allUserDirs) {
          if (!fs.existsSync(steamPaths.shortcutsFile)) continue;
          try {
            const buf = fs.readFileSync(steamPaths.shortcutsFile);
            const parsed = parseBinaryVdf(buf);
            const rawShortcuts = parsed.shortcuts || {};
            const newShortcuts: Record<string, any> = {};
            let newIdx = 0;
            let modified = false;

            for (const [k, v] of Object.entries(rawShortcuts)) {
              const startDir = ((v as any).StartDir || '').replace(/^["]+|["]+$/g, '').toLowerCase();
              const exe = ((v as any).Exe || '').replace(/^["]+|["]+$/g, '').toLowerCase();
              if (startDir.includes(cleanTarget) || exe.includes(cleanTarget)) {
                modified = true;
                const sId = (v as any).appid;
                if (sId) {
                  removeCompatToolMapping(sId);
                  if (fs.existsSync(steamPaths.gridDir)) {
                    const shortId = String(sId);
                    const longId = ((BigInt(sId) << 32n) | 0x02000000n).toString();
                    for (const gf of fs.readdirSync(steamPaths.gridDir)) {
                      if (gf.startsWith(shortId) || gf.startsWith(longId)) {
                        try {
                          fs.unlinkSync(path.join(steamPaths.gridDir, gf));
                        } catch {}
                      }
                    }
                  }
                }
                continue;
              }
              newShortcuts[String(newIdx++)] = v;
            }

            if (modified) {
              parsed.shortcuts = newShortcuts;
              fs.writeFileSync(steamPaths.shortcutsFile, serializeBinaryVdf(parsed));
            }
          } catch {}
        }
      }

      try {
        reloadSteamGameMode();
      } catch {}

      return {
        success: true,
        message: `Каталог игры «${toCleanPath(rawPath)}» успешно удален с диска`,
      };
    } catch (err: any) {
      return reply.status(500).send({
        error: `Не удалось удалить каталог игры: ${err.message}`,
      });
    }
  });

  // Restart Steam client on host to reload shortcuts and artworks in Game Mode
  fastify.post('/restart-steam', async (request, reply) => {
    try {
      console.log('[Steam] Triggering compositor-safe Game Mode reload...');
      const result = reloadSteamGameMode();
      return result;
    } catch (err: any) {
      return reply.status(500).send({
        error: 'Не удалось отправить команду перезапуска в Gamescope',
        details: err.message,
      });
    }
  });

  // SteamGridDB: Search games
  fastify.get('/grid/search', async (request, reply) => {
    const { q } = request.query as { q?: string };
    const authUser = getAuthUser(request);
    const apiKey = getSteamGridDbKey(authUser?.id);

    if (!apiKey) {
      return reply.status(400).send({
        error: 'Ключ SteamGridDB API не настроен. Укажите свой токен в «Настройки» или обратитесь к администратору.',
      });
    }

    if (!q || q.trim().length === 0) {
      return { games: [] };
    }

    try {
      const res = await axios.get(`https://www.steamgriddb.com/api/v2/search/autocomplete/${encodeURIComponent(q.trim())}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        timeout: 6000,
      });

      return {
        games: res.data.data || [],
      };
    } catch (err: any) {
      return reply.status(502).send({
        error: 'Failed to search SteamGridDB',
        details: err.message,
      });
    }
  });

  // SteamGridDB: Get artworks (grids, heroes, logos, icons)
  fastify.get('/grid/assets/:gameId', async (request, reply) => {
    const { gameId } = request.params as { gameId: string };
    const authUser = getAuthUser(request);
    const apiKey = getSteamGridDbKey(authUser?.id);

    if (!apiKey) {
      return reply.status(400).send({
        error: 'Ключ SteamGridDB API не настроен. Укажите свой токен в «Настройки».',
      });
    }

    try {
      const headers = { Authorization: `Bearer ${apiKey}` };

      const [gridsRes, heroesRes, logosRes, iconsRes] = await Promise.allSettled([
        axios.get(`https://www.steamgriddb.com/api/v2/grids/game/${gameId}?dimensions=600x900,460x215,920x430`, { headers, timeout: 6000 }),
        axios.get(`https://www.steamgriddb.com/api/v2/heroes/game/${gameId}`, { headers, timeout: 6000 }),
        axios.get(`https://www.steamgriddb.com/api/v2/logos/game/${gameId}`, { headers, timeout: 6000 }),
        axios.get(`https://www.steamgriddb.com/api/v2/icons/game/${gameId}`, { headers, timeout: 6000 }),
      ]);

      const grids = gridsRes.status === 'fulfilled' ? gridsRes.value.data.data || [] : [];
      const heroes = heroesRes.status === 'fulfilled' ? heroesRes.value.data.data || [] : [];
      const logos = logosRes.status === 'fulfilled' ? logosRes.value.data.data || [] : [];
      const icons = iconsRes.status === 'fulfilled' ? iconsRes.value.data.data || [] : [];

      return {
        grids: grids.map((g: any) => ({ id: g.id, url: g.url, thumb: g.thumb, width: g.width, height: g.height })),
        heroes: heroes.map((h: any) => ({ id: h.id, url: h.url, thumb: h.thumb, width: h.width, height: h.height })),
        logos: logos.map((l: any) => ({ id: l.id, url: l.url, thumb: l.thumb, width: l.width, height: l.height })),
        icons: icons.map((ic: any) => ({ id: ic.id, url: ic.url, thumb: ic.thumb, width: ic.width, height: ic.height })),
      };
    } catch (err: any) {
      return reply.status(502).send({ error: 'Failed to fetch assets from SteamGridDB', details: err.message });
    }
  });

  // Download artwork into Steam grid folder
  fastify.post('/grid/download', async (request, reply) => {
    const { appId, assetType, imageUrl } = request.body as {
      appId?: number | string;
      assetType?: 'poster' | 'banner' | 'hero' | 'logo' | 'icon';
      imageUrl?: string;
    };

    if (!appId || !imageUrl || !assetType) {
      return reply.status(400).send({ error: 'appId, assetType, and imageUrl are required' });
    }

    const steamPaths = findSteamUserConfigDir();
    if (!steamPaths) {
      return reply.status(404).send({ error: 'Steam userdata directory not found.' });
    }

    ensureSteamDirSync(steamPaths.gridDir, steamPaths.userDir);

    if (assetType === 'icon') {
      const parsedAppId = Number(appId);
      if (!Number.isFinite(parsedAppId)) {
        return reply.status(400).send({ error: 'Invalid appId' });
      }
      const numAppId = parsedAppId >>> 0;
      const allUserDirs = findAllSteamUserConfigDirs();
      const allGridDirs = allUserDirs.length > 0 ? allUserDirs.map((u) => u.gridDir) : [steamPaths.gridDir];
      const savedCleanPath = await saveIconToSteamGrid(allGridDirs, steamPaths.gridDir, numAppId, imageUrl);
      if (!savedCleanPath) {
        return reply.status(500).send({ error: 'Failed to download or extract icon' });
      }
      if (allUserDirs.length > 0) {
        updateShortcutIconInVdf(allUserDirs, numAppId, savedCleanPath);
      }
      return {
        message: 'Icon saved to Steam grid directory',
        filename: path.basename(savedCleanPath),
        destPath: savedCleanPath,
      };
    }

    // Determine target filename based on Valve's grid convention:
    // poster (600x900): <appId>p.png
    // banner (460x215): <appId>.png
    // hero (1920x620): <appId>_hero.png
    // logo: <appId>_logo.png
    let filename = '';
    switch (assetType) {
      case 'poster':
        filename = `${appId}p.png`;
        break;
      case 'banner':
        filename = `${appId}.png`;
        break;
      case 'hero':
        filename = `${appId}_hero.png`;
        break;
      case 'logo':
        filename = `${appId}_logo.png`;
        break;
      default:
        filename = `${appId}p.png`;
    }

    const destPath = path.join(steamPaths.gridDir, filename);

    try {
      const response = await axios({
        method: 'GET',
        url: imageUrl,
        responseType: 'stream',
        timeout: 10000,
      });

      await pipeline(response.data, fs.createWriteStream(destPath));
      preserveSteamOwnership(destPath, steamPaths.userDir);

      return {
        message: 'Artwork saved to Steam grid directory',
        filename,
        destPath,
      };
    } catch (err: any) {
      return reply.status(500).send({
        error: `Failed to download image: ${err.message}`,
      });
    }
  });

  // Proton recommendations based on ProtonDB
  fastify.get('/proton-recommendations/:appId', async (request) => {
    const { appId } = request.params as { appId: string };

    try {
      const res = await axios.get(`https://www.protondb.com/api/v1/reports/summaries/${appId}.json`, {
        timeout: 5000,
      });

      const tier = res.data.tier || 'unknown';

      let recommendedVersion = 'GE-Proton9-20';
      let launchOptions = 'gamemoderun %command%';
      let notes = '';

      switch (tier) {
        case 'platinum':
          recommendedVersion = 'Proton Experimental';
          notes = 'Works out of the box with zero tweaks. Proton Experimental or Proton 9.0 is recommended.';
          break;
        case 'gold':
          recommendedVersion = 'GE-Proton9-20';
          launchOptions = 'RADV_PERFTEST=gpl gamemoderun %command%';
          notes = 'Works flawlessly with GE-Proton for enhanced media codecs and audio fixes.';
          break;
        case 'silver':
          recommendedVersion = 'GE-Proton9-20';
          launchOptions = 'PROTON_NO_ESYNC=1 gamemoderun %command%';
          notes = 'May require minor tweaks or GE-Proton fixes.';
          break;
        case 'bronze':
        case 'borked':
          recommendedVersion = 'GE-Proton7-55 / Wine-GE';
          launchOptions = 'PROTON_USE_WINED3D=1 %command%';
          notes = 'Has significant compatibility hurdles. Check ProtonDB community reports for custom proton builds.';
          break;
        default:
          recommendedVersion = 'Proton Experimental';
          notes = 'No ProtonDB tier report. Try Proton Experimental first.';
      }

      return {
        appId,
        tier,
        score: res.data.score || 0,
        recommendedVersion,
        launchOptions,
        notes,
      };
    } catch {
      return {
        appId,
        tier: 'unknown',
        recommendedVersion: 'Proton Experimental',
        launchOptions: 'gamemoderun %command%',
        notes: 'No ProtonDB report available. Defaulting to Proton Experimental.',
      };
    }
  });
}
