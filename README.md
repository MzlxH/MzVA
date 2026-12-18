# MzVA

本地视频解析下载工具。粘贴链接或整段分享文本，自动识别其中的 http 链接，解析后展示封面、标题、作者等信息，再选择画质或纯音频下载。

- 作者：MzlxH
- 版本：1.0.0
- 平台：Windows（x64）

## 下载安装

**GitHub（推荐）**：前往 [Releases 页面](https://github.com/MzlxH/MzVA/releases/latest) 下载 `MzVA_setup_v1.0.0.exe`，双击安装即可。

**Gitee**：由于 Gitee 单附件限制 100MB，安装包已切分为 3 个分片，放在 `gitee-release` 分支的 `release-parts/` 目录。下载全部 3 个 `.bin` 分片后，运行 `合并安装包.bat` 即可还原出 `MzVA_setup_v1.0.0.exe`。详见 [分片目录说明](https://github.com/MzlxH/MzVA/tree/gitee-release/release-parts)（Gitee 仓库对应分支同名）。

> 本仓库只包含源码与构建脚本，不含第三方二进制引擎（yt-dlp / ffmpeg / Node.js）。构建时需自行放置，详见下方「准备引擎」。

## 界面预览

**解析下载**（粘贴链接 / 自动识别分享文案 / 支持平台）

![解析下载](docs/screenshots/01-parse.png)

**批量解析**（每行一个链接，解析后勾选批量下载）

![批量解析](docs/screenshots/02-batch-parse.png)

## 功能

| 模块 | 说明 |
| --- | --- |
| 解析下载 | 粘贴链接或整段分享文案（自动提取其中的 http 链接）→ 本地解析 → 展示封面/标题/作者/播放量 → 选择视频画质或纯音频 → 下载 |
| 批量解析 | 每行一个链接，逐个解析，可勾选并批量加入下载队列 |
| 任务队列 | 实时进度、速度、剩余时间；支持暂停 / 继续 / 取消 / 打开文件；并发数可调 |
| 下载历史 | 自动记录完成任务，可打开文件、打开目录、删除记录 |
| YouTube 增强 | 自动读取系统代理；内置 JS 运行时以处理 YouTube 的 JS challenge；多 client 并发解析并复用成功的 client 下载 |

## 目录结构

```
MzVA/
├─ brand.json              品牌与构建配置（应用名、版本、图标、输出路径）
├─ brand/                  图标源文件
├──installer/
│  ├─ MzVA_setup.iss       Inno Setup 6 安装包脚本
│  └─ ChineseSimplified.isl 中文语言包
├─ tools/                 图标生成辅助脚本（Python）
└── video-parser/
   ├── assets/            应用内图片（图标、打赏收款码）
   ├── src/               Electron 主进程与渲染层源码
   │  ├─ engine/          平台解析引擎
   │  └─ renderer/        界面
   ├── vendor/           放置第三方引擎二进制（不随仓库提交）
   ├─ build.mjs           构建脚本：组装 stage、打 asar、改图标与版本信息
   └── package.json
```

## 本地构建

环境要求：Windows、Node.js 18+、npm、Inno Setup 6。

1. 安装依赖：

```bat
cd video-parser
npm install
cd ..
npm install
```

2. 放置引擎二进制。下载以下三个文件到 `video-parser/vendor/`：

| 文件 | 用途 | 获取方式 |
| --- | --- | --- |
| `yt-dlp.exe` | 解析/下载核心 | https://github.com/yt-dlp/yt-dlp/releases |
| `ffmpeg.exe` | 音视频合并 | https://www.gyan.dev/ffmpeg/builds/ 或 https://github.com/BtbN/FFmpeg-Builds/releases |
| `node.exe` | YouTube JS challenge 运行时 | 复制本机 Node.js 的 `node.exe`（建议 Node 20+） |

3. 构建主程序（从仓库根目录执行）：

```bat
cd video-parser
node build.mjs
```

构建产物默认输出到 `dist/MzVA/`，主程序为 `MzVA.exe`。

4. 生成安装包：用 Inno Setup 6 打开 `installer/MzVA_setup.iss`，编译后安装包输出到 `installer/Output/`。

> `brand.json` 中的 `installDir` 相对于 `video-parser/` 目录；`desktopDir` 留空表示不创建桌面快捷方式。按需改成你本机的绝对路径即可。

## 使用说明

- 粘贴视频链接或整段分享文案，程序自动提取其中的 http 链接。
- 支持单个解析与批量解析（每行一个链接）。
- 解析结果展示封面、标题、作者、播放量，选择清晰度后加入下载队列。
- YouTube 链接会自动读取系统代理（仅对 YouTube 进程生效，不影响国内平台）。

## 免责声明

本项目仅供个人学习与本地使用。请遵守目标平台的服务条款与当地法律法规，勿用于任何违规用途。

## License

MIT
