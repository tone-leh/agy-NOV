import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RETRYABLE_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN_RETRY_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function syncSleepMs(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(WIN_RETRY_SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback spin when Atomics.wait is unavailable
    }
  }
}

/**
 * Canonical realpath resolution using `fs.realpathSync.native` when available so
 * Windows 8.3 short paths (e.g. `RUNNER~1`) and drive-letter casing are normalized.
 */
export function canonicalRealpathSync(targetPath: string): string {
  const nativeFn = fs.realpathSync.native;
  return typeof nativeFn === 'function' ? nativeFn(targetPath) : fs.realpathSync(targetPath);
}

/**
 * Normalize a resolved path for equality / containment comparison across platforms.
 * Windows paths are case-insensitive, strip `\\?\` / `\\?\UNC\` extended prefixes, and
 * normalize `/` to `\`; POSIX paths stay case-sensitive.
 */
export function normalizePathForCompare(
  p: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!p) return '';
  if (platform === 'win32') {
    let winPath = p.replace(/\//g, '\\');
    if (/^\\\\\?\\UNC\\/i.test(winPath)) {
      winPath = `\\\\${winPath.slice(8)}`;
    } else if (/^\\\\\?\\[A-Za-z]:\\/.test(winPath)) {
      winPath = winPath.slice(4);
    }
    const norm = path.win32.normalize(winPath);
    const isDriveRoot = /^[A-Za-z]:\\$/.test(norm);
    const trimmed =
      !isDriveRoot && norm.length > 1 && norm.endsWith('\\')
        ? norm.replace(/\\+$/, '')
        : norm;
    return trimmed.toLowerCase();
  }
  const norm = path.posix.normalize(p);
  return norm.length > 1 && norm.endsWith('/') ? norm.replace(/\/+$/, '') : norm;
}

export function isSamePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform);
}

/**
 * Cross-platform directory containment check (`targetReal` is equal to or strictly inside `rootReal`).
 */
export function isPathInsideDir(
  rootReal: string,
  targetReal: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normRoot = normalizePathForCompare(rootReal, platform);
  const normTarget = normalizePathForCompare(targetReal, platform);
  if (!normRoot || !normTarget) return false;
  if (normTarget === normRoot) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normTarget.startsWith(prefix);
}

/**
 * Recognize legitimate OS-level root symlinks so ancestor symlink checks do not
 * false-positive on macOS (`/var`, `/tmp`, `/etc`), Linux (`/home -> /var/home`,
 * `/var/run -> /run`, `/var/lock`, `/tmp`, `/bin`, `/sbin`, `/lib`, `/lib64`),
 * or Windows drive roots (`C:\`).
 */
export function isPlatformSystemSymlink(
  segmentPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'darwin') {
    return /^\/(?:var|tmp|etc)$/.test(segmentPath);
  }
  if (platform === 'linux') {
    return /^\/(?:home|tmp|var\/run|var\/lock|bin|sbin|lib|lib64)$/.test(segmentPath);
  }
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]?$/.test(segmentPath);
  }
  return false;
}

/**
 * Check whether `targetPath` or any non-system ancestor is a symlink.
 * Stops safely at filesystem root (never triggers false positives on `C:\` or Linux system symlinks).
 */
export function hasUnsafeSymlinkAncestor(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  let cur = path.resolve(targetPath);
  const root = path.parse(cur).root;
  while (true) {
    if (cur === root) return false;
    if (!isPlatformSystemSymlink(cur, platform)) {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') return true;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

/**
 * Cross-platform atomic rename with bounded short retries on Windows NTFS transient
 * `EPERM` / `EBUSY` / `EACCES` locks (e.g. concurrent reader or AV scan). Cleans up
 * `tmpPath` best-effort if all attempts fail (unless `cleanupSourceOnError` is false).
 */
export function atomicRenameSync(
  tmpPath: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
  cleanupSourceOnError = true,
): void {
  const retryDelays = platform === 'win32' ? [10, 20, 40, 60, 80] : [];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code ?? '';
      if (attempt < retryDelays.length && RETRYABLE_WIN_RENAME_CODES.has(code)) {
        syncSleepMs(retryDelays[attempt]);
        continue;
      }
      break;
    }
  }
  if (cleanupSourceOnError) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // best-effort cleanup
    }
  }
  throw lastErr;
}

export function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // ignore on platforms that don't support POSIX mode bits
  }
}

export interface AtomicWriteJsonOptions {
  /**
   * Optional top-level object keys (e.g. `['updatedAt']`) ignored when checking whether
   * an existing regular 0600 JSON file already holds semantically identical data.
   */
  ignoreTopLevelKeys?: readonly string[];
}

const MAX_DIRTY_CHECK_BYTES = 4 * 1024 * 1024;

function stableCanonicalJson(value: unknown, depth = 0): string {
  if (depth > 32) return JSON.stringify(value);
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableCanonicalJson(item, depth + 1)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    if (obj[key] === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${stableCanonicalJson(obj[key], depth + 1)}`);
  }
  return `{${entries.join(',')}}`;
}

function stripTopLevelKeys(
  obj: Record<string, unknown>,
  ignoreKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!ignoreKeys.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

function isExistingJsonSemanticallyEqual(
  filePath: string,
  payloadBuf: Buffer,
  serializedText: string,
  ignoreTopLevelKeys?: readonly string[],
): boolean {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_DIRTY_CHECK_BYTES) {
      return false;
    }
    if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
      return false;
    }

    const hasIgnoreKeys = Boolean(ignoreTopLevelKeys && ignoreTopLevelKeys.length > 0);
    if (!hasIgnoreKeys && st.size !== payloadBuf.byteLength) {
      return false;
    }

    const existingBuf = fs.readFileSync(filePath);
    if (existingBuf.byteLength === payloadBuf.byteLength && existingBuf.equals(payloadBuf)) {
      return true;
    }

    if (!hasIgnoreKeys) {
      return false;
    }

    const existingParsed = JSON.parse(existingBuf.toString('utf8')) as unknown;
    const nextParsed = JSON.parse(serializedText) as unknown;
    if (
      !existingParsed ||
      typeof existingParsed !== 'object' ||
      Array.isArray(existingParsed) ||
      !nextParsed ||
      typeof nextParsed !== 'object' ||
      Array.isArray(nextParsed)
    ) {
      return false;
    }

    const ignoreSet = new Set(ignoreTopLevelKeys);
    return (
      stableCanonicalJson(stripTopLevelKeys(existingParsed as Record<string, unknown>, ignoreSet)) ===
      stableCanonicalJson(stripTopLevelKeys(nextParsed as Record<string, unknown>, ignoreSet))
    );
  } catch {
    return false;
  }
}

export function atomicWriteJson(
  filePath: string,
  data: unknown,
  options?: AtomicWriteJsonOptions,
): boolean {
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const payloadBuf = Buffer.from(serialized, 'utf8');

  if (
    isExistingJsonSemanticallyEqual(
      filePath,
      payloadBuf,
      serialized,
      options?.ignoreTopLevelKeys,
    )
  ) {
    return false;
  }

  ensurePrivateDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, payloadBuf, { mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // ignore on platforms without POSIX mode bits
    }
    atomicRenameSync(tmpPath, filePath);
    return true;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
}

/**
 * Strictly read-only JSON reader with byte cap, symlink refusal, and bounded Windows NTFS
 * transient lock retries (`EPERM` / `EBUSY` / `EACCES`). Never creates directories or files
 * and returns `null` on missing (`ENOENT`/`ENOTDIR`) or malformed JSON files; by default
 * swallows transient I/O errors unless `options.throwOnIoError` is true.
 */
export function safeReadJsonReadOnly(
  filePath: string,
  maxBytes = 2 * 1024 * 1024,
  options?: { throwOnIoError?: boolean },
): unknown | null {
  const retryDelays = process.platform === 'win32' ? [5, 15, 30] : [];
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
        if (options?.throwOnIoError) {
          throw new Error(`Refused unsafe or oversized JSON file: ${path.basename(filePath)}`);
        }
        return null;
      }
      try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
      } catch (readErr) {
        if (readErr instanceof SyntaxError) {
          return null;
        }
        throw readErr;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? '';
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return null;
      }
      if (attempt < retryDelays.length && RETRYABLE_WIN_RENAME_CODES.has(code)) {
        syncSleepMs(retryDelays[attempt]);
        continue;
      }
      if (options?.throwOnIoError) {
        throw err;
      }
      return null;
    }
  }
  return null;
}

const DEFAULT_FILE_LOCK_TIMEOUT_MS = 4000;
const DEFAULT_FILE_LOCK_STALE_MS = 15_000;
const MAX_LOCK_FILE_READ_BYTES = 4096;

export interface FileLockOptions {
  /** Max total milliseconds to wait on lock contention before best-effort fallback (default 4000ms). */
  timeoutMs?: number;
  /** Lock age threshold (ms) after which an existing lock file is considered stale and reclaimed (default 15000ms). */
  staleMs?: number;
}

export type StrictFileLockOutcome<T> =
  | { acquired: true; value: T }
  | { acquired: false; reason: 'timeout' | 'unsafe_symlink' | 'io_error' };

const MAX_VALID_POSIX_PID = 2_147_483_647;

export type LockPidProbeState = 'alive' | 'dead' | 'unknown';

/**
 * Pure read-only PID liveness probe (`process.kill(pid, 0)`) kept local to Layer 1 `fs-safe.ts`
 * so `fs-safe.ts` avoids a circular import with `process-safe.ts` (which imports `fs-safe.ts`).
 * Returns `'dead'` ONLY when `process.kill` throws explicit `ESRCH`. Out-of-range PIDs,
 * `EACCES`, `ERR_INVALID_ARG_TYPE`, or unexpected errors return `'unknown'`.
 */
export function probeLockPidState(pid: number): LockPidProbeState {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_VALID_POSIX_PID) {
    return 'unknown';
  }
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EPERM') {
      return 'alive';
    }
    if (code === 'ESRCH') {
      return 'dead';
    }
    return 'unknown';
  }
}

function isLockPidAlive(pid: number): boolean {
  return probeLockPidState(pid) !== 'dead';
}

function readLockHolderMetadata(
  lockPath: string,
  size: number,
  throwOnTransientWinIo = false,
): { pid?: number; ts?: number; id?: string } | null {
  if (size <= 0 || size > MAX_LOCK_FILE_READ_BYTES) {
    return null;
  }
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const pid =
      typeof rec.pid === 'number' &&
      Number.isInteger(rec.pid) &&
      rec.pid > 0 &&
      rec.pid <= MAX_VALID_POSIX_PID
        ? rec.pid
        : undefined;
    const ts =
      typeof rec.ts === 'number' && Number.isFinite(rec.ts) && rec.ts > 0
        ? rec.ts
        : undefined;
    const id =
      typeof rec.id === 'string' && rec.id.length > 0 && rec.id.length <= 64
        ? rec.id
        : undefined;
    return { pid, ts, id };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (
      throwOnTransientWinIo &&
      process.platform === 'win32' &&
      code &&
      RETRYABLE_WIN_RENAME_CODES.has(code)
    ) {
      throw err;
    }
    return null;
  }
}

function isSameLockStatIdentity(a: fs.Stats, b: fs.Stats): boolean {
  return a.ino !== 0 && b.ino !== 0
    ? a.ino === b.ino && a.mtimeMs === b.mtimeMs
    : a.mtimeMs === b.mtimeMs && a.size === b.size;
}

/**
 * Unlinks `filePath` only while `isMatch(lstatSync(filePath))` remains true, re-verifying
 * ownership/identity immediately before every Windows transient retry (`EPERM`/`EBUSY`/`EACCES`)
 * so retries never unlink a freshly acquired lock after takeover.
 */
function unlinkFileIfMatchesWithWinRetry(
  filePath: string,
  isMatch: (st: fs.Stats) => boolean,
): boolean {
  const delays = process.platform === 'win32' ? [5, 10, 15, 25, 40, 60, 85] : [0];
  for (let i = 0; i < delays.length; i += 1) {
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return false;
      }
      if (!isMatch(st)) {
        return false;
      }
      fs.unlinkSync(filePath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return true;
      }
      if (
        process.platform === 'win32' &&
        code &&
        RETRYABLE_WIN_RENAME_CODES.has(code) &&
        i < delays.length - 1
      ) {
        syncSleepMs(delays[i]);
        continue;
      }
      return false;
    }
  }
  return false;
}

function isLockReclaimable(
  lockPath: string,
  st: fs.Stats,
  staleMs: number,
  strict: boolean,
  throwOnTransientWinIo = false,
): boolean {
  const meta = readLockHolderMetadata(lockPath, st.size, throwOnTransientWinIo);
  if (meta?.pid !== undefined && probeLockPidState(meta.pid) === 'dead') {
    return true;
  }
  if (strict) {
    // Strict locking never preempts locks held by live PIDs or unconfirmed holders solely on lock age
    return false;
  }
  return Date.now() - st.mtimeMs > staleMs;
}

function reclaimStaleLockSafely(
  lockPath: string,
  expectedSt: fs.Stats,
  staleMs: number,
  strict: boolean,
): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  try {
    const existingReclaim = fs.lstatSync(reclaimPath);
    if (existingReclaim.isSymbolicLink()) {
      return false;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      return false;
    }
  }

  let reclaimFd: number | null = null;
  let reclaimIno: number | null = null;
  const reclaimTs = Date.now();
  const reclaimNonce = crypto.randomBytes(6).toString('hex');
  let wroteReclaimMeta = false;
  try {
    reclaimFd = fs.openSync(reclaimPath, 'wx', 0o600);
    try {
      fs.writeSync(
        reclaimFd,
        JSON.stringify({ pid: process.pid, ts: reclaimTs, id: reclaimNonce }),
        undefined,
        'utf8',
      );
      wroteReclaimMeta = true;
    } catch {
      // best-effort metadata
    }
    try {
      reclaimIno = fs.fstatSync(reclaimFd).ino || null;
    } catch {
      reclaimIno = null;
    }
    try {
      fs.closeSync(reclaimFd);
    } catch {
      // ignore close error
    }
    reclaimFd = null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EEXIST') {
      // Another contender is actively reclaiming; only clear an orphaned reclaim lock if dead/expired
      try {
        const rst = fs.lstatSync(reclaimPath);
        if (!rst.isSymbolicLink() && rst.isFile()) {
          const reclaimMaxAge = Math.max(2000, Math.min(staleMs, 10_000));
          unlinkFileIfMatchesWithWinRetry(reclaimPath, (cur) => {
            if (!isSameLockStatIdentity(cur, rst)) return false;
            return isLockReclaimable(reclaimPath, cur, reclaimMaxAge, strict, true);
          });
        }
      } catch {
        // ignore inspection race
      }
    }
    return false;
  }

  try {
    return unlinkFileIfMatchesWithWinRetry(lockPath, (recheck) => {
      if (!isSameLockStatIdentity(expectedSt, recheck)) {
        return false;
      }
      // Re-verify reclaimability before each unlink attempt while holding .reclaim lock
      return isLockReclaimable(lockPath, recheck, staleMs, strict, true);
    });
  } finally {
    if (reclaimFd !== null) {
      try {
        fs.closeSync(reclaimFd);
      } catch {
        // ignore close error
      }
    }
    releaseOwnedLockSafely(reclaimPath, {
      pid: process.pid,
      ts: reclaimTs,
      id: reclaimNonce,
      ino: reclaimIno,
      wroteMetadata: wroteReclaimMeta,
    });
  }
}

function executeWithFileLockInternal<T>(
  targetFilePath: string,
  fn: () => T,
  opts: FileLockOptions | undefined,
  strict: boolean,
): StrictFileLockOutcome<T> {
  const lockPath = `${targetFilePath}.lock`;
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
      ? Math.max(0, Math.floor(opts.timeoutMs))
      : DEFAULT_FILE_LOCK_TIMEOUT_MS;
  const staleMs =
    typeof opts?.staleMs === 'number' && Number.isFinite(opts.staleMs)
      ? Math.max(0, Math.floor(opts.staleMs))
      : DEFAULT_FILE_LOCK_STALE_MS;

  const fallbackOrFail = (
    reason: 'timeout' | 'unsafe_symlink' | 'io_error',
  ): StrictFileLockOutcome<T> => {
    if (strict) {
      return { acquired: false, reason };
    }
    return { acquired: true, value: fn() };
  };

  // Reject symlink lock files or unsafe symlink ancestors before touching parent directories
  if (hasUnsafeSymlinkAncestor(lockPath)) {
    return fallbackOrFail('unsafe_symlink');
  }
  try {
    const existing = fs.lstatSync(lockPath);
    if (existing.isSymbolicLink()) {
      return fallbackOrFail('unsafe_symlink');
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const isWinTransientStat =
      process.platform === 'win32' && Boolean(code && RETRYABLE_WIN_RENAME_CODES.has(code));
    if (code !== 'ENOENT' && !isWinTransientStat) {
      return fallbackOrFail('io_error');
    }
  }

  try {
    ensurePrivateDir(path.dirname(lockPath));
  } catch {
    return fallbackOrFail('io_error');
  }

  const deadline = Date.now() + timeoutMs;
  let fd: number | null = null;
  let acquired = false;
  let failureReason: 'timeout' | 'unsafe_symlink' | 'io_error' = 'timeout';
  let lockTs = 0;
  let lockIno: number | null = null;
  let lockNonce = '';
  let wroteMetadata = false;
  let attempt = 0;

  while (true) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      acquired = true;
      lockTs = Date.now();
      lockNonce = crypto.randomBytes(6).toString('hex');
      wroteMetadata = false;
      try {
        const payload = JSON.stringify({ pid: process.pid, ts: lockTs, id: lockNonce });
        fs.writeSync(fd, payload, undefined, 'utf8');
        wroteMetadata = true;
      } catch {
        // Exclusive lock file is already created; metadata write failure is non-fatal
      }
      try {
        fs.fchmodSync(fd, 0o600);
      } catch {
        // Ignore on platforms without POSIX mode bits
      }
      try {
        const st = fs.fstatSync(fd);
        lockIno = st.ino !== 0 ? st.ino : null;
      } catch {
        lockIno = null;
      }
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
      fd = null;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const isWinTransient =
        process.platform === 'win32' && Boolean(code && RETRYABLE_WIN_RENAME_CODES.has(code));
      if (isWinTransient) {
        const remainingWin = deadline - Date.now();
        if (remainingWin <= 0) {
          break;
        }
        const waitMs = Math.min(25, 4 + attempt * 3 + ((process.pid + attempt) % 5));
        attempt += 1;
        syncSleepMs(Math.min(remainingWin, waitMs));
        continue;
      }
      if (code !== 'EEXIST') {
        // Non-contention error (e.g. POSIX EACCES, EROFS, ENOSPC, ELOOP)
        failureReason = code === 'ELOOP' ? 'unsafe_symlink' : 'io_error';
        break;
      }

      // Inspect existing lock file safely without following symlinks
      let st: fs.Stats;
      try {
        st = fs.lstatSync(lockPath);
      } catch (statErr) {
        const statCode = (statErr as NodeJS.ErrnoException)?.code;
        const isWinStatTransient =
          process.platform === 'win32' &&
          Boolean(statCode && RETRYABLE_WIN_RENAME_CODES.has(statCode));
        if (statCode === 'ENOENT' || isWinStatTransient) {
          const remainingWin = deadline - Date.now();
          if (remainingWin > 0) {
            if (isWinStatTransient) {
              const waitMs = Math.min(25, 4 + attempt * 3 + ((process.pid + attempt) % 5));
              syncSleepMs(Math.min(remainingWin, waitMs));
            }
            attempt += 1;
            continue;
          }
          break;
        }
        failureReason = 'io_error';
        break;
      }

      if (st.isSymbolicLink()) {
        // Refuse to follow or unlink a symlinked lock file
        failureReason = 'unsafe_symlink';
        break;
      }

      if (st.isFile() && isLockReclaimable(lockPath, st, staleMs, strict)) {
        const reclaimed = reclaimStaleLockSafely(lockPath, st, staleMs, strict);
        if (reclaimed) {
          attempt += 1;
          if (Date.now() <= deadline || attempt <= 2) {
            continue;
          }
          break;
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }
      const waitMs = Math.min(remaining, Math.min(25, 4 + attempt * 3 + ((process.pid + attempt) % 5)));
      attempt += 1;
      syncSleepMs(waitMs);
    }
  }

  if (!acquired && strict) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
      fd = null;
    }
    return { acquired: false, reason: failureReason };
  }

  try {
    return { acquired: true, value: fn() };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
      fd = null;
    }
    if (acquired) {
      releaseOwnedLockSafely(lockPath, {
        pid: process.pid,
        ts: lockTs,
        id: lockNonce,
        ino: lockIno,
        wroteMetadata,
      });
    }
  }
}

/**
 * Cross-process exclusive advisory file lock (`${targetFilePath}.lock`) using atomic `O_CREAT | O_EXCL` (`wx`).
 *
 * Refuses symlink lock files / unsafe symlink ancestors, uses zero-CPU `Atomics.wait` short backoff
 * (4–25ms), reclaims stale or dead-PID locks via a single-winner `.reclaim` coordinator lock (preventing
 * `lstat -> unlink` TOCTOU races), handles Windows NTFS transient `EPERM`/`EBUSY`/`EACCES`, always cleans
 * up owned locks in `finally`, and degrades to best-effort execution of `fn()` on timeout so hooks never deadlock.
 */
export function withFileLockSync<T>(
  targetFilePath: string,
  fn: () => T,
  opts?: FileLockOptions,
): T {
  const outcome = executeWithFileLockInternal(targetFilePath, fn, opts, false);
  if (outcome.acquired) {
    return outcome.value;
  }
  return fn();
}

/**
 * Strict variant of `withFileLockSync` that NEVER executes `fn()` when exclusive lock
 * acquisition fails due to contention timeout, unsafe symlinks, or I/O errors.
 */
export function tryWithStrictFileLockSync<T>(
  targetFilePath: string,
  fn: () => T,
  opts?: FileLockOptions,
): StrictFileLockOutcome<T> {
  return executeWithFileLockInternal(targetFilePath, fn, opts, true);
}

function isLockOwnedBySelf(
  lockPath: string,
  st: fs.Stats,
  owner: { pid: number; ts: number; id: string; ino: number | null; wroteMetadata: boolean },
): boolean {
  if (owner.ino !== null && st.ino !== 0) {
    if (st.ino !== owner.ino) {
      return false;
    }
    // Cross-check metadata whenever readable without failing an already ino-verified unlock on AV read contention
    if (owner.wroteMetadata && st.size > 0) {
      const meta = readLockHolderMetadata(lockPath, st.size, false);
      if (meta !== null && meta.id !== undefined) {
        return meta.pid === owner.pid && meta.ts === owner.ts && meta.id === owner.id;
      }
    }
    return true;
  }
  const meta = readLockHolderMetadata(lockPath, st.size, true);
  return (
    meta !== null &&
    meta.pid === owner.pid &&
    meta.ts === owner.ts &&
    meta.id === owner.id
  );
}

function releaseOwnedLockSafely(
  lockPath: string,
  owner: { pid: number; ts: number; id: string; ino: number | null; wroteMetadata: boolean },
): void {
  unlinkFileIfMatchesWithWinRetry(lockPath, (st) => isLockOwnedBySelf(lockPath, st, owner));
}
