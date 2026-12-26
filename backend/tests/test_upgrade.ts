import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { stagedReplace, transfer } from '../src/utils/fileOperations.js';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gamecube-upgrade-'));
process.env.DATA_DIR = temp;
process.env.DB_PATH = path.join(temp, 'gamecube.db');
process.env.HOST_ROOT = path.join(temp, 'host');
const old = new Database(process.env.DB_PATH);
old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
  INSERT INTO users(username,password_hash,role) VALUES('existing-admin','test','admin')`);
old.close();
const { db, initDb, gameCacheQueries, userQueries } = await import('../src/db/index.js');
try {
  initDb();
  assert.equal(userQueries.getById(1)?.session_version, 0);
  gameCacheQueries.setBrowse('fresh', { title: 'cached' });
  gameCacheQueries.setBrowse('expired', [], -1000);
  initDb();
  assert.deepEqual(gameCacheQueries.getBrowse('fresh'), { title: 'cached' });
  assert.equal(gameCacheQueries.getBrowse('expired'), null);
  userQueries.updatePassword(1, 'replacement');
  assert.equal(userQueries.getById(1)?.session_version, 1);

  const { resolveFullPath } = await import('../src/routes/files.js');
  assert.equal(resolveFullPath('/new-directory'), path.join(temp, 'host', 'new-directory'));
  const target = path.join(temp, 'saved-file');
  await fs.writeFile(target, 'original');
  await assert.rejects(stagedReplace(target, async staged => {
    await fs.writeFile(staged, 'partial');
    throw new Error('Interrupted');
  }), /Interrupted/);
  assert.equal(await fs.readFile(target, 'utf8'), 'original');
  assert.ok(!(await fs.readdir(temp)).some(name => name.startsWith('.gamecube-stage-')));
  if (process.platform === 'linux' && (await fs.stat('/dev/shm')).dev !== (await fs.stat(temp)).dev) {
    const otherDisk = await fs.mkdtemp('/dev/shm/gamecube-upgrade-');
    try {
      await transfer(target, path.join(otherDisk, 'moved'), true, true);
      assert.equal(await fs.readFile(path.join(otherDisk, 'moved'), 'utf8'), 'original');
      await assert.rejects(fs.stat(target), { code: 'ENOENT' });
    } finally {
      await fs.rm(otherDisk, { recursive: true });
    }
  }
  console.log('PASS: legacy database, cache retention, interrupted overwrite and cross-device move');
} finally {
  db.close();
  await fs.rm(temp, { recursive: true });
}
