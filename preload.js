// preload 占位 —— 当前 dsh web UI 是独立服务，无需 IPC 桥。
// 保留此文件供未来扩展（例如向渲染进程暴露版本/更新信息）。
'use strict';

// 暴露当前应用与 dsh 版本信息给渲染进程（可选）
process.once('loaded', () => {
  // 暂不使用
});
