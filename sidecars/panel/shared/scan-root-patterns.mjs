/**
 * @fileoverview 额外会话扫描目录（`extraScanRoots`）的跨端纯函数规则归一化、变量展开、
 * 通配符/正则编译和合法性校验模块（零 Node I/O 依赖，前后端和 CLI 共用）。
 */

export const MAX_EXTRA_SCAN_ROOTS = 64;
export const MAX_EXTRA_SCAN_ROOT_LEN = 512;
export const MAX_SCAN_ROOT_REGEX_LEN = 256;
export const MAX_SCAN_ROOT_GLOBSTAR_DEPTH = 3;
export const DEFAULT_EXTRA_SCAN_ROOTS = Object.freeze([]);

const SCAN_ROOT_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SCAN_ROOT_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SCAN_ROOT_WIN_DRIVE_RE = /^[A-Za-z]:(?:[\\/]|$)/;
const SCAN_ROOT_UNC_RE = /^\\\\[^\\/]+[\\/][^\\/]+/;
const SCAN_ROOT_GLOB_META_RE = /[*?[\]{}]/;
const SCAN_ROOT_REGEX_PREFIX_RE = /^(?:re|regex):/i;
const SCAN_ROOT_REGEX_ESCAPE_NEXT_RE = /[dDsSwWbB.+*?^$()[\]{}|\\/-]/;

function scanRootStripTrailingSep(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '/' || s === '\\') return s;
  if (/^[A-Za-z]:[\\/]*$/.test(s)) return `${s.slice(0, 2)}\\`;
  return s.replace(/[\\/]+$/, '');
}

function scanRootJoinSubpath(base, sub, platform) {
  const cleanBase = scanRootStripTrailingSep(base);
  const sep = platform === 'win32' ? '\\' : '/';
  if (!cleanBase) return sub;
  if (cleanBase.endsWith('/') || cleanBase.endsWith('\\')) return `${cleanBase}${sub}`;
  return `${cleanBase}${sep}${sub}`;
}

function scanRootLookupEnvValue(varName, env, { homeDir = '', geminiDir = '', platform = 'linux' } = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  let raw = safeEnv[varName];
  if (raw === undefined && platform === 'win32') {
    const upperTarget = varName.toUpperCase();
    for (const [k, v] of Object.entries(safeEnv)) {
      if (k.toUpperCase() === upperTarget) {
        raw = v;
        break;
      }
    }
  }
  const envVal = typeof raw === 'string' ? raw.trim() : '';
  if (envVal) return envVal;

  const upper = varName.toUpperCase();
  const cleanHome = String(homeDir || '').trim();
  const cleanGemini = String(geminiDir || '').trim();
  if (upper === 'HOME' || upper === 'USERPROFILE') return cleanHome;
  if (upper === 'GEMINI_DIR' || upper === 'ANTIGRAVITY_GEMINI_DIR') {
    return cleanGemini || (cleanHome ? scanRootJoinSubpath(cleanHome, '.gemini', platform) : '');
  }
  if (upper === 'APPDATA') {
    if (platform === 'win32' && cleanHome) {
      return scanRootJoinSubpath(scanRootJoinSubpath(cleanHome, 'AppData', platform), 'Roaming', platform);
    }
    return '';
  }
  if (upper === 'LOCALAPPDATA') {
    if (platform === 'win32' && cleanHome) {
      return scanRootJoinSubpath(scanRootJoinSubpath(cleanHome, 'AppData', platform), 'Local', platform);
    }
    return '';
  }
  if (upper === 'XDG_CONFIG_HOME') {
    return cleanHome ? scanRootJoinSubpath(cleanHome, '.config', platform) : '';
  }
  if (upper === 'XDG_DATA_HOME') {
    return cleanHome ? scanRootJoinSubpath(scanRootJoinSubpath(cleanHome, '.local', platform), 'share', platform) : '';
  }
  return '';
}

function scanRootExpandTilde(rawText, homeDir, unresolvedVars) {
  if (rawText === '~' || rawText.startsWith('~/') || rawText.startsWith('~\\')) {
    const cleanHome = String(homeDir || '').trim();
    if (!cleanHome) {
      if (!unresolvedVars.includes('HOME')) unresolvedVars.push('HOME');
      return rawText;
    }
    return rawText === '~' ? cleanHome : `${scanRootStripTrailingSep(cleanHome)}${rawText.slice(1)}`;
  }
  return rawText;
}

/**
 * 归一化额外扫描目录规则列表：去空白、去控制字符、按出现顺序去重并严格保留用户排序。
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeExtraScanRoots(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || clean.length > MAX_EXTRA_SCAN_ROOT_LEN) continue;
    if (SCAN_ROOT_CONTROL_CHAR_RE.test(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_EXTRA_SCAN_ROOTS) break;
  }
  return out;
}

/**
 * 展开路径规则中的跨平台环境变量与 `~`（支持 `${VAR}`、`${VAR:-default}`、`%VAR%`、`$VAR`、`~`）。
 *
 * @param {string} rawPattern
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string, geminiDir?: string, platform?: string }} [options]
 * @returns {{ expanded: string, unresolvedVars: string[] }}
 */
export function expandScanRootVariables(
  rawPattern,
  { env = {}, homeDir = '', geminiDir = '', platform = 'linux' } = {}
) {
  const input = String(rawPattern || '').trim();
  if (!input) return { expanded: '', unresolvedVars: [] };
  const unresolvedVars = [];
  const ctx = { homeDir, geminiDir, platform };

  const resolveVar = (name, fallbackVal, hasFallback) => {
    const val = scanRootLookupEnvValue(name, env, ctx);
    if (val) return val;
    if (hasFallback && fallbackVal) {
      return scanRootExpandTilde(fallbackVal, homeDir, unresolvedVars);
    }
    if (!unresolvedVars.includes(name)) unresolvedVars.push(name);
    return '';
  };

  let out = input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^{}]*))?\}/g, (_m, name, defVal) =>
    resolveVar(name, defVal ?? '', defVal !== undefined)
  );
  out = out.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_m, name) => resolveVar(name, '', false));
  out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name) => resolveVar(name, '', false));

  if (SCAN_ROOT_REGEX_PREFIX_RE.test(out)) {
    const prefixMatch = SCAN_ROOT_REGEX_PREFIX_RE.exec(out);
    const prefix = prefixMatch[0];
    let rest = out.slice(prefix.length);
    if (rest.startsWith('^~')) {
      rest = `^${scanRootExpandTilde(rest.slice(1), homeDir, unresolvedVars)}`;
    } else if (rest.startsWith('/^~')) {
      rest = `/^${scanRootExpandTilde(rest.slice(2), homeDir, unresolvedVars)}`;
    } else if (rest.startsWith('/~')) {
      rest = `/${scanRootExpandTilde(rest.slice(1), homeDir, unresolvedVars)}`;
    } else if (rest.startsWith('~')) {
      rest = scanRootExpandTilde(rest, homeDir, unresolvedVars);
    }
    out = `${prefix}${rest}`;
  } else {
    out = scanRootExpandTilde(out, homeDir, unresolvedVars);
  }

  return { expanded: out, unresolvedVars };
}

function scanRootHasNestedQuantifier(pattern) {
  const stack = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false });
      continue;
    }
    if (ch === ')') {
      const closed = stack.pop();
      const next = pattern[i + 1];
      const nextIsQuantifier = next === '+' || next === '*' || next === '{';
      if (closed?.hasQuantifier && nextIsQuantifier) {
        return true;
      }
      if (closed && stack.length > 0 && (closed.hasQuantifier || nextIsQuantifier)) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if ((ch === '+' || ch === '*') && stack.length > 0) {
      stack[stack.length - 1].hasQuantifier = true;
    } else if (ch === '{' && stack.length > 0) {
      const braceClose = pattern.indexOf('}', i + 1);
      if (braceClose > i + 1 && /^\d+,\d*$/.test(pattern.slice(i + 1, braceClose))) {
        stack[stack.length - 1].hasQuantifier = true;
      }
    }
  }
  return false;
}

function scanRootCompileRegexSpec(rawSpec, defaultFlags = '') {
  let body = String(rawSpec || '').trim();
  let flags = defaultFlags;
  if (!body) {
    return { ok: false, errorCode: 'invalid_regex', detail: 'Empty regular expression' };
  }
  if (body.startsWith('/')) {
    let closeIdx = -1;
    let inClass = false;
    for (let i = 1; i < body.length; i += 1) {
      const ch = body[i];
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx > 0) {
      const rawFlags = body.slice(closeIdx + 1);
      // 仅当闭合 `/` 之后没有更多路径分隔符时，才按 `/pattern/flags` 字面量解析；
      // 否则视为以 `/` 开头的 POSIX 整路径裸正则（如 `re:/home/user/.orca/...`）。
      if (!rawFlags.includes('/') && !rawFlags.includes('\\')) {
        if (!/^[iu]*$/.test(rawFlags)) {
          return { ok: false, errorCode: 'invalid_regex', detail: `Unsupported flags: ${rawFlags}` };
        }
        body = body.slice(1, closeIdx);
        flags = Array.from(new Set(`${flags}${rawFlags}`.split(''))).join('');
      }
    }
  }
  if (body.startsWith('(?i)')) {
    body = body.slice(4);
    if (!flags.includes('i')) flags += 'i';
  }
  if (!body) {
    return { ok: false, errorCode: 'invalid_regex', detail: 'Empty regular expression' };
  }
  if (body.length > MAX_SCAN_ROOT_REGEX_LEN) {
    return { ok: false, errorCode: 'too_long', detail: 'Regular expression too long' };
  }
  if (scanRootHasNestedQuantifier(body)) {
    return { ok: false, errorCode: 'unsafe_regex', detail: 'Nested quantifier rejected' };
  }
  try {
    return { ok: true, regex: new RegExp(body, flags), source: body, flags };
  } catch (err) {
    return { ok: false, errorCode: 'invalid_regex', detail: String(err?.message || 'Invalid regex') };
  }
}

function scanRootCompileGlobSegment(segment, caseInsensitive) {
  let out = '^';
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];
    if (ch === '*') {
      out += '.*';
      i += 1;
    } else if (ch === '?') {
      out += '.';
      i += 1;
    } else if (ch === '{') {
      const closeIdx = segment.indexOf('}', i + 1);
      if (closeIdx > i + 1) {
        const alts = segment
          .slice(i + 1, closeIdx)
          .split(',')
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        out += `(?:${alts.join('|')})`;
        i = closeIdx + 1;
      } else {
        out += '\\{';
        i += 1;
      }
    } else if (ch === '[') {
      const closeIdx = segment.indexOf(']', i + 1);
      if (closeIdx > i + 1) {
        let inner = segment.slice(i + 1, closeIdx);
        if (inner.startsWith('!')) inner = `^${inner.slice(1)}`;
        out += `[${inner.replace(/\\/g, '\\\\')}]`;
        i = closeIdx + 1;
      } else {
        out += '\\[';
        i += 1;
      }
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  out += '$';
  try {
    return { ok: true, regex: new RegExp(out, caseInsensitive ? 'i' : '') };
  } catch (err) {
    return { ok: false, errorCode: 'invalid_regex', detail: String(err?.message || 'Invalid glob') };
  }
}

function scanRootSplitPathIntoSegments(rawPath) {
  const s = String(rawPath || '').trim();
  let rootPrefix = '';
  let rest = s;

  if (SCAN_ROOT_UNC_RE.test(s)) {
    const m = /^(\\\\[^\\/]+[\\/][^\\/]+)(?:[\\/]+|$)/.exec(s);
    if (m) {
      rootPrefix = `${m[1].replace(/\//g, '\\')}\\`;
      rest = s.slice(m[0].length);
    }
  } else if (SCAN_ROOT_WIN_DRIVE_RE.test(s)) {
    rootPrefix = `${s.slice(0, 2)}\\`;
    rest = s.slice(2).replace(/^[\\/]+/, '');
  } else if (s.startsWith('/')) {
    rootPrefix = '/';
    rest = s.replace(/^\/+/, '');
  }

  const segments = [];
  let idx = 0;
  while (idx < rest.length) {
    while (idx < rest.length && (rest[idx] === '/' || rest[idx] === '\\')) idx += 1;
    if (idx >= rest.length) break;

    const slice = rest.slice(idx);
    const rePrefix = SCAN_ROOT_REGEX_PREFIX_RE.exec(slice);
    if (rePrefix) {
      const afterPrefixIdx = idx + rePrefix[0].length;
      if (rest[afterPrefixIdx] === '/') {
        // `re:/pattern/flags` 形态：完整保留正则体内部的反斜杠（如 `\d`、`\.`）
        let endIdx = afterPrefixIdx + 1;
        let inClass = false;
        let closed = false;
        while (endIdx < rest.length) {
          const ch = rest[endIdx];
          if (ch === '\\') {
            endIdx += 2;
            continue;
          }
          if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
          else if (ch === '/' && !inClass) {
            endIdx += 1;
            while (endIdx < rest.length && /[A-Za-z]/.test(rest[endIdx])) endIdx += 1;
            closed = true;
            break;
          }
          endIdx += 1;
        }
        segments.push(rest.slice(idx, closed ? endIdx : rest.length));
        idx = closed ? endIdx : rest.length;
        continue;
      }

      // 裸 `re:pattern` 形态：遇未转义 `/` 断段，保留正则转义反斜杠
      let endIdx = afterPrefixIdx;
      while (endIdx < rest.length) {
        const ch = rest[endIdx];
        if (ch === '\\') {
          const next = rest[endIdx + 1];
          if (next && SCAN_ROOT_REGEX_ESCAPE_NEXT_RE.test(next)) {
            endIdx += 2;
            continue;
          }
          break;
        }
        if (ch === '/') break;
        endIdx += 1;
      }
      segments.push(rest.slice(idx, endIdx));
      idx = endIdx;
      continue;
    }

    let endIdx = idx;
    while (endIdx < rest.length && rest[endIdx] !== '/' && rest[endIdx] !== '\\') {
      endIdx += 1;
    }
    segments.push(rest.slice(idx, endIdx));
    idx = endIdx;
  }

  return { rootPrefix, segments };
}

function scanRootIsBareFilesystemRoot(dirPath) {
  const clean = String(dirPath || '').trim();
  if (!clean) return true;
  if (clean === '/' || clean === '\\') return true;
  if (/^[A-Za-z]:[\\/]*$/.test(clean)) return true;
  if (/^\\\\[^\\/]+[\\/][^\\/]+[\\/]*$/.test(clean)) return true;
  return false;
}

function scanRootBuildPathFromParts(rootPrefix, parts, platform) {
  const sep = platform === 'win32' || rootPrefix.includes('\\') ? '\\' : '/';
  if (!rootPrefix) return parts.join(sep);
  if (parts.length === 0) return rootPrefix;
  const cleanRoot = rootPrefix.endsWith(sep) ? rootPrefix : `${rootPrefix}${sep}`;
  return `${cleanRoot}${parts.join(sep)}`;
}

function scanRootExtractWholePathRegexPlan(expanded, { geminiDir = '', platform = 'linux' } = {}) {
  const prefixMatch = SCAN_ROOT_REGEX_PREFIX_RE.exec(expanded);
  const rawSpec = expanded.slice(prefixMatch[0].length);
  const compiled = scanRootCompileRegexSpec(rawSpec, platform === 'win32' ? 'i' : '');
  if (!compiled.ok) return compiled;

  let body = compiled.source;
  if (body.startsWith('^')) body = body.slice(1);
  if (body.endsWith('$')) body = body.slice(0, -1);

  // 将 `\\`（匹配字面反斜杠）和 `\/` 统一归为 `/` 以便提取前缀目录
  const normalizedSlashBody = body.replace(/\\\\/g, '/').replace(/\\\//g, '/');
  const rawParts = normalizedSlashBody.split('/');
  const leadingLiterals = [];
  let rootPrefix = '';
  let startIdx = 0;

  if (normalizedSlashBody.startsWith('/')) {
    rootPrefix = '/';
    startIdx = 1;
  } else if (rawParts.length > 0 && /^[A-Za-z]:$/.test(rawParts[0])) {
    rootPrefix = `${rawParts[0]}\\`;
    startIdx = 1;
  }

  const unescapeLiteral = (seg) => {
    let out = '';
    for (let i = 0; i < seg.length; i += 1) {
      const ch = seg[i];
      if (ch === '\\') {
        const next = seg[i + 1];
        if (!next || /[dDsSwWbB0-9]/.test(next)) return null;
        out += next;
        i += 1;
      } else if (/[.*+?^${}()|[\]]/.test(ch)) {
        return null;
      } else {
        out += ch;
      }
    }
    return out;
  };

  for (let i = startIdx; i < rawParts.length; i += 1) {
    const seg = rawParts[i];
    if (!seg) continue;
    const lit = unescapeLiteral(seg);
    if (lit === null) break;
    leadingLiterals.push(lit);
  }

  let baseDir = '';
  if (rootPrefix) {
    baseDir = scanRootBuildPathFromParts(rootPrefix, leadingLiterals, platform);
  } else if (leadingLiterals.length > 0 && geminiDir) {
    baseDir = scanRootBuildPathFromParts(
      scanRootStripTrailingSep(geminiDir),
      leadingLiterals,
      platform
    );
  }

  if (!baseDir || scanRootIsBareFilesystemRoot(baseDir)) {
    return {
      ok: false,
      errorCode: 'regex_needs_base_dir',
      detail: 'Whole-path regex requires a concrete base directory prefix',
    };
  }

  const remainingSegments = Math.max(1, rawParts.length - startIdx - leadingLiterals.length);
  const maxDepth = Math.min(MAX_SCAN_ROOT_GLOBSTAR_DEPTH, remainingSegments);
  // 匹配器统一对 `/` 路径执行测试（兼容 Windows 反斜杠和正则里写成 `/` 或 `\\`）
  let forwardRegex = compiled.regex;
  if (compiled.source.includes('\\\\')) {
    try {
      forwardRegex = new RegExp(compiled.source.replace(/\\\\/g, '[\\\\/]'), compiled.flags);
    } catch {
      forwardRegex = compiled.regex;
    }
  }
  return {
    ok: true,
    unresolved: false,
    kind: 'regex',
    baseDir,
    matchers: [],
    fullPathRegex: forwardRegex,
    rawRegex: compiled.regex,
    maxDepth,
  };
}

/**
 * 将单条扫描根目录规则编译为结构化目录展开计划。
 *
 * @param {string} rawPattern
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string, geminiDir?: string, platform?: string }} [options]
 */
export function compileScanRootPattern(
  rawPattern,
  { env = {}, homeDir = '', geminiDir = '', platform = 'linux' } = {}
) {
  const clean = String(rawPattern || '').trim();
  if (!clean) return { ok: false, errorCode: 'empty' };
  if (clean.length > MAX_EXTRA_SCAN_ROOT_LEN) return { ok: false, errorCode: 'too_long' };
  if (SCAN_ROOT_CONTROL_CHAR_RE.test(clean)) return { ok: false, errorCode: 'control_char' };

  // 检查未闭合的 `${...`
  const openVarIdx = clean.indexOf('${');
  if (openVarIdx >= 0) {
    let cursor = 0;
    while (cursor < clean.length) {
      const start = clean.indexOf('${', cursor);
      if (start < 0) break;
      const close = clean.indexOf('}', start + 2);
      if (close < 0) return { ok: false, errorCode: 'unclosed_var' };
      const inner = clean.slice(start + 2, close);
      const varName = inner.split(':-')[0];
      if (!SCAN_ROOT_VAR_NAME_RE.test(varName)) {
        return { ok: false, errorCode: 'unclosed_var' };
      }
      cursor = close + 1;
    }
  }

  const { expanded, unresolvedVars } = expandScanRootVariables(clean, {
    env,
    homeDir,
    geminiDir,
    platform,
  });
  if (unresolvedVars.length > 0) {
    return {
      ok: true,
      unresolved: true,
      unresolvedVars,
      kind: SCAN_ROOT_REGEX_PREFIX_RE.test(clean)
        ? 'regex'
        : SCAN_ROOT_GLOB_META_RE.test(clean)
          ? 'glob'
          : 'exact',
      baseDir: '',
      matchers: [],
      fullPathRegex: null,
    };
  }

  if (SCAN_ROOT_REGEX_PREFIX_RE.test(expanded)) {
    return scanRootExtractWholePathRegexPlan(expanded, { geminiDir, platform });
  }

  const { rootPrefix, segments } = scanRootSplitPathIntoSegments(expanded);
  const literalPrefix = [];
  const matchers = [];
  let seenDynamic = false;
  let hasRegex = false;
  let hasGlob = false;
  const caseInsensitive = platform === 'win32';

  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (SCAN_ROOT_REGEX_PREFIX_RE.test(seg)) {
      seenDynamic = true;
      hasRegex = true;
      const spec = seg.replace(SCAN_ROOT_REGEX_PREFIX_RE, '');
      const compiled = scanRootCompileRegexSpec(spec, '');
      if (!compiled.ok) return compiled;
      matchers.push({ type: 'regex', raw: seg, regex: compiled.regex });
      continue;
    }
    if (seg === '**') {
      seenDynamic = true;
      hasGlob = true;
      if (matchers.length === 0 || matchers[matchers.length - 1].type !== 'globstar') {
        matchers.push({ type: 'globstar', raw: seg });
      }
      continue;
    }
    if (SCAN_ROOT_GLOB_META_RE.test(seg)) {
      seenDynamic = true;
      hasGlob = true;
      const compiled = scanRootCompileGlobSegment(seg, caseInsensitive);
      if (!compiled.ok) return compiled;
      matchers.push({ type: 'glob', raw: seg, regex: compiled.regex });
      continue;
    }
    if (!seenDynamic) {
      literalPrefix.push(seg);
    } else {
      matchers.push({ type: 'literal', value: seg });
    }
  }

  let baseDir = '';
  if (rootPrefix) {
    baseDir = scanRootBuildPathFromParts(rootPrefix, literalPrefix, platform);
  } else if (literalPrefix.length > 0 || matchers.length > 0) {
    // 相对路径默认以 `~/.gemini` 为基准（兼容 `--app-data-dir` 与 `../.orca/agy-sessions/*`）
    const cleanGemini = scanRootStripTrailingSep(geminiDir);
    if (cleanGemini) {
      const resolvedParts = [];
      const baseSplit = scanRootSplitPathIntoSegments(cleanGemini);
      for (const p of baseSplit.segments) resolvedParts.push(p);
      for (const p of literalPrefix) {
        if (p === '..') {
          if (resolvedParts.length > 0) resolvedParts.pop();
        } else {
          resolvedParts.push(p);
        }
      }
      baseDir = scanRootBuildPathFromParts(baseSplit.rootPrefix, resolvedParts, platform);
    } else {
      baseDir = scanRootBuildPathFromParts('', literalPrefix, platform);
    }
  }

  if (matchers.length > 0 && (!baseDir || scanRootIsBareFilesystemRoot(baseDir))) {
    return {
      ok: false,
      errorCode: 'root_wildcard_forbidden',
      detail: 'Wildcard or regex cannot start directly at filesystem root',
    };
  }

  if (!baseDir) {
    return { ok: false, errorCode: 'empty' };
  }

  return {
    ok: true,
    unresolved: false,
    kind: hasRegex ? 'regex' : hasGlob ? 'glob' : 'exact',
    baseDir,
    matchers,
    fullPathRegex: null,
  };
}

/**
 * 校验单条用户输入的扫描目录规则语法（前后端共用，零磁盘 I/O）。
 *
 * @param {string} rawPattern
 * @returns {{ ok: boolean, kind?: 'exact' | 'glob' | 'regex', errorCode?: string, detail?: string }}
 */
export function validateScanRootPattern(rawPattern) {
  const clean = String(rawPattern || '').trim();
  if (!clean) return { ok: false, errorCode: 'empty' };
  const probeHome = '/home/user';
  const probeGemini = '/home/user/.gemini';
  const probeEnv = {
    HOME: probeHome,
    USERPROFILE: probeHome,
    GEMINI_DIR: probeGemini,
    ANTIGRAVITY_GEMINI_DIR: probeGemini,
    APPDATA: '/home/user/AppData/Roaming',
    LOCALAPPDATA: '/home/user/AppData/Local',
    XDG_CONFIG_HOME: '/home/user/.config',
    XDG_DATA_HOME: '/home/user/.local/share',
    ORCA_USER_DATA_PATH: '/home/user/.orca',
  };
  // 对用户自定义未知环境变量在纯语法校验阶段提供占位值，避免因目标环境变量暂未设置而误报语法错误
  const syntheticEnv = { ...probeEnv };
  const varMatches = [
    ...clean.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^{}]*)?\}/g),
    ...clean.matchAll(/%([A-Za-z_][A-Za-z0-9_]*)%/g),
    ...clean.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g),
  ];
  for (const m of varMatches) {
    const name = m[1];
    if (name && !syntheticEnv[name]) {
      syntheticEnv[name] = `/env/${name.toLowerCase()}`;
    }
  }
  const compiled = compileScanRootPattern(clean, {
    env: syntheticEnv,
    homeDir: probeHome,
    geminiDir: probeGemini,
    platform: 'linux',
  });
  if (!compiled.ok) {
    return { ok: false, errorCode: compiled.errorCode, detail: compiled.detail || '' };
  }
  return { ok: true, kind: compiled.kind };
}
