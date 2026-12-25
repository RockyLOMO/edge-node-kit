# TestHub Socket.IO vendor bundles

- `socketio-server.mjs`：由 `socket.io@4.8.4` 经 esbuild 打成自包含 ESM（Node 平台，`ws` 内联，`bufferutil`/`utf-8-validate` 可选原生依赖外部化并带 `createRequire` banner，无原生依赖时自动降级 JS）。
- `socketio-client.mjs`：由 `socket.io-client@4.8.4` 同法打包。

重新生成：`node test-hub/scripts/build-socketio-vendor.mjs`（脚本在系统临时目录安装固定版本依赖再打包，不修改仓库根 `package.json` / `package-lock.json`，以保持 TestAgent 检出 `linkNodeModules` 的种子 lockfile 一致性）。

许可：Socket.IO / Engine.IO / ws 均为 MIT 许可，完整许可声明保留在各 `.mjs` 文件末尾的 license 注释中。
