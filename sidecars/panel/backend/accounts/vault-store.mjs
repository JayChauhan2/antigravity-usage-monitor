/**
 * @fileoverview Cross-platform OS keyring adapter, master-key AES-256-GCM vault store,
 * WSL2 credential bridge, and Antigravity `app_storage.json` onboarding synchronization.
 *
 * Architecture:
 * - macOS (`darwin`): Keychain via `/usr/bin/security` (`security -i` over stdin so
 *   secrets never appear in `ps` command-line arguments).
 * - Linux (`linux`): Secret Service via `secret-tool` (`libsecret`), automatically
 *   degrading to passphrase-only (`agv1:` scrypt + AES-256-GCM) when no desktop keyring
 *   is available so raw refresh tokens never touch disk unencrypted.
 * - WSL2 (`wsl-wincred`): Syncs the host Windows Credential Manager (`gemini:antigravity`),
 *   `~/.gemini/jetski-standalone-oauth-token`, and Windows `app_storage.json` while storing
 *   the 256-bit vault master key in Windows Credential Manager via WSL Interop.
 */

import {
  ACCOUNT_SWITCH_POSIX_WORKER_FILE,
  getAntigravityAppStoragePaths,
  getUsageMonitorVaultBaseDir,
  resolveAntigravityGeminiDir,
} from '../core/paths.mjs';
import {
  HOST_CREDENTIAL_ACCOUNT,
  HOST_CREDENTIAL_SERVICE,
  HOST_UNIFIED_CREDENTIAL_ACCOUNT,
  MAX_CACHED_POSIX_ENTRIES,
  MONITOR_MASTER_KEY_ACCOUNT,
  MONITOR_VAULT_SERVICE,
  clearCachedAccountPlatformProbes,
  createPosixKeyringAdapter,
  defaultRunSpawnSyncFactory,
  deriveWslWindowsHomeFromAppDataPosix,
  isWslEnvironment,
  resolveWslWindowsAppDataPosix,
} from './keyring.mjs';
import {
  basename,
  delimiter,
  dirname,
  join,
} from 'node:path';
import {
  decryptVaultMasterCredential,
  encryptVaultMasterCredential,
  extractHostCredentialEmail,
  isEncryptedVaultCredential,
  isMasterEncryptedVaultCredential,
  normalizeSafeCredEmail,
  unwrapGoKeyringBase64,
} from './credentials.mjs';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { writeTextFileAtomicSync } from '../core/fs-atomic.mjs';

const MASTER_KEY_LEN = 32;
const KNOWN_STORE_ERRORS = new Set([
  'busy',
  'notFound',
  'vaultLocked',
  'vaultDecryptFailed',
  'credentialChanged',
  'credentialTooLarge',
  'credentialAccessDenied',
  'passphraseRequired',
  'keyringUnavailable',
  'rollbackFailed',
  'noCurrentCredential',
  'switchStartFailed',
  'clientCloseFailed',
  'clientRestartFailed',
  'storeFailed',
]);

function normalizeStoreErrorCode(rawError) {
  const code = String(rawError || '');
  return KNOWN_STORE_ERRORS.has(code) ? code : 'storeFailed';
}

const cachedPosixMasterKeys = new Map();
const degradedPassphraseOnlyVaults = new Set();

export function clearPosixKeyringRuntimeCaches() {
  for (const buf of cachedPosixMasterKeys.values()) {
    if (Buffer.isBuffer(buf)) buf.fill(0);
  }
  cachedPosixMasterKeys.clear();
  clearCachedAccountPlatformProbes();
  degradedPassphraseOnlyVaults.clear();
}

function markVaultDegradedPassphraseOnly(vaultPath) {
  if (!vaultPath) return;
  if (!degradedPassphraseOnlyVaults.has(vaultPath) && degradedPassphraseOnlyVaults.size >= MAX_CACHED_POSIX_ENTRIES) {
    const oldest = degradedPassphraseOnlyVaults.values().next().value;
    if (oldest !== undefined) degradedPassphraseOnlyVaults.delete(oldest);
  }
  degradedPassphraseOnlyVaults.add(vaultPath);
}

function setCachedPosixMasterKey(vaultPath, keyBuf) {
  if (!vaultPath || !Buffer.isBuffer(keyBuf) || keyBuf.length !== MASTER_KEY_LEN) return;
  const prev = cachedPosixMasterKeys.get(vaultPath);
  if (Buffer.isBuffer(prev)) prev.fill(0);
  if (!cachedPosixMasterKeys.has(vaultPath) && cachedPosixMasterKeys.size >= MAX_CACHED_POSIX_ENTRIES) {
    const oldestKey = cachedPosixMasterKeys.keys().next().value;
    if (oldestKey !== undefined) {
      const evicted = cachedPosixMasterKeys.get(oldestKey);
      if (Buffer.isBuffer(evicted)) evicted.fill(0);
      cachedPosixMasterKeys.delete(oldestKey);
    }
  }
  cachedPosixMasterKeys.set(vaultPath, Buffer.from(keyBuf));
}

function evictCachedPosixMasterKey(vaultPath) {
  if (!vaultPath) return;
  const prev = cachedPosixMasterKeys.get(vaultPath);
  if (Buffer.isBuffer(prev)) prev.fill(0);
  cachedPosixMasterKeys.delete(vaultPath);
}

export function resolvePosixAccountStoragePaths({
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const baseDir = getUsageMonitorVaultBaseDir({ platform, env, homeDir });
  const geminiBase = resolveAntigravityGeminiDir({ env, homeDir });
  return {
    baseDir,
    vault: join(baseDir, 'accounts.vault.json'),
    statusFile: join(baseDir, 'switch-state.json'),
    lockFile: join(baseDir, 'accounts.vault.lock'),
    wslTokenFile: join(geminiBase, 'jetski-standalone-oauth-token'),
    unifiedFlagFile: join(geminiBase, 'antigravity-unified-session'),
    fallbacks: [
      join(geminiBase, 'jetski-standalone-oauth-token'),
      join(geminiBase, 'antigravity-cli', 'antigravity-oauth-token'),
    ],
    unifiedFallbacks: [
      join(geminiBase, 'jetski-standalone-oauth-token-unified'),
      join(geminiBase, 'antigravity-cli', 'antigravity-oauth-token-unified'),
    ],
  };
}

export function resolveAntigravityAppStorageCandidates({
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  wslMode = isWslEnvironment({ platform, env }),
  wslWindowsAppDataPosix = '',
} = {}) {
  return getAntigravityAppStoragePaths({
    platform,
    env,
    homeDir,
    wslMode,
    wslWindowsAppDataPosix,
  });
}

/**
 * Updates `agy.onboarding.lastLoginUsername` inside existing `app_storage.json` files
 * after stopping the old client and before launching the switched account, preventing
 * redundant onboarding prompts on restart.
 */
export function syncAntigravityOnboardingStorage(
  email,
  {
    isGcpTos = null,
    candidates = [],
    fsOps = null,
  } = {}
) {
  const cleanEmail = normalizeSafeCredEmail(email);
  if (!cleanEmail || !Array.isArray(candidates) || candidates.length === 0) return 0;
  const existsFn = fsOps?.existsFn || existsSync;
  const lstatFn = fsOps?.lstatFn || lstatSync;
  const readFn = fsOps?.readFn || readFileSync;
  let updatedCount = 0;

  for (const filePath of candidates) {
    try {
      if (!filePath || !existsFn(filePath)) continue;
      if (typeof lstatFn === 'function') {
        const st = lstatFn(filePath);
        if (!st || st.isDirectory?.() || st.isSymbolicLink?.()) continue;
      }
      const raw = String(readFn(filePath, 'utf8') || '');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const prevEmail = normalizeSafeCredEmail(parsed['agy.onboarding.lastLoginUsername']);
      const nextTos =
        typeof isGcpTos === 'boolean' ? String(isGcpTos) : parsed['agy.onboarding.lastLoginIsGcpTos'];
      if (
        prevEmail === cleanEmail &&
        nextTos === parsed['agy.onboarding.lastLoginIsGcpTos']
      ) {
        continue;
      }
      parsed['agy.onboarding.lastLoginUsername'] = cleanEmail;
      if (typeof isGcpTos === 'boolean') {
        parsed['agy.onboarding.lastLoginIsGcpTos'] = String(isGcpTos);
      }
      writeTextFileAtomicSync(filePath, `${JSON.stringify(parsed, null, 2)}\n`, fsOps);
      updatedCount += 1;
    } catch {
      // Best-effort per storage file
    }
  }
  return updatedCount;
}

async function getChildProcessMod() {
  return import('node:child_process');
}

async function getFsMod() {
  return import('node:fs');
}

function assertSafeAccountFile(filePath, { existsFn = existsSync, lstatFn = lstatSync } = {}) {
  if (!filePath || !existsFn(filePath)) return false;
  if (typeof lstatFn === 'function') {
    const st = lstatFn(filePath);
    if (!st || st.isDirectory?.() || st.isSymbolicLink?.()) {
      throw new Error('storeFailed');
    }
  }
  return true;
}

function writeSecureAccountFile(filePath, contentOrBuf, fsMod = null) {
  const dir = dirname(filePath);
  const mkdirFn = fsMod?.mkdirSync || mkdirSync;
  const writeFn = fsMod?.writeFileSync || writeFileSync;
  const renameFn = fsMod?.renameSync || renameSync;
  const unlinkFn = fsMod?.unlinkSync || unlinkSync;
  const chmodFn = fsMod?.chmodSync || null;
  const lstatFn = fsMod?.lstatSync || lstatSync;
  const existsFn = fsMod?.existsSync || existsSync;

  assertSafeAccountFile(filePath, { existsFn, lstatFn });
  mkdirFn(dir, { recursive: true, mode: 0o700 });
  try {
    chmodFn?.(dir, 0o700);
  } catch {
    // Ignore filesystem chmod limitations
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    if (Buffer.isBuffer(contentOrBuf)) {
      writeFn(tmpPath, contentOrBuf, { mode: 0o600 });
    } else {
      writeFn(tmpPath, String(contentOrBuf), { encoding: 'utf8', mode: 0o600 });
    }
    try {
      chmodFn?.(tmpPath, 0o600);
    } catch {
      // Ignore chmod limitations
    }
    renameFn(tmpPath, filePath);
  } finally {
    try {
      if (existsFn(tmpPath)) unlinkFn(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
  }
}

function isAccountKeyringProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function withPosixVaultLock(lockPath, fsMod, fn, timeoutMs = 5000) {
  const openFn = fsMod?.openSync;
  const closeFn = fsMod?.closeSync;
  const writeFn = fsMod?.writeFileSync || writeFileSync;
  const readFn = fsMod?.readFileSync || readFileSync;
  const unlinkFn = fsMod?.unlinkSync || unlinkSync;
  const mkdirFn = fsMod?.mkdirSync || mkdirSync;

  if (typeof openFn !== 'function' || typeof closeFn !== 'function') {
    return fn();
  }

  mkdirFn(dirname(lockPath), { recursive: true, mode: 0o700 });
  const nonce = randomBytes(8).toString('hex');
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (Date.now() <= deadline) {
    try {
      const fd = openFn(lockPath, 'wx', 0o600);
      let wroteMeta = false;
      try {
        writeFn(fd, JSON.stringify({ pid: process.pid, nonce, at: Date.now() }), 'utf8');
        wroteMeta = true;
      } finally {
        closeFn(fd);
        if (!wroteMeta) {
          try {
            unlinkFn(lockPath);
          } catch {
            // Ignore cleanup failure
          }
        }
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') return { error: 'storeFailed' };
      try {
        const rawLock = String(readFn(lockPath, 'utf8') || '').trim();
        if (!rawLock) {
          const lstatFn = fsMod?.lstatSync || lstatSync;
          const st = typeof lstatFn === 'function' ? lstatFn(lockPath) : null;
          if (st && Number.isFinite(st.mtimeMs) && Date.now() - st.mtimeMs > 5_000) {
            unlinkFn(lockPath);
            continue;
          }
        } else {
          const holder = JSON.parse(rawLock);
          const holderAt = Number(holder?.at);
          const holderPid = Number(holder?.pid);
          if (Number.isFinite(holderAt) && holderAt > 0) {
            const ageMs = Date.now() - holderAt;
            if ((!isAccountKeyringProcessAlive(holderPid) && ageMs > 200) || ageMs > 30_000) {
              unlinkFn(lockPath);
              continue;
            }
          }
        }
      } catch {
        // Concurrent holder is mid-write or already released; wait briefly
      }
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  if (!acquired) {
    return { error: 'busy' };
  }

  try {
    return await fn();
  } finally {
    try {
      const cur = JSON.parse(String(readFn(lockPath, 'utf8') || '{}'));
      if (cur?.nonce === nonce) unlinkFn(lockPath);
    } catch {
      // Ignore already cleaned lock
    }
  }
}

function readRawPosixVault(vaultPath, fsMod) {
  const existsFn = fsMod?.existsSync || existsSync;
  const lstatFn = fsMod?.lstatSync || lstatSync;
  const readFn = fsMod?.readFileSync || readFileSync;
  if (!assertSafeAccountFile(vaultPath, { existsFn, lstatFn })) {
    return { entries: [], selectedEmail: '', security: null };
  }
  const parsed = JSON.parse(String(readFn(vaultPath, 'utf8') || '{}'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('storeFailed');
  }
  return {
    entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    selectedEmail: typeof parsed.selectedEmail === 'string' ? parsed.selectedEmail : '',
    security: parsed.security && typeof parsed.security === 'object' ? parsed.security : null,
  };
}

function saveRawPosixVault(vaultPath, vaultObj, fsMod) {
  const payload = {
    schemaVersion: 1,
    selectedEmail: String(vaultObj.selectedEmail || ''),
    ...(vaultObj.security?.enabled ? { security: vaultObj.security } : {}),
    entries: Array.isArray(vaultObj.entries) ? vaultObj.entries : [],
  };
  writeSecureAccountFile(vaultPath, `${JSON.stringify(payload, null, 2)}\n`, fsMod);
}

function resolveOrCreateMasterKey(
  keyring,
  vaultPath,
  { createIfMissing = false, verifyKeyring = false, canRestoreExistingKey = false } = {}
) {
  const memKey = cachedPosixMasterKeys.get(vaultPath);
  if (!verifyKeyring && Buffer.isBuffer(memKey) && memKey.length === MASTER_KEY_LEN) {
    return Buffer.from(memKey);
  }
  const existing = keyring.readSecret(MONITOR_VAULT_SERVICE, MONITOR_MASTER_KEY_ACCOUNT);
  if (!existing.ok) {
    throw new Error(existing.error || 'credentialAccessDenied');
  }
  if (existing.exists && existing.value) {
    const decoded = Buffer.from(existing.value.trim(), 'base64url');
    if (decoded.length === MASTER_KEY_LEN) {
      setCachedPosixMasterKey(vaultPath, decoded);
      return decoded;
    }
    decoded.fill(0);
  }
  if (!createIfMissing) {
    evictCachedPosixMasterKey(vaultPath);
    return null;
  }
  if (canRestoreExistingKey && Buffer.isBuffer(memKey) && memKey.length === MASTER_KEY_LEN) {
    const restoredKey = Buffer.from(memKey);
    const rePersisted = keyring.writeSecret(
      MONITOR_VAULT_SERVICE,
      MONITOR_MASTER_KEY_ACCOUNT,
      restoredKey.toString('base64url'),
      { label: 'Antigravity Usage Monitor Vault Master Key' }
    );
    if (!rePersisted.ok) {
      restoredKey.fill(0);
      throw new Error(rePersisted.error || 'credentialAccessDenied');
    }
    return restoredKey;
  }
  evictCachedPosixMasterKey(vaultPath);
  const fresh = randomBytes(MASTER_KEY_LEN);
  const encoded = fresh.toString('base64url');
  const written = keyring.writeSecret(MONITOR_VAULT_SERVICE, MONITOR_MASTER_KEY_ACCOUNT, encoded, {
    label: 'Antigravity Usage Monitor Vault Master Key',
  });
  if (!written.ok) {
    fresh.fill(0);
    throw new Error(written.error || 'credentialAccessDenied');
  }
  setCachedPosixMasterKey(vaultPath, fresh);
  return fresh;
}

function unwrapMasterEntryIfNeeded(storedCred, email, keyring, vaultPath) {
  if (!isMasterEncryptedVaultCredential(storedCred)) {
    return storedCred;
  }
  const hadCachedKey = cachedPosixMasterKeys.has(vaultPath);
  const mk = resolveOrCreateMasterKey(keyring, vaultPath, { createIfMissing: false });
  if (!mk) {
    throw new Error('vaultDecryptFailed');
  }
  try {
    return decryptVaultMasterCredential(storedCred, mk, email);
  } catch (err) {
    if (!hadCachedKey) throw err;
  } finally {
    mk.fill(0);
  }
  evictCachedPosixMasterKey(vaultPath);
  const freshMk = resolveOrCreateMasterKey(keyring, vaultPath, {
    createIfMissing: false,
    verifyKeyring: true,
  });
  if (!freshMk) {
    throw new Error('vaultDecryptFailed');
  }
  try {
    return decryptVaultMasterCredential(storedCred, freshMk, email);
  } finally {
    freshMk.fill(0);
  }
}

function wrapEntryForDisk(
  innerCred,
  email,
  keyring,
  vaultPath,
  securityEnabled,
  { writeKeyMemo = null, canRestoreExistingKey = false } = {}
) {
  if (keyring.probe().keyringAvailable) {
    let mk = null;
    let shouldZeroMk = false;
    try {
      if (writeKeyMemo?.keyBuf) {
        mk = writeKeyMemo.keyBuf;
      } else {
        mk = resolveOrCreateMasterKey(keyring, vaultPath, {
          createIfMissing: true,
          verifyKeyring: true,
          canRestoreExistingKey,
        });
        if (writeKeyMemo) {
          writeKeyMemo.keyBuf = mk;
        } else {
          shouldZeroMk = true;
        }
      }
      return encryptVaultMasterCredential(innerCred, mk, email);
    } catch (err) {
      if (err?.message !== 'keyringUnavailable' || keyring.probe().keyringAvailable) {
        throw err;
      }
    } finally {
      if (shouldZeroMk && mk) mk.fill(0);
    }
  }
  // Passphrase-only fallback (Linux without OS keyring): refuse storing any unencrypted token
  if (!securityEnabled || !isEncryptedVaultCredential(innerCred)) {
    throw new Error('passphraseRequired');
  }
  return innerCred;
}

export function resolveExternalPosixNodeBinary({
  execPath = process.execPath,
  env = process.env,
  existsFn = existsSync,
} = {}) {
  if (execPath && !execPath.includes('/.mount_') && existsFn(execPath)) {
    const leaf = basename(execPath).toLowerCase();
    const needsRunAsNode = !/^node(?:\.exe)?$/.test(leaf);
    return { command: execPath, runAsNode: needsRunAsNode };
  }
  const pathDirs = String(env?.PATH || '')
    .split(delimiter)
    .map((p) => p.trim())
    .filter((p) => p && !p.includes('/.mount_'));
  for (const dir of [...pathDirs, '/usr/local/bin', '/usr/bin', '/opt/homebrew/bin']) {
    const cand = join(dir, 'node');
    try {
      if (existsFn(cand)) return { command: cand, runAsNode: false };
    } catch {
      // Ignore unreadable directory
    }
  }
  const appImage = String(env?.APPIMAGE || '').trim();
  if (appImage && existsFn(appImage)) {
    return { command: appImage, runAsNode: true };
  }
  return { command: execPath, runAsNode: true };
}

export function writeSwitchStatusFile(statusFile, email, state, errorCode = '', fsMod = null) {
  if (!statusFile) return;
  const payload = {
    email: String(email || ''),
    state,
    error: String(errorCode || ''),
    updatedAt: Date.now(),
  };
  writeSecureAccountFile(statusFile, JSON.stringify(payload), fsMod);
}

/**
 * Reads the active Antigravity credential from macOS Keychain, Linux Secret Service,
 * Windows Credential Manager (via WSL2 interop), or standalone OAuth token files.
 */
function resolveUnifiedFlagPaths(paths) {
  const out = [];
  for (const p of [paths?.unifiedFlagFile, ...(paths?.extraUnifiedFlagFiles || [])]) {
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

export function readPosixActiveHostCredential(keyring, cap, paths, fsMod = null, preferredEmail = '') {
  const existsFn = fsMod?.existsSync || existsSync;
  const lstatFn = fsMod?.lstatSync || lstatSync;
  const readFn = fsMod?.readFileSync || readFileSync;
  const wantEmail = normalizeSafeCredEmail(preferredEmail);
  const unifiedActive = resolveUnifiedFlagPaths(paths).some((f) => assertSafeAccountFile(f, { existsFn, lstatFn }));
  const legacySlot = { account: HOST_CREDENTIAL_ACCOUNT, fallbacks: paths.fallbacks || [] };
  const unifiedSlot = { account: HOST_UNIFIED_CREDENTIAL_ACCOUNT, fallbacks: paths.unifiedFallbacks || [] };
  const slots = unifiedActive ? [unifiedSlot, legacySlot] : [legacySlot, unifiedSlot];

  let firstCandidate = '';
  for (const slot of slots) {
    if (cap.keyringAvailable) {
      const primary = keyring.readSecret(HOST_CREDENTIAL_SERVICE, slot.account);
      if (!primary.ok && primary.error === 'credentialAccessDenied' && cap.backend !== 'wsl-wincred') {
        return { error: 'credentialAccessDenied' };
      }
      if (primary.ok && primary.exists && primary.value) {
        const text = primary.value.replace(/^\uFEFF/, '').trim();
        if (text) {
          if (!firstCandidate) firstCandidate = text;
          if (!wantEmail || cap.backend !== 'wsl-wincred' || extractHostCredentialEmail(text) === wantEmail) {
            return { credential: text };
          }
        }
      }
    }
    for (const fbPath of slot.fallbacks) {
      try {
        if (!assertSafeAccountFile(fbPath, { existsFn, lstatFn })) continue;
        const rawBuf = readFn(fbPath);
        const text = unwrapGoKeyringBase64(Buffer.from(rawBuf).toString('utf8')).replace(/^\uFEFF/, '').trim();
        if (Buffer.isBuffer(rawBuf)) rawBuf.fill(0);
        if (text) {
          if (!firstCandidate) firstCandidate = text;
          if (!wantEmail || extractHostCredentialEmail(text) === wantEmail) return { credential: text };
        }
      } catch {
        // Try next fallback
      }
    }
  }
  return firstCandidate ? { credential: firstCandidate } : { error: 'noCurrentCredential' };
}

function isUnifiedSwitchRequest(request, hostPayload) {
  if (request?.unified === true) return true;
  try { return JSON.parse(hostPayload)?.unified === true; } catch { return false; }
}

export function performPosixCredentialSwitchWrite({ request, keyring, cap, paths, fsMod = null }) {
  const existsFn = fsMod?.existsSync || existsSync;
  const lstatFn = fsMod?.lstatSync || lstatSync;
  const readFn = fsMod?.readFileSync || readFileSync;
  const unlinkFn = fsMod?.unlinkSync || unlinkSync;

  const vault = readRawPosixVault(paths.vault, fsMod);
  const vaultSecured = Boolean(vault.security?.enabled);
  if (vaultSecured && (!request.vaultUnlocked || request.expectedSecuritySalt !== String(vault.security.salt))) {
    return { error: 'vaultLocked' };
  }
  const entry = vault.entries.find((e) => e?.email === request.email);
  if (!entry) return { error: 'notFound' };

  if (request.expectedCredential !== undefined && request.expectedCredential !== null) {
    if (unwrapMasterEntryIfNeeded(entry.credential, entry.email, keyring, paths.vault) !== request.expectedCredential) {
      return { error: 'credentialChanged' };
    }
  }

  const hostPayload = String(request.credential || '');
  if (Buffer.byteLength(hostPayload, 'utf8') > 2560) return { error: 'credentialTooLarge' };

  const isUnified = isUnifiedSwitchRequest(request, hostPayload);
  const usePrimaryKeyring = Boolean(cap.keyringAvailable);
  const mustWriteWslToken = !usePrimaryKeyring || cap.backend === 'wsl-wincred';
  const emptyRead = { ok: true, exists: false, value: '' };
  const prevLegacy = usePrimaryKeyring ? keyring.readSecret(HOST_CREDENTIAL_SERVICE, HOST_CREDENTIAL_ACCOUNT) : emptyRead;
  const prevUnified = usePrimaryKeyring ? keyring.readSecret(HOST_CREDENTIAL_SERVICE, HOST_UNIFIED_CREDENTIAL_ACCOUNT) : emptyRead;
  const flagSnaps = resolveUnifiedFlagPaths(paths).map((p, idx) => ({
    path: p,
    primary: idx === 0,
    original: assertSafeAccountFile(p, { existsFn, lstatFn }) ? Buffer.from(readFn(p)) : null,
  }));

  const collectFallbacks = (list, allowCreate, requiredPath = '') => {
    const out = [];
    for (const fbPath of list || []) {
      if (!fbPath) continue;
      if (assertSafeAccountFile(fbPath, { existsFn, lstatFn })) {
        out.push({ path: fbPath, original: Buffer.from(readFn(fbPath)) });
      } else if (allowCreate && (existsFn(dirname(fbPath)) || (mustWriteWslToken && fbPath === requiredPath))) {
        out.push({ path: fbPath, original: null });
      }
    }
    return out;
  };

  const activeFallbacks = collectFallbacks(
    isUnified ? paths.unifiedFallbacks : paths.fallbacks,
    true,
    isUnified ? paths.unifiedFallbacks?.[0] || '' : paths.wslTokenFile || ''
  );
  if (mustWriteWslToken && activeFallbacks.length === 0) {
    const primaryFallback = isUnified
      ? paths.unifiedFallbacks?.[0]
      : (paths.fallbacks && paths.fallbacks[0]) || paths.wslTokenFile;
    if (primaryFallback) activeFallbacks.push({ path: primaryFallback, original: null });
  }
  const staleUnifiedFallbacks = isUnified ? [] : collectFallbacks(paths.unifiedFallbacks, false);

  const writtenFallbacks = [];
  const touchedFlags = [];
  let legacyWritten = false;
  let unifiedWritten = false;
  try {
    if (usePrimaryKeyring) {
      const targetAcct = isUnified ? HOST_UNIFIED_CREDENTIAL_ACCOUNT : HOST_CREDENTIAL_ACCOUNT;
      const wrote = keyring.writeSecret(HOST_CREDENTIAL_SERVICE, targetAcct, hostPayload, { label: 'Antigravity' });
      if (!wrote.ok) return { error: normalizeStoreErrorCode(wrote.error) };
      if (isUnified) unifiedWritten = true;
      else legacyWritten = true;
    }

    for (const fb of activeFallbacks) {
      writeSecureAccountFile(fb.path, hostPayload, fsMod);
      writtenFallbacks.push(fb);
    }

    if (isUnified) {
      for (const flag of flagSnaps) {
        if (flag.primary || existsFn(dirname(flag.path))) {
          writeSecureAccountFile(flag.path, '', fsMod);
          touchedFlags.push(flag);
        }
      }
    } else {
      for (const flag of flagSnaps) {
        if (flag.original !== null) {
          unlinkFn(flag.path);
          touchedFlags.push(flag);
        }
      }
      if (usePrimaryKeyring && prevUnified.exists) {
        const cleared = keyring.deleteSecret(HOST_CREDENTIAL_SERVICE, HOST_UNIFIED_CREDENTIAL_ACCOUNT);
        if (!cleared.ok) throw new Error(cleared.error || 'storeFailed');
        unifiedWritten = true;
      }
      for (const fb of staleUnifiedFallbacks) {
        if (fb.original !== null) {
          unlinkFn(fb.path);
          writtenFallbacks.push(fb);
        }
      }
    }

    if (request.vaultCredential) {
      const hasExistingMasterEntries = vault.entries.some(
        (e) => e?.email !== request.email && isMasterEncryptedVaultCredential(e?.credential)
      );
      entry.credential = wrapEntryForDisk(request.vaultCredential, request.email, keyring, paths.vault, vaultSecured, {
        canRestoreExistingKey: hasExistingMasterEntries,
      });
    }
    vault.selectedEmail = request.email;
    saveRawPosixVault(paths.vault, vault, fsMod);
    return { ok: true, vault };
  } catch (err) {
    let rollbackOk = true;
    const restoreKeyring = (acct, prev) => {
      const res = prev.exists && prev.value
        ? keyring.writeSecret(HOST_CREDENTIAL_SERVICE, acct, prev.value, { label: 'Antigravity' })
        : keyring.deleteSecret(HOST_CREDENTIAL_SERVICE, acct);
      if (!res.ok) rollbackOk = false;
    };
    if (legacyWritten) restoreKeyring(HOST_CREDENTIAL_ACCOUNT, prevLegacy);
    if (unifiedWritten) restoreKeyring(HOST_UNIFIED_CREDENTIAL_ACCOUNT, prevUnified);
    for (const flag of touchedFlags) {
      try {
        if (flag.original !== null) writeSecureAccountFile(flag.path, flag.original, fsMod);
        else if (existsFn(flag.path)) unlinkFn(flag.path);
      } catch { rollbackOk = false; }
    }
    for (const fb of writtenFallbacks) {
      try {
        if (fb.original === null) { if (existsFn(fb.path)) unlinkFn(fb.path); }
        else writeSecureAccountFile(fb.path, fb.original, fsMod);
      } catch { rollbackOk = false; }
    }
    return { error: rollbackOk ? normalizeStoreErrorCode(err?.message) : 'rollbackFailed' };
  } finally {
    for (const fb of [...activeFallbacks, ...staleUnifiedFallbacks]) {
      if (Buffer.isBuffer(fb.original)) fb.original.fill(0);
    }
  }
}

export async function runPosixCredentialStore(
  request,
  {
    platform = process.platform,
    env = process.env,
    homeDir = homedir(),
    runSpawn = null,
    spawnBackgroundWorker = null,
    fsOps = null,
  } = {}
) {
  const [cpMod, fsModActual] = await Promise.all([
    runSpawn && spawnBackgroundWorker ? Promise.resolve(null) : getChildProcessMod(),
    fsOps ? Promise.resolve(fsOps) : getFsMod(),
  ]);
  const fsMod = fsOps || fsModActual;
  const isDefaultRunner = !runSpawn;
  const syncRunner = runSpawn || defaultRunSpawnSyncFactory(cpMod);
  const wslMode = isWslEnvironment({ platform, env });
  const resolvedPaths = resolvePosixAccountStoragePaths({ platform, env, homeDir });
  const paths = {
    ...resolvedPaths,
    ...(request.vault ? { vault: request.vault, lockFile: `${request.vault}.lock` } : {}),
    ...(request.statusFile !== undefined ? { statusFile: request.statusFile } : {}),
    ...(Array.isArray(request.fallbacks) ? { fallbacks: request.fallbacks } : {}),
    ...(request.unifiedFlagFile !== undefined ? { unifiedFlagFile: request.unifiedFlagFile } : {}),
    ...(Array.isArray(request.unifiedFallbacks) ? { unifiedFallbacks: request.unifiedFallbacks } : {}),
  };

  const keyring = createPosixKeyringAdapter({
    platform,
    env,
    wslMode,
    runSpawn: syncRunner,
    useGlobalCache: isDefaultRunner && env === process.env,
    forcePassphraseOnly: platform === 'linux' && degradedPassphraseOnlyVaults.has(paths.vault),
    onDegradePassphraseOnly: () => markVaultDegradedPassphraseOnly(paths.vault),
  });
  const cap = keyring.probe();
  if (!cap.supported) {
    return { error: 'unsupported' };
  }

  function readOptionalSwitchState() {
    const existsFn = fsMod?.existsSync || existsSync;
    const lstatFn = fsMod?.lstatSync || lstatSync;
    const readFn = fsMod?.readFileSync || readFileSync;
    if (paths.statusFile && assertSafeAccountFile(paths.statusFile, { existsFn, lstatFn })) {
      try {
        return JSON.parse(String(readFn(paths.statusFile, 'utf8') || ''));
      } catch {
        // Ignore malformed status file
      }
    }
    return undefined;
  }

  function buildPublicSummary(vault) {
    const liveCap = keyring.probe();
    const quotas = {};
    for (const item of vault.entries) {
      if (item?.email && item.quota) quotas[item.email] = item.quota;
    }
    const vaultSecured = Boolean(vault.security?.enabled);
    const switchState = readOptionalSwitchState();
    return {
      accounts: vault.entries.map((e) => e?.email).filter(Boolean),
      selectedEmail: vault.selectedEmail || '',
      quotas,
      backend: liveCap.backend,
      keyringAvailable: liveCap.keyringAvailable,
      ...(liveCap.requiresPassphrase && !vaultSecured ? { passphraseRequired: true } : {}),
      ...(vaultSecured
        ? { security: { enabled: true, salt: String(vault.security.salt || '') } }
        : {}),
      ...(switchState ? { switchState } : {}),
    };
  }

  return withPosixVaultLock(paths.lockFile, fsMod, async () => {
    try {
      const vault = readRawPosixVault(paths.vault, fsMod);
      const vaultSecured = Boolean(vault.security?.enabled);
      const entry = vault.entries.find((e) => e?.email === request.email);

      if (request.expectedCredential !== undefined && request.expectedCredential !== null) {
        if (!entry) return { error: 'credentialChanged' };
        const curUnwrapped = unwrapMasterEntryIfNeeded(
          entry.credential,
          entry.email,
          keyring,
          paths.vault
        );
        if (curUnwrapped !== request.expectedCredential) {
          return { error: 'credentialChanged' };
        }
      }

      switch (request.action) {
        case 'list': {
          return buildPublicSummary(vault);
        }

        case 'readCurrent': {
          const liveCap = keyring.probe();
          const wslHome = liveCap.backend === 'wsl-wincred'
            ? deriveWslWindowsHomeFromAppDataPosix(resolveWslWindowsAppDataPosix(syncRunner, env))
            : '';
          const effPaths = wslHome
            ? { ...paths, extraUnifiedFlagFiles: [join(wslHome, '.gemini', 'antigravity-unified-session')] }
            : paths;
          return readPosixActiveHostCredential(keyring, liveCap, effPaths, fsMod, request.email);
        }

        case 'read': {
          if (!entry) return { error: 'notFound' };
          const unwrapped = unwrapMasterEntryIfNeeded(
            entry.credential,
            entry.email,
            keyring,
            paths.vault
          );
          const liveCap = keyring.probe();
          const switchState = readOptionalSwitchState();
          return {
            credential: unwrapped,
            backend: liveCap.backend,
            keyringAvailable: liveCap.keyringAvailable,
            ...(vaultSecured
              ? { security: { enabled: true, salt: String(vault.security.salt || '') } }
              : {}),
            ...(switchState ? { switchState } : {}),
          };
        }

        case 'readVault': {
          const unwrappedEntries = vault.entries.map((e) => ({
            ...e,
            credential: unwrapMasterEntryIfNeeded(e.credential, e.email, keyring, paths.vault),
          }));
          const liveCap = keyring.probe();
          const switchState = readOptionalSwitchState();
          return {
            entries: unwrappedEntries,
            selectedEmail: vault.selectedEmail || '',
            security: vault.security || null,
            backend: liveCap.backend,
            keyringAvailable: liveCap.keyringAvailable,
            ...(liveCap.requiresPassphrase && !vaultSecured ? { passphraseRequired: true } : {}),
            ...(switchState ? { switchState } : {}),
          };
        }

        case 'writeVault': {
          const nextEntriesRaw = Array.isArray(request.entries) ? request.entries : [];
          const nextSec =
            request.security && typeof request.security === 'object' ? request.security : null;
          const nextSecEnabled = Boolean(nextSec?.enabled);
          if (!keyring.probe().keyringAvailable && nextEntriesRaw.length > 0 && !nextSecEnabled) {
            return { error: 'keyringUnavailable' };
          }
          if (nextEntriesRaw.length === 0 && !nextSecEnabled) {
            evictCachedPosixMasterKey(paths.vault);
          }
          const hasExistingMasterEntries = vault.entries.some((e) =>
            isMasterEncryptedVaultCredential(e?.credential)
          );
          const writeKeyMemo = { keyBuf: null };
          let sealedEntries;
          try {
            sealedEntries = nextEntriesRaw.map((e) => ({
              ...e,
              credential: wrapEntryForDisk(e.credential, e.email, keyring, paths.vault, nextSecEnabled, {
                writeKeyMemo,
                canRestoreExistingKey: hasExistingMasterEntries,
              }),
            }));
          } finally {
            writeKeyMemo.keyBuf?.fill(0);
          }
          const nextVault = {
            entries: sealedEntries,
            selectedEmail: String(request.selectedEmail || ''),
            security: nextSecEnabled ? nextSec : null,
          };
          saveRawPosixVault(paths.vault, nextVault, fsMod);
          if (request.clearStatus && paths.statusFile) {
            const existsFn = fsMod?.existsSync || existsSync;
            const unlinkFn = fsMod?.unlinkSync || unlinkSync;
            try {
              if (existsFn(paths.statusFile)) unlinkFn(paths.statusFile);
            } catch {
              // Ignore status file cleanup error
            }
          }
          return buildPublicSummary(nextVault);
        }

        case 'save': {
          if (
            vaultSecured &&
            (!request.vaultUnlocked || request.expectedSecuritySalt !== String(vault.security.salt))
          ) {
            return { error: 'vaultLocked' };
          }
          const hasExistingMasterEntries = vault.entries.some(
            (e) => e?.email !== request.email && isMasterEncryptedVaultCredential(e?.credential)
          );
          const diskCred = wrapEntryForDisk(
            request.credential,
            request.email,
            keyring,
            paths.vault,
            vaultSecured,
            { canRestoreExistingKey: hasExistingMasterEntries }
          );
          if (entry) {
            entry.credential = diskCred;
          } else {
            vault.entries.push({ email: request.email, credential: diskCred });
          }
          saveRawPosixVault(paths.vault, vault, fsMod);
          return buildPublicSummary(vault);
        }

        case 'saveQuota': {
          if (!entry) return { error: 'notFound' };
          entry.quota = request.quota;
          saveRawPosixVault(paths.vault, vault, fsMod);
          return buildPublicSummary(vault);
        }

        case 'remove': {
          if (
            vaultSecured &&
            (!request.vaultUnlocked || request.expectedSecuritySalt !== String(vault.security.salt))
          ) {
            return { error: 'vaultLocked' };
          }
          if (!entry) return { error: 'notFound' };
          vault.entries = vault.entries.filter((e) => e?.email !== request.email);
          if (vault.selectedEmail === request.email) vault.selectedEmail = '';
          saveRawPosixVault(paths.vault, vault, fsMod);
          if (paths.statusFile) {
            const existsFn = fsMod?.existsSync || existsSync;
            const readFn = fsMod?.readFileSync || readFileSync;
            const unlinkFn = fsMod?.unlinkSync || unlinkSync;
            try {
              if (existsFn(paths.statusFile)) {
                const st = JSON.parse(String(readFn(paths.statusFile, 'utf8') || '{}'));
                if (st?.email === request.email && st?.state !== 'starting') {
                  unlinkFn(paths.statusFile);
                }
              }
            } catch {
              // Ignore status cleanup error
            }
          }
          return buildPublicSummary(vault);
        }

        case 'switch': {
          const liveCap = keyring.probe();
          const wslWinAppData =
            liveCap.backend === 'wsl-wincred' ? resolveWslWindowsAppDataPosix(syncRunner, env) : '';
          const wslHome = deriveWslWindowsHomeFromAppDataPosix(wslWinAppData);
          const effPaths = wslHome
            ? { ...paths, extraUnifiedFlagFiles: [join(wslHome, '.gemini', 'antigravity-unified-session')] }
            : paths;
          const switched = performPosixCredentialSwitchWrite({
            request,
            keyring,
            cap: liveCap,
            paths: effPaths,
            fsMod,
          });
          if (switched.error) return { error: switched.error };
          const storageCandidates = resolveAntigravityAppStorageCandidates({
            platform,
            env,
            homeDir,
            wslMode,
            wslWindowsAppDataPosix: wslWinAppData,
          });
          syncAntigravityOnboardingStorage(request.email, {
            candidates: storageCandidates,
            fsOps: fsMod,
          });
          if (paths.statusFile) {
            writeSwitchStatusFile(paths.statusFile, request.email, 'written', '', fsMod);
          }
          return buildPublicSummary(switched.vault);
        }

        case 'scheduleSwitch': {
          if (
            vaultSecured &&
            (!request.vaultUnlocked || request.expectedSecuritySalt !== String(vault.security.salt))
          ) {
            return { error: 'vaultLocked' };
          }
          if (!entry) return { error: 'notFound' };
          if (Buffer.byteLength(String(request.credential || ''), 'utf8') > 2560) {
            return { error: 'credentialTooLarge' };
          }
          const existsFn = fsMod?.existsSync || existsSync;
          const lstatFn = fsMod?.lstatSync || lstatSync;
          const readFn = fsMod?.readFileSync || readFileSync;
          if (paths.statusFile && assertSafeAccountFile(paths.statusFile, { existsFn, lstatFn })) {
            try {
              const prevStatus = JSON.parse(String(readFn(paths.statusFile, 'utf8') || '{}'));
              if (
                prevStatus?.state === 'starting' &&
                Date.now() - Number(prevStatus?.updatedAt || 0) < 120_000
              ) {
                return { error: 'busy' };
              }
            } catch {
              // Overwrite unreadable status file
            }
          }

          writeSwitchStatusFile(paths.statusFile, request.email, 'starting', '', fsMod);

          const workerJob = {
            email: request.email,
            unified: Boolean(request.unified),
            credential: request.credential,
            vaultCredential: request.vaultCredential,
            expectedCredential: request.expectedCredential,
            vaultUnlocked: Boolean(request.vaultUnlocked),
            expectedSecuritySalt: String(request.expectedSecuritySalt || ''),
            vault: paths.vault,
            statusFile: paths.statusFile,
            fallbacks: paths.fallbacks,
            unifiedFlagFile: paths.unifiedFlagFile,
            unifiedFallbacks: paths.unifiedFallbacks,
            platform,
            homeDir,
          };

          try {
            if (typeof spawnBackgroundWorker === 'function') {
              await spawnBackgroundWorker(workerJob);
            } else {
              const spawnFn = cpMod?.spawn || cpMod?.default?.spawn;
              if (typeof spawnFn !== 'function') throw new Error('switchStartFailed');
              const workerScript = ACCOUNT_SWITCH_POSIX_WORKER_FILE;
              const nodeBin = resolveExternalPosixNodeBinary({
                execPath: process.execPath,
                env,
                existsFn,
              });
              const workerEnv = {
                ...env,
                ...(nodeBin.runAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
              };
              const child = spawnFn(nodeBin.command, [workerScript], {
                detached: true,
                stdio: ['pipe', 'ignore', 'ignore'],
                cwd: homeDir,
                env: workerEnv,
              });
              await new Promise((resolve, reject) => {
                let settled = false;
                const done = (err) => {
                  if (settled) return;
                  settled = true;
                  if (err) reject(err);
                  else resolve();
                };
                child.once('error', done);
                child.stdin.once('error', done);
                child.stdin.end(JSON.stringify(workerJob), 'utf8', () => done(null));
              });
              child.unref?.();
            }
          } catch {
            writeSwitchStatusFile(
              paths.statusFile,
              request.email,
              'failed',
              'switchStartFailed',
              fsMod
            );
            return { error: 'switchStartFailed' };
          }

          return {
            ...buildPublicSummary(vault),
            selectedEmail: request.email,
            scheduled: true,
          };
        }

        default:
          return { error: 'storeFailed' };
      }
    } catch (err) {
      return { error: normalizeStoreErrorCode(err?.message) };
    }
  });
}
