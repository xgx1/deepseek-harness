# DeepSeek Harness（Bun + Elysia + Tauri v2 版）

[English](README.md) | 中文

> ⚡ **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`deepseek-ai/deepseek-harness`）的高性能原生发行版，原生运行于 Bun、Elysia 与 Tauri v2。**<br>
> 完全移除 Node.js、pnpm 与 Electron，同时保留上游 **Cordis** 内核、官方 Web UI 与插件生态兼容性。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/Bun->=1.4.0-black?logo=bun)](https://bun.sh)
[![Elysia](https://img.shields.io/badge/Elysia-v1.4.32-blueviolet)](https://elysiajs.com)
[![Tauri](https://img.shields.io/badge/Tauri-v2.12.5-24C8DB?logo=tauri)](https://v2.tauri.app)

---

## 📋 系统与工具前置条件

| 用户类型 | 目标 | 前置条件 | 备注 |
| :--- | :--- | :--- | :--- |
| **终端用户（桌面 / 二进制）** | 独立应用 / CLI | **无** | 不需要外部 Node.js、Bun 或 pnpm |
| **贡献者 / 开发者** | 源码构建与 CI | **Bun >= 1.4.0** | 已在 Linux、macOS、Windows 的 `Bun 1.4.x` 上测试 |
| **桌面壳打包者** | Tauri v2 安装包 | **Rust >= 1.75** | 可选；仅编译 Tauri 原生壳时需要 |

---

## 🛠️ Bun 兼容性工程

`dsh-bun` 解决了导致标准上游 DSH 无法在 Bun 下运行的具体故障模式：

| 子系统 / 问题 | 上游在 Bun 下的失败模式 | `dsh-bun` 解决方案 |
| :--- | :--- | :--- |
| **`node:module.stripTypeScriptTypes`** | Bun 缺少 Node 22 API，Worker 线程崩溃 | 在 `ptc-runtime-node` 中以原生 `new Bun.Transpiler({ loader: 'ts' })` 替换 |
| **JSC `[native code]` 与装饰器** | JavaScriptCore 方法签名破坏参数反射 | 修补 `json-wire.ts`、`json-schema.ts`、`packages/api/gateway` 与 `vendor/cordis` 的参数解析 |
| **虚拟文件系统与 Node HMR 钩子** | 编译二进制的虚拟路径（`B:\~BUN` / `/$bunfs`）导致 Node 钩子 ENOENT | 在 `packages/boot/hmr`、`packages/boot/app-boot` 与 `packages/boot/plugin-manager` 中加锚点校验守卫 |
| **子进程 / PTY 执行** | 直接依赖 `koffi` C++ 插件在编译二进制中失败 | 迁移到原生 `bun:ffi`（`kernel32.dll`、`advapi32.dll`），带安全进程兜底（`process.kill(pid, 0)`）并使用现代 `IFileOpenDialog` |

---

## 🚀 架构升级

| 上游组件 | 上游架构 | DSH Bun 版 | 优势 |
| :--- | :--- | :--- | :--- |
| **JavaScript 运行时** | Node.js（v20+） | **Bun**（>= 1.3.14） | 瞬时启动、原生 TS/JSX 执行、开发期无需转译构建步骤 |
| **包管理器** | `pnpm`（pnpm-workspace） | **Bun Workspaces** | 干净快速的 monorepo 工作区管理，统一锁文件与瞬时解析 |
| **Web 与 WS 服务** | Node `node:http` + WS | **Bun 上的 Elysia** | 高吞吐 HTTP 与 WebSocket 无缝映射到 Cordis `ctx.webServer`，带 socket upgrade 桥接 |
| **CLI 与运行时分发** | 多文件 Node 脚本 + 外部 `node_modules` | **单文件独立二进制（`dsh-bun`）** | 2,882 个模块与 231 个核心插件通过 `bun build --compile` 编入单一可执行文件（升级后数量会随上游增长） |
| **插件包操作** | 需要宿主机安装全局 `pnpm` | **自托管 Bun 运行时（`BUN_BE_BUN=1`）** | `dsh-bun` 自身充当包管理器，宿主机无需 Node.js 或 Bun |
| **桌面应用** | Electron（约 230MB+ 运行时占用） | **Tauri v2**（约 3.9MB 原生壳） | 超轻内存占用、瞬时启动、零白屏闪烁、系统原生 webview |

---

## ⚡ 实测基准与原生分发体积

以下基准直接对比官方上游发行版，展示 `dsh-bun` 与 `dsh-desktop` 的实测运行时性能、并发吞吐与分发优势：

### 1. 分发与压力测试对比

| 性能与分发指标 | 官方上游（`@deepseek-ai/dsh` / Node.js） | `dsh-bun`（Bun + Elysia + Tauri v2） | 优势 |
| :--- | :--- | :--- | :--- |
| **安装包体积** | **460.74 MB**（`node_modules` 中 26,292 个文件） | **120.36 MB**（`dist/dsh-bun.exe`，单文件） | **磁盘占用约小 3.8 倍**，零文件碎片 |
| **桌面壳体积** | **约 230 MB+**（Electron 运行时包） | **3.91 MB**（`dsh-desktop.exe`） | 原生系统 webview 壳**约小 60 倍** |
| **宿主机前置条件** | 需要宿主机 Node.js（v20+）、npm/pnpm、构建工具 | **零运行时前置条件** | 100% 自包含独立可执行文件 |
| **干净机器可用性** | ⚠️ 全新 `npm install` 因缺少传递依赖导致 33 个插件启动失败 | ✅ **234 个内建插件**通过懒加载 thunk 预打包进可执行文件 | 100% 离线、零依赖启动 |
| **CLI 冷启动（`--help`）** | 约 130–250 ms（Node 冷启动） | **约 400 ms**（自包含可执行文件） | 原生参数解析 |
| **无头启动至 HTTP 200** | 约 1,800–2,500 ms | **约 1,800–2,100 ms** | 完整 Cordis 内核 + Elysia HTTP 路由 + 认证握手 |
| **空闲内存占用（Working Set）** | 约 180–320 MB | **约 22–29 MB** | **空闲 RAM 约低 6–10 倍**（启动后 Win32 trim） |
| **HTTP 并发吞吐** | 约 250–400 req/sec | **1,411.2 – 1,572.1 req/sec** | 通过 Bun HTTP + Elysia 路由**吞吐约高 4 倍** |
| **请求延迟（1k 负载下 $p_{95}$）** | 约 1,200–2,000 ms | **583.04 ms** | 负载下有可预测的延迟上限 |
| **请求延迟（1k 负载下 $p_{99}$）** | 约 2,500+ ms | **625.77 ms** | 零 socket 丢弃或队列超时 |

### 2. 内存占用生命周期（RSS / Working Set）

在 Windows x64 上，`dsh-bun` 使用启动后 JavaScriptCore 垃圾回收（`Bun.gc(true)`）与动态 Win32 Working Set 裁剪（`SetProcessWorkingSetSize`）来回收物理内存：

```
[T+1s] PID 29196 Working Set: 251.38 MB  (AST parsing & initialization)
[T+2s] PID 29196 Working Set: 406.42 MB  (Web server listening, route registration)
[T+3s] PID 29196 Working Set:   1.21 MB  (Post-boot Bun.gc(true) + SetProcessWorkingSetSize trim)
[T+4s] PID 29196 Working Set:  27.74 MB  (Event loop settled)
[T+5s] PID 29196 Working Set:  28.91 MB  (Stable idle state — sub-30 MB)
```

> *注：上游 Node/Electron 基准在不同环境下差异较大；dsh-bun 指标在 Windows x64（Bun 1.3.5）上测得。*
>
> **复现命令：**
> ```bash
> bun scripts/benchmark.ts
> # Or using npm/bun script:
> bun run benchmark
> ```

---

## 🌟 运行时零外部 Node、pnpm 或 Bun 依赖

对于运行预构建 **DeepSeek Harness（Bun 版）**分发的终端用户，宿主机操作系统**不需要任何运行时依赖**：
- **无需 Node.js**
- **无需 pnpm**
- **无需 Bun**

独立可执行文件将完整的 Bun JavaScript 运行时、Cordis 内核与内建插件嵌入单一二进制。

### 构建目标区分

- **`bun run build:binary`（独立 CLI）**：
  编译无头 CLI 可执行文件（`dist/dsh-bun` 或 `dist/dsh-bun.exe`），包含 Cordis 内核、CLI 入口与无头服务。适合服务器、自动化流水线、CI/CD runner 与终端智能体。
- **`bun run build:sidecar`（`scripts/build-sidecar.ts`）**：
  构建生产 Web UI（`apps/web/dist`）与全部 78+ 客户端插件 bundle（`web-dist`），并将宿主目标 sidecar 可执行文件编译到 `apps/desktop/src-tauri/binaries/`，以平台 target-triple 命名（如 `dsh-bun-x86_64-pc-windows-msvc.exe`），用于 Tauri v2 桌面安装包。

---

## 🔌 Elysia 与 Bun 服务端架构

上游 DeepSeek Harness 依赖 Cordis 的服务注册（`ctx.webServer`）暴露 HTTP 端点、静态前端资源与 WebSocket 通道（用于 agent 流式输出、终端多路复用与 HMR）。

在 `packages/host/webserver` 中，服务器运行于 **Bun 运行时，使用 Elysia 请求路由，并刻意保留兼容 Node 的 `http.Server` socket upgrade 桥接，以便与上游 Cordis 插件和 WebSocket 网关 100% 兼容**。

服务器维持标准 socket upgrade 生命周期约定（`server.emit('upgrade', req, socket, head)`）。因此所有现有上游 WebSocket 插件（如 `dsh-api-gateway`、远程访问、实时终端会话与 HMR）都能继续无缝工作，无需感知底层服务器已更换。

---

## 🔒 安全与信任须知

`dsh-bun` 继承上游 DeepSeek Harness 的权限与执行模型：
- **宿主机权限：** 除非配置了显式沙箱运行器（如 Docker、Podman 或远程 runner），agent 工具、CLI 命令、脚本与插件均以运行 `dsh-bun` 的宿主机操作系统账号权限执行。
- **插件安全：** 插件可以执行代码并访问网络资源。仅从你信任的来源安装插件并执行 agent 工作流。
- **凭据存储：** API 密钥与 provider token 存储在用户 profile 目录（`~/.dsh` / `%USERPROFILE%\.dsh`）本地文件中，使用标准文件访问权限。

---

## 🌟 上游保真与兼容性

1. **未受破坏的 Cordis 内核：** 所有 Cordis 服务、上下文作用域（`ctx`）、事件总线与插件生命周期钩子都完全按上游设计运行。
2. **官方 Web UI：** 生产前端（`apps/web`）直接与二进制一同打包，开发期支持热重载，生产期无缝内嵌服务。
3. **插件兼容性：** 面向上游 Cordis 插件兼容性设计，已针对官方核心插件与具代表性的社区插件面验证（见 [`docs/PLUGIN_COMPATIBILITY.md`](./docs/PLUGIN_COMPATIBILITY.md)）。

---

## 📦 快速开始

### 前置条件

- [Bun](https://bun.sh)（>= 1.3.14）
- （可选，用于桌面壳构建）[Rust](https://rustup.rs)（>= 1.75）及 Tauri v2 前置条件

### 1. 安装

```bash
# Clone the repository
git clone https://github.com/evinelias/dsh-bun.git
cd dsh-bun

# Install dependencies with Bun
bun install
```

### 2. 以开发模式运行

```bash
# Run the CLI / Web server in development mode
bun apps/cli/src/bin.ts web

# Or run with full Web UI frontend dev server
bun run dev:web
```

### 3. 验证启动与内核

```bash
# Run kernel, Elysia webserver, and authentication verification
bun run test:boot
```

### 4. 编译独立 CLI 二进制

将整个 harness（全部模块 + 内建插件 + 内嵌清单）编译为独立可执行文件：

```bash
# Builds apps/web and compiles dist/dsh-bun (or dist/dsh-bun.exe)
bun run build:binary
```

在任意机器上测试编译出的独立二进制（宿主机无需 Node.js 或 Bun！）：

```bash
./dist/dsh-bun web
```

### 5. 构建并运行原生 Tauri v2 桌面应用

```bash
# 1. Build the Web UI and sidecar binary tagged with host target-triple
bun run build:sidecar

# 2. Run desktop app in development
cd apps/desktop/src-tauri
cargo run

# 3. Build optimized production desktop executable (~3.9MB release shell)
cargo build --release
```

---

## 🛠️ 仓库与架构地图

- `apps/cli/`：独立入口（`src/bin.ts`）、内建插件注册表生成器与 CLI 命令处理器。
- `apps/desktop/`：编排无头 `dsh-bun` sidecar 的轻量 Tauri v2 应用。
- `apps/web/`：官方 Vue 3 + Tailwind Web UI 前端。
- `packages/host/webserver/`：实现 Cordis `ctx.webServer` 的 Elysia HTTP 与 WebSocket 宿主。
- `packages/boot/plugin-manager/`：包操作、兼容性豁免与自托管 `BUN_BE_BUN` 执行。
- `vendor/loader/`：为内存虚拟内建插件解析修补过的 Cordis 插件加载器。
- `scripts/benchmark.ts`：测量启动、内存与二进制体积的可复现基准套件。
- `scripts/test-boot.ts`：验证 Cordis 内核、Elysia 路由与会话认证的自动化集成测试。
- `scripts/sync-upstream.ts`：从官方 `deepseek-ai/deepseek-harness` 同步、合并并重新生成内建插件的一条命令工具。

---

## 🔄 与上游同步

从官方 `deepseek-ai/deepseek-harness` 仓库拉取后续版本与补丁：

```bash
# Fetch latest upstream commits and regenerate plugin registry
bun run scripts/sync-upstream.ts

# Merge upstream changes
git merge upstream/main

# Rebuild sidecar
bun run build:sidecar
```

---

## ⚖️ 许可与归属

本项目基于 [MIT 许可证](LICENSE) 授权。

- 原始 DeepSeek Harness 代码库版权归 2026 DeepSeek AI 所有。
- 原生 Bun + Elysia + Tauri v2 分发由 EVIN 与贡献者维护。
