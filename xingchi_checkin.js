/**
 * 星驰API（xingchiapi.com）每日自动签到 —— Surge 原生模块版
 *
 * 站点：https://xingchiapi.com
 * 接口（sub2api 架构）：
 *   POST /api/v1/auth/refresh   用 refresh_token 换 access_token（会轮换 refresh_token）
 *   GET  /api/v1/user/checkin   查询签到状态（enabled / claimed_today / today）
 *   POST /api/v1/user/checkin   执行签到（返回 amount 与最新状态）
 *   GET  /api/v1/auth/me        账户信息（balance 为美元余额）
 *
 * 重要：该站启用了 Cloudflare Turnstile，邮箱密码登录会被服务端拒绝
 *       （{"code":400,"message":"turnstile verification failed"}），
 *       所以本脚本不使用账号密码，而是使用浏览器登录后拿到的 token。
 *
 * 配置优先级：持久化存储（轮换后的 refresh_token） > 模块参数 > 默认值
 *   模块参数名 / 持久化键名：
 *     refreshToken / XINGCHI_REFRESH_TOKEN   sub2api 的 refresh_token（推荐）
 *     accessToken  / XINGCHI_ACCESS_TOKEN    access_token（短效，可选）
 *     timezone     / XINGCHI_TIMEZONE        时区，默认 Asia/Shanghai
 *     baseUrl      / XINGCHI_BASE_URL        站点域名，默认 xingchiapi.com
 *     policy       / XINGCHI_POLICY          出站策略 / 策略组
 *     timeout      / XINGCHI_TIMEOUT         单次请求超时秒数，默认 20
 *     notify       / XINGCHI_NOTIFY          是否发送通知，默认 true
 *
 * 安全提示：refresh_token 等同于账号登录态，请只填在 Surge 模块参数或持久化存储里，
 *           不要提交到公开仓库。脚本只会把它发送到 baseUrl 指定的站点。
 */

"use strict";

/* ============================ 默认配置 ============================ */

const DEFAULT_CONFIG = {
  baseUrl: "https://xingchiapi.com",
  refreshToken: "",
  accessToken: "",
  timezone: "Asia/Shanghai",
  policy: "",
  timeoutSeconds: 20,
  notify: true
};

/* ============================ 接口与常量 ============================ */

const API_PREFIX = "/api/v1";
const API_REFRESH = "/auth/refresh";
const API_ME = "/auth/me";
const API_CHECKIN = "/user/checkin";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

const STORE_REFRESH = "XINGCHI_REFRESH_TOKEN";
const STORE_ACCESS = "XINGCHI_ACCESS_TOKEN";

const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 800;

let finished = false;
let notifyEnabled = true;

/* ============================ 基础工具 ============================ */

function finish() {
  if (finished) return;
  finished = true;
  if (typeof $done === "function") $done();
}

function pad2(n) {
  return ("0" + n).slice(-2);
}

function formatTime(date) {
  const d = date || new Date();
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " +
    pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
}

function log(message) {
  console.log("[" + formatTime() + "] " + message);
}

function errText(err) {
  if (err && typeof err === "object") {
    return String(err.message || err.error || JSON.stringify(err));
  }
  return String(err === null || err === undefined ? "未知错误" : err);
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function trim(value) {
  if (typeof value === "string") return value.trim();
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function parseBool(value, fallback) {
  if (typeof value === "boolean") return value;
  const s = trim(value).toLowerCase();
  if (s === "1" || s === "true" || s === "yes" || s === "on") return true;
  if (s === "0" || s === "false" || s === "no" || s === "off") return false;
  return fallback;
}

function isTlsHandshakeError(text) {
  return /TLS handshake|WRONG_VERSION_NUMBER|SSL routines|OPENSSL_internal|handshake failed/i.test(text);
}

function summarizeNetworkError(err) {
  const text = errText(err);
  if (isTlsHandshakeError(text)) return "TLS 握手失败（出站节点或网络异常）";
  if (/timeout|timed out|超时/i.test(text)) return "请求超时";
  if (/refused|reset|EOF|broken pipe|Connection/i.test(text)) return "连接被中断";
  return text;
}

/**
 * Surge 模块参数不允许留空（会报「参数声明格式错误」），
 * 所以模块里用「未配置」之类的占位默认值表示"没填"。
 */
const PLACEHOLDER_VALUES = [
  "未配置", "未设置", "未填写", "请填写", "无", "空",
  "none", "null", "nil", "n/a", "-", "—", "?"
];

function isPlaceholder(value) {
  const s = trim(value);
  if (!s) return true;
  if (s.indexOf("{{{") >= 0 || s.indexOf("}}}") >= 0) return true;
  return PLACEHOLDER_VALUES.indexOf(s.toLowerCase()) >= 0;
}

function postNotify(title, body, subtitle) {
  if (!notifyEnabled) {
    log("[通知已关闭] " + title + " | " + (body || ""));
    return;
  }
  try {
    if (typeof $notification !== "undefined" && $notification && typeof $notification.post === "function") {
      $notification.post(title, subtitle || "", body || "");
    } else {
      log("[通知] " + title + " | " + (body || ""));
    }
  } catch (e) {
    log("通知发送失败（不影响签到）: " + errText(e));
  }
}

/* ============================ 持久化与配置 ============================ */

function readStore(key) {
  try {
    if (typeof $persistentStore !== "undefined" && $persistentStore && typeof $persistentStore.read === "function") {
      const v = $persistentStore.read(key);
      return v === null || v === undefined ? "" : String(v);
    }
    if (typeof $prefs !== "undefined" && $prefs && typeof $prefs.valueForKey === "function") {
      const v = $prefs.valueForKey(key);
      return v === null || v === undefined ? "" : String(v);
    }
  } catch (e) {
    log("读取持久化配置失败 [" + key + "]: " + errText(e));
  }
  return "";
}

function writeStore(key, value) {
  try {
    if (typeof $persistentStore !== "undefined" && $persistentStore && typeof $persistentStore.write === "function") {
      $persistentStore.write(value, key);
      return true;
    }
    if (typeof $prefs !== "undefined" && $prefs && typeof $prefs.setValueForKey === "function") {
      $prefs.setValueForKey(value, key);
      return true;
    }
  } catch (e) {
    log("写入持久化配置失败 [" + key + "]: " + errText(e));
  }
  return false;
}

/** 解析 Surge 模块 argument："a=b&c=d" */
function parseArguments(raw) {
  const out = {};
  if (!raw || typeof raw !== "string") return out;
  raw.split("&").forEach(function (pair) {
    if (!pair) return;
    const idx = pair.indexOf("=");
    const key = trim(idx < 0 ? pair : pair.slice(0, idx));
    if (!key) return;
    let value = idx < 0 ? "" : pair.slice(idx + 1);
    try {
      value = decodeURIComponent(value.replace(/\+/g, "%20"));
    } catch (e) {
      /* 保留原始值 */
    }
    out[key] = value;
  });
  return out;
}

function resolveConfig() {
  const args = parseArguments(typeof $argument === "string" ? $argument : "");

  function pickArg(argKey) {
    return args[argKey] !== undefined && !isPlaceholder(args[argKey]) ? trim(args[argKey]) : "";
  }

  let baseUrl = pickArg("baseUrl") || trim(readStore("XINGCHI_BASE_URL")) || DEFAULT_CONFIG.baseUrl;
  baseUrl = String(baseUrl).replace(/\/+$/, "");
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) baseUrl = "https://" + baseUrl;

  const timeoutValue = Number(pickArg("timeout") || trim(readStore("XINGCHI_TIMEOUT")) || String(DEFAULT_CONFIG.timeoutSeconds));
  const timeoutSeconds = Number.isFinite(timeoutValue) && timeoutValue > 0 ? timeoutValue : DEFAULT_CONFIG.timeoutSeconds;

  // 轮换后的 refresh_token 存在持久化存储里，优先级高于模块参数（参数会因轮换而过期）
  const storedRefresh = trim(readStore(STORE_REFRESH));
  const refreshToken = storedRefresh || pickArg("refreshToken");
  const accessToken = trim(readStore(STORE_ACCESS)) || pickArg("accessToken");

  return {
    baseUrl: baseUrl,
    refreshToken: refreshToken,
    accessToken: accessToken,
    timezone: pickArg("timezone") || trim(readStore("XINGCHI_TIMEZONE")) || DEFAULT_CONFIG.timezone,
    policy: pickArg("policy") || trim(readStore("XINGCHI_POLICY")) || DEFAULT_CONFIG.policy,
    timeoutSeconds: timeoutSeconds,
    notify: parseBool(pickArg("notify") || trim(readStore("XINGCHI_NOTIFY")), DEFAULT_CONFIG.notify)
  };
}

/* ============================ HTTP 封装（Surge $httpClient） ============================ */

function headerValues(headers, name) {
  const target = name.toLowerCase();
  const out = [];
  if (!headers) return out;
  if (Array.isArray(headers)) {
    headers.forEach(function (item) {
      if (!item || String(item.field || "").toLowerCase() !== target) return;
      if (Array.isArray(item.value)) {
        for (let i = 0; i < item.value.length; i++) out.push(item.value[i]);
      } else if (item.value !== undefined && item.value !== null) {
        out.push(item.value);
      }
    });
    return out;
  }
  Object.keys(headers).forEach(function (key) {
    if (key.toLowerCase() !== target) return;
    const value = headers[key];
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) out.push(value[i]);
    } else if (value !== undefined && value !== null) {
      out.push(value);
    }
  });
  return out;
}

function getHeader(headers, name) {
  const values = headerValues(headers, name);
  return values.length ? String(values[0]) : "";
}

function httpRequest(options, cfg) {
  return new Promise(function (resolve, reject) {
    if (typeof $httpClient === "undefined" || !$httpClient) {
      reject(new Error("当前环境不支持 $httpClient，请在 Surge 中运行本脚本"));
      return;
    }
    const method = String(options.method || "GET").toLowerCase();
    const fn = $httpClient[method];
    if (typeof fn !== "function") {
      reject(new Error("当前环境不支持 HTTP 方法: " + method.toUpperCase()));
      return;
    }

    const opts = {
      url: options.url,
      headers: options.headers || {},
      timeout: cfg.timeoutSeconds,
      "auto-redirect": true,
      "auto-cookie": false,
      "full-header-mode": true
    };
    if (options.body !== undefined && options.body !== null) opts.body = options.body;
    if (cfg.policy) opts.policy = cfg.policy;

    let settled = false;
    const guard = setTimeout(function () {
      if (settled) return;
      settled = true;
      reject(new Error("请求超时（" + cfg.timeoutSeconds + " 秒）"));
    }, (cfg.timeoutSeconds + 5) * 1000);

    fn.call($httpClient, opts, function (error, response, data) {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      if (error) {
        reject(new Error(errText(error)));
        return;
      }
      resolve({
        status: Number((response && (response.status || response.statusCode)) || 0),
        headers: (response && response.headers) || {},
        body: typeof data === "string" ? data : (data === undefined || data === null ? "" : String(data))
      });
    });
  });
}

async function httpRequestWithRetry(options, cfg, label, opts) {
  opts = opts || {};
  const htmlRetries = opts.retryOnHtml ? (opts.htmlRetries === undefined ? 2 : opts.htmlRetries) : 0;
  let lastError = null;
  let transportAttempts = 0;
  let htmlAttempts = 0;

  while (true) {
    let res;
    try {
      res = await httpRequest(options, cfg);
    } catch (e) {
      lastError = e;
      log((label || "请求") + " 失败: " + summarizeNetworkError(e) + " | 原始错误: " + errText(e));
      if (/不支持/.test(errText(e))) break;
      if (transportAttempts >= MAX_RETRIES) break;
      transportAttempts++;
      const wait = RETRY_DELAY_MS * Math.pow(2, transportAttempts - 1);
      log((label || "请求") + " 第 " + transportAttempts + " 次重试（等待 " + wait + "ms）");
      await sleep(wait);
      continue;
    }

    if (htmlRetries > 0 && res.status === 200 &&
        getHeader(res.headers, "content-type").toLowerCase().indexOf("text/html") >= 0 &&
        htmlAttempts < htmlRetries) {
      htmlAttempts++;
      const snippet = String(res.body || "").replace(/\s+/g, " ").slice(0, 120);
      log((label || "请求") + " 返回 HTML（疑似 WAF/Cloudflare 挑战，第 " + htmlAttempts + " 次重试）: " + snippet);
      await sleep(1200 * htmlAttempts);
      continue;
    }

    return res;
  }
  throw lastError;
}

function parseJson(res, label) {
  const contentType = getHeader(res.headers, "content-type").toLowerCase();
  if (contentType.indexOf("text/html") >= 0) {
    const snippet = String(res.body || "").replace(/\s+/g, " ").slice(0, 160);
    log(label + " 返回 HTML（HTTP " + res.status + "）片段: " + snippet);
    throw new Error(label + "返回 HTML（HTTP " + res.status + "），可能被 Cloudflare/WAF 拦截");
  }
  try {
    return JSON.parse(res.body);
  } catch (e) {
    throw new Error(label + "返回非 JSON（HTTP " + res.status + "）");
  }
}

/* ============================ 接口调用 ============================ */

function apiUrl(cfg, path) {
  return cfg.baseUrl + API_PREFIX + path;
}

function authHeaders(cfg, token, isPost) {
  const headers = {
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "User-Agent": USER_AGENT,
    "Authorization": "Bearer " + token,
    "Origin": cfg.baseUrl,
    "Referer": cfg.baseUrl + "/dashboard"
  };
  if (isPost) headers["Content-Type"] = "application/json";
  return headers;
}

function authError(message) {
  const e = new Error(message);
  e.isAuth = true;
  return e;
}

async function refreshAccessToken(cfg) {
  if (!cfg.refreshToken) throw new Error("未配置 REFRESH_TOKEN");
  const res = await httpRequestWithRetry({
    url: apiUrl(cfg, API_REFRESH),
    method: "POST",
    headers: {
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      "Origin": cfg.baseUrl,
      "Referer": cfg.baseUrl + "/dashboard"
    },
    body: JSON.stringify({ refresh_token: cfg.refreshToken })
  }, cfg, "刷新 Token", { retryOnHtml: true });

  const payload = parseJson(res, "刷新 Token");
  if (!payload || payload.code !== 0 || !payload.data || !payload.data.access_token) {
    const msg = payload && (payload.message || payload.code);
    throw new Error("刷新 Token 失败: " + (msg || ("HTTP " + res.status)));
  }
  const nextRefresh = payload.data.refresh_token;
  if (nextRefresh && nextRefresh !== cfg.refreshToken) {
    cfg.refreshToken = nextRefresh;
    const saved = writeStore(STORE_REFRESH, nextRefresh);
    log("已轮换 refresh_token" + (saved ? "并写入持久化存储" : "，但持久化写入失败，请留意下次运行"));
  }
  return payload.data.access_token;
}

async function ensureAccessToken(cfg) {
  if (cfg.refreshToken) {
    try {
      return await refreshAccessToken(cfg);
    } catch (e) {
      if (cfg.accessToken) {
        log("刷新 Token 失败，改用 ACCESS_TOKEN: " + summarizeNetworkError(e));
        return cfg.accessToken;
      }
      throw e;
    }
  }
  if (cfg.accessToken) return cfg.accessToken;
  throw new Error("未配置 REFRESH_TOKEN 或 ACCESS_TOKEN");
}

/** 401 时自动刷新一次并重试 */
async function withAuthRetry(cfg, token, fn) {
  try {
    return await fn(token);
  } catch (e) {
    if (e && e.isAuth && cfg.refreshToken) {
      log("Access Token 失效，尝试刷新后重试");
      const next = await refreshAccessToken(cfg);
      return await fn(next);
    }
    throw e;
  }
}

async function getStatus(cfg, token) {
  const url = apiUrl(cfg, API_CHECKIN) + "?timezone=" + encodeURIComponent(cfg.timezone);
  const res = await httpRequestWithRetry({ url: url, method: "GET", headers: authHeaders(cfg, token) }, cfg, "查询签到状态", { retryOnHtml: true });
  const payload = parseJson(res, "签到状态");
  if (res.status === 401 || (payload && payload.code === "UNAUTHORIZED")) {
    throw authError("签到状态接口返回 401");
  }
  return payload;
}

async function claim(cfg, token) {
  const res = await httpRequestWithRetry({
    url: apiUrl(cfg, API_CHECKIN),
    method: "POST",
    headers: authHeaders(cfg, token, true)
  }, cfg, "执行签到", { retryOnHtml: true });
  const payload = parseJson(res, "签到");
  if (res.status === 401 || (payload && payload.code === "UNAUTHORIZED")) {
    throw authError("签到接口返回 401");
  }
  return payload;
}

async function fetchAccount(cfg, token) {
  try {
    const res = await httpRequestWithRetry({
      url: apiUrl(cfg, API_ME),
      method: "GET",
      headers: authHeaders(cfg, token)
    }, cfg, "查询账户信息", { retryOnHtml: true });
    const payload = parseJson(res, "账户信息");
    if (payload && payload.code === 0 && payload.data) return payload.data;
  } catch (e) {
    log("查询账户信息失败: " + summarizeNetworkError(e));
  }
  return null;
}

/* ============================ 业务逻辑 ============================ */

/** 站点余额/奖励单位是「额度」，不是美元 */
function quotaText(value) {
  if (value === undefined || value === null || value === "") return "未知";
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return String(Math.round(n * 100) / 100) + " 额度";
}

/** 拼出「（累计 N 次，共 M 额度）」 */
function statsText(s) {
  if (!s) return "";
  const parts = [];
  if (s.total_count !== undefined && s.total_count !== null) parts.push("累计 " + s.total_count + " 次");
  if (s.total_amount !== undefined && s.total_amount !== null) parts.push("共 " + quotaText(s.total_amount));
  return parts.length ? "（" + parts.join("，") + "）" : "";
}

async function main() {
  log("星驰API 自动签到启动");

  const cfg = resolveConfig();
  notifyEnabled = cfg.notify;

  if (!cfg.refreshToken && !cfg.accessToken) {
    const message = "未配置 token：请把浏览器登录后的 refresh_token 填到模块参数 REFRESH_TOKEN，" +
      "或在 BoxJS 写入 XINGCHI_REFRESH_TOKEN。该站启用了 Turnstile，无法用账号密码登录。";
    log(message);
    postNotify("[星驰API] 签到失败", message);
    return;
  }

  const token = await ensureAccessToken(cfg);

  const statusPayload = await withAuthRetry(cfg, token, function (t) { return getStatus(cfg, t); });
  if (!statusPayload || statusPayload.code !== 0) {
    const msg = statusPayload && (statusPayload.message || statusPayload.code);
    throw new Error("查询签到状态失败: " + (msg || "未知响应"));
  }

  const status = statusPayload.data || {};
  let message;
  let success = false;

  if (status.enabled !== true) {
    message = "签到功能未开启（enabled=false）";
  } else if (status.claimed_today === true) {
    message = "今日已签到" +
      (status.amount !== undefined && status.amount !== null ? "，今日奖励 " + quotaText(status.amount) : "") +
      statsText(status);
  } else {
    const claimPayload = await withAuthRetry(cfg, token, function (t) { return claim(cfg, t); });
    if (claimPayload && claimPayload.code === 0 && claimPayload.data) {
      const amount = claimPayload.data.amount;
      const nextStatus = claimPayload.data.status || {};
      success = true;
      message = "签到成功，获得 " + quotaText(amount) + statsText(nextStatus);
    } else if (claimPayload && (claimPayload.code === "CHECKIN_ALREADY_CLAIMED" ||
        /already|已签到|重复/i.test(String(claimPayload.message || "")))) {
      message = "今日已签到";
    } else {
      const msg = claimPayload && (claimPayload.message || claimPayload.code);
      throw new Error("签到失败: " + (msg || "未知响应"));
    }
  }

  // 顺带查询余额（失败不影响签到结果）
  let balance = null;
  try {
    const me = await fetchAccount(cfg, token);
    if (me) balance = me.balance;
  } catch (ignored) {
    /* 已在上层记录 */
  }

  const balanceText = balance !== null && balance !== undefined ? "当前余额: " + quotaText(balance) : "";
  const summary = message + (balanceText ? "\n" + balanceText : "");
  const title = success ? "[星驰API] 签到成功" : "[星驰API] 签到结果";
  log(title + " | " + message + (balanceText ? " | " + balanceText : ""));
  postNotify(title, summary);
}

main()
  .catch(function (e) {
    const message = "脚本异常: " + summarizeNetworkError(e);
    log(message + " | 原始错误: " + errText(e));
    try {
      postNotify("[星驰API] 签到失败", message);
    } catch (ignored) {
      /* 通知失败不影响收尾 */
    }
  })
  .then(finish);
