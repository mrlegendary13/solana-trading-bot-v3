import fs from 'fs';
import path from 'path';

export class ProcessLockError extends Error {}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function readPid(lockPath: string): number {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number };
    return typeof parsed.pid === 'number' ? parsed.pid : 0;
  } catch {
    return 0;
  }
}

/**
 * Exclusive lock via O_EXCL, which works on Windows and Unix.
 * A lock whose pid is not running is removed and taken.
 */
export function acquireProcessLock(lockPath: string): { release: () => void } {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      fs.closeSync(fd);
      let released = false;
      const release = () => {
        if (released) {
          return;
        }
        released = true;
        try {
          if (readPid(lockPath) === process.pid) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // The file is already gone.
        }
      };
      process.on('exit', release);
      return { release };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      const pid = readPid(lockPath);
      if (processAlive(pid)) {
        throw new ProcessLockError(
          `Another bot is already running (pid ${pid}). Stop that process before starting another.`,
        );
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // The other side removed it. Try the exclusive create again.
      }
    }
  }
  throw new ProcessLockError('Could not acquire the process lock.');
}
