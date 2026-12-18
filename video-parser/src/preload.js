'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const on = (channel, cb) => {
  const listener = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

// 同步读取当前主题（仅一个字符串），供首帧渲染前应用，避免主题闪烁
let initialTheme = 'dark';
try {
  initialTheme = ipcRenderer.sendSync('settings:theme') === 'light' ? 'light' : 'dark';
} catch {
  initialTheme = 'dark';
}
const applyInitialTheme = () => {
  try {
    if (document.documentElement) document.documentElement.dataset.theme = initialTheme;
  } catch {}
};
if (document.documentElement) applyInitialTheme();
else document.addEventListener('DOMContentLoaded', applyInitialTheme, { once: true });

contextBridge.exposeInMainWorld('api', {
  app: {
    getInfo: () => ipcRenderer.invoke('app:getInfo'),
    checkUpdate: () => ipcRenderer.invoke('app:checkUpdate'),
    onCloseRequest: (cb) => on('close:request', cb),
    onVisibility: (cb) => on('app:visibility', cb),
    downloadUpdate: (url) => ipcRenderer.invoke('app:downloadUpdate', url),
    installUpdate: (path) => ipcRenderer.invoke('app:installUpdate', path),
    onUpdateDownloadProgress: (cb) => on('app:update-download-progress', cb),
    closeChoice: (choice, remember) => ipcRenderer.invoke('close:choice', { choice, remember: !!remember }),
    initialTheme
  },
  settings: {
    update: (patch) => ipcRenderer.invoke('settings:update', patch)
  },
  dialog: {
    pickDir: () => ipcRenderer.invoke('dialog:pickDir'),
    pickFile: () => ipcRenderer.invoke('dialog:pickFile'),
    confirm: (opts) => ipcRenderer.invoke('dialog:confirm', opts)
  },
  parse: {
    one: (url) => ipcRenderer.invoke('parse:one', url),
    many: (urls) => ipcRenderer.invoke('parse:many', urls),
    onBatchProgress: (cb) => on('batch:progress', cb)
  },
  task: {
    start: (payload) => ipcRenderer.invoke('task:start', payload),
    pause: (id) => ipcRenderer.invoke('task:pause', id),
    resume: (id) => ipcRenderer.invoke('task:resume', id),
    cancel: (id) => ipcRenderer.invoke('task:cancel', id),
    clearDone: () => ipcRenderer.invoke('task:clearDone'),
    onUpdate: (cb) => on('task:update', cb),
    onRemoved: (cb) => on('task:removed', cb),
    onQueueStats: (cb) => on('queue:stats', cb)
  },
  history: {
    list: () => ipcRenderer.invoke('history:list'),
    remove: (id) => ipcRenderer.invoke('history:delete', id),
    open: (id) => ipcRenderer.invoke('history:open', id),
    reveal: (id) => ipcRenderer.invoke('history:reveal', id),
    onUpdated: (cb) => on('history:updated', cb)
  },
  shell: {
    openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
    openDownloadDir: () => ipcRenderer.invoke('shell:openDownloadDir'),
    openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url)
  },
  clipboard: {
    read: () => ipcRenderer.invoke('clipboard:read')
  },
  image: {
    fetch: (url) => ipcRenderer.invoke('image:fetch', url)
  },
  ytdlp: {
    checkUpdate: () => ipcRenderer.invoke('ytdlp:checkUpdate'),
    update: () => ipcRenderer.invoke('ytdlp:update'),
    onUpdateLog: (cb) => on('ytdlp:update-log', cb)
  },
  lan: {
    state: () => ipcRenderer.invoke('lan:state'),
    setEnabled: (enabled) => ipcRenderer.invoke('lan:setEnabled', !!enabled),
    onState: (cb) => on('lan:state', cb)
  },
  platforms: {
    list: () => ipcRenderer.invoke('platforms:list')
  }
});
