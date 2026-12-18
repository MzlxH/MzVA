'use strict';

/**
 * 快手解析（纯 HTTP，无需浏览器）：
 * yt-dlp 没有内置快手提取器，桌面版 www.kuaishou.com 的 GraphQL 详情接口带滑块验证码，
 * 但移动端分享页 https://c.kuaishou.com/fw/photo/{id} 返回的 HTML 里内嵌了
 * window.INIT_STATE，包含视频的 manifest（多清晰度地址）、mainMvUrls、封面、作者等，
 * 这里直接抓取该页面并解析 INIT_STATE。
 * 下载由主进程内置直链下载器完成（支持 Range 续传、暂停/继续、多镜像重试）。
 */

const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const REFERER = 'https://www.kuaishou.com/';
const PAGE_HEADERS = {
  'User-Agent': MOBILE_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9'
};

function extractId(input) {
  const s = String(input || '');
  const patterns = [
    /\/short-video\/([A-Za-z0-9_-]{8,})/,
    /\/fw\/photo\/([A-Za-z0-9_-]{8,})/,
    /\/photo\/([A-Za-z0-9_-]{8,})/,
    /shareObjectId=([A-Za-z0-9_-]{8,})/,
    /[?&]photoId=([A-Za-z0-9_-]{8,})/,
    /kuaishou\.com\/f\/([A-Za-z0-9_-]{6,})/
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return '';
}

async function resolveUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  let id = extractId(raw);
  if (id && !/kuaishou\.com\/f\//.test(raw)) return { id, pageUrl: `https://c.kuaishou.com/fw/photo/${id}` };
  // 短链（v.kuaishou.com/xxxx、/f/xxxx 分享码）跟随跳转拿 ID
  try {
    const res = await fetch(raw, { redirect: 'follow', headers: PAGE_HEADERS, signal: AbortSignal.timeout(15000) });
    const finalUrl = res.url || '';
    let m = extractId(finalUrl);
    const body = await res.text().catch(() => '');
    if (!m) m = extractId(body);
    if (m) return { id: m, pageUrl: `https://c.kuaishou.com/fw/photo/${m}` };
  } catch {}
  throw new Error('无法从链接中识别快手视频 ID，请使用完整的视频链接');
}

/** 从 startBrace 处的 '{' 开始做括号配对（跳过字符串内容），返回完整 JSON 文本 */
function sliceJsonObject(text, startBrace) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startBrace; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(startBrace, i + 1);
    }
  }
  return '';
}

function extractInitState(html) {
  let from = 0;
  while (true) {
    const idx = html.indexOf('window.INIT_STATE', from);
    if (idx === -1) return null;
    from = idx + 10;
    const eq = html.indexOf('=', idx);
    if (eq === -1 || eq - idx > 60) continue;
    const b = html.indexOf('{', eq);
    if (b === -1 || b - eq > 40) continue;
    const jsonText = sliceJsonObject(html, b);
    if (!jsonText) continue;
    try { return JSON.parse(jsonText); } catch {}
  }
}

function findPhoto(node, depth = 0) {
  if (!node || depth > 16) return null;
  if (Array.isArray(node)) {
    for (const x of node) {
      const r = findPhoto(x, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof node !== 'object') return null;
  if (node.manifest && typeof node.manifest === 'object' && Array.isArray(node.manifest.adaptationSet)) return node;
  if (Array.isArray(node.mainMvUrls) && node.mainMvUrls.length && (node.caption != null || node.photoId != null)) return node;
  for (const k of Object.keys(node)) {
    const r = findPhoto(node[k], depth + 1);
    if (r) return r;
  }
  return null;
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function buildResult(photo, pageUrl, shortId) {
  const cands = [];

  const pushCand = (urls, meta) => {
    if (!urls.length) return;
    cands.push({
      urls,
      width: Number(meta.width) || 0,
      height: Number(meta.height) || 0,
      fps: Number(meta.fps) || 0,
      size: Number(meta.size) || 0,
      bitrate: Number(meta.bitrate) || 0,
      codec: meta.codec || 'h264',
      quality: meta.quality || '',
      hls: !!meta.hls
    });
  };

  const isHlsUrls = (urls) => urls.some((u) => /\.m3u8(\?|$)/i.test(u) || /\/hls[-_/]|video-hls/i.test(u));

  const addRep = (rep, codecHint) => {
    if (!rep) return;
    const urls = [];
    if (typeof rep.url === 'string' && /^https?:\/\//.test(rep.url)) urls.push(rep.url);
    for (const u of Array.isArray(rep.backupUrl) ? rep.backupUrl : []) {
      if (typeof u === 'string' && /^https?:\/\//.test(u) && !urls.includes(u)) urls.push(u);
    }
    const codec = codecHint || (/hvc|hevc|h265/i.test(String(rep.videoCodec || '')) ? 'hevc' : 'h264');
    pushCand(urls, { width: rep.width, height: rep.height, fps: rep.frameRate, size: rep.fileSize, bitrate: rep.avgBitrate, codec, quality: rep.qualityType, hls: isHlsUrls(urls) });
  };

  const manifest = photo.manifest;
  if (manifest && Array.isArray(manifest.adaptationSet)) {
    for (const aset of manifest.adaptationSet) {
      for (const rep of Array.isArray(aset.representation) ? aset.representation : []) addRep(rep);
    }
  }

  // 同一分辨率只保留一个：优先 H.264（兼容性好），其次码率更高、体积更大
  const byHeight = new Map();
  for (const c of cands) {
    if (!c.height) continue;
    const key = String(c.height);
    const prev = byHeight.get(key);
    const score = (x) => (x.codec === 'h264' ? 1e7 : 0) + x.bitrate * 100 + x.size;
    if (!prev || score(c) > score(prev)) byHeight.set(key, c);
  }
  let picked = Array.from(byHeight.values()).sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);

  // 没有任何带分辨率的清单时，退回 mainMvUrls（页面默认播放地址）
  if (!picked.length) {
    const urls = (Array.isArray(photo.mainMvUrls) ? photo.mainMvUrls : [])
      .map((x) => (x && typeof x === 'object' ? x.url : x))
      .filter((u) => typeof u === 'string' && /^https?:\/\//.test(u));
    if (urls.length) {
      picked = [{ urls: Array.from(new Set(urls)), width: photo.width, height: photo.height, fps: 0, size: 0, bitrate: 0, codec: 'h264', quality: '', hls: isHlsUrls(urls) }];
    }
  }

  const durSec = photo.duration ? Number(photo.duration) / 1000 : 0;
  const videos = picked.map((c) => ({
    id: '',
    ext: 'mp4',
    height: c.height,
    width: c.width,
    fps: c.fps,
    vcodec: c.codec === 'hevc' ? 'hevc' : 'h264',
    acodec: 'aac',
    hasAudio: true,
    kind: 'video',
    hls: !!c.hls,
    size: c.size || (c.bitrate && durSec ? Math.round((c.bitrate * 1000 / 8) * durSec) : 0),
    tbr: Math.round(c.bitrate),
    urls: c.urls,
    headers: { 'User-Agent': UA, Referer: REFERER, Accept: '*/*' },
    label: `${c.quality || (c.height ? `${Math.min(c.width || c.height, c.height)}p` : '默认画质')} · MP4${c.codec === 'hevc' ? ' (HEVC)' : ''}`,
    sizeText: fmtBytes(c.size || (c.bitrate && durSec ? Math.round((c.bitrate * 1000 / 8) * durSec) : 0)) || '大小未知'
  }));

  const covers = Array.isArray(photo.coverUrls) ? photo.coverUrls : [];
  const cover = covers.map((x) => (x && typeof x === 'object' ? x.url : x)).find((u) => typeof u === 'string' && /^https?:\/\//.test(u)) || '';
  return {
    id: String(shortId || photo.photoId || ''),
    title: String(photo.caption || '').trim() || '快手视频',
    uploader: String(photo.userName || '').trim(),
    thumbnail: cover,
    duration: photo.duration ? Math.round(Number(photo.duration) / 1000) : 0,
    extractor: 'kuaishou',
    webpageUrl: pageUrl,
    viewCount: Number(photo.viewCount) || 0,
    likeCount: Number(photo.likeCount) || 0,
    videos,
    audios: [],
    bestSelector: ''
  };
}

async function fetchPhoto(pageUrl) {
  const res = await fetch(pageUrl, { headers: PAGE_HEADERS, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`快手页面请求失败（HTTP ${res.status}）`);
  const html = await res.text();
  const state = extractInitState(html);
  if (!state) throw new Error('快手页面数据结构已变化，暂时无法解析，请稍后重试或更新软件');
  return findPhoto(state);
}

/** 校验取到的 photo 是否属于目标视频（播放地址里带 clientCacheKey=短视频ID），避免拿到推荐视频 */
function belongsTo(photo, shortId) {
  if (!shortId) return true;
  const urls = [];
  if (Array.isArray(photo.mainMvUrls)) for (const x of photo.mainMvUrls) urls.push(typeof x === 'string' ? x : x && x.url);
  const m = photo.manifest;
  if (m && Array.isArray(m.adaptationSet)) {
    for (const a of m.adaptationSet) for (const r of (a && a.representation) || []) urls.push(r && r.url);
  }
  return urls.some((u) => typeof u === 'string' && u.includes(shortId));
}

async function parseKuaishou(rawUrl) {
  const { id, pageUrl } = await resolveUrl(rawUrl);
  let photo = null;
  let lastErr = null;
  // 依次尝试移动端分享页与短链页（移动 UA 下会跳转到 m.gifshow.com/fw/photo/{id}）
  for (const u of [pageUrl, `https://www.kuaishou.com/short-video/${id}`]) {
    try {
      const p = await fetchPhoto(u);
      if (p && belongsTo(p, id)) { photo = p; break; }
      lastErr = new Error('快手返回了其他推荐视频，请稍后重试');
    } catch (e) {
      lastErr = e;
    }
  }
  if (!photo) throw lastErr || new Error('快手未返回视频数据，链接可能已失效或作品已删除');
  if (photo.singlePicture === true || photo.photoType === 2) {
    throw new Error('该快手作品是图文/图片，不是视频，暂不支持下载');
  }
  const result = buildResult(photo, `https://www.kuaishou.com/short-video/${id}`, id);
  if (!result.videos.length) throw new Error('未获取到快手视频播放地址');
  return result;
}

module.exports = { parseKuaishou, extractId };
