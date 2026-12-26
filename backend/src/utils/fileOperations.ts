import fs from 'node:fs/promises';
import path from 'node:path';

// A private staging directory on the destination filesystem keeps incomplete
// copies out of the final path, including when the source is on another disk.
export async function stagedReplace(target: string, prepare: (staged: string) => Promise<void>, overwrite = true, directoryReplacement = false) {
  const parent = path.dirname(target);
  await fs.mkdir(parent, { recursive: true });
  const temp = await fs.mkdtemp(path.join(parent, '.gamecube-stage-'));
  const staged = path.join(temp, 'new');
  const previous = path.join(temp, 'previous');
  let preserveBackup = false;
  try {
    await prepare(staged);
    const existing = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (existing && !overwrite) throw Object.assign(new Error('Target already exists'), { statusCode: 409 });
    if (existing?.isDirectory() && !directoryReplacement) throw Object.assign(new Error('Target is a directory'), { statusCode: 409 });
    if (existing && directoryReplacement && (existing.isDirectory() || (await fs.lstat(staged)).isDirectory())) {
      await fs.rename(target, previous);
      preserveBackup = true;
      try {
        await fs.rename(staged, target);
      } catch (error) {
        await fs.rename(previous, target);
        preserveBackup = false;
        throw error;
      }
      preserveBackup = false;
    } else {
      await fs.rename(staged, target);
    }
  } finally {
    if (!preserveBackup) await fs.rm(temp, { recursive: true, force: true });
  }
}

export async function transfer(source: string, target: string, move: boolean, overwrite: boolean) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  if (move) {
    try {
      await fs.rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EXDEV' && !(overwrite && ['ENOTEMPTY', 'EEXIST', 'EISDIR', 'ENOTDIR'].includes(code || ''))) throw error;
    }
  }
  await stagedReplace(target, staged => fs.cp(source, staged, { recursive: true, verbatimSymlinks: true }), overwrite, true);
  if (move) await fs.rm(source, { recursive: true });
}
