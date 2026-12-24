import fs from 'fs';

/**
 * Replace a file via temp + rename, so a crash or full disk mid-write can never
 * leave a truncated config. Keeps the existing file's mode (.env is private)
 * and owner.
 */
export function atomicWrite(file: string, content: string): void {
  let stat: fs.Stats | undefined;
  try { file = fs.realpathSync(file); stat = fs.statSync(file); } catch { /* new file */ }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf-8', mode: stat ? stat.mode & 0o777 : 0o600 });
    if (stat && process.getuid?.() === 0) fs.chownSync(tmp, stat.uid, stat.gid);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
