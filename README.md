# DeepSeek Harness Desktop

DeepSeek Harness（`@deepseek-ai/dsh`）的跨平台桌面版（Windows / macOS / Linux）。把官方的 Agent 命令行工具打成一个开箱即用的桌面应用——Electron 壳 + 运行时自动安装/更新官方 dsh，**官方发版即自动跟进，无需重新打包**。

![Electron](https://img.shields.io/badge/Electron-38-47848f) ![Node](https://img.shields.io/badge/Node-22.22-339933) ![License](https://img.shields.io/badge/License-MIT-blue)

## 功能特性

- 🖥️ **开箱即用**：双击启动，首次自动安装官方 dsh，之后秒开
- 💻 **跨平台**：支持 Windows（exe/zip）、macOS（dmg/tar.gz）与 Linux（tar.gz）
- 🔄 **自动更新**：每次启动后台检查官方 npm 最新版，发现新版提示一键升级，无需重装
- 🐋 **蓝色鲸鱼图标**：DeepSeek 官方 logo 作为应用与托盘图标
- 📌 **系统托盘**：点 X 关闭时可选择「隐藏到系统托盘」后台运行，托盘右键菜单提供打开主页面 / 检查更新 / 关闭
- 🗂️ **多盘符工作区**：目录选择器支持切换 C/D/E/F 等盘符（已针对 Windows 打补丁）

## 下载安装

从 [Releases](../../releases) 页面下载对应平台的安装包：

| 平台 | 文件 | 说明 |
|---|---|---|
| Windows | `DeepSeek Harness Setup *.exe` | 安装程序，双击安装（可选目录，自动创建快捷方式） |
| Windows | `*-win.zip` | 免安装压缩包，解压即用 |
| macOS (Intel) | `*.dmg` | 双击挂载后拖入「应用程序」文件夹 |
| macOS (Intel) | `*-mac.tar.gz` | 压缩包，解压 `.app` 拖入「应用程序」 |
| Linux (x64) | `*-linux.tar.gz` | 压缩包，解压后运行 `deepseek-harness` |

> ⚠️ macOS 版暂未代码签名（无 Apple 开发者证书），首次打开若被 Gatekeeper 拦截：右键应用图标 →「打开」，或执行 `xattr -cr "/Applications/DeepSeek Harness.app"`。Windows 版同理，SmartScreen 提示时点「仍要运行」。

## 使用说明

1. 安装后启动应用，首次启动会自动安装 dsh（约 1 分钟，有 loading 界面）
2. 进入后在 **Settings → Models** 填入 DeepSeek API key
3. 点击 **Choose workspace** 选择工作区目录（可切换盘符）
4. 关闭窗口时可选择隐藏到系统托盘，随时从托盘图标恢复

## 更新机制

- 应用只打包 Electron 壳 + npm，**dsh 本体运行时安装到用户数据目录**
- 每次启动约 8 秒后，后台检查官方 `@deepseek-ai/dsh` 最新版本
- 官方发新版 → 弹提示「立即重启」→ 自动升级 dsh 并重启，**全程无需重打包 exe**
- 也可随时从托盘菜单手动「检查更新」

## 从源码构建

```bash
# 环境：Node 20+、npm
npm install          # 使用国内镜像（见 .npmrc）
npm start            # 开发运行
npm run dist         # 打包 Windows 安装程序（输出到 release/）
npm run dist:mac     # 打包 macOS（需在 macOS 上执行，输出 dmg/tar.gz）
npm run dist:linux   # 打包 Linux（输出 tar.gz）
```

## 技术要点

- **Electron 38**（内置 Node 22.22）—— dsh 需要 Node 22.15+ 的 `node:zlib` zstd 与 `node:module.stripTypeScriptTypes` API，Electron 33 的 Node 20 会直接崩溃
- **运行时安装 dsh**：`--legacy-peer-deps` + 显式版本补装 peer 依赖（官方 npm 包的 18 个 peer 依赖 `latest` dist-tag 有发布缺陷，错误指向 `0.0.1-rc.x`）
- **盘符补丁**（`patch-browse.js`）：dsh 的 browse 目录选择器在 Windows 上列不出其他盘符（Node `opendir` 不枚举盘符），安装后自动打补丁：根目录列盘符 + 保留根目录面包屑
- **目录选择器 backend**：注入 `SSH_TTY` 环境变量让 dsh 走 browse backend（web UI 内列目录），避开 Electron 环境下不可用的原生 COM 对话框

## 目录结构

```
├── main.js            # Electron 主进程（dsh 启动/更新/托盘/窗口）
├── preload.js         # preload 占位
├── patch-browse.js    # dsh browse 目录选择器盘符补丁
├── package.json       # 依赖 + electron-builder 配置
└── assets/            # 应用图标、托盘图标
```

## License

[MIT](LICENSE)
