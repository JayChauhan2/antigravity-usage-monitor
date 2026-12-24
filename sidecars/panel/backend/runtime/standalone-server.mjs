/**
 * @fileoverview 无 `sidecar_sdk` 依赖的独立 Web 监控 HTTP 服务端 (`standalone-server.mjs`)。
 *
 * 面向无头 Linux CLI (`agy` / `agy remote-control serve`)、SSH 端口转发 (`ssh -L`) 与受保护远程访问场景：
 * 1. 默认严格绑定 `127.0.0.1`（本机浏览器或 `ssh -L` 零配置直连，校检回环地址与同端口 Host/Origin）；
 * 2. 若显式绑定非回环地址（如 `0.0.0.0`、`::` 或局域网 IP），强制要求配置 `--token <secret>` 或
 *    `USAGE_MONITOR_STANDALONE_TOKEN`，拒绝无鉴权公网/局域网裸奔启动；
 * 3. 完整托管四分页 Web 面板（`/`、`/app.js`、`/styles.css`、`/preload.js` 兼容桩）与 `/api/*` 路由。
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import {
  SETTINGS_FILE,
  lsRuntimeEndpoint,
  setLsRuntimeEndpoint,
} from '../core/environment.mjs';
import { loadJson } from '../storage/cache/json-files.mjs';
import { loadSettings } from '../settings/store.mjs';
import { isLocalHostRequest, readLocalAsync } from '../core/http-helpers.mjs';
import { ensureLsEndpointDiscovered } from '../upstream/discovery.mjs';
import { ensureCliStatusLineConfigured } from '../cli/install.mjs';
import { ensureCliUsageHookConfigured } from '../cli/usage-hook-config.mjs';
import { syncFxRates } from '../pricing/fx-rates.mjs';
import {
  normalizeLanguageSetting,
  resolveLocaleFromLanguageTag,
} from '../../shared/settings-normalization.mjs';

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const AUTH_COOKIE_NAME = 'ag_um_token';
const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * 判断绑定监听地址是否属于纯本机回环地址。
 *
 * @param {string} host
 * @returns {boolean}
 */
export function isLoopbackBindHost(host) {
  const clean = String(host || '127.0.0.1')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (clean === 'localhost' || clean === '::1' || clean === '0:0:0:0:0:0:0:1') {
    return true;
  }
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
    clean
  );
}

function isLoopbackRemoteAddress(remoteAddress) {
  const addr = String(remoteAddress || '').trim().toLowerCase();
  if (!addr) return false;
  if (addr === '::1' || addr === '127.0.0.1') return true;
  if (addr.startsWith('::ffff:')) {
    return isLoopbackBindHost(addr.slice(7));
  }
  return isLoopbackBindHost(addr);
}

function sha256Buffer(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest();
}

function safeEqualSecret(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || !expected) {
    return false;
  }
  return timingSafeEqual(sha256Buffer(candidate), sha256Buffer(expected));
}

function deriveCookieValue(secret) {
  return createHmac('sha256', 'ag-usage-monitor-standalone-cookie-v1')
    .update(secret, 'utf8')
    .digest('hex');
}

function parseCookies(cookieHeader) {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function extractBearerToken(authHeader) {
  const raw = String(authHeader || '').trim();
  const m = raw.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

export const STANDALONE_LOCALE_COPY = Object.freeze({
  'zh-CN': {
    htmlLang: 'zh-CN',
    title: '用量监控',
    authTitle: '用量监控 · 访问验证',
    desc: '已启用访问令牌保护',
    err: '访问令牌无效，请核对后重新输入。',
    placeholder: '输入 --token 访问密钥',
    tokenLabel: '访问令牌',
    showToken: '显示令牌',
    hideToken: '隐藏令牌',
    howto: '如何获取令牌',
    howtoBody: '令牌由启动本服务的人设置：启动参数 --token <令牌>，或环境变量 USAGE_MONITOR_STANDALONE_TOKEN。',
    submit: '验证并进入面板',
  },
  'zh-TW': {
    htmlLang: 'zh-TW',
    title: '用量監控',
    authTitle: '用量監控 · 存取驗證',
    desc: '已啟用存取權杖保護',
    err: '存取權杖無效，請核對後重新輸入。',
    placeholder: '輸入 --token 存取金鑰',
    tokenLabel: '存取權杖',
    showToken: '顯示權杖',
    hideToken: '隱藏權杖',
    howto: '如何取得權杖',
    howtoBody: '權杖由啟動本服務的人設定：啟動參數 --token <權杖>，或環境變數 USAGE_MONITOR_STANDALONE_TOKEN。',
    submit: '驗證並進入面板',
  },
  'en-US': {
    htmlLang: 'en-US',
    title: 'Usage & Speed Monitor',
    authTitle: 'Usage & Speed Monitor · Access Verification',
    desc: 'Access token protection is on',
    err: 'Invalid access token. Please verify and try again.',
    placeholder: 'Enter --token access secret',
    tokenLabel: 'Access token',
    showToken: 'Show token',
    hideToken: 'Hide token',
    howto: 'How do I get a token?',
    howtoBody: 'The token is set by whoever started this service: the --token <token> launch flag, or the USAGE_MONITOR_STANDALONE_TOKEN environment variable.',
    submit: 'Verify and Open Monitor',
  },
  'ja-JP': {
    htmlLang: 'ja-JP',
    title: '使用量・速度モニター',
    authTitle: '使用量・速度モニター · アクセス認証',
    desc: 'アクセストークン保護が有効です',
    err: 'アクセストークンが無効です。確認してもう一度入力してください。',
    placeholder: '--token アクセスキーを入力',
    tokenLabel: 'アクセストークン',
    showToken: 'トークンを表示',
    hideToken: 'トークンを隠す',
    howto: 'トークンの入手方法',
    howtoBody: 'トークンはこのサービスを起動した人が設定します。起動オプション --token <トークン>、または環境変数 USAGE_MONITOR_STANDALONE_TOKEN です。',
    submit: '認証してモニターを開く',
  },
  'ko-KR': {
    htmlLang: 'ko-KR',
    title: '사용량 및 속도 모니터',
    authTitle: '사용량 및 속도 모니터 · 접근 인증',
    desc: '액세스 토큰 보호가 켜져 있습니다',
    err: '액세스 토큰이 올바르지 않습니다. 확인 후 다시 입력하세요.',
    placeholder: '--token 액세스 키 입력',
    tokenLabel: '액세스 토큰',
    showToken: '토큰 표시',
    hideToken: '토큰 숨기기',
    howto: '토큰은 어디서 받나요?',
    howtoBody: '토큰은 이 서비스를 시작한 사람이 설정합니다. 실행 옵션 --token <토큰> 또는 환경 변수 USAGE_MONITOR_STANDALONE_TOKEN입니다.',
    submit: '인증하고 모니터 열기',
  },
  'de-DE': {
    htmlLang: 'de-DE',
    title: 'Nutzungs- & Geschwindigkeitsmonitor',
    authTitle: 'Nutzungs- & Geschwindigkeitsmonitor · Zugriffsprüfung',
    desc: 'Zugriffstoken-Schutz ist aktiv',
    err: 'Ungültiges Zugriffstoken. Bitte prüfen und erneut eingeben.',
    placeholder: '--token Zugriffsschlüssel eingeben',
    tokenLabel: 'Zugriffstoken',
    showToken: 'Token anzeigen',
    hideToken: 'Token verbergen',
    howto: 'Wie erhalte ich ein Token?',
    howtoBody: 'Das Token wird von der Person festgelegt, die diesen Dienst gestartet hat: über die Startoption --token <Token> oder die Umgebungsvariable USAGE_MONITOR_STANDALONE_TOKEN.',
    submit: 'Bestätigen und Monitor öffnen',
  },
  'fr-FR': {
    htmlLang: 'fr-FR',
    title: 'Moniteur d’utilisation et de vitesse',
    authTitle: 'Moniteur d’utilisation et de vitesse · Vérification d’accès',
    desc: 'Protection par jeton d’accès activée',
    err: 'Jeton d’accès invalide. Veuillez vérifier et réessayer.',
    placeholder: 'Saisir la clé d’accès --token',
    tokenLabel: 'Jeton d’accès',
    showToken: 'Afficher le jeton',
    hideToken: 'Masquer le jeton',
    howto: 'Comment obtenir un jeton ?',
    howtoBody: 'Le jeton est défini par la personne qui a lancé ce service : option de lancement --token <jeton> ou variable d’environnement USAGE_MONITOR_STANDALONE_TOKEN.',
    submit: 'Vérifier et ouvrir le moniteur',
  },
  'vi-VN': {
    htmlLang: 'vi-VN',
    title: 'Giám sát Dung lượng & Tốc độ',
    authTitle: 'Giám sát Dung lượng & Tốc độ · Xác minh truy cập',
    desc: 'Đã bật bảo vệ bằng mã truy cập',
    err: 'Mã truy cập không hợp lệ. Vui lòng kiểm tra và nhập lại.',
    placeholder: 'Nhập khóa truy cập --token',
    tokenLabel: 'Mã truy cập',
    showToken: 'Hiện mã',
    hideToken: 'Ẩn mã',
    howto: 'Lấy mã ở đâu?',
    howtoBody: 'Mã do người khởi động dịch vụ này đặt: tham số khởi động --token <mã> hoặc biến môi trường USAGE_MONITOR_STANDALONE_TOKEN.',
    submit: 'Xác minh & Mở trình giám sát',
  },
  'ru-RU': {
    htmlLang: 'ru-RU',
    title: 'Монитор использования и скорости',
    authTitle: 'Монитор использования и скорости · Проверка доступа',
    desc: 'Включена защита токеном доступа',
    err: 'Неверный токен доступа. Проверьте и попробуйте снова.',
    placeholder: 'Введите ключ доступа --token',
    tokenLabel: 'Токен доступа',
    showToken: 'Показать токен',
    hideToken: 'Скрыть токен',
    howto: 'Где взять токен?',
    howtoBody: 'Токен задаёт тот, кто запустил эту службу: параметр запуска --token <токен> или переменная окружения USAGE_MONITOR_STANDALONE_TOKEN.',
    submit: 'Проверить и открыть монитор',
  },
  'it-IT': {
    htmlLang: 'it-IT',
    title: 'Monitor Utilizzo & Velocità',
    authTitle: 'Monitor Utilizzo & Velocità · Verifica accesso',
    desc: 'Protezione con token di accesso attiva',
    err: 'Token di accesso non valido. Controlla e riprova.',
    placeholder: 'Inserisci la chiave di accesso --token',
    tokenLabel: 'Token di accesso',
    showToken: 'Mostra token',
    hideToken: 'Nascondi token',
    howto: 'Come ottengo un token?',
    howtoBody: 'Il token è impostato da chi ha avviato questo servizio: opzione di avvio --token <token> oppure variabile d’ambiente USAGE_MONITOR_STANDALONE_TOKEN.',
    submit: 'Verifica e apri il monitor',
  },
});

export function resolveStandaloneRequestLocale(req, settingsLanguage = 'auto') {
  const normalized = normalizeLanguageSetting(settingsLanguage);
  if (normalized !== 'auto') return normalized;
  const rawHeader = String(req?.headers?.['accept-language'] || '').trim();
  if (!rawHeader) return 'zh-CN';
  let bestTag = '';
  let bestQ = -1;
  for (const part of rawHeader.split(',')) {
    const pieces = part.trim().split(';');
    const tag = String(pieces[0] || '').trim().toLowerCase();
    if (!tag || tag === '*') continue;
    let q = 1;
    for (let i = 1; i < pieces.length; i += 1) {
      const m = pieces[i].trim().match(/^q=([0-9.]+)$/i);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q > bestQ) {
      bestQ = q;
      bestTag = tag;
    }
  }
  if (!bestTag) return 'zh-CN';
  return resolveLocaleFromLanguageTag(bestTag, 'en-US');
}

export function localizeStandaloneIndexHtml(html, locale = 'zh-CN') {
  if (typeof html !== 'string' || locale === 'zh-CN') return html;
  const copy = STANDALONE_LOCALE_COPY[locale] || STANDALONE_LOCALE_COPY['en-US'];
  return html
    .replace('<html lang="zh-CN">', `<html lang="${copy.htmlLang}">`)
    .replace('<title>用量监控</title>', `<title>${copy.title}</title>`);
}

function escapeLoginHtml(value) {
  return String(value ?? '')
    .replace(/&(?=[A-Za-z0-9#])/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const LOGIN_SVG_ATTRS =
  'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const LOGIN_ICON_KEY = `<svg width="22" height="22" ${LOGIN_SVG_ATTRS} stroke-width="1.9"><circle cx="8" cy="15" r="4"/><path d="m11 12 9-9"/><path d="m17 6 3 3"/></svg>`;
const LOGIN_ICON_LOCK = `<svg width="14" height="14" ${LOGIN_SVG_ATTRS} stroke-width="1.9"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`;
const LOGIN_ICON_EYE = `<svg class="eye-on" width="16" height="16" ${LOGIN_SVG_ATTRS} stroke-width="1.9"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>`;
const LOGIN_ICON_EYE_OFF = `<svg class="eye-off" width="16" height="16" ${LOGIN_SVG_ATTRS} stroke-width="1.9"><path d="M3 3l18 18"/><path d="M10.6 5.6A9.8 9.8 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.6 3.4"/><path d="M6.4 6.9C3.9 8.6 2.5 12 2.5 12s3.5 6.5 9.5 6.5a9 9 0 0 0 4.3-1.1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>`;
const LOGIN_ICON_HELP = `<svg width="13" height="13" ${LOGIN_SVG_ATTRS} stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.6"/><path d="M12 17h.01"/></svg>`;

export function renderTokenLoginHtml(hasError = false, locale = 'zh-CN') {
  const copy = STANDALONE_LOCALE_COPY[locale] || STANDALONE_LOCALE_COPY['zh-CN'];
  const e = (key) => escapeLoginHtml(copy[key]);
  const fieldState = hasError ? ' is-error' : '';
  const errHtml = hasError ? `<p class="err" id="tk-err" role="alert">${e('err')}</p>` : '';
  const invalidAttrs = hasError ? ' aria-invalid="true" aria-describedby="tk-err"' : '';
  return `<!DOCTYPE html>
<html lang="${e('htmlLang')}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${e('authTitle')}</title>
  <style>
    :root { color-scheme: dark light; --canvas: hsl(222 18% 10%); --card: hsl(222 16% 13%); --subtle: rgb(255 255 255 / .045); --text: hsl(214 24% 92%); --text2: hsl(214 18% 76%); --muted: hsl(215 14% 58%); --accent: hsl(217 86% 61%); --bad: hsl(4 78% 60%); --card-shadow: none; }
    @media (prefers-color-scheme: light) {
      :root { --text: hsl(215 22% 15%); --canvas: color-mix(in srgb, #fff 94.5%, hsl(215 22% 15%) 5.5%); --card: #fff; --subtle: color-mix(in srgb, var(--text) 4.5%, transparent); --text2: color-mix(in srgb, var(--text) 78%, transparent); --muted: color-mix(in srgb, var(--text) 58%, transparent); --accent: hsl(217 82% 51%); --bad: hsl(4 78% 55%); --card-shadow: 0 1px 3px rgb(0 0 0 / .045), 0 4px 14px rgb(0 0 0 / .028); }
    }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 16px; font-family: "Inter", "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; font-size: 13px; line-height: 1.4; background: var(--canvas); color: var(--text); -webkit-font-smoothing: antialiased; }
    .card { width: 100%; max-width: 400px; display: flex; flex-direction: column; gap: 16px; padding: 24px; border-radius: 10px; background: var(--card); box-shadow: var(--card-shadow); }
    .head { display: flex; flex-direction: column; align-items: center; gap: 4px; margin-bottom: 6px; text-align: center; }
    .head-icon { display: flex; align-items: center; justify-content: center; width: 44px; height: 44px; margin-bottom: 8px; border-radius: 10px; background: var(--subtle); color: var(--text2); }
    h1 { margin: 0; font-size: 18px; font-weight: 600; }
    .head p { margin: 0; font-size: 12.5px; color: var(--muted); }
    .field { display: flex; flex-direction: column; gap: 6px; }
    label { font-size: 12.5px; font-weight: 600; color: var(--text2); }
    .input { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 4px 0 10px; border-radius: 7px; background: var(--subtle); color: var(--muted); }
    .input:focus-within { box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--accent) 55%, transparent); }
    .input.is-error { box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--bad) 60%, transparent); }
    .input svg { flex: none; }
    input { flex: 1; min-width: 0; height: 100%; padding: 0; border: 0; outline: none; background: transparent; color: var(--text); font: inherit; }
    input::placeholder { color: var(--muted); }
    .eye { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--muted); cursor: pointer; }
    .eye:hover { color: var(--text2); background: var(--subtle); }
    .eye:focus-visible { outline: 1.5px solid var(--accent); outline-offset: 1px; }
    .eye[hidden] { display: none; }
    .eye .eye-off, .eye[aria-pressed="true"] .eye-on { display: none; }
    .eye[aria-pressed="true"] .eye-off { display: block; }
    .err { margin: 0; font-size: 12px; color: var(--bad); }
    .submit { height: 34px; padding: 0 16px; border: 0; border-radius: 9px; background: var(--accent); color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
    .submit:hover { background: color-mix(in srgb, var(--accent) 88%, #000); }
    .submit:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: 2px; }
    .howto { align-self: center; max-width: 100%; font-size: 12.5px; color: var(--muted); }
    .howto summary { display: flex; align-items: center; justify-content: center; gap: 5px; list-style: none; cursor: pointer; }
    .howto summary::-webkit-details-marker { display: none; }
    .howto summary:hover { color: var(--text2); }
    .howto p { margin: 10px 0 0; padding: 10px 12px; border-radius: 7px; background: var(--subtle); color: var(--text2); line-height: 1.55; overflow-wrap: anywhere; }
    @media (max-width: 480px) {
      .card { padding: 22px 18px; }
      .head-icon { width: 48px; height: 48px; }
      .input { height: 44px; }
      .submit { height: 44px; font-size: 13.5px; }
    }
  </style>
</head>
<body>
  <form class="card" method="POST" action="/api/standalone-auth">
    <div class="head">
      <span class="head-icon">${LOGIN_ICON_KEY}</span>
      <h1>${e('title')}</h1>
      <p>${e('desc')}</p>
    </div>
    <div class="field">
      <label for="tk">${e('tokenLabel')}</label>
      <div class="input${fieldState}">
        ${LOGIN_ICON_LOCK}
        <input id="tk" type="password" name="token" placeholder="${e('placeholder')}" autocomplete="current-password" required autofocus${invalidAttrs}>
        <button type="button" class="eye" id="tk-eye" aria-pressed="false" aria-label="${e('showToken')}" title="${e('showToken')}" data-show="${e('showToken')}" data-hide="${e('hideToken')}" hidden>${LOGIN_ICON_EYE}${LOGIN_ICON_EYE_OFF}</button>
      </div>
      ${errHtml}
    </div>
    <button type="submit" class="submit">${e('submit')}</button>
    <details class="howto">
      <summary>${LOGIN_ICON_HELP}${e('howto')}</summary>
      <p>${e('howtoBody')}</p>
    </details>
  </form>
  <script>
    (function () {
      var input = document.getElementById('tk');
      var btn = document.getElementById('tk-eye');
      if (!input || !btn) return;
      btn.hidden = false;
      btn.addEventListener('click', function () {
        var reveal = input.type === 'password';
        input.type = reveal ? 'text' : 'password';
        var label = reveal ? btn.getAttribute('data-hide') : btn.getAttribute('data-show');
        btn.setAttribute('aria-pressed', reveal ? 'true' : 'false');
        btn.setAttribute('aria-label', label);
        btn.title = label;
        input.focus();
      });
    })();
  </script>
</body>
</html>`;
}

/**
 * 解析独立 Web 模式的命令行参数与环境变量。
 *
 * @param {string[]} [argv=[]]
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {{ defaultPort?: number }} [options]
 */
export function parseStandaloneCliArgs(argv = [], env = process.env, { defaultPort = 8787 } = {}) {
  const out = {
    help: false,
    standaloneFlag: false,
    host: String(env.USAGE_MONITOR_STANDALONE_HOST || '127.0.0.1').trim() || '127.0.0.1',
    port: null,
    portExplicit: false,
    token: String(env.USAGE_MONITOR_STANDALONE_TOKEN || '').trim(),
    lsAddr: String(env.ANTIGRAVITY_LS_ADDRESS || '').trim(),
    csrfToken: String(env.ANTIGRAVITY_CSRF_TOKEN || env.ANTIGRAVITY_SERVER_CSRF_TOKEN || '').trim(),
    dataDir: String(env.USAGE_MONITOR_DATA_DIR || '').trim(),
    appDataDir: String(env.USAGE_MONITOR_APP_DATA_DIR || env.ANTIGRAVITY_APP_DATA_DIR || '').trim(),
    geminiDir: String(env.ANTIGRAVITY_GEMINI_DIR || '').trim(),
  };

  if (env.USAGE_MONITOR_STANDALONE_PORT !== undefined && String(env.USAGE_MONITOR_STANDALONE_PORT).trim() !== '') {
    const envPort = Number(env.USAGE_MONITOR_STANDALONE_PORT);
    if (Number.isInteger(envPort) && envPort >= 0 && envPort <= 65535) {
      out.port = envPort;
      out.portExplicit = true;
    }
  }

  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const raw = String(args[i] || '');
    if (!raw) continue;
    if (raw === '--help' || raw === '-h') {
      out.help = true;
      continue;
    }
    if (raw === '--standalone') {
      out.standaloneFlag = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const readVal = () => {
      if (eqIdx > 0) return raw.slice(eqIdx + 1);
      if (i + 1 < args.length) {
        i += 1;
        return String(args[i] || '');
      }
      return '';
    };

    if (flag === '--port' || flag === '-p') {
      const num = Number(readVal().trim());
      if (!Number.isInteger(num) || num < 0 || num > 65535) {
        throw new Error(`Invalid --port value (expected 0..65535)`);
      }
      out.port = num;
      out.portExplicit = true;
    } else if (flag === '--host' || flag === '-H') {
      const val = readVal().trim();
      if (!val) throw new Error('Missing value for --host');
      out.host = val;
    } else if (flag === '--token') {
      out.token = readVal().trim();
    } else if (flag === '--ls-addr') {
      out.lsAddr = readVal().trim();
    } else if (flag === '--csrf-token') {
      out.csrfToken = readVal().trim();
    } else if (flag === '--data-dir') {
      out.dataDir = readVal().trim();
    } else if (flag === '--app-data-dir') {
      out.appDataDir = readVal().trim();
    } else if (flag === '--gemini-dir') {
      out.geminiDir = readVal().trim();
    }
  }

  if (out.port === null) {
    out.port = defaultPort;
  }
  return out;
}

export function formatStandaloneHelpText() {
  return [
    'Antigravity Usage Monitor — Standalone Web Server (CLI / Remote Mode)',
    '',
    'Usage:',
    '  node sidecars/panel/standalone.mjs [options]',
    '',
    'Options:',
    '  -p, --port <port>          HTTP listen port (default: 8787; 0 picks a random port)',
    '  -H, --host <host>          Bind address (default: 127.0.0.1)',
    '      --token <secret>       Access token (required when --host is non-loopback)',
    '      --ls-addr <host:port>  Explicit Language Server / Hub address override',
    '      --csrf-token <token>   Explicit Language Server CSRF token override',
    '      --app-data-dir <dir>   Additional product data dir (e.g. ~/.gemini/antigravity-cli)',
    '      --data-dir <dir>       Persistent cache & settings storage directory',
    '  -h, --help                 Show this help message',
    '',
    'Examples:',
    '  # 1) Recommended for headless Linux servers (use with ssh -L 8787:127.0.0.1:8787 user@host):',
    '  node sidecars/panel/standalone.mjs --port 8787',
    '',
    '  # 2) Direct LAN / reverse-proxy bind (requires --token):',
    '  node sidecars/panel/standalone.mjs --host 0.0.0.0 --port 8787 --token <your-secret>',
  ].join('\n');
}

function readRawBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function isSameOriginPostRequest(req) {
  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  const origin = String(req.headers?.origin || '').trim();
  if (!origin) return true;
  const host = String(req.headers?.host || '').trim().toLowerCase();
  if (!host) return false;
  try {
    const parsedOrigin = new URL(origin);
    return parsedOrigin.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

/**
 * 创建独立 Web 监控服务器控制器。
 *
 * @param {{
 *   host?: string,
 *   port?: number,
 *   token?: string,
 *   lsAddr?: string,
 *   csrfToken?: string,
 *   handleApiRequest?: typeof import('../api/router.mjs').dispatchBridgeApiRequest,
 *   readAssetFn?: typeof readLocalAsync,
 *   onRestart?: (() => void) | null,
 *   skipStartupDiscovery?: boolean
 * }} [options]
 */
export function createStandaloneWebServer(options = {}) {
  const host = String(options.host || '127.0.0.1').trim() || '127.0.0.1';
  const requestedPort = Number.isInteger(options.port) ? options.port : 8787;
  const token = String(options.token || '').trim();
  const loopbackHost = isLoopbackBindHost(host);

  if (!loopbackHost && !token) {
    throw new Error(
      `Refusing to bind standalone server to non-loopback host "${host}" without --token <secret> (or USAGE_MONITOR_STANDALONE_TOKEN). Bind to 127.0.0.1 with SSH port forwarding (ssh -L), or configure an access token.`
    );
  }

  if (options.lsAddr) {
    setLsRuntimeEndpoint(options.lsAddr, options.csrfToken || '', { isDynamic: false });
  }

  const expectedCookieVal = token ? deriveCookieValue(token) : '';
  const onRestart = typeof options.onRestart === 'function' ? options.onRestart : () => {};
  const handleApi =
    options.handleApiRequest ||
    (async (pathname, method, data) => {
      const { dispatchBridgeApiRequest } = await import('../api/router.mjs');
      return dispatchBridgeApiRequest(pathname, method, data, { onRestart });
    });
  const readAsset = options.readAssetFn || readLocalAsync;
  const getSettings = typeof options.getSettingsFn === 'function'
    ? options.getSettingsFn
    : () => loadJson(SETTINGS_FILE, null);

  function resolveReqLocale(req) {
    try {
      const cfg = getSettings();
      return resolveStandaloneRequestLocale(req, cfg?.language);
    } catch {
      return resolveStandaloneRequestLocale(req, 'auto');
    }
  }

  let server = null;
  let boundPort = 0;

  function sendResponse(res, status, contentType, body, extraHeaders = {}) {
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
    res.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': payload.length,
      ...NO_STORE_HEADERS,
      ...extraHeaders,
    });
    res.end(payload);
  }

  function checkRequestAuthorized(req, urlObj) {
    if (!token) {
      if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
        return { ok: false, status: 403, reason: 'Forbidden non-loopback client' };
      }
      if (!isLocalHostRequest(req)) {
        return { ok: false, status: 403, reason: 'Forbidden host or origin' };
      }
      return { ok: true, viaQueryToken: false };
    }

    const headerToken = String(req.headers?.['x-usage-monitor-token'] || '').trim();
    const bearerToken = extractBearerToken(req.headers?.authorization);
    const hasExplicitHeaderAuth =
      (headerToken && safeEqualSecret(headerToken, token)) ||
      (bearerToken && safeEqualSecret(bearerToken, token));

    if (hasExplicitHeaderAuth) {
      return { ok: true, viaQueryToken: false };
    }

    if (req.method === 'POST' && !isSameOriginPostRequest(req)) {
      return { ok: false, status: 403, reason: 'Forbidden cross-origin request' };
    }

    const cookies = parseCookies(req.headers?.cookie);
    if (cookies[AUTH_COOKIE_NAME] && safeEqualSecret(cookies[AUTH_COOKIE_NAME], expectedCookieVal)) {
      return { ok: true, viaQueryToken: false };
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      const queryToken = urlObj.searchParams.get('token') || '';
      if (queryToken && safeEqualSecret(queryToken, token)) {
        return { ok: true, viaQueryToken: true };
      }
    }

    return { ok: false, status: 401, reason: 'Unauthorized: valid access token required' };
  }

  async function handleStandaloneFormLogin(req, res) {
    if (!isSameOriginPostRequest(req)) {
      sendResponse(res, 403, 'text/plain; charset=utf-8', 'Forbidden cross-origin request');
      return;
    }
    const formRaw = await readRawBody(req, 16 * 1024);
    const formParams = new URLSearchParams(formRaw);
    const submitted = String(formParams.get('token') || '').trim();
    if (!safeEqualSecret(submitted, token)) {
      sendResponse(
        res,
        401,
        'text/html; charset=utf-8',
        renderTokenLoginHtml(true, resolveReqLocale(req))
      );
      return;
    }
    res.writeHead(303, {
      Location: '/',
      'Set-Cookie': `${AUTH_COOKIE_NAME}=${expectedCookieVal}; HttpOnly; SameSite=Strict; Path=/`,
      ...NO_STORE_HEADERS,
    });
    res.end();
    return;
  }

  function authorizeStandaloneRequest(req, res, urlObj, pathname, method) {
    const auth = checkRequestAuthorized(req, urlObj);
    if (!auth.ok) {
      if (auth.status === 401 && (pathname === '/' || pathname === '/index.html') && method === 'GET') {
        sendResponse(
          res,
          401,
          'text/html; charset=utf-8',
          renderTokenLoginHtml(false, resolveReqLocale(req))
        );
        return false;
      }
      sendResponse(
        res,
        auth.status,
        'application/json; charset=utf-8',
        JSON.stringify({ error: auth.reason })
      );
      return false;
    }

    if (auth.viaQueryToken && (pathname === '/' || pathname === '/index.html') && method === 'GET') {
      urlObj.searchParams.delete('token');
      const cleanSearch = urlObj.searchParams.toString();
      const redirectTarget = cleanSearch ? `/?${cleanSearch}` : '/';
      res.writeHead(302, {
        Location: redirectTarget,
        'Set-Cookie': `${AUTH_COOKIE_NAME}=${expectedCookieVal}; HttpOnly; SameSite=Strict; Path=/`,
        ...NO_STORE_HEADERS,
      });
      res.end();
      return false;
    }
    return true;
  }

  async function serveStandaloneAsset(req, res, pathname, method) {
    if (pathname === '/' || pathname === '/index.html') {
      const rawHtml = await readAsset('index.html');
      const html = localizeStandaloneIndexHtml(rawHtml, resolveReqLocale(req));
      sendResponse(res, 200, 'text/html; charset=utf-8', method === 'HEAD' ? '' : html);
      return true;
    }
    if (pathname === '/preload.js') {
      sendResponse(
        res,
        200,
        'application/javascript; charset=utf-8',
        method === 'HEAD' ? '' : '/* standalone web mode */\n'
      );
      return true;
    }
    if (pathname === '/app.js') {
      const js = await readAsset('app.js');
      sendResponse(res, 200, 'application/javascript; charset=utf-8', method === 'HEAD' ? '' : js);
      return true;
    }
    if (pathname === '/styles.css') {
      const css = await readAsset('styles.css');
      sendResponse(res, 200, 'text/css; charset=utf-8', method === 'HEAD' ? '' : css);
      return true;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204, NO_STORE_HEADERS);
      res.end();
      return true;
    }
    return false;
  }

  async function dispatchStandaloneApi(req, res, urlObj, pathname, method) {
    if (pathname === '/api/accounts' || pathname === '/api/accounts/update') {
      sendResponse(
        res,
        403,
        'application/json; charset=utf-8',
        JSON.stringify({
          supported: false,
          accounts: [],
          error: 'unsupported',
        })
      );
      return;
    }
    if (pathname === '/api/export-file' || pathname === '/api/reveal-file') {
      sendResponse(
        res,
        403,
        'application/json; charset=utf-8',
        JSON.stringify({
          ok: false,
          fallbackBrowser: true,
          error: 'Standalone web mode uses browser file download instead of server disk export',
        })
      );
      return;
    }
    const remoteAddr = String(req.socket?.remoteAddress || '').trim();
    const isLoopbackClient =
      !remoteAddr ||
      remoteAddr === '127.0.0.1' ||
      remoteAddr === '::1' ||
      remoteAddr === '::ffff:127.0.0.1';
    if (pathname === '/api/host-i18n' && method === 'POST' && !isLoopbackClient) {
      sendResponse(
        res,
        403,
        'application/json; charset=utf-8',
        JSON.stringify({
          ok: false,
          error: 'Host I18n mutations are only allowed from loopback clients',
        })
      );
      return;
    }
    if (pathname === '/api/sessions/reveal' && !isLoopbackClient) {
      sendResponse(
        res,
        403,
        'application/json; charset=utf-8',
        JSON.stringify({
          ok: false,
          error: 'Session file reveal is only allowed from loopback clients',
        })
      );
      return;
    }
    if (
      (pathname === '/api/network-proxy' ||
        pathname === '/api/bridge/relaunch' ||
        pathname === '/api/developer-radar' ||
        pathname === '/api/prompt-cache/auto-compact') &&
      !isLoopbackClient
    ) {
      sendResponse(
        res,
        403,
        'application/json; charset=utf-8',
        JSON.stringify({
          ok: false,
          error: 'Host network proxy, developer radar, and relaunch controls are only allowed from loopback clients',
        })
      );
      return;
    }
    let data = undefined;
    if (method === 'GET') {
      data = Object.fromEntries(urlObj.searchParams.entries());
      delete data.token;
    } else if (method === 'POST') {
      const rawBody = await readRawBody(req, MAX_JSON_BODY_BYTES);
      if (rawBody.trim()) {
        try {
          data = JSON.parse(rawBody);
        } catch {
          sendResponse(
            res,
            400,
            'application/json; charset=utf-8',
            JSON.stringify({ error: 'Invalid JSON request body' })
          );
          return;
        }
      } else {
        data = {};
      }
      if (
        pathname === '/api/settings' &&
        data &&
        typeof data === 'object' &&
        typeof data.__hostI18nAction === 'string' &&
        data.__hostI18nAction !== 'get' &&
        !isLoopbackClient
      ) {
        sendResponse(
          res,
          403,
          'application/json; charset=utf-8',
          JSON.stringify({
            ok: false,
            error: 'Host I18n mutations are only allowed from loopback clients',
          })
        );
        return;
      }
      if (
        pathname === '/api/settings' &&
        data &&
        typeof data === 'object' &&
        data.__sessionManagerAction === 'reveal' &&
        !isLoopbackClient
      ) {
        sendResponse(
          res,
          403,
          'application/json; charset=utf-8',
          JSON.stringify({
            ok: false,
            error: 'Session file reveal is only allowed from loopback clients',
          })
        );
        return;
      }
      if (
        pathname === '/api/settings' &&
        data &&
        typeof data === 'object' &&
        (typeof data.__networkProxyAction === 'string' ||
          typeof data.__bridgeAction === 'string' ||
          typeof data.__developerRadarAction === 'string') &&
        !isLoopbackClient
      ) {
        sendResponse(
          res,
          403,
          'application/json; charset=utf-8',
          JSON.stringify({
            ok: false,
            error: 'Host network proxy and relaunch controls are only allowed from loopback clients',
          })
        );
        return;
      }
      if (
        pathname === '/api/settings' &&
        data &&
        typeof data === 'object' &&
        typeof data.__exportFileAction === 'string'
      ) {
        sendResponse(
          res,
          403,
          'application/json; charset=utf-8',
          JSON.stringify({
            ok: false,
            fallbackBrowser: true,
            error: 'Standalone web mode uses browser file download instead of server disk export',
          })
        );
        return;
      }
    } else {
      sendResponse(
        res,
        405,
        'application/json; charset=utf-8',
        JSON.stringify({ error: 'Method not allowed' })
      );
      return;
    }

    const out = await handleApi(pathname, method, data);
    sendResponse(
      res,
      out?.status || 200,
      out?.contentType || 'application/json; charset=utf-8',
      out?.body ?? '{}',
      out?.headers || {}
    );
    return;
  }

  async function handleHttpRequest(req, res) {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      const rawUrl = String(req.url || '/');
      const urlObj = new URL(rawUrl, 'http://127.0.0.1');
      const pathname = urlObj.pathname || '/';

      if (token && pathname === '/api/standalone-auth' && method === 'POST') {
        await handleStandaloneFormLogin(req, res);
        return;
      }

      if (!authorizeStandaloneRequest(req, res, urlObj, pathname, method)) return;

      if (method === 'GET' || method === 'HEAD') {
        if (await serveStandaloneAsset(req, res, pathname, method)) return;
      }

      if (pathname.startsWith('/api/')) {
        await dispatchStandaloneApi(req, res, urlObj, pathname, method);
        return;
      }

      sendResponse(
        res,
        404,
        'application/json; charset=utf-8',
        JSON.stringify({ error: 'Not found' })
      );
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendResponse(
        res,
        status,
        'application/json; charset=utf-8',
        JSON.stringify({ error: err?.message || 'Internal server error' })
      );
    }
  }

  async function start() {
    if (server && boundPort > 0) {
      return getStatus();
    }
    if (!options.skipStartupDiscovery && lsRuntimeEndpoint.addr !== 'test.invalid') {
      const startupSettings = loadSettings();
      ensureCliStatusLineConfigured({ enabled: startupSettings.enableCliStatusLine !== false });
      ensureCliUsageHookConfigured({ enabled: startupSettings.enableCliUsageHook === true });
      const endpointReady = lsRuntimeEndpoint.baseUrl
        ? Promise.resolve(true)
        : ensureLsEndpointDiscovered({ force: false });
      endpointReady.then(async (ok) => {
        if (!ok) {
          const { warmCliFallbackQuotaSummary } = await import('../upstream/rpc.mjs');
          warmCliFallbackQuotaSummary();
          return;
        }
        const { syncCloudCatalog } = await import('../updater/plugin-updater.mjs');
        await syncCloudCatalog({ force: false });
      }).catch(() => {});
      syncFxRates({ force: false }).catch(() => {});
    }

    const srv = http.createServer((req, res) => {
      void handleHttpRequest(req, res);
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        srv.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        srv.removeListener('error', onError);
        resolve();
      };
      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(requestedPort, host);
    });

    server = srv;
    const addrInfo = srv.address();
    boundPort = typeof addrInfo === 'object' && addrInfo ? Number(addrInfo.port || 0) : requestedPort;
    return getStatus();
  }

  async function stop() {
    const [
      { stopLocalBackgroundCacheRebuild },
      { flushAccountQuotaHistoryNow },
      { flushQuotaReservationStateNow },
      { flushSafetyMonitorStateNow },
      { flushAllEndpointCachesNow },
      { shutdownSessionPages },
    ] = await Promise.all([
      import('../scanner/background-drain.mjs'),
      import('../quota/account-history.mjs'),
      import('../quota/reservation-tracker.mjs'),
      import('../safety/scanner.mjs'),
      import('../upstream/endpoints.mjs'),
      import('../sessions/pages.mjs'),
    ]);
    try {
      await stopLocalBackgroundCacheRebuild();
    } catch {
      // Ignore background rebuild cancellation errors during shutdown
    }
    try {
      await shutdownSessionPages();
    } catch {
      // Ignore session scan worker termination errors during shutdown
    }
    for (const flushFn of [
      flushAccountQuotaHistoryNow,
      flushQuotaReservationStateNow,
      flushSafetyMonitorStateNow,
      flushAllEndpointCachesNow,
    ]) {
      try {
        flushFn();
      } catch {
        // Ignore cache flush errors during shutdown
      }
    }
    const srv = server;
    server = null;
    boundPort = 0;
    if (!srv) return;
    await new Promise((resolve) => {
      srv.close(() => resolve());
    });
  }

  function getStatus() {
    const displayHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return {
      running: Boolean(server && boundPort > 0),
      host,
      port: boundPort,
      loopbackOnly: loopbackHost,
      tokenProtected: Boolean(token),
      url: boundPort > 0 ? `http://${displayHost}:${boundPort}` : '',
    };
  }

  return {
    start,
    stop,
    getStatus,
  };
}
