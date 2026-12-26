import path from 'path';
import fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config();

const isWindows = process.platform === 'win32';
const dataDir = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');

function signingSecret(): string {
  if (process.env.JWT_SECRET) {
    if (process.env.JWT_SECRET === 'gamecube-super-secret-key-change-in-production') {
      throw new Error('Remove the legacy JWT_SECRET to provision an installation key');
    }
    return process.env.JWT_SECRET;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const keyPath = path.join(dataDir, 'jwt.key');
  if (!fs.existsSync(keyPath)) {
    const temp = `${keyPath}.${randomUUID()}`;
    fs.writeFileSync(temp, randomBytes(48).toString('hex'), { flag: 'wx', mode: 0o600 });
    try {
      fs.linkSync(temp, keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      fs.unlinkSync(temp);
    }
  }
  const secret = fs.readFileSync(keyPath, 'utf8').trim();
  if (!/^[a-f0-9]{96}$/.test(secret)) throw new Error('Invalid installation key in jwt.key');
  return secret;
}

export const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  host: process.env.HOST || '0.0.0.0',
  jwtSecret: signingSecret(),
  hostRoot: process.env.HOST_ROOT || (isWindows ? 'C:\\' : '/host_root'),
  steamUserDataPath: process.env.STEAM_USERDATA_PATH || (isWindows ? 'C:\\Program Files (x86)\\Steam\\userdata' : '/host_root/home/gamecube/.local/share/Steam/userdata'),
  steamLibraryPath: process.env.STEAM_LIBRARY_PATH || (isWindows ? 'D:\\SteamLibrary' : '/host_root/mnt/game_data/SteamLibrary'),
  customGamesPath: process.env.CUSTOM_GAMES_PATH || (isWindows ? 'D:\\Games' : '/mnt/game_data/Games'),
  qbittorrent: {
    url: process.env.QBITTORRENT_URL || 'http://127.0.0.1:8085',
    username: process.env.QBITTORRENT_USER || 'admin',
    password: process.env.QBITTORRENT_PASS || '',
  },
  steamGridDbApiKey: process.env.STEAMGRIDDB_API_KEY || '',
  dataDir,
  dbPath: process.env.DB_PATH || path.resolve(process.cwd(), 'data', 'gamecube.db'),
  isWindows,
};
