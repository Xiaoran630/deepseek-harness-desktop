/**
 * patch-browse.js —— 给 dsh 的 browse 目录选择器加 Windows 盘符支持
 *
 * 修复两个上游限制：
 *  1. host 端（dsh-host-directory-picker-browse）在根目录（如 C:\）不列盘符
 *     （Node opendir 不枚举 D:、F: 等盘符）→ 补上盘符列表。
 *  2. client 端（dsh-client-ui-directory-picker-browse）在主目录时折叠祖先面包屑，
 *     用户无法上到根目录 → 保留根目录祖先面包屑，让用户能点 C:\ 看到盘符。
 *
 * 用法: node patch-browse.js <dsh-runtime-dir>
 * 在 installDsh 完成后调用，dsh 每次更新重新安装都会重新应用。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const runtimeDir = process.argv[2];
if (!runtimeDir) { console.error('用法: node patch-browse.js <dsh-runtime-dir>'); process.exit(1); }

function applyPatch(pkgFile, oldStr, newStr, alreadyMarker) {
  const p = path.join(runtimeDir, 'node_modules', '@deepseek-ai', pkgFile);
  if (!fs.existsSync(p)) { console.log('[patch] 跳过（不存在）:', pkgFile); return; }
  let content = fs.readFileSync(p, 'utf8');
  if (alreadyMarker && content.includes(alreadyMarker)) {
    console.log('[patch] 已应用，跳过:', pkgFile);
    return;
  }
  if (!content.includes(oldStr)) {
    console.log('[patch] 未找到目标代码:', pkgFile);
    return;
  }
  content = content.replace(oldStr, newStr);
  fs.writeFileSync(p, content);
  console.log('[patch] 已应用:', pkgFile);
}

// 1. host：根目录列盘符
applyPatch(
  'dsh-host-directory-picker-browse/lib/index.js',
  'import { mkdir, opendir, stat } from "node:fs/promises";',
  'import { existsSync } from "node:fs";\nimport { mkdir, opendir, stat } from "node:fs/promises";',
  'existsSync'
);

applyPatch(
  'dsh-host-directory-picker-browse/lib/index.js',
  '\t\treturn {\n\t\t\tpath: target,\n\t\t\thome,\n\t\t\tcrumbs: ancestryCrumbs(target),\n\t\t\tentries,\n\t\t\ttruncated\n\t\t};',
  '\t\t// Windows: 根目录时列出其他盘符（Node opendir 不枚举盘符）\n' +
  '\t\tif (process.platform === "win32" && /^[A-Za-z]:[\\\\/]$/.test(target)) {\n' +
  '\t\t\tfor (let code = 65; code <= 90; code++) {\n' +
  '\t\t\t\tconst letter = String.fromCharCode(code);\n' +
  '\t\t\t\tconst drivePath = letter + ":\\\\";\n' +
  '\t\t\t\ttry {\n' +
  '\t\t\t\t\tif (existsSync(drivePath)) entries.unshift({ name: letter + ":", path: drivePath, hidden: false });\n' +
  '\t\t\t\t} catch (e) { /* ignore */ }\n' +
  '\t\t\t}\n' +
  '\t\t}\n' +
  '\t\treturn {\n\t\t\tpath: target,\n\t\t\thome,\n\t\t\tcrumbs: ancestryCrumbs(target),\n\t\t\tentries,\n\t\t\ttruncated\n\t\t};',
  'existsSync(drivePath)'
);

// 2. client：保留根目录祖先面包屑
applyPatch(
  'dsh-client-ui-directory-picker-browse/lib/client.js',
  '\t\tfunction displayCrumbs(listing, homeLabel) {\n\t\t\tconst homeIndex = listing.crumbs.findIndex((crumb) => crumb.path === listing.home);\n\t\t\tif (homeIndex === -1) return listing.crumbs;\n\t\t\tconst tail = listing.crumbs.slice(homeIndex + 1);\n\t\t\treturn [{\n\t\t\t\tname: homeLabel,\n\t\t\t\tpath: listing.home,\n\t\t\t\thidden: false\n\t\t\t}, ...tail];\n\t\t}',
  '\t\tfunction displayCrumbs(listing, homeLabel) {\n\t\t\tconst homeIndex = listing.crumbs.findIndex((crumb) => crumb.path === listing.home);\n\t\t\tif (homeIndex === -1) return listing.crumbs;\n\t\t\tconst tail = listing.crumbs.slice(homeIndex + 1);\n\t\t\tconst roots = listing.crumbs.slice(0, homeIndex);\n\t\t\treturn [...roots, {\n\t\t\t\tname: homeLabel,\n\t\t\t\tpath: listing.home,\n\t\t\t\thidden: false\n\t\t\t}, ...tail];\n\t\t}',
  'const roots = listing.crumbs.slice(0, homeIndex);'
);
