import fs from 'node:fs';
import { config } from '../config.js';
import { settingsQueries } from '../db/index.js';

export function qbPassword(): string {
  const stored = settingsQueries.get('qbittorrent_pass', config.qbittorrent.password);
  const url = settingsQueries.get('qbittorrent_url', config.qbittorrent.url).replace(/\/+$/, '');
  if ((!stored || stored === 'adminadmin') && ['http://127.0.0.1:8085', 'http://gamecube-torrent:8085'].includes(url)) {
    try {
      return fs.readFileSync('/run/gamecube/qb-password', 'utf8').trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return stored;
}
