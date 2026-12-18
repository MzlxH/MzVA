'use strict';

/**
 * 局域网网页服务（手机远程下载）
 *
 * - 纯 Node http 服务，默认监听 0.0.0.0:18999，手机与电脑在同一 Wi-Fi / 局域网即可访问
 * - 手机网页：粘贴链接 → 解析 → 选择画质 → 电脑端自动下载（复用桌面端任务队列）
 * - 下载完成后在手机上点「保存到手机」，服务端流式把文件发给手机；
 *   手机完整接收后，电脑上的临时文件自动清理（仅针对网页端发起的任务，桌面端任务不受影响）
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const DEFAULT_PORT = 18999;
const PORT_TRIES = 20;
const MAX_BODY = 256 * 1024;
const PAGE_FILE = path.join(__dirname, 'lan-page.html');
const ICON_FILE = path.join(__dirname, '..', 'assets', 'icon.png');
let iconCache = null;
function readIcon() {
  if (iconCache) return iconCache;
  try {
    iconCache = fs.readFileSync(ICON_FILE);
  } catch {
    iconCache = null;
  }
  return iconCache;
}

const MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ts': 'video/mp2t',
  '.flv': 'video/x-flv',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav'
};

const VIRTUAL_ADAPTER_RE = /(vmware|virtualbox|vbox|hyper-?v|vethernet|wsl|docker|loopback|tap[-_ ]?windows|^tap|^tun\d|^wg\d|wireguard|openvpn|zerotier|tailscale|bluetooth|radmin|hamachi|clash|mihomo|sing-?box|utun|meta)/i;

function isPrivateLan(ip) {
  const p = ip.split('.').map((n) => parseInt(n, 10));
  if (p.length !== 4 || p.some((n) => !Number.isFinite(n))) return 0;
  if (p[0] === 192 && p[1] === 168) return 3;
  if (p[0] === 10) return 2;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return 2;
  return 1;
}

/** 获取电脑当前的局域网 IPv4 地址（物理网卡优先，过滤虚拟网卡与 169.254 链路本地地址） */
function lanAddresses() {
  const all = [];
  const ifs = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifs || {})) {
    for (const ni of list || []) {
      if (!ni || ni.family !== 'IPv4' || ni.internal) continue;
      const ip = String(ni.address || '');
      if (!ip || ip.startsWith('169.254.')) continue;
      all.push({ name, address: ip, virtual: VIRTUAL_ADAPTER_RE.test(name) || isPrivateLan(ip) === 1 });
    }
  }
  const physical = all.filter((x) => !x.virtual);
  const use = physical.length ? physical : all;
  const seen = new Set();
  return use
    .filter((x) => (seen.has(x.address) ? false : (seen.add(x.address), true)))
    .sort((a, b) => isPrivateLan(b.address) - isPrivateLan(a.address) || a.address.localeCompare(b.address))
    .map((x) => ({ name: x.name, address: x.address }));
}

function lanUrls(port) {
  const p = Number(port) || DEFAULT_PORT;
  const list = lanAddresses().map((x) => ({ ...x, url: `http://${x.address}:${p}` }));
  if (!list.length) list.push({ name: '本机', address: '127.0.0.1', url: `http://127.0.0.1:${p}` });
  return list;
}

function sendJson(res, code, obj) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求内容过大'));
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('请求格式错误')); }
    });
    req.on('error', (e) => reject(e));
  });
}

function encodeRFC5987(s) {
  return encodeURIComponent(String(s)).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function asciiFileName(name) {
  const ext = path.extname(name);
  const base = path.basename(name, ext).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').slice(0, 80) || 'video';
  return base + ext.replace(/[^\x20-\x7e]/g, '');
}

/** 记录已完整发送给手机的文件字节区间，判断是否已覆盖整个文件 */
function trackDeliveredRange(task, start, end, size) {
  if (!Array.isArray(task._webRanges)) task._webRanges = [];
  task._webRanges.push([start, end]);
  const sorted = task._webRanges.slice().sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  task._webRanges = merged;
  return merged.length === 1 && merged[0][0] === 0 && merged[0][1] >= size - 1;
}

/**
 * @param {object} ctx
 * @param {() => any} ctx.getSettings 读取当前设置（含 downloadDir / lanEnabled / lanPort）
 * @param {(raw: string) => string} ctx.extractUrl 从文本中提取链接
 * @param {(url: string) => Promise<any>} ctx.parseUrl 解析视频
 * @param {(payload: any) => { ok: boolean, id?: string, error?: string }} ctx.createTask 创建下载任务
 * @param {(id: string) => any} ctx.getTask 获取任务对象
 * @param {() => any[]} ctx.listWebTasks 列出网页端创建的任务
 * @param {(id: string) => boolean} ctx.cancelTask 取消并移除任务
 * @param {(task: any) => void} ctx.onDelivered 手机完整保存文件后的清理回调
 * @param {() => string} ctx.brandName 软件名
 * @param {(...args: any[]) => void} ctx.log 日志
 */
function createLanServer(ctx) {
  let server = null;
  let port = 0;
  let starting = null;
  let lastError = '';
  /** token -> { data, at } 解析结果缓存，手机端下单只传 token + selector，避免信任客户端字段 */
  const parseCache = new Map();

  function desiredPort() {
    const n = Number(ctx.getSettings().lanPort) || DEFAULT_PORT;
    return Math.max(1024, Math.min(65535, Math.round(n)));
  }

  function state() {
    const s = ctx.getSettings();
    const p = port || desiredPort();
    return {
      enabled: s.lanEnabled !== false,
      running: !!(server && server.listening),
      port: p,
      urls: lanUrls(p),
      downloadDir: s.downloadDir || '',
      error: lastError
    };
  }

  async function start() {
    if (server && server.listening) return state();
    if (starting) return starting;
    starting = (async () => {
      lastError = '';
      const base = desiredPort();
      const maxPort = Math.min(65535, base + PORT_TRIES);
      for (let p = base; p <= maxPort; p++) {
        const srv = http.createServer((req, res) => {
          handleRequest(req, res).catch((e) => {
            ctx.log(`lan request error: ${e && e.message ? e.message : e}`);
            try { sendJson(res, 500, { ok: false, error: '服务器内部错误' }); } catch {}
          });
        });
        try {
          await new Promise((resolve, reject) => {
            const onErr = (e) => { srv.removeListener('listening', onOk); reject(e); };
            const onOk = () => { srv.removeListener('error', onErr); resolve(); };
            srv.once('error', onErr);
            srv.once('listening', onOk);
            srv.listen(p, '0.0.0.0');
          });
          srv.on('error', (e) => {
            lastError = String((e && e.message) || e);
            ctx.log(`lan server error: ${lastError}`);
          });
          srv.keepAliveTimeout = 5000;
          server = srv;
          port = p;
          ctx.log(`lan server started on 0.0.0.0:${p}`);
          return state();
        } catch (e) {
          try { srv.close(); } catch {}
          if (e && e.code === 'EADDRINUSE') continue;
          lastError = String((e && e.message) || e);
          ctx.log(`lan server start fail: ${lastError}`);
          return state();
        }
      }
      lastError = `端口 ${base}~${maxPort} 均被占用`;
      ctx.log(`lan server start fail: ${lastError}`);
      return state();
    })();
    try { return await starting; } finally { starting = null; }
  }

  async function stop() {
    const srv = server;
    server = null;
    port = 0;
    if (!srv) return state();
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try { srv.close(finish); } catch { finish(); }
      try { if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); } catch {}
      setTimeout(finish, 800);
    });
    ctx.log('lan server stopped');
    return state();
  }

  /* ------------------------------ 路由 ------------------------------ */

  async function handleRequest(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const method = String(req.method || 'GET').toUpperCase();
    let u;
    try { u = new URL(req.url || '/', 'http://localhost'); } catch { return sendJson(res, 400, { ok: false, error: '无效请求' }); }
    const pathname = u.pathname;

    if (method === 'GET' || method === 'HEAD') {
      if (pathname === '/' || pathname === '/index.html') return servePage(req, res);
      if (pathname === '/icon.png' || pathname === '/favicon.ico' || pathname === '/apple-touch-icon.png') return serveIcon(req, res);
      if (pathname === '/api/state') return sendJson(res, 200, { ok: true, app: { name: ctx.brandName() }, downloadDir: ctx.getSettings().downloadDir || '', tasks: listWebTasks() });
      if (pathname === '/api/tasks') return sendJson(res, 200, { ok: true, tasks: listWebTasks() });
      if (pathname === '/api/download') return handleDownload(req, res, u);
      if (pathname === '/api/thumb') return handleThumb(req, res, u);
      return sendJson(res, 404, { ok: false, error: '接口不存在' });
    }

    if (method === 'POST') {
      if (pathname === '/api/parse') return handleParse(req, res);
      if (pathname === '/api/tasks') return handleCreateTask(req, res);
      const m = /^\/api\/tasks\/([A-Za-z0-9-]{8,64})\/cancel$/.exec(pathname);
      if (m) {
        const ok = ctx.cancelTask(m[1]);
        return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: '任务不存在' });
      }
      return sendJson(res, 404, { ok: false, error: '接口不存在' });
    }

    return sendJson(res, 405, { ok: false, error: '不支持的请求方式' });
  }

  function serveIcon(req, res) {
    const buf = readIcon();
    if (!buf) {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': buf.length,
      'Cache-Control': 'public, max-age=86400'
    });
    if (req.method === 'HEAD') return res.end();
    res.end(buf);
  }

  function servePage(req, res) {
    let html;
    try {
      html = fs.readFileSync(PAGE_FILE, 'utf8');
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: '网页文件缺失' });
    }
    html = html.replace(/\{\{APP_NAME\}\}/g, ctx.brandName() || 'Video Parser');
    const body = Buffer.from(html, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-cache'
    });
    if (req.method === 'HEAD') return res.end();
    res.end(body);
  }

  function listWebTasks() {
    const list = (ctx.listWebTasks() || []).slice();
    list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return list.map((t) => {
      const hasFile = !!(t.status === 'done' && t.filePath && fs.existsSync(t.filePath));
      return {
        id: t.id,
        title: t.title || '视频任务',
        platform: t.platform || '',
        status: t.status,
        percent: Math.max(0, Math.min(100, Number(t.percent) || 0)),
        speed: t.speed || '',
        eta: t.eta || '',
        sizeText: t.sizeText || '',
        error: t.error || '',
        fileName: hasFile ? path.basename(t.filePath) : '',
        canSave: hasFile,
        saved: !!t.webSaved,
        savedAt: t.webSavedAt || '',
        createdAt: t.createdAt || ''
      };
    });
  }

  async function handleParse(req, res) {
    let body;
    try { body = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message || '请求格式错误' }); }
    const raw = String((body && (body.url || body.text)) || '').trim();
    const url = ctx.extractUrl(raw);
    if (!url) return sendJson(res, 200, { ok: false, error: '未识别到链接：请粘贴包含 http 链接的分享文本，或直接粘贴视频链接' });
    let data;
    try {
      data = await ctx.parseUrl(url);
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: String((e && e.message) || e || '解析失败') });
    }
    const token = crypto.randomUUID().replace(/-/g, '');
    parseCache.set(token, { data, at: Date.now() });
    while (parseCache.size > 40) parseCache.delete(parseCache.keys().next().value);
    const thumb = data.thumbnail ? `/api/thumb?u=${encodeURIComponent(data.thumbnail)}` : '';
    const fmt = (f) => ({
      selector: f.selector,
      label: f.label || '',
      sizeText: f.sizeText || '',
      vcodec: f.vcodec || '',
      acodec: f.acodec || '',
      height: Number(f.height) || 0,
      kind: f.kind || 'video'
    });
    return sendJson(res, 200, {
      ok: true,
      token,
      data: {
        id: data.id || '',
        title: data.title || '未命名视频',
        uploader: data.uploader || '',
        duration: Number(data.duration) || 0,
        extractor: data.extractor || '',
        webpageUrl: data.webpageUrl || url,
        thumbnail: thumb,
        viewCount: Number(data.viewCount) || 0,
        likeCount: Number(data.likeCount) || 0,
        bestSelector: data.bestSelector || '',
        videos: (data.videos || []).map(fmt),
        audios: (data.audios || []).map(fmt)
      }
    });
  }

  async function handleCreateTask(req, res) {
    let body;
    try { body = await readJson(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message || '请求格式错误' }); }
    const token = String((body && body.token) || '');
    const selector = String((body && body.selector) || '').trim();
    const entry = parseCache.get(token);
    if (!entry) return sendJson(res, 200, { ok: false, error: '解析结果已过期，请重新解析' });
    if (!selector || selector.length > 160 || /[\s\u0000-\u001f]/.test(selector)) {
      return sendJson(res, 200, { ok: false, error: '请选择下载画质' });
    }
    const data = entry.data;
    const all = [...(data.videos || []), ...(data.audios || [])];
    const fmt = all.find((f) => f.selector === selector) || (selector === data.bestSelector ? { selector, sizeText: '' } : null);
    if (!fmt) return sendJson(res, 200, { ok: false, error: '所选画质已失效，请重新解析' });
    const r = ctx.createTask({
      url: data.webpageUrl,
      videoId: data.id,
      title: data.title,
      thumbnail: data.thumbnail,
      platform: data.extractor,
      selector,
      sizeText: fmt.sizeText || '',
      source: 'web'
    });
    if (!r || !r.ok) return sendJson(res, 200, { ok: false, error: (r && r.error) || '创建下载任务失败' });
    const task = ctx.getTask(r.id);
    const view = task ? listWebTasks().find((x) => x.id === task.id) : null;
    return sendJson(res, 200, { ok: true, taskId: r.id, task: view });
  }

  async function handleThumb(req, res, u) {
    const target = u.searchParams.get('u') || '';
    if (!/^https?:\/\//i.test(target)) { res.writeHead(400); return res.end(); }
    try {
      const r = await fetch(target, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Referer: 'https://www.douyin.com/'
        },
        signal: AbortSignal.timeout(10000)
      });
      if (!r.ok) { res.writeHead(404); return res.end(); }
      const type = (r.headers.get('content-type') || 'image/jpeg').split(';')[0];
      if (!/^image\//i.test(type)) { res.writeHead(404); return res.end(); }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 8 * 1024 * 1024) { res.writeHead(413); return res.end(); }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=3600' });
      res.end(buf);
    } catch {
      try { res.writeHead(404); res.end(); } catch {}
    }
  }

  function handleDownload(req, res, u) {
    const id = u.searchParams.get('id') || '';
    const task = ctx.getTask(id);
    if (!task || task.source !== 'web') return sendJson(res, 404, { ok: false, error: '任务不存在' });
    if (task.status !== 'done' || !task.filePath || !fs.existsSync(task.filePath)) {
      return sendJson(res, 404, { ok: false, error: task.webSaved ? '文件已保存到手机，电脑临时文件已清理' : '文件不存在或尚未下载完成' });
    }
    const filePath = task.filePath;
    let stat;
    try { stat = fs.statSync(filePath); } catch { return sendJson(res, 404, { ok: false, error: '文件不存在' }); }
    const size = stat.size;
    if (!size) return sendJson(res, 404, { ok: false, error: '文件为空' });
    const name = path.basename(filePath);
    const mime = MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';

    let start = 0;
    let end = size - 1;
    let code = 200;
    const rangeHeader = String(req.headers.range || '').trim();
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (m && (m[1] !== '' || m[2] !== '')) {
      if (m[1] === '') {
        const n = parseInt(m[2], 10) || 0;
        start = Math.max(0, size - n);
      } else {
        start = parseInt(m[1], 10) || 0;
        end = m[2] !== '' ? Math.min(size - 1, parseInt(m[2], 10)) : size - 1;
      }
      if (start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      code = 206;
    }

    const headers = {
      'Content-Type': mime,
      'Content-Length': end - start + 1,
      'Content-Disposition': `attachment; filename="${asciiFileName(name)}"; filename*=UTF-8''${encodeRFC5987(name)}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store'
    };
    if (code === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(code, headers);
    if (req.method === 'HEAD') return res.end();

    const stream = fs.createReadStream(filePath, { start, end });
    let sent = 0;
    let aborted = false;
    res.on('close', () => {
      if (!res.writableFinished) {
        aborted = true;
        try { stream.destroy(); } catch {}
      }
    });
    stream.on('data', (c) => { sent += c.length; });
    stream.on('error', () => {
      aborted = true;
      try { res.destroy(); } catch {}
    });
    res.on('finish', () => {
      if (aborted) return;
      if (sent !== end - start + 1) return;
      try {
        const full = trackDeliveredRange(task, start, end, size);
        if (full) ctx.onDelivered(task);
      } catch (e) {
        ctx.log(`lan deliver error: ${(e && e.message) || e}`);
      }
    });
    stream.pipe(res);
  }

  return { start, stop, state };
}

module.exports = { createLanServer, lanAddresses, lanUrls, DEFAULT_PORT };
