'use strict';

/**
 * 抖音解析：用系统 Chrome/Edge 无头模式打开视频页，抓取页面自身请求到的
 * aweme detail 数据（含无水印播放地址）。不依赖 yt-dlp 的抖音 cookies。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');


let puppeteerPromise = null;
function loadPuppeteer() {
  // puppeteer-core 新版本为纯 ESM 包，Electron 30 的 CommonJS 主进程需用动态 import 加载
  if (!puppeteerPromise) puppeteerPromise = import('puppeteer-core').then((m) => m.default || m);
  return puppeteerPromise;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const REFERER = 'https://www.douyin.com/';

function findBrowser() {
  const home = os.homedir();
  const list = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(home, 'AppData', 'Local', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ];
  for (const p of list) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

function extractId(input) {
  const s = String(input || '');
  const patterns = [/\/video\/(\d{10,25})/, /modal_id=(\d{10,25})/, /\/note\/(\d{10,25})/, /\/share\/video\/(\d{10,25})/, /\/(\d{15,25})(?:\?|$|\/)/];
  for (const re of patterns) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return '';
}

async function resolveUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  let id = extractId(raw);
  if (id) return { id, url: `https://www.douyin.com/video/${id}` };
  // 短链（v.douyin.com / iesdouyin 分享页）跟随跳转拿 ID
  try {
    const res = await fetch(raw, { redirect: 'follow', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    id = extractId(res.url) || extractId(await res.text().catch(() => ''));
  } catch {}
  if (!id) throw new Error('无法从链接中识别抖音视频 ID，请使用完整的视频链接');
  return { id, url: `https://www.douyin.com/video/${id}` };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function extractFromPage(page, id) {
  try {
    return await page.evaluate((targetId) => {
      const found = [];
      const visit = (node, depth) => {
        if (!node || depth > 12 || found.length) return;
        if (typeof node !== 'object') return;
        if (node.video && (node.aweme_id || node.awemeId) && String(node.aweme_id || node.awemeId) === String(targetId)) {
          found.push(node);
          return;
        }
        if (Array.isArray(node)) { for (const x of node) visit(x, depth + 1); return; }
        for (const k of Object.keys(node)) {
          if (k === 'video' || k === 'aweme_detail') continue;
          visit(node[k], depth + 1);
          if (found.length) return;
        }
      };
      const rd = document.querySelector('#RENDER_DATA');
      if (rd && rd.textContent) {
        try { visit(JSON.parse(decodeURIComponent(rd.textContent)), 0); } catch {}
      }
      if (!found.length && window._ROUTER_DATA) {
        try { visit(JSON.parse(JSON.stringify(window._ROUTER_DATA)), 0); } catch {}
      }
      return found[0] || null;
    }, id);
  } catch {
    return null;
  }
}

function buildResult(detail, pageUrl) {
  const v = detail.video || {};
  const cands = [];
  const add = (pa, meta) => {
    if (!pa || !Array.isArray(pa.url_list) || !pa.url_list.length) return;
    const urls = pa.url_list.filter((u) => typeof u === 'string' && /^https?:\/\//.test(u));
    if (!urls.length) return;
    cands.push({
      urls,
      width: Number(pa.width || v.width) || 0,
      height: Number(pa.height || v.height) || 0,
      size: Number(pa.data_size || 0) || 0,
      bitrate: Number(meta.bitrate) || 0,
      codec: meta.codec || 'h264'
    });
  };
  for (const b of Array.isArray(v.bit_rate) ? v.bit_rate : []) {
    add(b.play_addr, { bitrate: b.bit_rate, codec: b.is_h265 ? 'hevc' : 'h264' });
  }
  add(v.play_addr_h264, { bitrate: v.play_addr_h264 && v.play_addr_h264.bit_rate, codec: 'h264' });
  add(v.play_addr_265, { bitrate: v.play_addr_265 && v.play_addr_265.bit_rate, codec: 'hevc' });
  add(v.play_addr, { bitrate: v.bit_rate, codec: v.is_h265 ? 'hevc' : 'h264' });

  // 同一分辨率只保留一个：优先 H.264（兼容性好），其次码率更高、体积更大
  const byHeight = new Map();
  for (const c of cands) {
    if (!c.height) continue;
    const key = String(c.height);
    const prev = byHeight.get(key);
    const score = (x) => (x.codec === 'h264' ? 1e7 : 0) + x.bitrate * 100 + x.size;
    if (!prev || score(c) > score(prev)) byHeight.set(key, c);
  }
  const videos = Array.from(byHeight.values())
    .sort((a, b) => b.height - a.height || b.bitrate - a.bitrate)
    .map((c) => ({
      id: '',
      ext: 'mp4',
      height: c.height,
      width: c.width,
      fps: 0,
      vcodec: c.codec === 'hevc' ? 'hevc' : 'h264',
      acodec: 'aac',
      hasAudio: true,
      kind: 'video',
      size: c.size,
      tbr: Math.round(c.bitrate / 1000),
      urls: c.urls,
      headers: { 'User-Agent': UA, Referer: REFERER, Accept: '*/*' },
      label: `${c.height}p · MP4`,
      sizeText: c.size ? fmtBytes(c.size) : '大小未知'
    }));

  const cover = (v.cover && v.cover.url_list && v.cover.url_list[0]) || (v.origin_cover && v.origin_cover.url_list && v.origin_cover.url_list[0]) || '';
  const author = detail.author || {};
  const stats = detail.statistics || {};
  return {
    id: String(detail.aweme_id || ''),
    title: String(detail.desc || '').trim() || '抖音视频',
    uploader: author.nickname || '',
    thumbnail: cover,
    duration: v.duration ? Math.round(Number(v.duration) / 1000) : 0,
    extractor: 'douyin',
    webpageUrl: pageUrl,
    viewCount: Number(stats.play_count) || 0,
    likeCount: Number(stats.digg_count) || 0,
    videos,
    audios: [],
    bestSelector: ''
  };
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

async function parseDouyin(rawUrl, opts = {}) {
  const puppeteer = await loadPuppeteer();
  const exe = findBrowser();
  if (!exe) {
    throw new Error('未检测到 Chrome 或 Edge 浏览器，抖音链接需要浏览器内核解析，请先安装 Chrome / Edge');
  }
  const { id, url } = await resolveUrl(rawUrl);
  const launchOpts = {
    headless: true,
    executablePath: exe,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
      '--mute-audio', '--window-size=1440,900', '--lang=zh-CN', '--disable-blink-features=AutomationControlled'
    ]
  };
  if (opts.userDataDir) {
    try { fs.mkdirSync(opts.userDataDir, { recursive: true }); launchOpts.userDataDir = opts.userDataDir; } catch {}
  }
  const browser = await puppeteer.launch(launchOpts);
  try {
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    await page.setViewport({ width: 1440, height: 900 });
    let detail = null;
    page.on('response', async (res) => {
      if (detail) return;
      const u = res.url();
      if (!/\/aweme\/v1\/web\/aweme\/detail/.test(u)) return;
      try {
        const json = await res.json();
        const d = json && (json.aweme_detail || (Array.isArray(json.aweme_list) && json.aweme_list[0]));
        if (d && d.video && (!d.aweme_id || String(d.aweme_id) === String(id))) detail = d;
      } catch {}
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    const deadline = Date.now() + 25000;
    while (!detail && Date.now() < deadline) {
      await sleep(500);
      if (!detail) detail = await extractFromPage(page, id);
    }
    if (!detail) throw new Error('抖音未返回视频数据，链接可能已失效或需要登录验证');
    const result = buildResult(detail, url);
    if (!result.videos.length) throw new Error('未获取到抖音视频播放地址');
    return result;
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { parseDouyin, findBrowser, extractId };
