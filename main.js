/**
 * DeepSeek Harness 桌面版 —— Electron 主进程
 *
 * 核心设计：
 *   exe 只打包 Electron 壳 + npm，dsh 本体运行时安装到用户数据目录，
 *   每次启动后台检查官方 npm 最新版本，实现"官方发版即自动更新、无需重打包"。
 */
'use strict';

const { app, BrowserWindow, shell, dialog, Menu, ipcMain, Tray, nativeImage } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const http = require('http');

// ---------- 常量 ----------
const REGISTRY = process.env.DSH_NPM_REGISTRY || 'https://registry.npmmirror.com';
const DSH_PACKAGE = '@deepseek-ai/dsh';
const DSH_BIN_REL = path.join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');

/**
 * 官方 @deepseek-ai/dsh 的 peerDependencies 有发布缺陷：
 * 这些包的 `latest` dist-tag 错误地指向 0.0.1-rc.x，而真实版本 0.1.0-rc.7 存在但未被 tag。
 * 因此：1) 安装必须用 --legacy-peer-deps（否则 arborist 解析 peer 树会卡 8-10 分钟）；
 *      2) 补装 peer 依赖必须显式指定版本号（跟 dsh 同版本），不能用 latest。
 */
const PEER_DEPS_SAME_VERSION = [
  'dsh-anonymous-user-id', 'dsh-atomic-write', 'dsh-bash-local',
  'dsh-code-runtime', 'dsh-compaction', 'dsh-fs', 'dsh-invariants',
  'dsh-output-retention', 'dsh-sandbox', 'dsh-scope', 'dsh-session-telemetry',
  'dsh-session-title-llm', 'dsh-shell', 'dsh-spill', 'dsh-subagent-in-process-driver',
  'dsh-subprocess', 'dsh-timeout', 'dsh-workflow',
];
// 版本体系独立的 peer 依赖（latest tag 正确）
const PEER_DEPS_FIXED = ['@deepseek-ai/cordis-plugin-group@^1.0.1'];

// ---------- 路径工具 ----------
/** 用户数据目录（session / settings / LLM 配置持久化） */
function userDataDir() {
  return app.getPath('userData');
}

/** dsh 运行时安装目录（asar 之外的真实文件系统） */
function runtimeDir() {
  return path.join(userDataDir(), 'dsh-runtime');
}

/** dsh bin 入口 */
function dshBinPath() {
  return path.join(runtimeDir(), DSH_BIN_REL);
}

/** dsh 数据 home（会话与配置） */
function dshHomeDir() {
  return path.join(userDataDir(), 'dsh-home');
}

/** 把 asar 内路径转为解包后的真实路径（spawn 需要真实文件系统） */
function realPath(p) {
  return p.includes('app.asar') ? p.replace('app.asar', 'app.asar.unpacked') : p;
}

/** npm-cli.js 的位置（打包后走 asar.unpacked） */
function npmCliPath() {
  return realPath(path.join(__dirname, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
}

// ---------- 状态 ----------
let mainWindow = null;
let dshProcess = null;
let dshPort = null;
let updatePending = null; // { version } 有待重启应用的更新
let tray = null; // 系统托盘图标
let isQuitting = false; // 真正退出（区别于隐藏到托盘）

// ---------- 端口 ----------
function findFreePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', () => resolve(0));
  });
}

// ---------- 运行 node 脚本（dsh / npm） ----------
/**
 * 用 Electron 内置 node 运行一个 JS 脚本（ELECTRON_RUN_AS_NODE）。
 * 打包后 process.execPath 是 exe，配合环境变量即可作为纯 node 使用。
 */
function runNodeScript(scriptPath, args, options) {
  return new Promise((resolve, reject) => {
    const env = Object.assign({}, process.env, {
      ELECTRON_RUN_AS_NODE: '1',
      npm_config_registry: REGISTRY,
      DSH_HOME: dshHomeDir(),
    });
    const child = spawn(process.execPath, [scriptPath].concat(args || []), {
      cwd: options.cwd || runtimeDir(),
      env: env,
      stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr, code });
      else reject(new Error((stderr || stdout || 'exit ' + code).trim()));
    });
  });
}

// ---------- dsh 安装 / 版本 ----------
function installedVersion() {
  const pkg = path.join(runtimeDir(), 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
  try {
    return JSON.parse(fs.readFileSync(pkg, 'utf8')).version;
  } catch (e) {
    return null;
  }
}

async function latestVersion() {
  const { stdout } = await runNodeScript(
    npmCliPath(),
    ['view', DSH_PACKAGE, 'version', '--fetch-timeout=30000', '--fetch-retries=2'],
    { cwd: userDataDir() }
  );
  return (stdout || '').trim().split('\n').pop().trim();
}

/** 执行一次 npm install（统一 flags） */
async function npmInstall(pkgArgs) {
  const args = ['install'].concat(pkgArgs, [
    '--prefix', runtimeDir(),
    '--no-audit', '--no-fund', '--legacy-peer-deps', '--loglevel=error',
    '--fetch-timeout=60000', '--fetch-retries=3', '--fetch-retry-mintimeout=20000',
  ]);
  await runNodeScript(npmCliPath(), args, { cwd: runtimeDir() });
}

/** 安装 / 升级 dsh 到指定版本 */
async function installDsh(versionSpec) {
  fs.mkdirSync(runtimeDir(), { recursive: true });
  const ver = versionSpec === 'latest' ? await latestVersion() : versionSpec;

  // 1. 安装 dsh 主体
  await npmInstall([`${DSH_PACKAGE}@${ver}`]);

  // 2. 补装 peer 依赖（显式 @ver，规避官方 latest dist-tag 错误）
  const peerArgs = PEER_DEPS_FIXED.concat(
    PEER_DEPS_SAME_VERSION.map((n) => `@deepseek-ai/${n}@${ver}`)
  );
  await npmInstall(peerArgs);

  // 3. 给 browse 目录选择器打补丁（Windows 盘符支持）
  await applyBrowsePatch();
}

/** 给 dsh 的 browse 目录选择器打补丁：根目录列盘符 + 保留根目录面包屑 */
function applyBrowsePatch() {
  return runNodeScript(
    realPath(path.join(__dirname, 'patch-browse.js')),
    [runtimeDir()],
    { cwd: runtimeDir() }
  );
}

/** 是否已完整安装（bin 入口 + 关键 peer 依赖都在） */
function dshInstalled() {
  if (!fs.existsSync(dshBinPath())) return false;
  // 校验关键 peer 依赖，防止上次安装中途失败被误判为"已装好"
  const probe = path.join(runtimeDir(), 'node_modules', '@deepseek-ai', 'dsh-session-telemetry', 'package.json');
  return fs.existsSync(probe);
}

// ---------- 启动 dsh web ----------
function startDsh() {
  const bin = dshBinPath();
  // SSH_TTY 环境变量让 dsh 的 directory-picker auto backend 选择 browse
  // （web UI 内列目录），避开 Electron 环境下不可用的原生 COM 文件夹对话框。
  // 该变量在 dsh 中仅此一处用途（backend 选择），无其他副作用。
  dshProcess = spawn(process.execPath, [bin, 'web', '--host', '127.0.0.1', '--port', String(dshPort)], {
    env: Object.assign({}, process.env, {
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME: dshHomeDir(),
      SSH_TTY: 'electron-desktop',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (dshProcess.stdout) dshProcess.stdout.on('data', (d) => console.log('[dsh]', d.toString().trimEnd()));
  if (dshProcess.stderr) dshProcess.stderr.on('data', (d) => console.error('[dsh]', d.toString().trimEnd()));
  dshProcess.on('exit', (code) => { console.log('[dsh] exited', code); dshProcess = null; });
}

function waitForReady(port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, () => {
        resolve();
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) reject(new Error('web 服务启动超时'));
        else setTimeout(tick, 400);
      });
      req.on('timeout', () => { req.destroy(); });
    };
    tick();
  });
}

// ---------- 窗口 ----------
function createLoadingWindow(text) {
  const w = new BrowserWindow({
    width: 460, height: 220, frame: false, resizable: false,
    center: true, alwaysOnTop: true, show: false,
    webPreferences: { contextIsolation: true },
  });
  w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    `<!doctype html><html><head><meta charset="utf-8"><style>
      body{font-family:-apple-system,"Microsoft YaHei",sans-serif;display:flex;flex-direction:column;
           align-items:center;justify-content:center;height:100vh;margin:0;background:#0f1115;color:#e6e6e6}
      .spin{width:36px;height:36px;border:3px solid #333;border-top-color:#4d6bfe;border-radius:50%;
            animation:r 1s linear infinite;margin-bottom:20px}
      @keyframes r{to{transform:rotate(360deg)}}
      .t{font-size:14px}
    </style></head><body><div class="spin"></div><div class="t">${text}</div></body></html>`
  ));
  w.once('ready-to-show', () => w.show());
  return w;
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280, height: 840, minWidth: 940, minHeight: 600,
    show: false, title: 'DeepSeek Harness',
    autoHideMenuBar: true,
    backgroundColor: '#0f1115',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  // 点击 X 关闭时：拦截并询问「隐藏到托盘 / 退出 / 取消」
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    dialog.showMessageBox(mainWindow, {
      type: 'question',
      title: 'DeepSeek Harness',
      message: '关闭窗口',
      detail: '选择「隐藏到系统托盘」可在后台继续运行，随时从托盘图标恢复。',
      buttons: ['隐藏到系统托盘', '退出应用', '取消'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    }).then((res) => {
      if (res.response === 0) {
        mainWindow.hide();
      } else if (res.response === 1) {
        isQuitting = true;
        app.quit();
      }
      // res.response === 2（取消）：什么都不做
    });
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

/** 恢复 / 显示主窗口 */
function showMainWindow() {
  if (!mainWindow) {
    createMainWindow();
    if (dshPort) mainWindow.loadURL(`http://127.0.0.1:${dshPort}`);
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
}

/** 创建系统托盘图标 + 右键菜单 */
function createTray() {
  if (tray) return;
  // 托盘图标：macOS 菜单栏用 PNG，Windows 托盘用多尺寸 .ico
  let icon;
  if (process.platform === 'darwin') {
    icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  } else {
    icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.ico'));
    if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  }
  tray = new Tray(icon);
  tray.setToolTip('DeepSeek Harness');
  const contextMenu = Menu.buildFromTemplate([
    { label: '打开主页面', click: () => showMainWindow() },
    { label: '检查更新', click: () => checkForUpdate(true) },
    { type: 'separator' },
    { label: '关闭', click: () => { isQuitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(contextMenu);
  // 单击托盘图标也恢复窗口
  tray.on('click', () => showMainWindow());
}

// ---------- 更新检查（后台） ----------
async function checkForUpdate(showUpToDate) {
  try {
    const cur = installedVersion();
    const latest = await latestVersion();
    console.log('[update] 当前', cur, '最新', latest);
    if (cur && latest && cur !== latest) {
      updatePending = { version: latest };
      const res = await dialog.showMessageBox(mainWindow || undefined, {
        type: 'info',
        title: '发现新版本',
        message: `DeepSeek Harness 官方已发布 v${latest}`,
        detail: `当前 v${cur}。重启应用即可自动更新到最新版（无需重新安装）。`,
        buttons: ['稍后重启', '立即重启'],
        defaultId: 1,
        cancelId: 0,
      });
      if (res.response === 1) {
        await installDsh(latest);
        app.relaunch();
        app.exit(0);
      }
    } else if (showUpToDate) {
      // 手动触发（托盘菜单）且已是最新：给反馈
      dialog.showMessageBox(mainWindow || undefined, {
        type: 'info',
        title: '检查更新',
        message: '已是最新版本',
        detail: `当前版本 v${cur || '未知'}，官方 npm 无更新。`,
        buttons: ['确定'],
      });
    }
  } catch (e) {
    console.warn('[update] 检查更新失败（忽略）:', e.message);
    if (showUpToDate) {
      dialog.showMessageBox(mainWindow || undefined, {
        type: 'warning',
        title: '检查更新失败',
        message: '无法检查更新',
        detail: e.message,
        buttons: ['确定'],
      });
    }
  }
}

// ---------- 主流程 ----------
async function bootstrap() {
  // 1. 端口
  dshPort = await findFreePort();

  // 2. 确保 dsh 已安装（首次安装显示 loading）
  if (!dshInstalled()) {
    const loading = createLoadingWindow('首次启动，正在安装 DeepSeek Harness…（约需 1-3 分钟）');
    try {
      await installDsh('latest');
      loading.close();
    } catch (e) {
      loading.close();
      dialog.showErrorBox('安装失败', '无法安装 DeepSeek Harness：\n' + e.message +
        '\n\n请检查网络后重试（已使用国内镜像源 ' + REGISTRY + '）。');
      app.quit();
      return;
    }
  }

  // 3. 启动 dsh web
  startDsh();

  // 4. 等就绪 + 打开窗口 + 创建托盘
  createMainWindow();
  createTray();
  try {
    await waitForReady(dshPort, 30000);
    mainWindow.loadURL(`http://127.0.0.1:${dshPort}`);
  } catch (e) {
    mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
      '<h2 style="font-family:sans-serif;padding:40px">DeepSeek Harness 服务启动失败：' + e.message + '</h2>'
    ));
  }

  // 5. 后台检查更新（不阻塞启动）
  setTimeout(checkForUpdate, 8000);
}

// ---------- 菜单 ----------
function buildMenu() {
  const template = [
    {
      label: '应用',
      submenu: [
        { label: '检查更新', click: () => checkForUpdate() },
        { label: '重新加载界面', accelerator: 'CmdOrCtrl+R', click: () => mainWindow && mainWindow.reload() },
        { label: '打开开发者工具', accelerator: 'CmdOrCtrl+Shift+I', click: () => mainWindow && mainWindow.webContents.openDevTools() },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' }, { label: '重做', role: 'redo' },
        { type: 'separator' }, { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- 生命周期 ----------
app.whenReady().then(() => {
  buildMenu();
  bootstrap().catch((e) => {
    console.error(e);
    dialog.showErrorBox('启动失败', e.message || String(e));
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (dshProcess) { try { dshProcess.kill(); } catch (e) { /* ignore */ } }
  app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  if (dshProcess) { try { dshProcess.kill(); } catch (e) { /* ignore */ } }
  if (tray) { try { tray.destroy(); } catch (e) { /* ignore */ } }
});
