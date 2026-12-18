import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ResEdit = require('resedit');
const { createPackage } = require('@electron/asar');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJ = path.resolve(__dirname, '..');
const APP_ROOT = __dirname;

const brand = JSON.parse(fs.readFileSync(path.join(PROJ, 'brand.json'), 'utf8'));
const APP_NAME = brand.appName || '视频解析';
const AUTHOR = brand.author || '';
const VERSION = brand.version || '1.0.0';
const EXE_NAME = brand.exeName || APP_NAME;
const SHORTCUT_NAME = brand.shortcutName || APP_NAME;
const INSTALL_DIR = brand.installDir;
const DESKTOP_DIR = brand.desktopDir;
const ICON_PNG = path.join(PROJ, brand.iconPng || 'brand/icon.png');
const ICON_ICO = path.join(PROJ, brand.iconIco || 'brand/icon.ico');

const ELECTRON_DIST = path.join(APP_ROOT, 'node_modules', 'electron', 'dist');
const STAGE = path.join(APP_ROOT, '.stage');
const VENDOR = path.join(APP_ROOT, 'vendor');

function copyTree(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    ensureDir(dst);
    for (const name of fs.readdirSync(src)) copyTree(path.join(src, name), path.join(dst, name));
    return;
  }
  ensureDir(path.dirname(dst));
  try { fs.unlinkSync(dst); } catch {}
  fs.copyFileSync(src, dst);
}

function log(...a) { console.log('[build]', ...a); }
function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

/* 1. 组装应用目录（package.json + src + assets） */
function stageApp() {
  ensureDir(STAGE);
  fs.cpSync(path.join(APP_ROOT, 'src'), path.join(STAGE, 'src'), { recursive: true, force: true });
  ensureDir(path.join(STAGE, 'assets'));
  fs.copyFileSync(ICON_PNG, path.join(STAGE, 'assets', 'icon.png'));
  fs.copyFileSync(ICON_ICO, path.join(STAGE, 'assets', 'icon.ico'));
  // 打赏收款码（可选，缺失则跳过）
  for (const name of ['donate-alipay.png', 'donate-wechat.png']) {
    const src = path.join(APP_ROOT, 'assets', name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(STAGE, 'assets', name));
  }

  // 首屏静态占位文案同步成品牌信息（运行时还会被 app:getInfo 再覆盖一次）
  const htmlPath = path.join(STAGE, 'src', 'renderer', 'index.html');
  let html = fs.readFileSync(htmlPath, 'utf8');
  html = html.replaceAll('视频解析', APP_NAME).replaceAll('我的品牌', AUTHOR);
  fs.writeFileSync(htmlPath, html, 'utf8');

  const puppeteerVer = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'node_modules', 'puppeteer-core', 'package.json'), 'utf8')).version;
  const pkg = {
    name: 'video-parser',
    productName: APP_NAME,
    version: VERSION,
    description: `${APP_NAME} - 本地视频解析下载工具`,
    main: 'src/main.js',
    author: AUTHOR,
    updateUrl: brand.updateUrl || '',
    repoUrl: brand.repoUrl || '',
    license: 'MIT',
    private: true,
    dependencies: {
      'puppeteer-core': puppeteerVer
    }
  };
  fs.writeFileSync(path.join(STAGE, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8');

  // 安装运行时依赖（puppeteer-core 及其依赖）到 stage/node_modules，随 app.asar 一起打包
  log('安装运行时依赖 puppeteer-core@' + puppeteerVer + ' …');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const r = spawnSync(npmCmd, ['install', '--omit=dev', '--no-audit', '--no-fund', '--registry=https://registry.npmmirror.com'], {
    cwd: STAGE, encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32'
  });
  if (r.status !== 0) throw new Error('安装运行时依赖失败：' + (r.stderr || r.stdout || r.error));
  log('stage 完成：', STAGE);
}

/* 2. 拷贝 Electron 运行时 + 引擎 */
function copyRuntime(outDir) {
  ensureDir(outDir);
  ensureDir(path.join(outDir, 'resources'));
  for (const name of fs.readdirSync(ELECTRON_DIST)) {
    if (name === 'electron.exe' || name === 'resources') continue;
    copyTree(path.join(ELECTRON_DIST, name), path.join(outDir, name));
  }
  const vendorOut = path.join(outDir, 'resources', 'vendor');
  ensureDir(vendorOut);
  // node.exe：yt-dlp 解 YouTube n-challenge/PO token 所需 JS 运行时（可选，缺失则 YouTube 可能报 No player URL available）
  for (const name of ['yt-dlp.exe', 'ffmpeg.exe', 'node.exe']) {
    const src = path.join(VENDOR, name);
    if (!fs.existsSync(src)) {
      if (name === 'node.exe') { log('警告：缺少 node.exe，YouTube 解析可能失败'); continue; }
      throw new Error(`缺少引擎文件：${src}`);
    }
    fs.copyFileSync(src, path.join(vendorOut, name));
  }
  log('运行时与引擎已拷贝到', outDir);
}

/* 3. 打包 app.asar */
async function packAsar(outDir) {
  const dest = path.join(outDir, 'resources', 'app.asar');
  await createPackage(STAGE, dest);
  log('app.asar 已生成：', dest, `(${(fs.statSync(dest).size / 1024 / 1024).toFixed(1)} MB)`);
}

/* 4. 打补丁：图标 + 版本信息，输出为品牌 exe */
function patchExe(outDir) {
  const srcExe = path.join(ELECTRON_DIST, 'electron.exe');
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(srcExe), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  // 图标：替换所有图标组
  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(ICON_ICO));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  for (const g of groups) {
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
      res.entries, g.id, g.lang, iconFile.icons.map((i) => i.data)
    );
  }

  // 版本信息
  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (!viList.length) throw new Error('未找到版本信息资源');
  const vi = viList[0];
  const lang = 1033;
  const v4 = (VERSION.split('.').map((n) => parseInt(n, 10) || 0).concat([0, 0, 0, 0])).slice(0, 4);
  vi.setFileVersion(v4[0], v4[1], v4[2], v4[3], lang);
  vi.setProductVersion(v4[0], v4[1], v4[2], v4[3], lang);
  vi.setStringValues({ lang, codepage: 1200 }, {
    CompanyName: AUTHOR,
    FileDescription: APP_NAME,
    FileVersion: VERSION,
    InternalName: EXE_NAME,
    LegalCopyright: `Copyright © 2026 ${AUTHOR}`,
    OriginalFilename: `${EXE_NAME}.exe`,
    ProductName: APP_NAME,
    ProductVersion: `${VERSION}.0`
  });
  vi.outputToResourceEntries(res.entries);

  res.outputResource(exe);
  const outExe = path.join(outDir, `${EXE_NAME}.exe`);
  fs.writeFileSync(outExe, Buffer.from(exe.generate()));
  log('exe 已生成并写入图标/版本信息：', outExe);
  return outExe;
}

/* 5. 创建桌面快捷方式（VBScript，UTF-16LE 带 BOM 以支持中文路径） */
function createShortcut(exePath) {
  const lnk = path.join(DESKTOP_DIR, `${SHORTCUT_NAME}.lnk`);
  // 不再生成 .lnk.bak 备份：旧快捷方式指向同一个 exe，备份无用且会反复出现在桌面
  const vbsPath = path.join(APP_ROOT, '.shortcut.vbs');
  const vbs = `Set ws = CreateObject("WScript.Shell")\r\n` +
    `Set sc = ws.CreateShortcut("${lnk}")\r\n` +
    `sc.TargetPath = "${exePath}"\r\n` +
    `sc.WorkingDirectory = "${path.dirname(exePath)}"\r\n` +
    `sc.IconLocation = "${exePath},0"\r\n` +
    `sc.Description = "${APP_NAME}"\r\n` +
    `sc.Save\r\n`;
  fs.writeFileSync(vbsPath, '\ufeff' + vbs, 'utf16le');
  const r = spawnSync('cscript', ['//nologo', vbsPath], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error('创建快捷方式失败：' + (r.stderr || r.stdout || r.error));
  log('桌面快捷方式已创建：', lnk);
}

async function main() {
  const outDir = path.resolve(INSTALL_DIR);
  if (!outDir || outDir.length < 6) throw new Error('installDir 不合法');
  log(`开始构建「${APP_NAME}」 v${VERSION} → ${outDir}`);
  stageApp();
  copyRuntime(outDir);
  await packAsar(outDir);
  const exePath = patchExe(outDir);
  if (DESKTOP_DIR) createShortcut(exePath);
  log('构建完成 ✔');
  console.log(JSON.stringify({ outDir, exePath, appName: APP_NAME, version: VERSION }, null, 2));
}

main().catch((e) => {
  console.error('[build] 失败：', e);
  process.exit(1);
});
