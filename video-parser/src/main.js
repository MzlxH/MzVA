'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard, nativeImage, Tray } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { parseDouyin } = require('./engine/douyin.js');
const { parseKuaishou } = require('./engine/kuaishou.js');
const { createLanServer, DEFAULT_PORT: LAN_DEFAULT_PORT } = require('./lan-server.js');

const PKG = require(path.join(__dirname, '..', 'package.json'));

// 低内存：关闭不需要的进程外音频服务；保留 GPU 进程（本环境禁用 GPU 会导致 Chromium 启动崩溃）
try { app.commandLine.appendSwitch('disable-features', 'AudioServiceOutOfProcess'); } catch {}

const BRAND = {
  name: PKG.productName || PKG.name || '视频解析',
  author: PKG.author || '',
  version: app.getVersion(),
  repoUrl: PKG.repoUrl || ''
};
// 品牌由 MzVideo 改名为 MzVA 后，固定 userData 仍用旧目录名，
// 保证已有配置（cookies/下载目录）、历史、浏览器 profile 不丢失。
try {
  if (app.isPackaged) app.setPath('userData', path.join(app.getPath('appData'), 'MzVideo'));
} catch {}
// 应用更新源：brand.json 可配置 updateUrl（返回 { version, url, notes } 的 JSON）；未配置则只报告当前版本
const UPDATE_URL = PKG.updateUrl || '';

const isDev = !app.isPackaged;
const VENDOR_DIR = isDev ? path.join(__dirname, '..', 'vendor') : path.join(process.resourcesPath, 'vendor');
const YTDLP = path.join(VENDOR_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const FFMPEG = path.join(VENDOR_DIR, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');

let mainWindow = null;
let tray = null;
let quitting = false;
let pendingCloseResolve = null;
// 后台运行时销毁渲染窗口以释放 renderer/GPU 内存；暂存用户正在输入的草稿，恢复时回填
let uiDraft = null;
const ENGINE_ENV = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };

// YouTube 专用环境：从注册表读 Windows 系统代理（如 Clash 的 127.0.0.1:7890）。
// 只给 YouTube 用——国内平台走系统代理反而会失败，所以不能全局设置。
// 不依赖 process.env 里的 HTTP_PROXY（从终端/IDE 启动时常带入失效代理，导致 SSL EOF）。
let _ytEnv = null;
function youtubeEnv() {
  if (_ytEnv) return _ytEnv;
  _ytEnv = { ...ENGINE_ENV };
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const m = out.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    if (m) {
      let val = m[1].trim();
      if (!val.includes('://')) val = 'http://' + val;
      for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) _ytEnv[k] = val;
      _ytEnv.NO_PROXY = _ytEnv.no_proxy = 'localhost,127.0.0.1,::1';
    }
  } catch { /* 读不到就用 ENGINE_ENV 原样 */ }
  return _ytEnv;
}

/** 抖音 / 快手等直链下载地址暂存：selector(dy:xxxx / ks:xxxx) -> { urls, headers } */
const directMap = new Map();
/** YouTube：videoId -> 解析成功的 player_client，下载时复用（换 client 会报 bot/format 错误） */
const youtubeClientMap = new Map();

function flog(msg) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'app.log'), `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
  } catch {}
}

/* ------------------------------- 存储 ------------------------------- */

const userFile = (name) => path.join(app.getPath('userData'), name);

const defaultSettings = () => ({
  downloadDir: path.join(app.getPath('downloads'), BRAND.name),
  cookiesFile: '',
  concurrency: 2,
  // 关闭窗口时的行为：ask（首次询问）| background（后台运行）| quit（直接退出）
  closeBehavior: 'ask',
  // 界面主题：dark（暗色，默认）| light（浅色）
  theme: 'dark',
  // 局域网网页服务（手机远程下载）
  lanEnabled: true,
  lanPort: LAN_DEFAULT_PORT
});

// 窗口底色与界面主题保持一致，避免启动/缩放时露出异色底
const THEME_BG = { dark: '#0b0a14', light: '#f3f4fb' };

let settings = defaultSettings();
let history = [];

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(userFile('settings.json'), 'utf8'));
    settings = { ...defaultSettings(), ...raw };
  } catch {
    settings = defaultSettings();
  }
  if (!settings.downloadDir) settings.downloadDir = defaultSettings().downloadDir;
  settings.theme = settings.theme === 'light' ? 'light' : 'dark';
  if (!['ask', 'background', 'quit'].includes(settings.closeBehavior)) settings.closeBehavior = 'ask';
  settings.lanEnabled = settings.lanEnabled !== false;
  settings.lanPort = Math.max(1024, Math.min(65535, Number(settings.lanPort) || LAN_DEFAULT_PORT));
  return settings;
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(userFile('settings.json')), { recursive: true });
    fs.writeFileSync(userFile('settings.json'), JSON.stringify(settings, null, 2), 'utf8');
  } catch (e) {
    log('保存设置失败', e);
  }
}

function loadHistory() {
  try {
    const raw = JSON.parse(fs.readFileSync(userFile('history.json'), 'utf8'));
    history = Array.isArray(raw) ? raw : [];
  } catch {
    history = [];
  }
  return history;
}

function saveHistory() {
  try {
    fs.writeFileSync(userFile('history.json'), JSON.stringify(history.slice(0, 500), null, 2), 'utf8');
  } catch (e) {
    log('保存历史失败', e);
  }
}

function log(...args) {
  if (isDev) console.log('[app]', ...args);
}

/* ------------------------------ 工具函数 ------------------------------ */

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function runCapture(bin, args, timeoutMs = 60000, env = ENGINE_ENV) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let finished = false;
    const child = spawn(bin, args, { windowsHide: true, env });
    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        try { child.kill(); } catch {}
        resolve({ code: -1, stdout: out, stderr: err + '\n解析超时' });
      }
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        resolve({ code: -1, stdout: out, stderr: String(e && e.message ? e.message : e) });
      }
    });
    child.on('close', (code) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        resolve({ code, stdout: out, stderr: err });
      }
    });
  });
}

/**
 * 并发尝试多个 YouTube client，任一成功立即终止其余，返回成功结果。
 * argsFor(client) 生成该 client 的完整参数；env 为子进程环境。
 * 返回 { code, stdout, stderr, client }（client 为成功者，失败时为最后失败者）。
 */
function parseYoutubeParallel(clients, argsFor, env, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const procs = [];
    let settled = false;
    let lastErr = '';
    let doneCount = 0;
    const cleanup = (winner) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const p of procs) if (p !== winner) { try { p.kill(); } catch {} }
    };
    const timer = setTimeout(() => {
      cleanup(null);
      resolve({ code: -1, stdout: '', stderr: lastErr || '解析超时', client: '' });
    }, timeoutMs);

    for (const client of clients) {
      const args = argsFor(client);
      const child = spawn(YTDLP, args, { windowsHide: true, env });
      const rec = { child, client };
      procs.push(rec);
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      child.stderr.on('data', (d) => { err += d.toString('utf8'); });
      child.on('error', () => {});
      child.on('close', (code) => {
        if (settled) return;
        doneCount++;
        const lastLine = String(err).split(/\r?\n/).filter(Boolean).slice(-1)[0] || '';
        flog(`YT DEBUG client=${client} code=${code} err=${lastLine.slice(0, 100)}`);
        if (code === 0 && out.trim().startsWith('{')) {
          cleanup(rec);
          resolve({ code: 0, stdout: out, stderr: '', client });
        } else {
          if (lastLine) lastErr = lastLine;
          if (doneCount >= clients.length) {
            cleanup(null);
            resolve({ code: code || -1, stdout: '', stderr: lastErr || '解析失败', client: '' });
          }
        }
      });
    }
  });
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function baseArgs() {
  const args = ['--no-warnings', '--no-playlist', '--no-progress', '--socket-timeout', '20', '--ffmpeg-location', VENDOR_DIR];
  if (settings.cookiesFile && fs.existsSync(settings.cookiesFile)) args.push('--cookies', settings.cookiesFile);
  return args;
}

// YouTube 反爬兜底。注意：不能默认用 --cookies-from-browser —— Chrome/Edge 运行时
// 会锁定 Cookies 数据库，导致 "Could not copy Chrome cookie database" 直接失败。
// 默认只换 player_client（多数情况无需登录）；确需 cookies 时在重试阶段再尝试导入。
function youtubeExtraArgs(url) {
  if (!/youtube\.com|youtu\.be/i.test(String(url || ''))) return [];
  // 关键：YouTube 现在要求 JS 运行时解 n-challenge / PO token，否则报
  // "No player URL available" / "Requested format is not available" / "No video formats found"。
  // 捆绑 node.exe 并显式指定路径（yt-dlp 默认检测不到未进 PATH 的 node）。
  const nodeExe = path.join(VENDOR_DIR, process.platform === 'win32' ? 'node.exe' : 'node');
  const args = [];
  if (fs.existsSync(nodeExe)) args.push('--js-runtimes', `node:${nodeExe}`);
  return args;
}

/** 返回本机可用的浏览器（用于 cookies 导入重试）；不可用时返回 '' */
function availableBrowser() {
  const local = process.env.LOCALAPPDATA || '';
  const profiles = [
    ['chrome', path.join(local, 'Google', 'Chrome', 'User Data', 'Default', 'Network', 'Cookies')],
    ['edge', path.join(local, 'Microsoft', 'Edge', 'User Data', 'Default', 'Network', 'Cookies')]
  ];
  const hit = profiles.find(([, p]) => fs.existsSync(p));
  return hit ? hit[0] : '';
}

/** 提取 YouTube 视频 ID（用于 client 缓存 key，避免 URL 参数差异导致匹配失败） */
function ytVideoId(u) {
  const m = String(u || '').match(/(?:[?&]v=|youtu\.be\/|youtube\.com\/(?:shorts|embed|live)\/)([\w-]{11})/);
  return m ? m[1] : '';
}

/** 判断错误是否为 YouTube 反爬（需要登录/cookies） */
function isYoutubeBotError(stderr) {
  return /Sign in to confirm|not a bot|Sign in to confirm you/i.test(String(stderr || ''));
}

/* ------------------------------ 解析逻辑 ------------------------------ */

function normalizeFormats(info) {
  const raw = Array.isArray(info.formats) ? info.formats : [];
  const videos = [];
  const audios = [];

  for (const f of raw) {
    if (!f || !f.url || !f.format_id) continue;
    const hasVideo = f.vcodec && f.vcodec !== 'none';
    const hasAudio = f.acodec && f.acodec !== 'none';
    const size = Number(f.filesize || f.filesize_approx || 0);
    if (hasVideo && f.height) {
      videos.push({
        id: String(f.format_id),
        ext: f.ext || 'mp4',
        height: Number(f.height) || 0,
        width: Number(f.width) || 0,
        fps: Number(f.fps) || 0,
        vcodec: String(f.vcodec).split('.')[0],
        acodec: hasAudio ? String(f.acodec).split('.')[0] : '',
        size,
        tbr: Number(f.tbr) || 0,
        hasAudio,
        kind: 'video',
        note: f.format_note || ''
      });
    } else if (hasAudio && !hasVideo) {
      audios.push({
        id: String(f.format_id),
        ext: f.ext || 'm4a',
        abr: Number(f.abr) || 0,
        acodec: String(f.acodec).split('.')[0],
        size,
        tbr: Number(f.tbr) || 0,
        kind: 'audio',
        note: f.format_note || ''
      });
    }
  }

  // 同一分辨率只保留最优：优先带音轨、码率高、mp4
  const bestByHeight = new Map();
  for (const v of videos) {
    const key = `${v.height}`;
    const prev = bestByHeight.get(key);
    const score = (x) => (x.hasAudio ? 1e6 : 0) + (x.ext === 'mp4' ? 5e4 : 0) + x.tbr * 100 + x.size / 1e6;
    if (!prev || score(v) > score(prev)) bestByHeight.set(key, v);
  }
  const videoList = Array.from(bestByHeight.values())
    .sort((a, b) => b.height - a.height || b.tbr - a.tbr)
    .map((v) => ({
      ...v,
      label: `${v.height}p${v.fps > 30 ? Math.round(v.fps) : ''} · ${v.ext.toUpperCase()}${v.hasAudio ? '' : ' 视频流'}`,
      selector: v.hasAudio ? `${v.id}` : `${v.id}+bestaudio/${v.id}`,
      sizeText: v.size ? fmtBytes(v.size) : '大小未知'
    }));

  // 音频：按码率排序去重
  const audioSeen = new Set();
  const audioList = audios
    .sort((a, b) => b.abr - a.abr || b.size - a.size)
    .filter((a) => {
      const key = `${a.ext}-${Math.round(a.abr)}`;
      if (audioSeen.has(key)) return false;
      audioSeen.add(key);
      return true;
    })
    .slice(0, 6)
    .map((a) => ({
      ...a,
      label: `纯音频 ${a.ext.toUpperCase()}${a.abr ? ' · ' + Math.round(a.abr) + 'kbps' : ''}`,
      selector: `${a.id}/bestaudio`,
      sizeText: a.size ? fmtBytes(a.size) : '大小未知'
    }));

  return { videos: videoList, audios: audioList };
}

/** 从任意分享文本 / 口令 / 链接中提取 http(s) 链接（也兼容省略协议头的域名链接） */
function extractUrl(text) {
  const raw = String(text || '').replace(/[\u200b-\u200d\ufeff]/g, ' ').trim();
  if (!raw) return '';
  let url = '';
  const m1 = raw.match(/https?:\/\/[^\s\u4e00-\u9fa5"'<>，。！？；：、（）【】《》]+/i);
  if (m1) {
    url = m1[0];
  } else {
    const m2 = raw.match(/(?<![@\w.\-/])(?:[a-z0-9-]+\.)+(?:com|cn|tv|net|org|io|me|cc|link|app|co|be|to|in|gl|ly|xyz|top|site|video|info|pro|fun)(?::\d+)?\/[^\s\u4e00-\u9fa5"'<>，。！？；：、（）【】《》]*/i);
    if (m2) url = 'https://' + m2[0];
  }
  if (!url) return '';
  return url.replace(/[),.;!?，。！？；：、）】》"'<>]+$/g, '');
}

async function parseDouyinFlow(url) {
  const data = await parseDouyin(url, { userDataDir: path.join(app.getPath('userData'), 'browser-profile') });
  for (const f of data.videos) {
    const key = `dy:${crypto.randomUUID().slice(0, 8)}`;
    directMap.set(key, { urls: f.urls, headers: f.headers, hls: !!f.hls, duration: data.duration || 0 });
    f.selector = key;
    delete f.urls;
    delete f.headers;
  }
  const first = data.videos.find((v) => v.vcodec === 'h264') || data.videos[0];
  data.bestSelector = first ? first.selector : '';
  return data;
}

async function parseKuaishouFlow(url) {
  const data = await parseKuaishou(url);
  for (const f of data.videos) {
    const key = `ks:${crypto.randomUUID().slice(0, 8)}`;
    directMap.set(key, { urls: f.urls, headers: f.headers, hls: !!f.hls, duration: data.duration || 0 });
    f.selector = key;
    delete f.urls;
    delete f.headers;
  }
  // 默认选中 H.264 版本（兼容性最好，Windows 自带播放器可直接播放）；没有 H.264 时才用 HEVC
  const first = data.videos.find((v) => v.vcodec === 'h264') || data.videos[0];
  data.bestSelector = first ? first.selector : '';
  return data;
}

async function parseUrl(url) {
  const clean = extractUrl(url);
  if (!clean) {
    throw new Error('未识别到链接：请粘贴包含 http 链接的分享文本，或直接粘贴视频链接');
  }
  if (/douyin\.com|iesdouyin\.com/i.test(clean)) {
    try {
      const data = await parseDouyinFlow(clean);
      flog(`douyin parse ok: ${data.id} formats=${data.videos.length}`);
      return data;
    } catch (e) {
      flog(`douyin parse fail: ${clean} -> ${e.message}`);
      throw e;
    }
  }
  if (/kuaishou\.com|gifshow\.com|chenzhongtech\.com/i.test(clean)) {
    try {
      const data = await parseKuaishouFlow(clean);
      flog(`kuaishou parse ok: ${data.id} formats=${data.videos.length}`);
      return data;
    } catch (e) {
      flog(`kuaishou parse fail: ${clean} -> ${e.message}`);
      throw e;
    }
  }
  const isYt = /youtube\.com|youtu\.be/i.test(clean);
  const parseEnv = isYt ? youtubeEnv() : ENGINE_ENV;
  let code, stdout, stderr;

  if (isYt) {
    // YouTube：并发尝试多个 client，谁先拿到格式就用谁——比串行逐个试快数倍。
    // 每个 client 单独调用（不要组合——组合会合并出受限格式，报 Requested format is not available）。
    const hasCookies = !!(settings.cookiesFile && fs.existsSync(settings.cookiesFile));
    const clients = ['web_embedded', 'web', 'mweb', 'tv_embedded', 'web_safari', 'android', 'ios'];
    flog(`YT DEBUG hasCookies=${hasCookies} proxy=${parseEnv.HTTPS_PROXY || parseEnv.https_proxy || '(none)'}`);
    const jsArgs = youtubeExtraArgs(clean);  // --js-runtimes node:<path>，解 n-challenge 必需
    const base = [...baseArgs(), ...jsArgs];
    const result = await parseYoutubeParallel(clients, (c) => ['-J', ...base, '--extractor-args', `youtube:player_client=${c}`, clean], parseEnv);
    ({ code, stdout, stderr } = result);
    if (code === 0 && result.client) {
      youtubeClientMap.set(ytVideoId(clean) || clean, result.client);  // 记录成功 client，下载时复用
    }
  } else {
    const args = ['-J', ...baseArgs()];
    if (/xiaohongshu\.com|xhslink\.com/i.test(clean)) args.push('--referer', 'https://www.xiaohongshu.com/');
    args.push(clean);
    ({ code, stdout, stderr } = await runCapture(YTDLP, args, 90000, parseEnv));
  }
  if (code !== 0) {
    const msg = (stderr || '').split(/\r?\n/).filter((l) => l && !l.startsWith('WARNING')).slice(-1)[0] || '解析失败';
    const cleaned = msg.replace(/^ERROR:\s*/i, '');
    if (isYoutubeBotError(stderr)) {
      throw new Error('YouTube 要求登录验证。请在设置中导入 cookies.txt 文件后重试（浏览器 Cookie 自动导入失败，通常是浏览器正在运行导致数据库被锁定）');
    }
    if (isYt && /Requested format is not available/i.test(stderr)) {
      throw new Error('YouTube 所有客户端均无法获取视频格式。请确认已导入有效的 cookies.txt（需包含登录态），或稍后重试');
    }
    throw new Error(cleaned);
  }
  let info;
  try {
    info = JSON.parse(stdout.slice(stdout.indexOf('{')));
  } catch {
    throw new Error('解析结果无法识别，请更新解析引擎后重试');
  }
  const { videos, audios } = normalizeFormats(info);
  if (!videos.length && !audios.length) throw new Error('未找到可下载的视频或音频格式');
  const best = videos[0];
  return {
    id: info.id || '',
    title: info.title || '未命名视频',
    uploader: info.uploader || info.channel || info.creator || '',
    thumbnail: info.thumbnail || '',
    duration: Number(info.duration) || 0,
    extractor: info.extractor_key || info.extractor || 'generic',
    webpageUrl: info.webpage_url || clean,
    viewCount: Number(info.view_count) || 0,
    likeCount: Number(info.like_count) || 0,
    videos,
    audios,
    bestSelector: best ? best.selector : (audios[0] ? audios[0].selector : 'best')
  };
}

/* ------------------------------ 下载任务 ------------------------------ */

/** @type {Map<string, any>} */
const tasks = new Map();
let activeCount = 0;

function publicTask(t) {
  return {
    id: t.id, url: t.url, title: t.title, thumbnail: t.thumbnail, platform: t.platform,
    selector: t.selector, status: t.status, percent: t.percent, speed: t.speed,
    eta: t.eta, sizeText: t.sizeText, filePath: t.filePath, error: t.error,
    source: t.source || 'desktop', webSaved: !!t.webSaved,
    createdAt: t.createdAt
  };
}

function emitTask(t) {
  send('task:update', publicTask(t));
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {}
}

function startTaskProcess(task) {
  task.cancelled = false;
  if (/^(dy|ks):/.test(String(task.selector || ''))) {
    const entry = directMap.get(task.selector);
    if (!entry) {
      task.status = 'error';
      task.error = '下载链接已过期，请重新解析后再下载';
      emitTask(task);
      finishSlot();
      return;
    }
    if (entry.hls) {
      startHlsDownload(task, entry);
      return;
    }
    startDirectDownload(task, entry);
    return;
  }
  if (!fs.existsSync(YTDLP)) {
    task.status = 'error';
    task.error = '缺少解析引擎 yt-dlp';
    emitTask(task);
    finishSlot();
    return;
  }
  fs.mkdirSync(settings.downloadDir, { recursive: true });
  const outTpl = path.join(settings.downloadDir, '%(title).80s [%(id)s].%(ext)s');
  const args = [
    '-f', task.selector || 'best',
    '--no-playlist', '--newline', '--no-warnings', '--continue', '--socket-timeout', '20',
    // YouTube 等 HLS(m3u8) 视频默认串行抓分片很慢；并发 8 片明显提速（非 HLS 自动忽略）
    '--concurrent-fragments', '8',
    '--fragment-retries', '3',
    '--ffmpeg-location', VENDOR_DIR,
    '-o', outTpl,
    // 注意：不能加 --print after_move:FILEPATH —— 它会抑制进度输出，导致进度条一直是 0。
    // 文件路径改由下方 [download] Destination: 行 + resolveOutputFile() 兜底获取。
    '--progress-template', 'download:PROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s'
  ];
  if (settings.cookiesFile && fs.existsSync(settings.cookiesFile)) args.push('--cookies', settings.cookiesFile);
  args.push(...youtubeExtraArgs(task.url));
  // 复用解析成功的 client，否则下载阶段换 client 会重新触发 bot 检查
  const ytClient = youtubeClientMap.get(ytVideoId(task.url) || task.url);
  if (ytClient) args.push('--extractor-args', `youtube:player_client=${ytClient}`);
  args.push(task.url);

  task.status = 'downloading';
  task.percent = 0;
  task.speed = '';
  task.eta = '';
  task.error = '';
  task.cancelled = false;
  task.startedAt = Date.now();
  emitTask(task);

  const dlEnv = /youtube\.com|youtu\.be/i.test(String(task.url || '')) ? youtubeEnv() : ENGINE_ENV;
  const child = spawn(YTDLP, args, { windowsHide: true, env: dlEnv });
  task.proc = child;
  activeCount++;

  let buf = '';
  const handleLine = (line) => {
    const text = line.trim();
    if (!text) return;
    if (text.startsWith('PROG|')) {
      const [, dl, total, est, speed, eta] = text.split('|');
      const downloaded = Number(dl) || 0;
      const totalBytes = Number(total) || Number(est) || 0;
      if (totalBytes > 0) task.percent = Math.min(100, Math.round((downloaded / totalBytes) * 1000) / 10);
      const sp = Number(speed);
      task.speed = Number.isFinite(sp) && sp > 0 ? `${fmtBytes(sp)}/s` : '';
      const et = Number(eta);
      task.eta = Number.isFinite(et) && et > 0 ? formatEta(et) : '';
      task.sizeText = totalBytes > 0 ? fmtBytes(totalBytes) : task.sizeText;
      emitTask(task);
    } else if (text.startsWith('FILEPATH|')) {
      task.filePath = text.slice('FILEPATH|'.length).trim();
    } else if (/^\[(Merger|ExtractAudio|VideoConvertor|FixupM3u8|FixupM4a)\]/.test(text)) {
      task.status = 'merging';
      task.percent = Math.max(task.percent, 95);
      emitTask(task);
    } else if (/^\[download\]\s+Destination:/.test(text)) {
      const m = text.match(/Destination:\s*(.+)$/);
      if (m && !task.filePath) task.filePath = m[1].trim();
    }
  };

  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    const lines = buf.split(/\r?\n|\r/);
    buf = lines.pop() || '';
    lines.forEach(handleLine);
  });
  child.stderr.on('data', (d) => {
    const s = d.toString('utf8');
    if (/ERROR/i.test(s)) task.error = s.trim().split(/\r?\n/).pop().replace(/^ERROR:\s*/i, '');
  });
  child.on('error', (e) => {
    task.error = String(e.message || e);
  });
  child.on('close', (code) => {
    if (buf) handleLine(buf);
    task.proc = null;
    if (task.cancelled) return;
    if (task.status === 'paused') return;
    if (code === 0) {
      resolveOutputFile(task);
      task.status = 'done';
      task.percent = 100;
      task.speed = '';
      task.eta = '';
      emitTask(task);
      addHistory(task);
    } else {
      task.status = 'error';
      task.speed = '';
      task.eta = '';
      task.error = task.error || `下载进程异常退出（${code}）`;
      emitTask(task);
    }
    finishSlot();
  });
}

function resolveOutputFile(task) {
  try {
    if (task.filePath && fs.existsSync(task.filePath)) return;
    const dir = settings.downloadDir;
    const since = (task.startedAt || Date.now()) - 10 * 60 * 1000;
    const files = fs.readdirSync(dir)
      .map((name) => {
        const full = path.join(dir, name);
        try {
          const st = fs.statSync(full);
          return st.isFile() ? { full, name, mtime: st.mtimeMs, size: st.size } : null;
        } catch { return null; }
      })
      .filter((f) => f && !/\.(part|ytdl|temp|tmp)$/i.test(f.full))
      .sort((a, b) => b.mtime - a.mtime);
    let hit = null;
    if (task.videoId) hit = files.find((f) => f.name.includes(`[${task.videoId}`));
    if (!hit) hit = files.find((f) => f.mtime >= since);
    if (!hit) hit = files[0];
    if (hit) {
      task.filePath = hit.full;
      task.sizeText = fmtBytes(hit.size);
    }
  } catch (e) {
    log('解析输出文件失败', e);
  }
}

function formatEta(sec) {
  if (sec >= 3600) return `${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

function sanitizeFileName(s) {
  return String(s || 'video').replace(/[\\/:*?"<>|\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'video';
}

function pickDirectTarget(task) {
  if (task.targetPath) return task.targetPath;
  const base = `${sanitizeFileName(task.title)} [${task.videoId || 'douyin'}]`;
  let target = path.join(settings.downloadDir, `${base}.mp4`);
  let n = 1;
  while (fs.existsSync(target)) target = path.join(settings.downloadDir, `${base} (${n++}).mp4`);
  task.targetPath = target;
  return target;
}

/** 直链下载（抖音等）：支持 Range 断点续传、暂停/继续、多镜像重试 */
function startDirectDownload(task, entry) {
  fs.mkdirSync(settings.downloadDir, { recursive: true });
  const target = pickDirectTarget(task);
  const part = target + '.part';
  const urls = (entry.urls && entry.urls.length ? entry.urls.slice() : [entry.url]).filter(Boolean);
  const headers = { ...(entry.headers || {}) };
  task.proc = null;
  task.abort = null;
  task.status = 'downloading';
  task.error = '';
  task.speed = '';
  task.eta = '';
  task.startedAt = Date.now();
  emitTask(task);
  activeCount++;

  let start = 0;
  try { if (fs.existsSync(part)) start = fs.statSync(part).size; } catch {}
  let urlIdx = 0;
  let finished = false;
  const isAborted = () => task.cancelled || task.status === 'paused';

  const fail = (msg) => {
    if (finished || isAborted()) return;
    finished = true;
    task.status = 'error';
    task.error = msg || '下载失败';
    task.speed = '';
    task.eta = '';
    task.proc = null;
    task.abort = null;
    emitTask(task);
    flog(`task ${task.id} failed: ${task.error}`);
    finishSlot();
  };

  const done = () => {
    if (finished || isAborted()) return;
    finished = true;
    try {
      if (fs.existsSync(target)) {
        const base = target.replace(/\.mp4$/i, '');
        let n = 1;
        let alt = `${base} (${n}).mp4`;
        while (fs.existsSync(alt)) alt = `${base} (${++n}).mp4`;
        target = alt;
        task.targetPath = target;
      }
      fs.renameSync(part, target);
    } catch (e) {
      return fail('写入文件失败：' + e.message);
    }
    let size = 0;
    try { size = fs.statSync(target).size; } catch {}
    task.filePath = target;
    task.sizeText = size ? fmtBytes(size) : task.sizeText;
    task.status = 'done';
    task.percent = 100;
    task.speed = '';
    task.eta = '';
    task.proc = null;
    task.abort = null;
    emitTask(task);
    flog(`task ${task.id} done: ${target} (${size})`);
    addHistory(task);
    finishSlot();
  };

  const attempt = () => {
    if (finished || isAborted()) return;
    if (urlIdx >= urls.length) return fail('下载地址已失效，请重新解析后再下载');
    const u = urls[urlIdx];
    let mod;
    try { mod = new URL(u).protocol === 'http:' ? http : https; } catch { urlIdx++; return attempt(); }
    const reqHeaders = { ...headers };
    if (start > 0) reqHeaders.Range = `bytes=${start}-`;
    let gotResponse = false;
    const req = mod.get(u, { headers: reqHeaders, timeout: 30000 }, (res) => {
      gotResponse = true;
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        try { urls.push(new URL(res.headers.location, u).toString()); } catch {}
        urlIdx++;
        return attempt();
      }
      if (code !== 200 && code !== 206) {
        res.resume();
        if (code === 403 || code === 404 || code === 410 || code === 416) { urlIdx++; return attempt(); }
        return fail(`下载失败（HTTP ${code}）`);
      }
      const partial = code === 206;
      const append = partial && start > 0;
      if (!append) start = 0;
      let total = 0;
      if (partial) {
        const m = /bytes \d+-\d+\/(\d+)/.exec(res.headers['content-range'] || '');
        if (m) total = Number(m[1]) || 0;
      }
      if (!total) total = (Number(res.headers['content-length']) || 0) + (partial ? start : 0);
      if (total > 0) task.sizeText = fmtBytes(total);
      const ws = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
      let downloaded = start;
      let lastTick = Date.now();
      let lastBytes = downloaded;
      res.on('data', (chunk) => {
        downloaded += chunk.length;
        const now = Date.now();
        if (now - lastTick >= 400) {
          const sp = (downloaded - lastBytes) / ((now - lastTick) / 1000);
          task.speed = sp > 0 ? `${fmtBytes(sp)}/s` : '';
          if (total > 0) {
            task.percent = Math.min(99.9, Math.round((downloaded / total) * 1000) / 10);
            if (sp > 0) task.eta = formatEta(Math.max(1, Math.round((total - downloaded) / sp)));
          }
          lastTick = now;
          lastBytes = downloaded;
          emitTask(task);
        }
      });
      res.on('error', (e) => { try { ws.destroy(); } catch {} fail(e.message || '网络中断'); });
      ws.on('error', (e) => fail('写入文件失败：' + e.message));
      ws.on('finish', () => { ws.close(() => done()); });
      res.pipe(ws);
    });
    task.abort = () => { try { req.destroy(); } catch {} };
    req.on('timeout', () => { try { req.destroy(new Error('连接超时')); } catch {} });
    req.on('error', (err) => {
      if (isAborted()) return;
      if (gotResponse) return; // 响应阶段的错误交给 res/ws 处理
      urlIdx++;
      try { start = fs.existsSync(part) ? fs.statSync(part).size : 0; } catch { start = 0; }
      if (urlIdx < urls.length) return attempt();
      fail(err.message || '网络错误');
    });
  };
  attempt();
}

/** HLS(m3u8) 下载：用内置 ffmpeg 拉流并封装为 MP4（快手长视频等 HLS 流） */
function startHlsDownload(task, entry) {
  if (!fs.existsSync(FFMPEG)) {
    task.status = 'error';
    task.error = '缺少 ffmpeg，无法下载该视频';
    emitTask(task);
    finishSlot();
    return;
  }
  fs.mkdirSync(settings.downloadDir, { recursive: true });
  const target = pickDirectTarget(task);
  const tmp = `${target}.part.mp4`;
  const urls = (entry.urls && entry.urls.length ? entry.urls.slice() : [entry.url]).filter(Boolean);
  const hdrs = entry.headers || {};
  const ua = hdrs['User-Agent'] || hdrs['user-agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  const referer = hdrs.Referer || hdrs.referer || 'https://www.kuaishou.com/';
  const total = Number(entry.duration) || 0;

  task.proc = null;
  task.abort = null;
  task.status = 'downloading';
  task.percent = 0;
  task.speed = '';
  task.eta = '';
  task.error = '';
  task.startedAt = Date.now();
  emitTask(task);
  activeCount++;

  let idx = 0;
  let finished = false;
  const isAborted = () => task.cancelled || task.status === 'paused';
  const cleanupTmp = () => { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {} };

  const fail = (msg) => {
    if (finished || isAborted()) return;
    finished = true;
    task.status = 'error';
    task.error = msg || '下载失败';
    task.speed = '';
    task.eta = '';
    task.proc = null;
    task.abort = null;
    cleanupTmp();
    emitTask(task);
    flog(`task ${task.id} failed: ${task.error}`);
    finishSlot();
  };

  const done = () => {
    if (finished || isAborted()) return;
    finished = true;
    let outTarget = target;
    try {
      if (fs.existsSync(outTarget)) {
        const base = outTarget.replace(/\.mp4$/i, '');
        let n = 1;
        let alt = `${base} (${n}).mp4`;
        while (fs.existsSync(alt)) alt = `${base} (${++n}).mp4`;
        outTarget = alt;
        task.targetPath = outTarget;
      }
      fs.renameSync(tmp, outTarget);
    } catch (e) {
      return fail('写入文件失败：' + e.message);
    }
    let size = 0;
    try { size = fs.statSync(outTarget).size; } catch {}
    task.filePath = outTarget;
    task.sizeText = size ? fmtBytes(size) : task.sizeText;
    task.status = 'done';
    task.percent = 100;
    task.speed = '';
    task.eta = '';
    task.proc = null;
    task.abort = null;
    emitTask(task);
    flog(`task ${task.id} done: ${outTarget} (${size})`);
    addHistory(task);
    finishSlot();
  };

  const attempt = () => {
    if (finished || isAborted()) return;
    if (idx >= urls.length) return fail('下载地址已失效，请重新解析后再下载');
    const url = urls[idx];
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-user_agent', ua, '-referer', referer,
      '-progress', 'pipe:1', '-nostats',
      '-i', url,
      '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart',
      '-f', 'mp4', tmp
    ];
    const child = spawn(FFMPEG, args, { windowsHide: true });
    task.proc = child;
    task.abort = () => { try { child.kill(); } catch {} };
    let stderrTail = '';
    let lastTick = 0;
    let speedX = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        const m = /^out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
        if (m && total > 0) {
          const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
          const now = Date.now();
          if (now - lastTick >= 400) {
            lastTick = now;
            task.percent = Math.min(99.5, Math.round((sec / total) * 1000) / 10);
            const sp = parseFloat(speedX);
            if (sp > 0) {
              task.speed = `${sp.toFixed(2)}x`;
              task.eta = formatEta(Math.max(1, Math.round((total - sec) / sp)));
            }
            emitTask(task);
          }
        }
        const sm = /^speed=\s*([\d.]+)x/.exec(line);
        if (sm) speedX = sm[1];
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-400); });
    child.on('error', (err) => {
      if (isAborted() || finished) return;
      idx++;
      if (idx < urls.length) return attempt();
      fail(err.message || '启动 ffmpeg 失败');
    });
    child.on('close', (code) => {
      if (finished) return;
      if (isAborted()) { cleanupTmp(); return; }
      let size = 0;
      try { size = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0; } catch {}
      if (code === 0 && size > 0) return done();
      idx++;
      if (idx < urls.length) return attempt();
      const lastLine = (stderrTail || '').split(/\r?\n/).filter((l) => l.trim()).slice(-1)[0] || '';
      fail(`下载失败（ffmpeg 退出码 ${code}）${lastLine ? '：' + lastLine.slice(0, 120) : ''}`);
    });
  };
  attempt();
}

function finishSlot() {
  activeCount = Math.max(0, activeCount - 1);
  pumpQueue();
}

function pumpQueue() {
  const limit = Math.max(1, Math.min(6, Number(settings.concurrency) || 2));
  for (const task of tasks.values()) {
    if (activeCount >= limit) break;
    if (task.status === 'queued') startTaskProcess(task);
  }
  send('queue:stats', { active: activeCount, limit });
}

function addHistory(task) {
  const item = {
    id: crypto.randomUUID(),
    taskId: task.id,
    title: task.title,
    url: task.url,
    platform: task.platform,
    thumbnail: task.thumbnail,
    filePath: task.filePath || '',
    sizeText: task.sizeText || '',
    doneAt: new Date().toISOString()
  };
  history.unshift(item);
  saveHistory();
  send('history:updated', history.slice(0, 500));
}

/* ---------------------- 任务创建 / 局域网网页服务 ---------------------- */

function createTask(payload) {
  const url = String((payload && payload.url) || '').trim();
  if (!url) return { ok: false, error: '缺少链接' };
  const task = {
    id: crypto.randomUUID(),
    url,
    title: payload.title || '视频任务',
    thumbnail: payload.thumbnail || '',
    platform: payload.platform || '',
    videoId: payload.videoId || '',
    selector: payload.selector || 'best',
    sizeText: payload.sizeText || '',
    source: payload.source === 'web' ? 'web' : 'desktop',
    status: 'queued',
    percent: 0,
    speed: '',
    eta: '',
    filePath: '',
    error: '',
    createdAt: new Date().toISOString(),
    proc: null,
    cancelled: false
  };
  tasks.set(task.id, task);
  emitTask(task);
  pumpQueue();
  return { ok: true, id: task.id, task };
}

function cancelTaskById(id) {
  const t = tasks.get(id);
  if (!t) return false;
  t.cancelled = true;
  const hadHandle = !!(t.proc || t.abort);
  if (t.proc && t.proc.pid) killTree(t.proc.pid);
  if (t.abort) { try { t.abort(); } catch {} t.abort = null; }
  if (hadHandle) activeCount = Math.max(0, activeCount - 1);
  tasks.delete(id);
  send('task:removed', id);
  send('queue:stats', { active: activeCount, limit: settings.concurrency });
  pumpQueue();
  return true;
}

/** 手机端完整保存文件后：自动清理电脑上的临时文件（仅清理网页端发起的下载任务） */
function onWebFileDelivered(task) {
  if (!task || task.source !== 'web' || task.webSaved) return;
  const fp = task.filePath;
  if (fp) {
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch (e) {
      flog(`web cleanup fail: ${fp} -> ${e.message}`);
      return;
    }
  }
  task.webSaved = true;
  task.webSavedAt = new Date().toISOString();
  task.filePath = '';
  emitTask(task);
  const h = history.find((x) => x.taskId === task.id);
  if (h) {
    h.filePath = '';
    h.cleaned = true;
    saveHistory();
    send('history:updated', history.slice(0, 500));
  }
  flog(`web task ${task.id} saved to phone, temp cleaned: ${fp}`);
}

/** 局域网网页服务（手机远程下载） */
const lanServer = createLanServer({
  getSettings: () => settings,
  extractUrl: (raw) => extractUrl(raw),
  parseUrl: (url) => parseUrl(url),
  createTask: (payload) => createTask(payload),
  getTask: (id) => tasks.get(id) || null,
  listWebTasks: () => Array.from(tasks.values()).filter((t) => t.source === 'web'),
  cancelTask: (id) => cancelTaskById(id),
  onDelivered: (task) => onWebFileDelivered(task),
  brandName: () => BRAND.name,
  log: (msg) => flog(msg)
});

function broadcastLanState() {
  send('lan:state', lanServer.state());
}

async function setLanEnabled(enabled) {
  settings = { ...settings, lanEnabled: !!enabled };
  saveSettings();
  const st = settings.lanEnabled ? await lanServer.start() : await lanServer.stop();
  broadcastLanState();
  return st;
}

/* ------------------------------ 后台运行 / 托盘 ------------------------------ */

function setCloseBehavior(value) {
  const v = ['ask', 'background', 'quit'].includes(value) ? value : 'ask';
  if (settings.closeBehavior === v) return;
  settings.closeBehavior = v;
  saveSettings();
  rebuildTrayMenu();
}

function rebuildTrayMenu() {
  if (!tray) return;
  const radio = (label, value) => ({
    label,
    type: 'radio',
    checked: settings.closeBehavior === value,
    click: () => setCloseBehavior(value)
  });
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `打开 ${BRAND.name}`, click: showMainWindow },
    { type: 'separator' },
    { label: '关闭窗口时', submenu: [radio('每次询问', 'ask'), radio('后台运行', 'background'), radio('直接退出', 'quit')] },
    { type: 'separator' },
    { label: '退出程序', click: () => { quitting = true; app.quit(); } }
  ]));
}

function createTray() {
  if (tray) return tray;
  let img = nativeImage.createEmpty();
  const ico = path.join(__dirname, '..', 'assets', 'icon.ico');
  const png = path.join(__dirname, '..', 'assets', 'icon.png');
  try { if (fs.existsSync(ico)) img = nativeImage.createFromPath(ico); } catch {}
  if (img.isEmpty()) {
    try { if (fs.existsSync(png)) img = nativeImage.createFromPath(png); } catch {}
  }
  if (img.isEmpty()) {
    flog('创建系统托盘失败：未找到图标');
    return null;
  }
  if (process.platform === 'darwin' && img.getSize().height > 20) img = img.resize({ height: 20 });
  tray = new Tray(img);
  tray.setToolTip(`${BRAND.name} · 后台运行`);
  tray.on('double-click', showMainWindow);
  rebuildTrayMenu();
  return tray;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  send('app:visibility', true);
}

// 让渲染层弹出与界面风格一致的关闭确认框，并等待用户选择
function askCloseChoice() {
  return new Promise((resolve) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      resolve({ choice: 'quit', remember: false });
      return;
    }
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      pendingCloseResolve = null;
      if (timer) clearTimeout(timer);
      resolve(value && value.choice ? value : { choice: 'quit', remember: false });
    };
    pendingCloseResolve = finish;
    mainWindow.webContents.send('close:request');
    // 渲染层异常时兜底退出，避免卡死
    timer = setTimeout(() => finish({ choice: 'quit', remember: false }), 15000);
    timer.unref && timer.unref();
  });
}

async function handleWindowClose() {
  let choice = settings.closeBehavior;
  if (choice === 'ask') {
    const answer = await askCloseChoice();
    if (!answer.choice || answer.choice === 'cancel') return;
    choice = answer.choice;
    if (answer.remember) {
      settings.closeBehavior = choice;
      saveSettings();
      rebuildTrayMenu();
    }
  }
  if (choice === 'background') {
    // 抓取正在输入的草稿，随后销毁渲染窗口以释放 renderer/GPU 内存
    try {
      uiDraft = await mainWindow.webContents.executeJavaScript(`(function(){var u=document.getElementById('urlInput'),b=document.getElementById('batchInput');return {url:u?u.value:'',batch:b?b.value:''};})()`) || null;
    } catch { uiDraft = null; }
    try { mainWindow.destroy(); } catch {}
    mainWindow = null;
    if (process.platform === 'win32' && tray && typeof tray.displayBalloon === 'function') {
      try { tray.displayBalloon({ title: BRAND.name, content: '已后台运行，双击托盘图标重新打开窗口' }); } catch {}
    }
  } else {
    quitting = true;
    app.quit();
  }
}

/* ------------------------------ 应用启动 ------------------------------ */

function createWindow() {
  const iconPath = path.join(__dirname, '..', 'assets', 'icon.ico');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 1060,
    minHeight: 700,
    title: BRAND.name,
    backgroundColor: THEME_BG[settings.theme] || THEME_BG.dark,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: true,
      sandbox: false
    }
  });
  mainWindow.setMenuBarVisibility(false);
  try { mainWindow.webContents.setBackgroundThrottling(true); } catch {}
  // 从后台恢复：页面加载完成后回填销毁前暂存的输入草稿
  const draft = uiDraft;
  uiDraft = null;
  if (draft && (draft.url || draft.batch)) {
    mainWindow.webContents.once('did-finish-load', () => {
      try {
        mainWindow.webContents.executeJavaScript(`(function(){var u=document.getElementById('urlInput'),b=document.getElementById('batchInput');if(u&&${JSON.stringify(draft.url || '')})u.value=${JSON.stringify(draft.url || '')};if(b&&${JSON.stringify(draft.batch || '')})b.value=${JSON.stringify(draft.batch || '')};})()`);
      } catch {}
    });
  }
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // 点关闭按钮时按用户选择：后台运行 / 退出 / 每次询问（首次）
  mainWindow.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    handleWindowClose();
  });
}

// 冒烟测试使用独立 userData，避免与正在运行的正式实例抢单实例锁
if (process.env.SMOKE_TEST === '1') {
  try { app.setPath('userData', path.join(require('node:os').tmpdir(), 'vp-smoke-profile')); } catch {}
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) showMainWindow();
    else showMainWindow();
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    loadSettings();
    loadHistory();
    createWindow();
    createTray();

    // 局域网网页服务（手机远程下载）：按上次保存的开关状态自动启动
    if (settings.lanEnabled) {
      lanServer.start().then((st) => {
        flog(`lan startup: running=${st.running} port=${st.port} error=${st.error || ''}`);
        broadcastLanState();
      }).catch(() => {});
    }

    if (process.env.SMOKE_TEST === '1') {
      mainWindow.webContents.on('console-message', (_e, level, message) => {
        if (level >= 2) console.log('RENDERER_CONSOLE', level, message);
      });
      mainWindow.webContents.once('did-finish-load', async () => {
        try {
          await new Promise((r) => setTimeout(r, 2500));
          console.log('SMOKE_LAN_BOOT', JSON.stringify(lanServer.state()));
          const dom = await mainWindow.webContents.executeJavaScript(
            `JSON.stringify({
              title: document.title,
              tabs: document.querySelectorAll("[data-tab]").length,
              logoW: (document.querySelector("img.brand-logo") || {}).naturalWidth || 0,
              brandName: document.querySelector("#brandName").textContent,
              heroName: document.querySelector("#heroName").textContent,
              theme: document.documentElement.dataset.theme || "",
              themeBtnTitle: (document.querySelector("#btnTheme") || {}).title || "",
              author: document.querySelector("#brandAuthor").textContent,
              engine: document.querySelector("#statusEngine").textContent,
              ffmpeg: document.querySelector("#statusFfmpeg").textContent,
              dir: document.querySelector("#statusDir").textContent,
              queue: document.querySelector("#queueStats").textContent,
              platformTiles: document.querySelectorAll(".platform-tile").length,
              platformLinks: Array.from(document.querySelectorAll(".platform-tile")).filter((x) => /^https:\\/\\//.test(x.dataset.url || "") && x.title).map((x) => x.dataset.name),
              platformAllHidden: !document.querySelector("#platformAll") && !document.querySelector("#platformChips"),
              platformShown: (() => { const el = document.querySelector("#platformCard"); return !!el && !el.classList.contains("hidden"); })()
            })`
          );
          console.log('SMOKE_RESULT', dom);
          if (process.env.SMOKE_EVAL) {
            try {
              const r = await mainWindow.webContents.executeJavaScript(process.env.SMOKE_EVAL);
              console.log('SMOKE_EVAL_RESULT', typeof r === 'string' ? r : JSON.stringify(r));
            } catch (e) { console.log('SMOKE_EVAL_ERR', e && e.message); }
          }
          if (process.env.SMOKE_SCROLL_SEL) {
            await mainWindow.webContents.executeJavaScript(`(() => { const el = document.querySelector(${JSON.stringify(process.env.SMOKE_SCROLL_SEL)}); if (el) el.scrollIntoView({ block: 'start' }); return true; })()`);
            await new Promise((r) => setTimeout(r, 500));
          }
          if (process.env.SMOKE_SETTINGS) {
            try {
              await mainWindow.webContents.executeJavaScript(`(async () => {
                const q = (s) => document.querySelector(s);
                q('#btnSettings').click();
                await new Promise((r) => setTimeout(r, 1200));
              })()`);
              const sshot = await mainWindow.webContents.capturePage();
              fs.writeFileSync(process.env.SMOKE_SETTINGS, sshot.toPNG());
              const sinfo = await mainWindow.webContents.executeJavaScript(`JSON.stringify({
                modalShown: !document.querySelector('#settingsModal').classList.contains('hidden'),
                lanStatus: document.querySelector('#lanStatus').textContent,
                lanChecked: document.querySelector('#setLanEnabled').checked,
                lanUrls: Array.from(document.querySelectorAll('.lan-url')).map((x) => x.dataset.url),
                lanDir: document.querySelector('#setLanDir').value,
                lanCurrent: document.querySelector('#lanCurrentDir').textContent
              })`);
              console.log('SMOKE_SETTINGS', sinfo);
              await mainWindow.webContents.executeJavaScript(`document.querySelector('#btnSettings') && document.querySelectorAll('#settingsModal [data-close]').forEach((el) => el.click())`);
            } catch (e) { console.log('SMOKE_SETTINGS_ERR', e && e.message); }
          }
          if (process.env.SMOKE_SHOT) {
            try {
              const shot = await mainWindow.webContents.capturePage();
              fs.writeFileSync(process.env.SMOKE_SHOT, shot.toPNG());
              console.log('SMOKE_SHOT saved');
            } catch (e) { console.log('SMOKE_SHOT_ERR', e && e.message); }
          }
          if (process.env.SMOKE_UI === '1' && process.env.SMOKE_URL) {
            settings.downloadDir = path.join(app.getPath('temp'), 'vp-smoke-ui');
            const ui = await mainWindow.webContents.executeJavaScript(`(async () => {
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const q = (s) => document.querySelector(s);
              q('#urlInput').value = ${JSON.stringify(process.env.SMOKE_URL)};
              q('#btnParse').click();
              const t0 = Date.now();
              while (Date.now() - t0 < 90000) {
                if (!q('#resultCard').classList.contains('hidden')) break;
                if (!q('#parseError').classList.contains('hidden')) break;
                await sleep(300);
              }
              const out = {
                cardShown: !q('#resultCard').classList.contains('hidden'),
                parseError: q('#parseError').textContent,
                title: q('#resTitle').textContent,
                downloadBtn: q('#btnDownload').textContent.trim(),
                fmtCount: document.querySelectorAll('input[name=fmt]').length,
                thumbW: (q('#resThumb') || {}).naturalWidth || 0
              };
              if (out.cardShown) {
                q('#btnDownload').click();
                const t1 = Date.now();
                while (Date.now() - t1 < 150000) {
                  const t = q('.task');
                  if (t && /(done|error)/.test(t.className)) break;
                  await sleep(400);
                }
                const t = q('.task');
                out.taskClass = t ? t.className : 'none';
                out.taskText = t ? t.innerText.replace(/\s+/g, ' ').slice(0, 160) : '';
                out.historyCount = document.querySelectorAll('.history-item').length;
              }
              return JSON.stringify(out);
            })()`);
            console.log('SMOKE_UI', ui);
          }
          if (process.env.SMOKE_URL && process.env.SMOKE_UI !== '1') {
            try {
              const p = await parseUrl(process.env.SMOKE_URL);
              console.log('SMOKE_PARSE', JSON.stringify({
                title: p.title, uploader: p.uploader, platform: p.extractor, duration: p.duration,
                videos: p.videos.slice(0, 4).map((v) => `${v.label} | ${v.selector} | ${v.sizeText}`),
                audios: p.audios.slice(0, 3).map((v) => `${v.label} | ${v.selector} | ${v.sizeText}`)
              }));
              if (process.env.SMOKE_DOWNLOAD === '1') {
                settings.downloadDir = path.join(app.getPath('temp'), 'vp-smoke-download');
                const t = {
                  id: 'smoke-task', url: process.env.SMOKE_URL, videoId: p.id, title: p.title, thumbnail: p.thumbnail,
                  platform: p.extractor, selector: p.videos.length ? p.videos[p.videos.length - 1].selector : p.bestSelector,
                  sizeText: '', status: 'queued', percent: 0, speed: '', eta: '', filePath: '', error: '',
                  createdAt: new Date().toISOString(), proc: null, cancelled: false
                };
                tasks.set(t.id, t);
                startTaskProcess(t);
                const t0 = Date.now();
                const progressSamples = [];
                let lastPct = -1;
                while (t.status !== 'done' && t.status !== 'error' && Date.now() - t0 < 180000) {
                  await new Promise((r) => setTimeout(r, 500));
                  if (t.percent !== lastPct) {
                    lastPct = t.percent;
                    if (progressSamples.length < 30) progressSamples.push(t.percent);
                  }
                }
                console.log('SMOKE_PROGRESS', JSON.stringify(progressSamples));
                console.log('SMOKE_DOWNLOAD', JSON.stringify({ status: t.status, percent: t.percent, error: t.error, filePath: t.filePath, exists: t.filePath ? fs.existsSync(t.filePath) : false, size: t.filePath && fs.existsSync(t.filePath) ? fs.statSync(t.filePath).size : 0 }));
              }
            } catch (e) {
              console.log('SMOKE_PARSE_ERR', e && e.message);
            }
          }
          if (process.env.SMOKE_LAN === '1') {
            try {
              const st = await lanServer.start();
              console.log('SMOKE_LAN_STATE', JSON.stringify(st));
              const base = `http://127.0.0.1:${st.port}`;
              const pageRes = await fetch(base + '/');
              const pageHtml = await pageRes.text();
              let iconInfo = { status: 0, type: '', bytes: 0, png: '' };
              try {
                const iconRes = await fetch(base + '/icon.png');
                const iconBuf = Buffer.from(await iconRes.arrayBuffer());
                iconInfo = { status: iconRes.status, type: iconRes.headers.get('content-type') || '', bytes: iconBuf.length, png: iconBuf.slice(0, 8).toString('hex') };
              } catch (e) { iconInfo.err = String(e && e.message); }
              console.log('SMOKE_LAN_PAGE', JSON.stringify({ status: pageRes.status, hasTitle: pageHtml.includes('手机远程下载'), hasApp: pageHtml.includes(BRAND.name), hasLogoImg: pageHtml.includes('class="logo" id="logo" src="/icon.png"'), hasFavicon: pageHtml.includes('rel="icon"'), icon: iconInfo }));
              if (process.env.SMOKE_URL) {
                settings.downloadDir = path.join(app.getPath('temp'), 'vp-smoke-lan');
                const pr = await fetch(base + '/api/parse', {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ text: '分享链接 ' + process.env.SMOKE_URL + ' 复制打开' })
                }).then((r) => r.json());
                if (!pr.ok) throw new Error('lan parse: ' + pr.error);
                console.log('SMOKE_LAN_PARSE', JSON.stringify({ title: pr.data.title, thumb: pr.data.thumbnail.slice(0, 40), formats: pr.data.videos.map((v) => `${v.label} | ${v.sizeText}`) }));
                const pick = pr.data.videos.find((v) => v.vcodec === 'h264') || pr.data.videos[pr.data.videos.length - 1];
                const cr = await fetch(base + '/api/tasks', {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ token: pr.token, selector: pick.selector })
                }).then((r) => r.json());
                if (!cr.ok) throw new Error('lan create: ' + cr.error);
                let view = null;
                const t0 = Date.now();
                while (Date.now() - t0 < 180000) {
                  const lr = await fetch(base + '/api/tasks').then((r) => r.json());
                  view = (lr.tasks || []).find((x) => x.id === cr.taskId);
                  if (view && (view.status === 'done' || view.status === 'error')) break;
                  await new Promise((r) => setTimeout(r, 500));
                }
                console.log('SMOKE_LAN_TASK', JSON.stringify(view));
                if (view && view.canSave) {
                  const dl = await fetch(base + '/api/download?id=' + encodeURIComponent(view.id));
                  const buf = Buffer.from(await dl.arrayBuffer());
                  await new Promise((r) => setTimeout(r, 400));
                  const task = tasks.get(view.id);
                  const lr2 = await fetch(base + '/api/tasks').then((r) => r.json());
                  const v2 = (lr2.tasks || []).find((x) => x.id === view.id);
                  console.log('SMOKE_LAN_DOWNLOAD', JSON.stringify({
                    http: dl.status, cd: dl.headers.get('content-disposition'), bytes: buf.length,
                    saved: v2 && v2.saved, canSave: v2 && v2.canSave, filePath: task && task.filePath,
                    dirFiles: fs.existsSync(settings.downloadDir) ? fs.readdirSync(settings.downloadDir) : []
                  }));
                  // 再次请求应提示已清理
                  const again = await fetch(base + '/api/download?id=' + encodeURIComponent(view.id));
                  console.log('SMOKE_LAN_AFTER', JSON.stringify({ http: again.status, body: await again.text() }));
                }
              }
              if (process.env.SMOKE_LAN_TOGGLE === '1') {
                const off = await setLanEnabled(false);
                let reachable = false;
                try {
                  const r = await fetch(`http://127.0.0.1:${st.port}/`, { signal: AbortSignal.timeout(1500) });
                  reachable = r.ok;
                } catch {}
                let savedOff = null;
                try { savedOff = JSON.parse(fs.readFileSync(userFile('settings.json'), 'utf8')).lanEnabled; } catch {}
                const on = await setLanEnabled(true);
                console.log('SMOKE_LAN_TOGGLE', JSON.stringify({ offRunning: off.running, reachableAfterOff: reachable, savedOff, onRunning: on.running, onPort: on.port }));
              }
              if (process.env.SMOKE_SHOT_LAN) {
                try {
                  const lanWin = new BrowserWindow({ width: 420, height: 860, show: false, webPreferences: { offscreen: true } });
                  await lanWin.loadURL(`http://127.0.0.1:${st.port}/`);
                  await new Promise((r) => setTimeout(r, 1000));
                  const shot0 = await lanWin.webContents.capturePage();
                  fs.writeFileSync(process.env.SMOKE_SHOT_LAN, shot0.toPNG());
                  console.log('SMOKE_SHOT_LAN saved');
                  if (process.env.SMOKE_LAN_UI === '1' && process.env.SMOKE_URL) {
                    settings.downloadDir = path.join(app.getPath('temp'), 'vp-smoke-lan-ui');
                    const res = await lanWin.webContents.executeJavaScript(`(async () => {
                      const q = (s) => document.querySelector(s);
                      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                      q('#linkInput').value = ${JSON.stringify(process.env.SMOKE_URL)};
                      q('#btnParse').click();
                      let t0 = Date.now();
                      while (Date.now() - t0 < 90000) {
                        if (!q('#resultCard').classList.contains('hidden')) break;
                        if (!q('#parseError').classList.contains('hidden')) break;
                        await sleep(300);
                      }
                      const out = {
                        cardShown: !q('#resultCard').classList.contains('hidden'),
                        err: q('#parseError').textContent,
                        title: q('#resTitle').textContent,
                        fmtCount: document.querySelectorAll('input[name=fmt]').length,
                        btnText: q('#btnStart').textContent.trim(),
                        thumbW: q('#resThumb').naturalWidth || 0
                      };
                      if (out.cardShown) {
                        q('#btnStart').click();
                        t0 = Date.now();
                        while (Date.now() - t0 < 150000) {
                          if (q('.btn-save') || q('.task.error')) break;
                          await sleep(400);
                        }
                        const save = q('.btn-save');
                        out.saveShown = !!save;
                        out.saveHref = save ? save.getAttribute('href') : '';
                        out.taskText = q('.task') ? q('.task').innerText.replace(/\\s+/g, ' ').slice(0, 160) : '';
                      }
                      return JSON.stringify(out);
                    })()`);
                    console.log('SMOKE_LAN_UI', res);
                    const shot1 = await lanWin.webContents.capturePage();
                    fs.writeFileSync(process.env.SMOKE_SHOT_LAN.replace(/\.png$/i, '-result.png'), shot1.toPNG());
                    console.log('SMOKE_SHOT_LAN_RESULT saved');
                  }
                  lanWin.destroy();
                } catch (e) { console.log('SMOKE_SHOT_LAN_ERR', e && e.message); }
              }
            } catch (e) {
              console.log('SMOKE_LAN_ERR', e && e.message);
            }
          }
          if (process.env.SMOKE_CLOSE === '1') {
            try {
              // 强制回到 ask，避免上次测试持久化的 background 让 close() 立即销毁窗口
              settings.closeBehavior = 'ask';
              const initial = settings.closeBehavior;
              const visibleBefore = mainWindow.isVisible();
              mainWindow.close();
              await new Promise((r) => setTimeout(r, 350));
              if (process.env.SMOKE_CLOSE_SHOT) {
                const shot = await mainWindow.webContents.capturePage();
                fs.writeFileSync(process.env.SMOKE_CLOSE_SHOT, shot.toPNG());
                console.log('SMOKE_CLOSE_SHOT saved');
              }
              // 模拟用户在自定义弹窗中勾选「记住」并点击「后台运行」
              await mainWindow.webContents.executeJavaScript(`(async () => {
                const c = document.querySelector('#closeRemember');
                if (c) c.checked = true;
                return window.api.app.closeChoice('background', true);
              })()`);
              await new Promise((r) => setTimeout(r, 800));
              let saved = '';
              try { saved = JSON.parse(fs.readFileSync(userFile('settings.json'), 'utf8')).closeBehavior; } catch {}
              const destroyedAfterBg = !mainWindow || mainWindow.isDestroyed();
              if (process.env.SMOKE_BG_MEASURE === '1') {
                // 内存测量：保持后台态（窗口已销毁），不恢复、不退出
                console.log('SMOKE_BG_STATE', JSON.stringify({ destroyedAfterBg, tray: !!tray, quitting }));
                return;
              }
              // 验证从后台恢复：窗口销毁后 showMainWindow 应重建窗口
              showMainWindow();
              await new Promise((r) => setTimeout(r, 1200));
              const restored = !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
              let draftRestored = '';
              try {
                draftRestored = await mainWindow.webContents.executeJavaScript(`(function(){var u=document.getElementById('urlInput');return u?u.value:'';})()`);
              } catch {}
              console.log('SMOKE_CLOSE', JSON.stringify({
                initial, visibleBefore, destroyedAfterBg, restored, draftRestored,
                visibleAfter: mainWindow && !mainWindow.isDestroyed() ? mainWindow.isVisible() : false,
                tray: !!tray, quitting, saved
              }));
            } catch (e) { console.log('SMOKE_CLOSE_ERR', e && e.message); }
          }
        } catch (e) {
          console.log('SMOKE_ERROR', e && e.message);
        }
        if (process.env.SMOKE_BG_MEASURE !== '1') setTimeout(() => app.quit(), 300);
      });
    }
  });

  app.on('before-quit', () => {
    quitting = true;
    try { if (tray) { tray.destroy(); tray = null; } } catch {}
    lanServer.stop().catch(() => {});
  });

  app.on('window-all-closed', () => {
    // 后台运行：渲染窗口被销毁但程序需继续（下载任务 / 局域网服务照常）
    if (!quitting && tray) return;
    for (const t of tasks.values()) {
      if (t.proc && t.proc.pid) killTree(t.proc.pid);
    }
    lanServer.stop().catch(() => {});
    if (process.platform !== 'darwin') app.quit();
  });
}

/* ------------------------------- IPC ------------------------------- */

let platformListCache = null;

/** 读取 yt-dlp 支持的全部提取器（按 yt-dlp 版本缓存到 userData/extractors.json） */
async function getAllPlatforms() {
  const ver = await runCapture(YTDLP, ['--version'], 15000);
  const version = ver.code === 0 ? ver.stdout.trim() : '';
  if (platformListCache && platformListCache.version === version) return platformListCache;
  try {
    const cached = JSON.parse(fs.readFileSync(userFile('extractors.json'), 'utf8'));
    if (cached && cached.version === version && Array.isArray(cached.names) && cached.names.length) {
      platformListCache = cached;
      return cached;
    }
  } catch {}
  const r = await runCapture(YTDLP, ['--ignore-config', '--no-color', '--list-extractors'], 30000);
  const names = r.code === 0
    ? r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  platformListCache = { version, names };
  if (names.length) {
    try { fs.writeFileSync(userFile('extractors.json'), JSON.stringify(platformListCache), 'utf8'); } catch {}
  }
  return platformListCache;
}

ipcMain.handle('platforms:list', async () => {
  try {
    const r = await getAllPlatforms();
    return { ok: true, version: r.version, names: r.names };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), names: [] };
  }
});

// 渲染层自定义关闭确认框的选择结果
ipcMain.handle('close:choice', async (_e, payload) => {
  if (pendingCloseResolve) pendingCloseResolve(payload || { choice: 'quit', remember: false });
  return { ok: true };
});

ipcMain.handle('app:getInfo', async () => {
  const ver = await runCapture(YTDLP, ['--version'], 15000);
  let ffmpegOk = false;
  try {
    const r = await runCapture(FFMPEG, ['-version'], 15000);
    ffmpegOk = r.code === 0;
  } catch {}
  return {
    name: BRAND.name,
    author: BRAND.author,
    repoUrl: BRAND.repoUrl,
    version: BRAND.version,
    downloadDir: settings.downloadDir,
    cookiesFile: settings.cookiesFile,
    concurrency: settings.concurrency,
    closeBehavior: settings.closeBehavior,
    theme: settings.theme === 'light' ? 'light' : 'dark',
    lanEnabled: settings.lanEnabled !== false,
    lanPort: settings.lanPort,
    lan: lanServer.state(),
    ytdlpVersion: ver.code === 0 ? ver.stdout.trim() : '',
    ffmpegOk,
    tasks: Array.from(tasks.values()).map(publicTask)
  };
});

function compareVersions(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

// 从 GitHub 仓库 releases/latest 读取最新版本信息（含安装包 asset 直链）
async function githubLatestRelease() {
  const m = String(BRAND.repoUrl || '').match(/github\.com\/([^/]+)\/([^/]+)/i);
  if (!m) return null;
  const api = `https://api.github.com/repos/${m[1]}/${m[2]}/releases/latest`;
  const res = await fetch(api, {
    signal: AbortSignal.timeout(15000),
    headers: { 'User-Agent': `${BRAND.name}/${BRAND.version}`, 'Accept': 'application/vnd.github+json' }
  });
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
  const d = await res.json();
  const latest = String((d && d.tag_name) || '').replace(/^v/i, '');
  let downloadUrl = '', assetName = '', assetSize = 0;
  for (const a of (d && d.assets) || []) {
    if (/\.(exe|msi)$/i.test(a.name || '')) {
      downloadUrl = a.browser_download_url || '';
      assetName = a.name || '';
      assetSize = Number(a.size) || 0;
      break;
    }
  }
  return { latest, url: (d && d.html_url) || '', notes: (d && d.body) || '', downloadUrl, assetName, assetSize };
}

// 应用自身版本检查：优先 brand.json.updateUrl（自定义 JSON 源），否则走 GitHub Releases API
ipcMain.handle('app:checkUpdate', async () => {
  const current = BRAND.version;
  if (UPDATE_URL) {
    try {
      const res = await fetch(UPDATE_URL, {
        signal: AbortSignal.timeout(10000),
        headers: { 'User-Agent': `${BRAND.name}/${current}` }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const latest = String((data && data.version) || '').replace(/^v/i, '');
      if (!latest) throw new Error('更新源未返回版本号');
      return {
        ok: true, current, latest, configured: true,
        upToDate: compareVersions(current, latest) >= 0,
        url: (data && data.url) || '',
        notes: (data && data.notes) || '',
        downloadUrl: (data && data.downloadUrl) || '',
        assetName: (data && data.assetName) || '',
        assetSize: Number(data && data.assetSize) || 0
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), current };
    }
  }
  try {
    const rel = await githubLatestRelease();
    if (!rel || !rel.latest) throw new Error('未获取到最新版本');
    return {
      ok: true, current, latest: rel.latest, configured: true, source: 'github',
      upToDate: compareVersions(current, rel.latest) >= 0,
      url: rel.url, notes: rel.notes,
      downloadUrl: rel.downloadUrl, assetName: rel.assetName, assetSize: rel.assetSize
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), current };
  }
});

// 下载更新安装包到「下载」目录，带进度事件 app:update-download-progress
ipcMain.handle('app:downloadUpdate', async (_e, url) => {
  try {
    if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false, error: '下载地址无效' };
    const { Readable } = require('node:stream');
    const { pipeline } = require('node:stream/promises');
    let name = decodeURIComponent(String(url).split('?')[0].split('/').pop() || '') || 'MzVA_setup.exe';
    name = name.replace(/[\\/:*?"<>|]/g, '_');
    const dir = app.getPath('downloads');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, name);
    const res = await fetch(url, {
      headers: { 'User-Agent': `${BRAND.name}/${BRAND.version}` },
      signal: AbortSignal.timeout(20 * 60 * 1000)
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') || 0);
    let received = 0;
    let lastPct = -1;
    const nodeStream = Readable.fromWeb(res.body);
    nodeStream.on('data', (c) => {
      received += c.length;
      const pct = total ? Math.floor(received / total * 100) : -1;
      if (pct !== lastPct && pct >= 0 && received % (1024 * 512) < c.length) {
        lastPct = pct;
        send('app:update-download-progress', { received, total, percent: pct });
      }
    });
    await pipeline(nodeStream, fs.createWriteStream(dest));
    send('app:update-download-progress', { received, total, percent: 100 });
    return { ok: true, path: dest, size: received };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// 运行已下载的安装包（Inno Setup 静默参数），随后退出本程序以便安装覆盖文件
ipcMain.handle('app:installUpdate', async (_e, installerPath) => {
  try {
    if (!installerPath || !fs.existsSync(installerPath)) return { ok: false, error: '安装包不存在' };
    const child = spawn(String(installerPath), ['/VERYSILENT', '/NORESTART', '/CLOSEAPPLICATIONS'], {
      detached: true, windowsHide: true, stdio: 'ignore'
    });
    child.unref();
    setTimeout(() => { try { app.quit(); } catch {} }, 1000);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

ipcMain.handle('settings:update', async (_e, patch) => {
  const next = { ...settings };
  if (patch && typeof patch.downloadDir === 'string' && patch.downloadDir.trim()) next.downloadDir = patch.downloadDir.trim();
  if (patch && typeof patch.cookiesFile === 'string') next.cookiesFile = patch.cookiesFile.trim();
  if (patch && patch.concurrency != null) next.concurrency = Math.max(1, Math.min(6, Number(patch.concurrency) || 2));
  if (patch && ['ask', 'background', 'quit'].includes(patch.closeBehavior)) next.closeBehavior = patch.closeBehavior;
  if (patch && (patch.theme === 'light' || patch.theme === 'dark')) next.theme = patch.theme;
  if (patch && patch.lanEnabled != null) next.lanEnabled = !!patch.lanEnabled;
  if (patch && patch.lanPort != null) next.lanPort = Math.max(1024, Math.min(65535, Number(patch.lanPort) || LAN_DEFAULT_PORT));
  const behaviorChanged = next.closeBehavior !== settings.closeBehavior;
  const themeChanged = next.theme !== settings.theme;
  const lanChanged = next.lanEnabled !== settings.lanEnabled || next.lanPort !== settings.lanPort;
  settings = next;
  saveSettings();
  if (behaviorChanged) rebuildTrayMenu();
  if (themeChanged && mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.setBackgroundColor(THEME_BG[settings.theme] || THEME_BG.dark); } catch {}
  }
  pumpQueue();
  if (lanChanged) {
    const st = settings.lanEnabled ? await lanServer.start() : await lanServer.stop();
    broadcastLanState();
    return { ...settings, lan: st };
  }
  return settings;
});

ipcMain.handle('lan:state', () => lanServer.state());

// 供 preload 同步读取初始主题，避免首帧闪白/闪黑
ipcMain.on('settings:theme', (e) => {
  e.returnValue = settings.theme === 'light' ? 'light' : 'dark';
});

ipcMain.handle('lan:setEnabled', async (_e, enabled) => setLanEnabled(!!enabled));

ipcMain.handle('dialog:pickDir', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择下载目录',
    defaultPath: settings.downloadDir,
    properties: ['openDirectory', 'createDirectory']
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog:pickFile', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择 cookies.txt',
    properties: ['openFile'],
    filters: [{ name: 'cookies.txt', extensions: ['txt'] }]
  });
  return r.canceled ? null : r.filePaths[0];
});

// 通用确认弹窗：返回 true 表示用户点了「确定/更新」
ipcMain.handle('dialog:confirm', async (_e, opts) => {
  const o = opts || {};
  const r = await dialog.showMessageBox(mainWindow, {
    type: o.type || 'question',
    buttons: o.buttons || ['取消', '确定'],
    defaultId: o.defaultId != null ? o.defaultId : 1,
    cancelId: o.cancelId != null ? o.cancelId : 0,
    title: o.title || '提示',
    message: o.message || '',
    detail: o.detail || '',
    noLink: true
  });
  return r.response === (o.confirmIndex != null ? o.confirmIndex : 1);
});

ipcMain.handle('parse:one', async (_e, url) => {
  try {
    return { ok: true, data: await parseUrl(url) };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
});

ipcMain.handle('parse:many', async (_e, inputs) => {
  const rawLines = (Array.isArray(inputs) ? inputs : []).map((u) => String(u).trim()).filter(Boolean);
  const list = rawLines.map((line) => ({ raw: line, url: extractUrl(line) })).filter((x) => x.url);
  if (!list.length) {
    return rawLines.map((line) => ({ ok: false, url: line, error: '未在文本中识别到 http 链接' }));
  }
  const results = [];
  for (let i = 0; i < list.length; i++) {
    send('batch:progress', { index: i, total: list.length, url: list[i].url });
    try {
      const data = await parseUrl(list[i].url);
      results.push({ ok: true, url: list[i].url, data });
    } catch (e) {
      results.push({ ok: false, url: list[i].url, error: String(e.message || e) });
    }
  }
  return results;
});

ipcMain.handle('task:start', (_e, payload) => {
  const r = createTask({ ...(payload || {}), source: 'desktop' });
  return r.ok ? { ok: true, id: r.id } : { ok: false, error: r.error };
});

ipcMain.handle('task:pause', (_e, id) => {
  const t = tasks.get(id);
  if (!t) return false;
  if (t.status === 'downloading' || t.status === 'queued' || t.status === 'merging') {
    const hadHandle = !!(t.proc || t.abort);
    t.status = 'paused';
    if (t.proc && t.proc.pid) killTree(t.proc.pid);
    if (t.abort) { try { t.abort(); } catch {} t.abort = null; }
    if (hadHandle) activeCount = Math.max(0, activeCount - 1);
    emitTask(t);
    send('queue:stats', { active: activeCount, limit: settings.concurrency });
  }
  return true;
});

ipcMain.handle('task:resume', (_e, id) => {
  const t = tasks.get(id);
  if (!t) return false;
  if (t.status === 'paused' || t.status === 'error') {
    t.status = 'queued';
    t.error = '';
    emitTask(t);
    pumpQueue();
  }
  return true;
});

ipcMain.handle('task:cancel', (_e, id) => cancelTaskById(id));

ipcMain.handle('task:clearDone', () => {
  for (const [id, t] of Array.from(tasks.entries())) {
    if (t.status === 'done' || t.status === 'error') {
      tasks.delete(id);
      send('task:removed', id);
    }
  }
  return true;
});

ipcMain.handle('history:list', () => history.slice(0, 500));

ipcMain.handle('history:delete', (_e, id) => {
  history = history.filter((h) => h.id !== id);
  saveHistory();
  return history;
});

ipcMain.handle('history:open', async (_e, id) => {
  const h = history.find((x) => x.id === id);
  if (h && h.filePath && fs.existsSync(h.filePath)) {
    await shell.openPath(h.filePath);
    return true;
  }
  return false;
});

ipcMain.handle('history:reveal', (_e, id) => {
  const h = history.find((x) => x.id === id);
  if (h && h.filePath) {
    shell.showItemInFolder(h.filePath);
    return true;
  }
  return false;
});

ipcMain.handle('shell:openPath', async (_e, p) => {
  if (!p) return false;
  await shell.openPath(p);
  return true;
});

ipcMain.handle('shell:openDownloadDir', async () => {
  fs.mkdirSync(settings.downloadDir, { recursive: true });
  await shell.openPath(settings.downloadDir);
  return true;
});

ipcMain.handle('shell:openExternal', async (_e, url) => {
  if (/^https?:\/\//i.test(String(url || ''))) await shell.openExternal(url);
  return true;
});

ipcMain.handle('clipboard:read', () => clipboard.readText());

ipcMain.handle('image:fetch', async (_e, url) => {
  try {
    if (!/^https?:\/\//i.test(String(url || ''))) return '';
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36', Referer: 'https://www.douyin.com/' },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return '';
    const type = res.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 6 * 1024 * 1024) return '';
    return `data:${type.split(';')[0]};base64,${buf.toString('base64')}`;
  } catch {
    return '';
  }
});

// 仅检查 yt-dlp 是否有新版本：本地 --version 对比 GitHub releases/latest 的 tag，不执行更新
ipcMain.handle('ytdlp:checkUpdate', async () => {
  try {
    const ver = await runCapture(YTDLP, ['--version'], 15000);
    const current = ver.code === 0 ? ver.stdout.trim() : '';
    if (!current) throw new Error('无法读取本地 yt-dlp 版本');
    const res = await fetch('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', {
      signal: AbortSignal.timeout(15000),
      headers: { 'User-Agent': `${BRAND.name}/${BRAND.version}`, 'Accept': 'application/vnd.github+json' }
    });
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
    const d = await res.json();
    const latest = String((d && d.tag_name) || '').replace(/^v/i, '').trim();
    if (!latest) throw new Error('未获取到 yt-dlp 最新版本');
    return {
      ok: true, current, latest,
      upToDate: compareVersions(current, latest) >= 0,
      url: (d && d.html_url) || 'https://github.com/yt-dlp/yt-dlp/releases/latest'
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

ipcMain.handle('ytdlp:update', async () => {
  return new Promise((resolve) => {
    let out = '';
    // yt-dlp -U 需要访问 GitHub，走系统代理以提升国内成功率
    const child = spawn(YTDLP, ['-U'], { windowsHide: true, env: youtubeEnv() });
    const push = (d) => {
      const s = d.toString('utf8');
      out += s;
      send('ytdlp:update-log', s);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (e) => resolve({ ok: false, message: String(e.message || e) }));
    child.on('close', (code) => resolve({ ok: code === 0, message: out.trim().split(/\r?\n/).slice(-2).join(' ') }));
  });
});
