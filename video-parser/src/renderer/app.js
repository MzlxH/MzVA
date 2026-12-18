'use strict';

/* ------------------------------ 基础工具 ------------------------------ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const bridge = window.api;

const icon = (name) => `<svg><use href="#i-${name}"/></svg>`;

const escapeHtml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function fmtDuration(sec) {
  const n = Math.floor(Number(sec) || 0);
  if (n <= 0) return '';
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function fmtCount(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '';
  if (v >= 1e8) return `${(v / 1e8).toFixed(1)} 亿播放`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(1)} 万播放`;
  return `${v} 播放`;
}

function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 从分享文本 / 口令里提取 http(s) 链接（与主进程 extractUrl 规则保持一致） */
function extractUrlFromText(text) {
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

function platformLabel(key) {
  const k = String(key || '').toLowerCase();
  const map = {
    douyin: '抖音', bilibili: 'B站', kuaishou: '快手', xiaohongshu: '小红书', youtube: 'YouTube',
    instagram: 'Instagram', tiktok: 'TikTok', twitter: 'X', x: 'X', weibo: '微博', vimeo: 'Vimeo',
    generic: '通用解析', 'douyin:user': '抖音'
  };
  return map[k] || (key ? String(key) : '视频');
}

let toastTimer = null;
function toast(msg, type = 'info') {
  const wrap = $('#toastWrap');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icon(type === 'ok' ? 'check' : type === 'err' ? 'x' : 'info')}<span>${escapeHtml(msg)}</span>`;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s ease, transform .25s ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  }, 2800);
}

/* ------------------------------ 状态 ------------------------------ */

const state = {
  info: null,
  settings: { downloadDir: '', cookiesFile: '', concurrency: 2, closeBehavior: 'ask', theme: 'dark', lanEnabled: true, lanPort: 18999 },
  parsed: null,
  parsedSelector: null,
  batch: [],
  tasks: new Map(),
  history: [],
  concurrency: 2,
  lan: null
};

/* ------------------------------ 主题（浅色 / 暗色） ------------------------------ */

const THEME_META_COLOR = { dark: '#0b0a14', light: '#f3f4fb' };

function normalizeTheme(t) {
  return t === 'light' ? 'light' : 'dark';
}

function applyTheme(theme) {
  const t = normalizeTheme(theme);
  document.documentElement.dataset.theme = t;
  state.settings.theme = t;
  const btn = $('#btnTheme');
  if (btn) {
    const nextLabel = t === 'light' ? '切换到暗色模式' : '切换到浅色模式';
    btn.title = nextLabel;
    btn.setAttribute('aria-label', nextLabel);
    // 暗色下显示太阳（点击切浅色），浅色下显示月亮（点击切暗色）
    btn.innerHTML = icon(t === 'light' ? 'moon' : 'sun');
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_META_COLOR[t]);
}

async function toggleTheme() {
  const next = state.settings.theme === 'light' ? 'dark' : 'light';
  applyTheme(next);
  try {
    const res = await bridge.settings.update({ theme: next });
    if (res && res.theme) {
      state.settings.theme = normalizeTheme(res.theme);
      if (document.documentElement.dataset.theme !== state.settings.theme) applyTheme(state.settings.theme);
    }
  } catch {
    toast('主题设置保存失败', 'err');
  }
  toast(next === 'light' ? '已切换到浅色模式' : '已切换到暗色模式', 'ok');
}

/* ------------------------------ 品牌信息 ------------------------------ */

function applyBrand(info) {
  document.title = info.name;
  $('#brandName').textContent = info.name;
  $('#heroName').textContent = info.name;
  $('#aboutName').textContent = info.name;
  $('#brandVer').textContent = `v${info.version}`;
  $('#heroVer').textContent = `v${info.version}`;
  $('#aboutVer').textContent = `v${info.version}`;
  $('#brandAuthor').textContent = `by ${info.author}`;
  $('#aboutAuthor').textContent = `by ${info.author}`;
  $('#statusAuthor').textContent = `by ${info.author}`;
  $('#aboutCopy').textContent = `@2026 ${info.name}`;
  $('#aboutPageName').textContent = info.name;
  $('#aboutPageAuthor').textContent = `by ${info.author}`;
  $('#aboutPageVer').textContent = `v${info.version}`;
  $('#aboutPageDescName').textContent = info.name;
  $('#aboutPageAuthorRow').textContent = info.author;
  const repoBtn = $('#btnOpenRepo');
  if (repoBtn) {
    state.repoUrl = info.repoUrl || '';
    repoBtn.classList.toggle('hidden', !state.repoUrl);
    if (!repoBtn.dataset.bound) {
      repoBtn.dataset.bound = '1';
      repoBtn.addEventListener('click', async () => {
        if (state.repoUrl) { try { await bridge.shell.openExternal(state.repoUrl); } catch {} }
      });
    }
  }
  $('#aboutPageVerRow').textContent = `v${info.version}`;
  $('#aboutPageCopy').textContent = `@2026 ${info.name}`;
  document.querySelectorAll('.brand-logo, .about-logo').forEach((img) => { img.alt = `${info.name}图标`; });
}

/* ------------------------------ 标签切换 ------------------------------ */

function switchTab(tab) {
  $$('#tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab}`));
  if (tab === 'history') renderHistory();
  if (tab === 'batch') updateBatchFooter();
}

/* ------------------------------ 解析下载 ------------------------------ */

async function loadThumb(imgEl, url, fallbackWrap) {
  imgEl.removeAttribute('src');
  if (fallbackWrap) fallbackWrap.classList.remove('has-img');
  if (!url) return;
  const dataUrl = await bridge.image.fetch(url);
  if (dataUrl) {
    imgEl.src = dataUrl;
    if (fallbackWrap) fallbackWrap.classList.add('has-img');
  } else {
    imgEl.src = url;
  }
}

function setParseLoading(loading) {
  const btn = $('#btnParse');
  btn.disabled = loading;
  btn.innerHTML = loading ? `<svg class="spin"><use href="#i-refresh"/></svg><span>解析中…</span>` : `${icon('search')}<span>解析</span>`;
}

async function doParse() {
  const rawInput = $('#urlInput').value.trim();
  const errBox = $('#parseError');
  errBox.classList.add('hidden');
  if (!rawInput) {
    toast('请先粘贴视频链接或分享文本', 'err');
    $('#urlInput').focus();
    return;
  }
  const extracted = extractUrlFromText(rawInput);
  if (!extracted) {
    $('#resultCard').classList.add('hidden');
    const pc1 = $('#platformCard');
    if (pc1) pc1.classList.remove('hidden');
    errBox.textContent = '解析失败：未识别到链接。请粘贴包含 http 链接的分享文本（如抖音「分享 → 复制链接」的内容），或直接粘贴视频链接';
    errBox.classList.remove('hidden');
    return;
  }
  setParseLoading(true);
  try {
    const res = await bridge.parse.one(rawInput);
    if (!res.ok) {
      $('#resultCard').classList.add('hidden');
      const pc0 = $('#platformCard');
      if (pc0) pc0.classList.remove('hidden');
      errBox.textContent = `解析失败：${res.error || '未知错误'}`;
      errBox.classList.remove('hidden');
      return;
    }
    state.parsed = res.data;
    if (res.data.webpageUrl) $('#urlInput').value = res.data.webpageUrl;
    renderResult(res.data);
  } catch (e) {
    errBox.textContent = `解析失败：${e.message || e}`;
    errBox.classList.remove('hidden');
  } finally {
    setParseLoading(false);
  }
}

function fmtRowHtml(f, group) {
  const sub = [f.vcodec, f.acodec || (f.kind === 'audio' ? f.acodec : '')].filter(Boolean).join(' · ');
  return `
    <label class="fmt-row">
      <input type="radio" name="fmt" value="${escapeHtml(f.selector)}" data-label="${escapeHtml(f.label)}" data-size="${escapeHtml(f.sizeText)}" data-group="${group}">
      <span class="fmt-radio"></span>
      <span class="fmt-main">
        <span class="fmt-label">${escapeHtml(f.label)}</span>
        <span class="fmt-sub">${escapeHtml(sub || f.ext.toUpperCase())}</span>
      </span>
      <span class="fmt-size">${escapeHtml(f.sizeText)}</span>
    </label>`;
}

function renderResult(d) {
  const card = $('#resultCard');
  card.classList.remove('hidden');
  const pc = $('#platformCard');
  if (pc) pc.classList.add('hidden');
  $('#resTitle').textContent = d.title;
  $('#resTitle').title = d.title;
  $('#resDur').textContent = fmtDuration(d.duration);
  $('#resPlatform').textContent = platformLabel(d.extractor);
  $('#resPlatform').classList.add('accent');
  $('#resUploader').textContent = d.uploader ? `作者：${d.uploader}` : '';
  $('#resViews').textContent = fmtCount(d.viewCount);

  const thumb = $('#resThumb');
  thumb.removeAttribute('src');
  loadThumb(thumb, d.thumbnail, $('.thumb-wrap'));

  $('#videoFmts').innerHTML = d.videos.map((f) => fmtRowHtml(f, 'video')).join('') || '<p class="batch-meta">该链接未提供视频画质，请选择纯音频</p>';
  $('#audioFmts').innerHTML = d.audios.map((f) => fmtRowHtml(f, 'audio')).join('');
  $('#audioSection').classList.toggle('hidden', !d.audios.length);

  // 默认选中解析引擎推荐的最佳格式（如 H.264 兼容版），否则选第一个
  let def = d.bestSelector ? $(`input[name=fmt][value="${CSS.escape(d.bestSelector)}"]`) : null;
  if (!def) def = $('#videoFmts input[type=radio]') || $('#audioFmts input[type=radio]');
  if (def) def.checked = true;
  syncDownloadBtn();

  $$('input[name=fmt]').forEach((r) => r.addEventListener('change', syncDownloadBtn));
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function syncDownloadBtn() {
  const sel = $('input[name=fmt]:checked');
  const btn = $('#btnDownload');
  if (!sel) {
    btn.disabled = true;
    btn.innerHTML = `${icon('download')}<span>请选择画质</span>`;
    return;
  }
  btn.disabled = false;
  const size = sel.dataset.size && sel.dataset.size !== '大小未知' ? ` · ${sel.dataset.size}` : '';
  btn.innerHTML = `${icon('download')}<span>下载 ${escapeHtml(sel.dataset.label.split(' · ')[0])}${escapeHtml(size)}</span>`;
}

async function startDownloadFromResult() {
  const d = state.parsed;
  const sel = $('input[name=fmt]:checked');
  if (!d || !sel) return;
  const res = await bridge.task.start({
    url: d.webpageUrl,
    videoId: d.id,
    title: d.title,
    thumbnail: d.thumbnail,
    platform: d.extractor,
    selector: sel.value,
    sizeText: sel.dataset.size || ''
  });
  if (res.ok) {
    toast('已加入任务队列，正在下载…', 'ok');
  } else {
    toast(res.error || '创建任务失败', 'err');
  }
}

/* ------------------------------ 批量解析 ------------------------------ */

function parseBatchUrls() {
  return $('#batchInput').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

async function doBatchParse() {
  const lines = parseBatchUrls();
  const urls = lines.map((line) => extractUrlFromText(line)).filter(Boolean);
  if (!urls.length) {
    toast('未识别到链接：请每行粘贴一个视频链接或包含链接的分享文本', 'err');
    return;
  }
  const btn = $('#btnBatchParse');
  btn.disabled = true;
  btn.innerHTML = `<svg class="spin"><use href="#i-refresh"/></svg><span>解析中…</span>`;
  state.batch = [];
  $('#batchStatus').textContent = `共识别到 ${urls.length} 个链接，开始解析…`;
  renderBatch();

  const off = bridge.parse.onBatchProgress((p) => {
    $('#batchStatus').textContent = `正在解析第 ${p.index + 1} / ${p.total} 个…`;
  });
  try {
    const results = await bridge.parse.many(lines);
    state.batch = results.map((r, i) => ({
      key: `${Date.now()}-${i}`,
      url: r.url,
      ok: r.ok,
      data: r.ok ? r.data : null,
      error: r.ok ? '' : r.error,
      checked: r.ok,
      selector: r.ok ? r.data.bestSelector : ''
    }));
    const okCount = state.batch.filter((b) => b.ok).length;
    $('#batchStatus').textContent = `解析完成：成功 ${okCount} 个，失败 ${state.batch.length - okCount} 个`;
    renderBatch();
  } catch (e) {
    $('#batchStatus').textContent = `解析中断：${e.message || e}`;
  } finally {
    off && off();
    btn.disabled = false;
    btn.innerHTML = `${icon('search')}<span>解析全部</span>`;
  }
}

function renderBatch() {
  const wrap = $('#batchList');
  if (!state.batch.length) {
    wrap.innerHTML = '';
    updateBatchFooter();
    return;
  }
  wrap.innerHTML = state.batch.map((b, i) => {
    if (!b.ok) {
      return `
        <div class="card batch-item" data-idx="${i}">
          <input type="checkbox" disabled>
          <div class="batch-info">
            <div class="batch-title">解析失败</div>
            <div class="batch-url">${escapeHtml(b.url)}</div>
            <div class="batch-err">${escapeHtml(b.error || '未知错误')}</div>
          </div>
        </div>`;
    }
    const d = b.data;
    const opts = [...d.videos.map((f) => ({ selector: f.selector, label: f.label + (f.sizeText && f.sizeText !== '大小未知' ? ` · ${f.sizeText}` : '') })),
      ...d.audios.map((f) => ({ selector: f.selector, label: f.label + (f.sizeText && f.sizeText !== '大小未知' ? ` · ${f.sizeText}` : '') }))];
    return `
      <div class="card batch-item" data-idx="${i}">
        <input type="checkbox" data-role="check" ${b.checked ? 'checked' : ''}>
        <img class="batch-thumb" data-role="thumb" alt="" referrerpolicy="no-referrer">
        <div class="batch-info">
          <div class="batch-title" title="${escapeHtml(d.title)}">${escapeHtml(d.title)}</div>
          <div class="batch-meta">${escapeHtml(platformLabel(d.extractor))}${d.uploader ? ' · ' + escapeHtml(d.uploader) : ''}${d.duration ? ' · ' + fmtDuration(d.duration) : ''}</div>
          <div class="batch-url">${escapeHtml(b.url)}</div>
        </div>
        <select class="batch-select" data-role="quality">
          ${opts.map((o) => `<option value="${escapeHtml(o.selector)}" ${o.selector === b.selector ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
        </select>
      </div>`;
  }).join('');

  $$('#batchList .batch-item').forEach((el) => {
    const idx = Number(el.dataset.idx);
    const b = state.batch[idx];
    if (!b || !b.ok) return;
    loadThumb($('[data-role=thumb]', el), b.data.thumbnail);
    $('[data-role=check]', el).addEventListener('change', (e) => {
      b.checked = e.target.checked;
      updateBatchFooter();
    });
    $('[data-role=quality]', el).addEventListener('change', (e) => {
      b.selector = e.target.value;
    });
  });
  updateBatchFooter();
}

function updateBatchFooter() {
  const footer = $('#batchFooter');
  const selected = state.batch.filter((b) => b.ok && b.checked);
  footer.classList.toggle('hidden', !state.batch.some((b) => b.ok));
  $('#batchSelectedText').textContent = `已选 ${selected.length} 项`;
  $('#btnBatchDownload').disabled = selected.length === 0;
}

async function downloadBatchSelected() {
  const selected = state.batch.filter((b) => b.ok && b.checked);
  if (!selected.length) return;
  let ok = 0;
  for (const b of selected) {
    const res = await bridge.task.start({
      url: b.data.webpageUrl,
      videoId: b.data.id,
      title: b.data.title,
      thumbnail: b.data.thumbnail,
      platform: b.data.extractor,
      selector: b.selector,
      sizeText: ''
    });
    if (res.ok) ok++;
  }
  toast(`已添加 ${ok} 个下载任务`, 'ok');
}

/* ------------------------------ 任务队列 ------------------------------ */

const STATUS_TEXT = {
  queued: '排队中',
  downloading: '下载中',
  merging: '合并音视频中',
  paused: '已暂停',
  done: '已完成',
  error: '下载失败'
};

function taskActionsHtml(t) {
  const btns = [];
  if (t.status === 'downloading' || t.status === 'merging') {
    btns.push(`<button class="task-btn" data-act="pause" title="暂停">${icon('pause')}</button>`);
    btns.push(`<button class="task-btn danger" data-act="cancel" title="取消">${icon('x')}</button>`);
  } else if (t.status === 'queued') {
    btns.push(`<button class="task-btn danger" data-act="cancel" title="取消">${icon('x')}</button>`);
  } else if (t.status === 'paused' || t.status === 'error') {
    btns.push(`<button class="task-btn" data-act="resume" title="继续">${icon('play')}</button>`);
    btns.push(`<button class="task-btn danger" data-act="cancel" title="移除">${icon('x')}</button>`);
  } else if (t.status === 'done') {
    if (!t.webSaved) {
      btns.push(`<button class="task-btn" data-act="open" title="打开文件">${icon('play')}</button>`);
      btns.push(`<button class="task-btn" data-act="reveal" title="打开所在目录">${icon('folder')}</button>`);
    }
    btns.push(`<button class="task-btn danger" data-act="cancel" title="移除记录">${icon('x')}</button>`);
  }
  return btns.join('');
}

function renderTask(t) {
  const list = $('#taskList');
  let el = list.querySelector(`[data-task="${t.id}"]`);
  const pct = Math.max(0, Math.min(100, Number(t.percent) || 0));
  const statusChanged = !el || el.dataset.status !== t.status;
  if (!el) {
    // 结构只创建一次；进度更新只改文本与宽度，避免每 400ms 重建 DOM 和重复绑定事件
    el = document.createElement('div');
    el.dataset.task = t.id;
    el.dataset.status = t.status;
    el.className = `task ${t.status}`;
    el.innerHTML = `
      <div class="task-top">
        <span class="task-title"></span>
        <div class="task-btns"></div>
      </div>
      <div class="progress"><i></i></div>
      <div class="task-meta"><span class="st"></span><span class="task-right"></span></div>
      <div class="task-sub"></div>
    `;
    list.prepend(el);
  }
  if (statusChanged) {
    el.className = `task ${t.status}`;
    el.dataset.status = t.status;
    el.querySelector('.task-btns').innerHTML = taskActionsHtml(t);
  }
  const titleEl = el.querySelector('.task-title');
  titleEl.textContent = t.title || '视频任务';
  titleEl.title = t.title || '';
  el.querySelector('.progress i').style.width = `${pct}%`;
  const stEl = el.querySelector('.st');
  if (t.status === 'downloading') stEl.textContent = `${pct.toFixed(1)}%`;
  else if (t.status === 'error') stEl.textContent = t.error || STATUS_TEXT.error;
  else stEl.textContent = STATUS_TEXT[t.status] || t.status;
  stEl.title = t.error || '';
  const right = t.status === 'downloading' ? [t.speed, t.eta ? `剩余 ${t.eta}` : ''].filter(Boolean).join(' · ') : '';
  el.querySelector('.task-right').textContent = right;
  const subEl = el.querySelector('.task-sub');
  if (t.status === 'error') {
    subEl.classList.add('hidden');
  } else {
    subEl.classList.remove('hidden');
    const sizeInfo = t.sizeText && t.sizeText !== '大小未知' ? ` · ${t.sizeText}` : '';
    const subParts = [t.platform ? platformLabel(t.platform) : '', t.source === 'web' ? '手机远程下载' : '', t.webSaved ? '已保存到手机' : ''].filter(Boolean).join(' · ');
    subEl.textContent = `${subParts}${sizeInfo}`;
  }
  updateQueueHeader();
}

function updateQueueHeader() {
  const all = Array.from(state.tasks.values());
  $('#queueCount').textContent = String(all.length);
  $('#queueEmpty').classList.toggle('hidden', all.length > 0);
  const active = all.filter((t) => t.status === 'downloading' || t.status === 'merging').length;
  const queued = all.filter((t) => t.status === 'queued').length;
  $('#queueStats').textContent = `并发 ${active}/${state.concurrency} · ${queued ? `排队 ${queued} 个` : '空闲'}`;
}

function onTaskUpdate(t) {
  state.tasks.set(t.id, { ...(state.tasks.get(t.id) || {}), ...t });
  renderTask(state.tasks.get(t.id));
}

function onTaskRemoved(id) {
  state.tasks.delete(id);
  const el = $(`[data-task="${id}"]`);
  if (el) el.remove();
  updateQueueHeader();
}

/* ------------------------------ 下载历史 ------------------------------ */

function renderHistory() {
  const wrap = $('#historyList');
  if (!state.history.length) {
    wrap.innerHTML = `
      <div class="card empty-state">
        ${icon('inbox')}
        <b>还没有下载记录</b>
        <span>完成一次视频下载后，记录会自动出现在这里</span>
      </div>`;
    return;
  }
  wrap.innerHTML = state.history.map((h) => `
    <div class="card history-item" data-id="${escapeHtml(h.id)}">
      <img class="history-thumb" data-role="thumb" alt="" referrerpolicy="no-referrer">
      <div class="history-info">
        <div class="history-title" title="${escapeHtml(h.title)}">${escapeHtml(h.title)}</div>
        <div class="history-meta">
          <span>${escapeHtml(platformLabel(h.platform))}</span>
          <span>${escapeHtml(fmtTime(h.doneAt))}</span>
          ${h.sizeText ? `<span>${escapeHtml(h.sizeText)}</span>` : ''}
        </div>
      </div>
      <div class="history-actions">
        <button class="mini-btn" data-act="open">打开</button>
        <button class="mini-btn" data-act="reveal">目录</button>
        <button class="mini-btn" data-act="delete">删除</button>
      </div>
    </div>`).join('');

  $$('#historyList .history-item').forEach((el) => {
    const id = el.dataset.id;
    const h = state.history.find((x) => x.id === id);
    if (h) loadThumb($('[data-role=thumb]', el), h.thumbnail);
    el.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.act;
        if (act === 'open') {
          const ok = await bridge.history.open(id);
          if (!ok) toast('文件已被移动或删除', 'err');
        } else if (act === 'reveal') {
          const ok = await bridge.history.reveal(id);
          if (!ok) toast('文件已被移动或删除', 'err');
        } else if (act === 'delete') {
          state.history = await bridge.history.remove(id);
          renderHistory();
          toast('已删除记录', 'ok');
        }
      });
    });
  });
}

/* ------------------------------ 设置 ------------------------------ */

function renderLanState(lan) {
  if (!lan) return;
  state.lan = lan;
  const st = $('#lanStatus');
  const urlsBox = $('#lanUrls');
  if (!st || !urlsBox) return;
  $('#setLanEnabled').checked = !!lan.enabled;
  if (!lan.running) {
    st.className = `lan-status ${lan.error ? 'err' : 'off'}`;
    st.textContent = lan.error ? '启动失败' : '已停止';
    urlsBox.classList.add('off');
    urlsBox.innerHTML = `<div class="lan-empty">${escapeHtml(lan.error ? `网页服务启动失败：${lan.error}` : '网页服务已关闭，打开上方开关即可用手机访问')}</div>`;
  } else {
    st.className = 'lan-status';
    st.textContent = '运行中';
    urlsBox.classList.remove('off');
    const urls = lan.urls || [];
    urlsBox.innerHTML = urls.map((u) => `
      <div class="lan-url" data-url="${escapeHtml(u.url)}" title="点击复制地址">
        <span class="lan-url-text">${escapeHtml(u.url)}</span>
        <span class="lan-url-side"><small>${escapeHtml(u.name || '')}</small><span class="copy-hint">点击复制</span></span>
      </div>`).join('') || '<div class="lan-empty">未检测到局域网连接</div>';
  }
  $('#lanCurrentDir').textContent = lan.downloadDir || state.settings.downloadDir || '';
}

async function refreshLanState() {
  try {
    const lan = await bridge.lan.state();
    renderLanState(lan);
  } catch {}
}

function openSettings() {
  $('#setDir').value = state.settings.downloadDir || '';
  $('#setLanDir').value = state.settings.downloadDir || '';
  $('#lanCurrentDir').textContent = state.settings.downloadDir || '';
  $('#setCookies').value = state.settings.cookiesFile || '';
  $('#setConcurrency').value = String(state.settings.concurrency || 2);
  $('#setCloseBehavior').value = state.settings.closeBehavior || 'ask';
  $('#setLanEnabled').checked = state.settings.lanEnabled !== false;
  const info = state.info || {};
  $('#settingsModal').classList.remove('hidden');
  refreshLanState();
}

function closeSettings() {
  $('#settingsModal').classList.add('hidden');
}

async function saveSettings() {
  const patch = {
    downloadDir: $('#setDir').value.trim() || $('#setLanDir').value.trim(),
    cookiesFile: $('#setCookies').value.trim(),
    concurrency: Number($('#setConcurrency').value) || 2,
    closeBehavior: $('#setCloseBehavior').value,
    lanEnabled: $('#setLanEnabled').checked
  };
  const res = await bridge.settings.update(patch);
  state.settings = { ...state.settings, ...res };
  state.concurrency = state.settings.concurrency;
  applySettingsToUi();
  if (res.lan) renderLanState(res.lan); else refreshLanState();
  closeSettings();
  toast('设置已保存', 'ok');
}

async function saveLanDir() {
  const dir = $('#setLanDir').value.trim();
  if (!dir) {
    toast('请先选择下载目录', 'err');
    return;
  }
  const btn = $('#btnLanSaveDir');
  btn.disabled = true;
  try {
    const res = await bridge.settings.update({ downloadDir: dir });
    state.settings = { ...state.settings, ...res };
    $('#setDir').value = state.settings.downloadDir;
    $('#setLanDir').value = state.settings.downloadDir;
    applySettingsToUi();
    if (res.lan) renderLanState(res.lan); else refreshLanState();
    toast('保存位置已更新', 'ok');
  } catch (e) {
    toast(`保存失败：${e.message || e}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

function applySettingsToUi() {
  $('#statusDir').textContent = `下载目录：${state.settings.downloadDir}`;
  $('#statusDir').title = state.settings.downloadDir;
  if ($('#aboutPageDir')) $('#aboutPageDir').textContent = state.settings.downloadDir || '';
  const lanCur = $('#lanCurrentDir');
  if (lanCur) lanCur.textContent = state.settings.downloadDir || '';
  updateQueueHeader();
}

async function updateYtdlp() {
  const btn = $('#btnUpdateYtdlp');
  const log = $('#updateLog');
  log.classList.remove('hidden');
  log.textContent = '正在检查 yt-dlp 是否有新版本…\n';
  btn.disabled = true;
  try {
    // 第一步：仅检查，不更新
    const chk = await bridge.ytdlp.checkUpdate();
    if (!chk || chk.ok === false) {
      log.textContent += `\n检查失败：${(chk && chk.error) || '未知错误'}\n`;
      toast('检查 yt-dlp 版本失败，请检查网络', 'err');
      return;
    }
    if (chk.upToDate) {
      log.textContent += `yt-dlp 当前已是最新版本 ${chk.current}\n`;
      toast(`yt-dlp 当前已是最新版本 ${chk.current}`, 'ok');
      return;
    }
    // 第二步：发现新版本，弹原生确认框
    log.textContent += `发现新版本 ${chk.latest}（当前 ${chk.current}），等待确认…\n`;
    const yes = await bridge.dialog.confirm({
      title: '发现 yt-dlp 新版本',
      message: `发现 yt-dlp 新版本 ${chk.latest}，当前为 ${chk.current}。`,
      detail: '是否立即更新到最新版本？更新需要访问 GitHub，请确保网络可用。',
      buttons: ['暂不更新', '立即更新'],
      defaultId: 1, cancelId: 0, confirmIndex: 1
    });
    if (!yes) {
      log.textContent += '已取消更新。\n';
      return;
    }
    // 第三步：用户确认后真实执行更新
    log.textContent += '正在更新 yt-dlp…\n';
    const off = bridge.ytdlp.onUpdateLog((s) => {
      log.textContent += s;
      log.scrollTop = log.scrollHeight;
    });
    try {
      const res = await bridge.ytdlp.update();
      log.textContent += `\n${res.ok ? '更新完成' : '更新失败：' + (res.message || '')}\n`;
      const info = await bridge.app.getInfo();
      state.info = info;
      applyEngineStatus(info);
      toast(res.ok ? 'yt-dlp 已更新到最新版本' : '更新失败，请检查网络或手动更新', res.ok ? 'ok' : 'err');
    } finally {
      off && off();
    }
  } finally {
    btn.disabled = false;
  }
}

function applyEngineStatus(info) {
  const dot = $('#engineDot');
  const ok = !!info.ytdlpVersion;
  dot.className = `dot ${ok ? 'ok' : 'bad'}`;
  $('#statusEngine').textContent = `解析引擎：${ok ? 'yt-dlp ' + info.ytdlpVersion : '未检测到 yt-dlp'}`;
  $('#statusFfmpeg').textContent = `FFmpeg：${info.ffmpegOk ? '已就绪' : '未检测到'}`;
  $('#setYtdlp').textContent = ok ? `v${info.ytdlpVersion}` : '未检测到';
  $('#setFfmpeg').textContent = info.ffmpegOk ? '已就绪' : '未检测到';
}

/* ------------------------------ 支持平台 ------------------------------ */

/** 支持平台（图标可点击进入官网）；只展示以下 12 个常用平台 */
const PLATFORMS = [
  { name: '抖音', en: 'Douyin', badge: '抖', bg: 'linear-gradient(135deg,#25f4ee,#fe2c55)', url: 'https://www.douyin.com/' },
  { name: '快手', en: 'Kuaishou', badge: '快', bg: 'linear-gradient(135deg,#ff8a2a,#ff4d00)', url: 'https://www.kuaishou.com/' },
  { name: '哔哩哔哩', en: 'Bilibili', badge: '哔', bg: 'linear-gradient(135deg,#fb7299,#ff5c8a)', url: 'https://www.bilibili.com/' },
  { name: '西瓜视频', en: 'Ixigua', badge: '西', bg: 'linear-gradient(135deg,#ff5a3c,#ffb13d)', url: 'https://www.ixigua.com/' },
  { name: '小红书', en: 'Xiaohongshu', badge: '红', bg: 'linear-gradient(135deg,#ff4d6d,#e60033)', url: 'https://www.xiaohongshu.com/' },
  { name: '微博', en: 'Weibo', badge: '微', bg: 'linear-gradient(135deg,#ff5a5a,#e6162d)', url: 'https://weibo.com/' },
  { name: 'AcFun', en: '弹幕网', badge: 'A', bg: 'linear-gradient(135deg,#fd4c5d,#d81e34)', url: 'https://www.acfun.cn/' },
  { name: 'YouTube', en: '油管', badge: '▶', bg: 'linear-gradient(135deg,#ff3b3b,#c40000)', url: 'https://www.youtube.com/' },
  { name: 'TikTok', en: '海外版抖音', badge: 'TK', bg: 'linear-gradient(135deg,#111,#25f4ee)', url: 'https://www.tiktok.com/' },
  { name: 'Instagram', en: 'Reels / 帖子', badge: 'IG', bg: 'linear-gradient(135deg,#f58529,#dd2a7b 55%,#8134af)', url: 'https://www.instagram.com/' },
  { name: 'X / Twitter', en: '推特', badge: 'X', bg: 'linear-gradient(135deg,#2b2b2b,#000)', url: 'https://x.com/' },
  { name: 'Vimeo', en: '高清视频', badge: 'V', bg: 'linear-gradient(135deg,#1ab7ea,#0e8fc4)', url: 'https://vimeo.com/' }
];

function renderPlatformTiles() {
  const grid = $('#platformGrid');
  if (!grid) return;
  grid.innerHTML = PLATFORMS.map((p) => {
    const search = (p.name + ' ' + p.en).toLowerCase();
    return '<button type="button" class="platform-tile" data-url="' + escapeHtml(p.url) + '" data-name="' + escapeHtml(p.name) + '" data-search="' + escapeHtml(search) + '" title="点击进入' + escapeHtml(p.name) + '官网">' +
      '<span class="p-badge" style="background:' + p.bg + '">' + escapeHtml(p.badge) + '</span>' +
      '<span class="p-name">' + escapeHtml(p.name) + '<small>' + escapeHtml(p.en) + '</small></span>' +
      '<svg class="p-ext"><use href="#i-external"/></svg>' +
      '</button>';
  }).join('');
}

async function checkAppUpdate() {
  const btn = $('#btnCheckUpdate');
  if (!btn || btn.disabled) return;
  const label = btn.querySelector('span');
  const oldText = label ? label.textContent : '';
  const log = $('#updateLog');
  btn.disabled = true;
  if (label) label.textContent = '检查中…';
  try {
    const res = await bridge.app.checkUpdate();
    if (!res || res.ok === false) {
      toast(`检查更新失败：${(res && res.error) || '未知错误'}`, 'err');
      return;
    }
    if (res.upToDate) {
      toast(`当前已是最新版本 v${res.current}`, 'ok');
      if (log) { log.classList.remove('hidden'); log.textContent = `当前已是最新版本 v${res.current}\n`; }
      return;
    }
    // 发现新版本，弹原生确认框
    const detailLines = ['是否立即下载并安装最新版本？'];
    if (res.assetName) detailLines.push(`安装包：${res.assetName}${res.assetSize ? '（' + (res.assetSize / 1024 / 1024).toFixed(1) + ' MB）' : ''}`);
    if (res.notes) detailLines.push(String(res.notes).slice(0, 400));
    const yes = await bridge.dialog.confirm({
      title: '发现新版本',
      message: `发现 MzVA 新版本 v${res.latest}，当前为 v${res.current}。`,
      detail: detailLines.join('\n'),
      buttons: ['暂不更新', '立即更新'],
      defaultId: 1, cancelId: 0, confirmIndex: 1
    });
    if (!yes) return;
    // 下载安装包
    if (!res.downloadUrl || !/^https?:\/\//i.test(res.downloadUrl)) {
      toast('该版本未提供直接下载地址，已打开发布页', 'err');
      if (res.url) { try { await bridge.shell.openExternal(res.url); } catch {} }
      return;
    }
    if (label) label.textContent = '下载中…';
    if (log) { log.classList.remove('hidden'); log.textContent = `正在下载 v${res.latest} 安装包…\n`; }
    const off = bridge.app.onUpdateDownloadProgress((p) => {
      if (log && p && p.percent >= 0) {
        log.textContent = `正在下载 v${res.latest} 安装包… ${p.percent}%（${(p.received / 1024 / 1024).toFixed(1)} / ${(p.total / 1024 / 1024).toFixed(1)} MB）\n`;
        log.scrollTop = log.scrollHeight;
      }
    });
    let dl;
    try {
      dl = await bridge.app.downloadUpdate(res.downloadUrl);
    } finally {
      off && off();
    }
    if (!dl || !dl.ok) {
      toast(`下载失败：${(dl && dl.error) || '未知错误'}`, 'err');
      if (res.url) { try { await bridge.shell.openExternal(res.url); } catch {} }
      return;
    }
    // 下载完成，确认安装
    const install = await bridge.dialog.confirm({
      title: '下载完成',
      message: `安装包已下载完成（${(dl.size / 1024 / 1024).toFixed(1)} MB）。`,
      detail: '点击「立即安装」后将启动安装程序并关闭当前应用，安装完成后会自动使用新版本。',
      buttons: ['稍后安装', '立即安装'],
      defaultId: 1, cancelId: 0, confirmIndex: 1
    });
    if (!install) {
      toast('安装包已保存到下载目录，可稍后手动安装', 'ok');
      try { await bridge.shell.openPath(dl.path); } catch {}
      return;
    }
    await bridge.app.installUpdate(dl.path);
  } catch (e) {
    toast(`检查更新失败：${e.message || e}`, 'err');
  } finally {
    btn.disabled = false;
    if (label) label.textContent = oldText;
  }
}

/* ------------------------------ 关闭窗口确认弹窗 ------------------------------ */

function showCloseModal() {
  $('#closeRemember').checked = false;
  $('#closeModal').classList.remove('hidden');
}

async function chooseClose(choice) {
  const remember = $('#closeRemember').checked;
  $('#closeModal').classList.add('hidden');
  try {
    await bridge.app.closeChoice(choice, remember);
  } catch {}
}

/* ------------------------------ 事件绑定 ------------------------------ */

function bindEvents() {
  $$('#tabs .tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  $('#btnParse').addEventListener('click', doParse);
  $('#urlInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doParse(); });
  $('#btnPaste').addEventListener('click', async () => {
    const text = await bridge.clipboard.read();
    if (!text || !text.trim()) {
      toast('剪贴板里没有文本', 'err');
      return;
    }
    const url = extractUrlFromText(text);
    if (url) {
      $('#urlInput').value = url;
      toast('已从剪贴板识别并粘贴链接', 'ok');
    } else {
      $('#urlInput').value = text.trim();
      toast('已粘贴文本，但未发现 http 链接，请确认复制的是「复制链接」内容', 'err');
    }
    $('#urlInput').focus();
  });
  $('#btnDownload').addEventListener('click', startDownloadFromResult);
  $('#btnCopyUrl').addEventListener('click', async () => {
    if (!state.parsed) return;
    const text = state.parsed.webpageUrl;
    try {
      await navigator.clipboard.writeText(text);
      toast('链接已复制', 'ok');
    } catch {
      toast('复制失败', 'err');
    }
  });
  $('#btnRevealDir').addEventListener('click', () => bridge.shell.openDownloadDir());

  // 支持平台：点击图标进入对应官网
  $('#platformGrid').addEventListener('click', async (e) => {
    const tile = e.target.closest ? e.target.closest('.platform-tile') : null;
    if (!tile) return;
    const url = tile.dataset.url || '';
    if (!/^https?:\/\//i.test(url)) return;
    try {
      await bridge.shell.openExternal(url);
      toast(`正在浏览器中打开${tile.dataset.name || ''}官网…`, 'ok');
    } catch {
      toast('打开浏览器失败', 'err');
    }
  });

  $('#btnOpenDir').addEventListener('click', () => bridge.shell.openDownloadDir());
  $('#btnOpenDir2').addEventListener('click', () => bridge.shell.openDownloadDir());
  $('#btnTheme').addEventListener('click', toggleTheme);
  $('#btnSettings').addEventListener('click', openSettings);
  $('#btnCheckUpdate').addEventListener('click', checkAppUpdate);
  bridge.app.onCloseRequest(() => showCloseModal());
  bridge.app.onVisibility((visible) => document.body.classList.toggle('window-hidden', !visible));
  $$('#closeModal [data-close-choice]').forEach((b) => b.addEventListener('click', () => chooseClose(b.dataset.closeChoice)));

  $('#btnBatchParse').addEventListener('click', doBatchParse);
  $('#btnBatchClear').addEventListener('click', () => {
    $('#batchInput').value = '';
    state.batch = [];
    renderBatch();
    $('#batchStatus').textContent = '';
  });
  $('#btnBatchDownload').addEventListener('click', downloadBatchSelected);

  $('#btnClearDone').addEventListener('click', () => bridge.task.clearDone());

  // 任务按钮统一事件委托：避免每次进度更新重建按钮并重复绑定监听器
  $('#taskList').addEventListener('click', async (e) => {
    const btn = e.target.closest ? e.target.closest('.task-btn') : null;
    if (!btn) return;
    const wrap = btn.closest('[data-task]');
    const id = wrap && wrap.dataset.task;
    const t = state.tasks.get(id);
    if (!t) return;
    const act = btn.dataset.act;
    if (act === 'pause') await bridge.task.pause(id);
    else if (act === 'resume') await bridge.task.resume(id);
    else if (act === 'cancel') await bridge.task.cancel(id);
    else if (act === 'open' && t.filePath) await bridge.shell.openPath(t.filePath);
    else if (act === 'reveal' && t.filePath) {
      const idx = t.filePath.lastIndexOf('\\');
      const dir = idx > 0 ? t.filePath.slice(0, idx) : t.filePath;
      await bridge.shell.openPath(dir);
    }
  });

  // 设置弹窗
  $$('#settingsModal [data-close]').forEach((el) => el.addEventListener('click', closeSettings));
  $('#btnPickDir').addEventListener('click', async () => {
    const dir = await bridge.dialog.pickDir();
    if (dir) { $('#setDir').value = dir; $('#setLanDir').value = dir; }
  });
  $('#btnLanPickDir').addEventListener('click', async () => {
    const dir = await bridge.dialog.pickDir();
    if (dir) { $('#setLanDir').value = dir; $('#setDir').value = dir; }
  });
  $('#btnLanSaveDir').addEventListener('click', saveLanDir);
  $('#setLanEnabled').addEventListener('change', async (e) => {
    const want = e.target.checked;
    const st = $('#lanStatus');
    st.className = 'lan-status off';
    st.textContent = want ? '启动中…' : '关闭中…';
    try {
      const lan = await bridge.lan.setEnabled(want);
      state.settings.lanEnabled = !!lan.enabled;
      renderLanState(lan);
      if (want && lan.running) toast(`网页服务已开启：${lan.urls[0] ? lan.urls[0].url : ''}`, 'ok');
      else if (want) toast(`网页服务启动失败${lan.error ? '：' + lan.error : ''}`, 'err');
      else toast('网页服务已关闭', 'ok');
    } catch (err) {
      e.target.checked = !want;
      toast(`操作失败：${err.message || err}`, 'err');
      refreshLanState();
    }
  });
  $('#lanUrls').addEventListener('click', async (e) => {
    const row = e.target.closest ? e.target.closest('.lan-url') : null;
    if (!row) return;
    const url = row.dataset.url || '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast(`地址已复制：${url}`, 'ok');
    } catch {
      toast('复制失败，请手动选择地址复制', 'err');
    }
  });
  $('#btnPickCookies').addEventListener('click', async () => {
    const file = await bridge.dialog.pickFile();
    if (file) $('#setCookies').value = file;
  });
  $('#btnClearCookies').addEventListener('click', () => { $('#setCookies').value = ''; });
  $('#btnSaveSettings').addEventListener('click', saveSettings);
  $('#btnUpdateYtdlp').addEventListener('click', updateYtdlp);
  $('#btnOpenYtdlpRepo').addEventListener('click', async () => {
    try { await bridge.shell.openExternal('https://github.com/yt-dlp/yt-dlp'); } catch {}
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#closeModal').classList.contains('hidden')) chooseClose('cancel');
      else if (!$('#settingsModal').classList.contains('hidden')) closeSettings();
    }
  });

  // 主进程事件
  bridge.task.onUpdate(onTaskUpdate);
  bridge.task.onRemoved(onTaskRemoved);
  bridge.task.onQueueStats((s) => {
    state.concurrency = s.limit || state.concurrency;
    updateQueueHeader();
  });
  bridge.history.onUpdated((list) => {
    state.history = list;
    if ($('#view-history').classList.contains('active')) renderHistory();
  });
  bridge.lan.onState((lan) => renderLanState(lan));
}

/* ------------------------------ 启动 ------------------------------ */

async function init() {
  bindEvents();
  renderPlatformTiles();
  // 先按首帧同步主题（preload 已读取 settings.json）应用，随后以 app:getInfo 的结果校准
  applyTheme((bridge.app && bridge.app.initialTheme) || state.settings.theme);
  try {
    const info = await bridge.app.getInfo();
    state.info = info;
    state.settings = {
      downloadDir: info.downloadDir,
      cookiesFile: info.cookiesFile,
      concurrency: info.concurrency,
      closeBehavior: info.closeBehavior || 'ask',
      theme: normalizeTheme(info.theme),
      lanEnabled: info.lanEnabled !== false,
      lanPort: info.lanPort || 18999
    };
    applyTheme(state.settings.theme);
    state.concurrency = info.concurrency || 2;
    if (info.lan) renderLanState(info.lan);
    applyBrand(info);
    applyEngineStatus(info);
    applySettingsToUi();
    (info.tasks || []).forEach((t) => {
      state.tasks.set(t.id, t);
      renderTask(t);
    });
    updateQueueHeader();
  } catch (e) {
    toast(`初始化失败：${e.message || e}`, 'err');
  }
  try {
    state.history = await bridge.history.list();
  } catch {
    state.history = [];
  }
  $('#urlInput').focus();
}

function bindDonate() {
  const wrap = $('#donateWrap');
  const btn = $('#donateBtn');
  if (!wrap || !btn) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    wrap.classList.toggle('open');
  });
  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) wrap.classList.remove('open');
  });
}

document.addEventListener('DOMContentLoaded', () => { bindDonate(); init(); });
