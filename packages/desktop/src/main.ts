/**
 * delta-agent 桌面壳 —— Electron main 进程（方案 B）。
 *
 * 架构：main 进程进程内托管 core 的 serve 运行时（createServeRuntime），
 * BrowserWindow 加载本地 server（127.0.0.1 随机端口），API 走 authToken 鉴权。
 * 主进程不拉 Ink TUI；cron 到期任务以 ELECTRON_RUN_AS_NODE 子进程跑 @delta/cli run。
 *
 * 安全基线：contextIsolation + sandbox 开启、nodeIntegration 关闭；
 * server 仅监听回环地址，/api/* 强制 token（静态资源豁免，无敏感数据）。
 *
 * cron：注入 spawn 执行器并托管调度器（ELECTRON_RUN_AS_NODE + @delta/cli）；
 * 签名/公证挂起（发布前补齐）；自动更新二期。
 */
import { createDesktopCronExecutor } from './cron-desktop.js';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, shell, Tray } from 'electron';
import { createServeRuntime, type ServeRuntime } from '@delta/host';
import { FILES, userConfigDir } from '@delta/core/paths';
import { RunLog } from '@delta/core/logging';
import { checkForUpdate, type UpdateCheckResult } from '@delta/core/update';
import { ElectronNotifier } from './electron-notifier.js';

const APP_ID = 'com.delta.agent';
const DEV_SERVER_ORIGIN = process.env.DELTA_DESKTOP_DEV_ORIGIN ?? '';

/** 托盘是否可用（bootstrap 内判定）：决定关窗语义（驻留 vs 退出） */
let trayActive = false;

/** 单实例锁：防双实例并发写 ~/.delta/agent.db（WAL 下读安全、写竞争无收益） */
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// Windows 通知（toast）必须设置 AppUserModelId，否则不显示/来源错误
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID);
}

// 控制台为纯深色 UI：强制 dark 原生主题，避免 Windows 默认白色标题栏/窗框与深色页面割裂
nativeTheme.themeSource = 'dark';

/** Vue 构建产物解析：打包形态 extraResources > 仓库 dev 形态 > 显式 env */
function resolveWebDistDir(): string | undefined {
  const candidates = [
    process.env.DELTA_WEB_DIST,
    // electron-builder extraResources（打包后 resources/web）
    process.resourcesPath ? path.join(process.resourcesPath, 'web') : undefined,
    // 仓库开发形态：packages/desktop/dist/main.js → packages/web/dist
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist'),
  ].filter((d): d is string => Boolean(d));
  return candidates.find((d) => fs.existsSync(path.join(d, 'index.html')));
}

/**
 * 窗口/托盘图标：icons/icon.png 已随 electron-builder files 打进 asar，
 * dev 与打包形态路径解析一致（同为相对 main.js 的 ../icons/icon.png）。
 * 解析失败（图标文件缺失）静默回退，此时托盘不创建、关窗退回「关闭即退出」。
 */
function resolveWindowIcon(): string | undefined {
  const iconPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../icons/icon.png');
  return fs.existsSync(iconPath) ? iconPath : undefined;
}

function createTray(iconPath: string): Tray {
  if (process.platform !== 'darwin') return new Tray(iconPath);
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36">',
    '<path fill="none" stroke="#000" stroke-width="3" stroke-linejoin="round" d="M18 4 33 32H3z"/>',
    '</svg>',
  ].join('');
  let image = nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
  );
  let template = true;
  if (image.isEmpty()) {
    image = nativeImage.createFromPath(iconPath);
    template = false;
  }
  image = image.resize({ width: 22, height: 22 });
  if (!image.isEmpty()) image.setTemplateImage(template);
  return new Tray(image);
}

async function bootstrap(): Promise<void> {
  const authToken = crypto.randomBytes(32).toString('hex');
  const notifier = new ElectronNotifier();
  let runtime: ServeRuntime;
  try {
    runtime = await createServeRuntime({
      port: 0, // 临时端口避让（实际端口经 runtime.port 回读）
      authToken,
      webDistDir: resolveWebDistDir(),
      registerProject: false, // 桌面端无 cwd 概念：项目由 UI 创建（POST /api/projects）
      ...((): { cronExecutor?: ReturnType<typeof createDesktopCronExecutor>; cronScheduler: 'auto' | 'off' } => {
        const cronExecutor = createDesktopCronExecutor();
        if (!cronExecutor) {
          console.warn('ℹ cron：未找到 @delta/cli 入口，定时任务不会自动触发（请先 pnpm build @delta/cli 后重打安装包）');
          return { cronScheduler: 'off' };
        }
        return { cronExecutor, cronScheduler: 'auto' };
      })(),
      notify: notifier,
      log: (line) => console.log(line),
      logError: (line) => console.error(line),
    });
  } catch (e) {
    console.error(`✘ serve 运行时启动失败：${(e as Error).message}`);
    app.quit();
    return;
  }

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    title: 'delta-agent',
    autoHideMenuBar: true,
    // 与 web 主题 --bg 对齐：消除首帧白闪与深色标题栏下的色差
    backgroundColor: '#0f1115',
    icon: resolveWindowIcon(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // preload 必须走 CommonJS（preload.cjs）：sandbox 窗口不接受 ESM preload，
      // 由 preload.cts 经 tsc 编译产出；写成 preload.js 会被静默忽略、桥接失效。
      preload: path.join(path.dirname(fileURLToPath(import.meta.url)), 'preload.cjs'),
    },
  });

  if (DEV_SERVER_ORIGIN) {
    // Web 控制台 vite dev 形态（HMR；API 直连本地 server 由 vite 代理配置承接）
    void win.loadURL(DEV_SERVER_ORIGIN);
  } else {
    void win.loadURL(`http://127.0.0.1:${runtime.port}/?auth=${authToken}`);
  }

  // 前台抑制：notifier 据窗口可见/聚焦状态决定是否弹系统通知（挂后面才提醒）
  notifier.setWindow(win);

  // ── 托盘驻留（Windows 系统托盘 / macOS 顶部菜单栏）────────────────────────
  // 反馈：关闭窗口 = 隐藏到托盘（软件不退出），托盘「退出」才真正退出。
  // 图标缺失（dev 部分形态）时退回旧行为：关窗即退出，避免窗口藏起来无法召回。
  let quitting = false;
  const trayIcon = resolveWindowIcon();
  const showMain = (): void => {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  const tray = trayIcon ? createTray(trayIcon) : undefined;
  if (tray) {
    trayActive = true;

    // ── F-50：托盘「检查更新」+ 新版本角标 + 跳转 Release（AC-50-3）────────
    // 菜单随检查状态重建：checking（检查中禁用入口）/ 有新版（插入新版本项 + 角标）/ 无新版 / 检查失败。
    // F-41 留档：更新事件写 serve-YYYYMMDD.log（source=update），失败静默（目录不可写则不留档）。
    let updateLog: RunLog | undefined;
    try {
      updateLog = new RunLog({ dir: `${userConfigDir()}/${FILES.logsDir}` });
    } catch {
      updateLog = undefined;
    }
    type TrayUpdateState = { phase: 'checking' } | { phase: 'idle'; result?: UpdateCheckResult; error?: string };
    let trayUpdate: TrayUpdateState = { phase: 'idle' };
    const refreshTrayMenu = (): void => {
      const updateItem =
        trayUpdate.phase === 'checking'
          ? { label: '正在检查更新…', enabled: false }
          : { label: '检查更新…', click: () => void checkUpdate() };
      const template: Electron.MenuItemConstructorOptions[] = [
        { label: '显示主窗口', click: showMain },
        { type: 'separator' },
        updateItem,
      ];
      if (trayUpdate.phase === 'idle' && trayUpdate.result?.hasUpdate) {
        const r = trayUpdate.result;
        template.push({
          label: `⬆ 新版本 ${r.latestVersion} 可用（点击查看）`,
          click: () => void shell.openExternal(r.releaseUrl || 'https://gitee.com/lwly/delta-agent/releases'),
        });
      } else if (trayUpdate.phase === 'idle' && trayUpdate.error) {
        template.push({ label: `更新检查失败：${trayUpdate.error}`, enabled: false });
      }
      template.push({ type: 'separator' }, {
        label: '退出',
        click: () => {
          quitting = true;
          app.quit();
        },
      });
      tray.setContextMenu(Menu.buildFromTemplate(template));
      // 角标：有新版时 macOS 菜单栏图标旁显示 ●，并同步 tooltip
      if (trayUpdate.phase === 'idle' && trayUpdate.result?.hasUpdate) {
        tray.setTitle('●');
        tray.setToolTip(`delta-agent — 新版本 ${trayUpdate.result.latestVersion} 可用`);
      } else if (trayUpdate.phase === 'idle' && trayUpdate.error) {
        tray.setTitle('');
        tray.setToolTip('delta-agent — 更新检查失败');
      } else {
        tray.setTitle('');
        tray.setToolTip('delta-agent');
      }
    };
    const checkUpdate = async (): Promise<void> => {
      trayUpdate = { phase: 'checking' };
      refreshTrayMenu();
      try {
        const result = await checkForUpdate({ currentVersion: app.getVersion(), log: updateLog });
        trayUpdate = result.hasUpdate
          ? { phase: 'idle', result }
          : { phase: 'idle', result, error: undefined };
        updateLog?.append(
          result.hasUpdate ? 'info' : 'debug',
          'update',
          result.hasUpdate
            ? `[desktop] 发现新版本 ${result.latestVersion}（当前 ${result.currentVersion}）：${result.releaseUrl}`
            : `[desktop] 已是最新（远端 ${result.latestVersion}）`,
        );
      } catch (e) {
        // AC-50-4：失败静默留档，不打扰用户主流程（菜单里保留一条可忽略的失败项）
        updateLog?.append('warn', 'update', `[desktop] 更新检查失败：${(e as Error).message}`);
        trayUpdate = { phase: 'idle', error: '网络或更新源不可用' };
      }
      refreshTrayMenu();
    };
    refreshTrayMenu();

    // Windows 左键单击托盘图标唤起主窗口；macOS 设置了 contextMenu 后 click 即展开菜单
    if (process.platform !== 'darwin') tray.on('click', showMain);
  }

  // 关闭窗口 → 隐藏驻留（托盘可召回）；托盘「退出」/ app.quit() 时放行
  win.on('close', (e) => {
    if (!quitting && tray) {
      e.preventDefault();
      win.hide();
    }
  });

  // 注册项目：渲染进程经桥接请求系统目录选择器（sandbox 开启，渲染侧无 Node 能力）。
  // 仅回传所选绝对路径字符串，不做任何 fs 操作；鉴权沿用 /api 侧（注册仍走 POST /api/projects）。
  ipcMain.handle('dialog:pick-directory', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: '选择项目根目录',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  app.on('second-instance', () => {
    showMain();
  });

  // 优雅退出：关 server → 断 MCP → 关 SQLite
  app.on('before-quit', (e) => {
    if (quitting) return;
    quitting = true;
    e.preventDefault();
    void runtime
      .dispose()
      .catch(() => undefined)
      .finally(() => app.quit());
  });
}

app.whenReady().then(bootstrap).catch((e) => {
  console.error(`✘ 桌面壳初始化失败：${(e as Error).message}`);
  app.quit();
});

// 托盘驻留形态：关窗 = 隐藏（win.on('close') 拦截），全部窗口关闭不退出；
// 真正退出只有两条路：托盘菜单「退出」/ app.quit()（before-quit 负责 dispose 收尾）。
// 无托盘图标（dev 缺图标）形态保留旧行为：全部窗口关闭即退出，避免窗口藏起来无法召回。
app.on('window-all-closed', () => {
  if (!trayActive) app.quit();
});
