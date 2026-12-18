# AI 工作台 · Workbench

> 一站式 AI 工作平台 —— 既能聚合常用 AI 工具一键直达，更能让**多个 AI 真正协同工作**。工具聚合页零后端纯静态；协同工作台需要一个本地网关（零依赖）来编排多模型。

## 附件与图片

任务描述下方可直接选择、拖拽或粘贴截图上传附件，单个 ≤ 8MB，一次任务最多带 8 个。文件保存在服务器 `data/uploads/<用户>/`，按账号隔离，其他账号无法读取。

| 类型 | 处理方式 |
| --- | --- |
| png / jpg / gif / webp | 校验文件头；开启「图片直传视觉模型」后原图发给支持看图的模型 |
| txt / md / csv / json / xml / 代码等文本 | 提取正文（最多 2 万字）并注入任务 |
| docx / xlsx | 解析文档内容并提取文字 |
| pdf | 仅能提取可读文本层；扫描件无法提取，会提示按文件名处理 |

真实模型调用尚未在厂商接口上实测：本次验证使用本机模拟接口，确认了密钥由服务端注入、附件文本与图片按预期发出。

## 密钥：由服务器托管

浏览器不再保存 API Key。在 AI 卡片粘贴密钥回车后，密钥经 AES-256-GCM 加密存入服务器 `data/secrets.json`，调用模型时由服务器注入，浏览器只提交一次、不回显、不保存。每个账号的密钥相互独立。

不想用密钥有两条路：
- **Ollama 本地模型**：选「Ollama 本地」服务商，不需要密钥，数据不出本机。
- **服务器环境变量托管**：管理员在服务器设置 `WB_KEY_<服务商标识大写>`（如 `WB_KEY_DEEPSEEK`），所有登录账号可直接使用，且任何人都看不到密钥。

## 集成中心：把 WorkBuddy 接成执行节点（`integrate.html`）

豆包应用与 WorkBuddy 客户端都不提供供第三方程序调用的接口，所以它们不能被直接「整体接入」。可行的方式是把它们接到各自合适的位置：
- 豆包：协同中的豆包节点使用火山方舟的豆包模型接口。
- WorkBuddy：作为执行节点，由后台守护 `wb-worker.js` 常驻接收平台派单。

**执行节点工作方式（平台主控，WorkBuddy 执行）：** 平台派单后经实时推送（实测延迟约 1ms）送到执行节点；节点按任务号定向领取，调用 WorkBuddy 桌面版自带的内置命令行引擎（`C:\Program Files\WorkBuddy\versions\<版本>\resources\app.asar.unpacked\cli\bin\codebuddy`）用本机账号执行，结果自动回写平台并进入验收。不需要人工粘贴指令，也不需要定时轮询。

**首次使用需给引擎登录一次账号**（桌面版已登录不等于命令行已登录）。在终端执行：

```
"C:\Program Files\WorkBuddy\versions\5.13.2\resources\app.asar.unpacked\cli\bin\codebuddy"
/login
```

未登录时任务会立即回写失败并提示该命令，不会无限挂起。执行节点随 `watchdog.js` 一起常驻（开机自启，掉线 5 秒内自动拉起），日志在 `data/worker.log`，在线状态见协同页右上角「执行节点」徽标。

服务令牌只存哈希，只显示一次；内置执行节点的令牌由网关首次启动时自动生成（`data/worker_token`，绑定管理员）。在另一台机器另接节点时，用集成中心生成令牌，通过 `GET /api/agent/stream` 实时收单、`GET /api/agent/pull?task=<任务号>` 定向领取、`POST /api/agent/tasks/<id>/result` 回写结果。队列中 30 分钟无人领取或领取后未回写的任务自动判超时，不会阻塞后续派单。

## 远程登录访问（账号认证）

工作台内置账号密码登录，服务监听 `0.0.0.0`，可通过服务器 IP 远程访问。所有页面与 API 均需登录，未登录自动跳转登录页。

**首次启动**：`npm start` 后，控制台打印初始管理员账号，同时写入 `data/ADMIN_CREDENTIALS.txt`（仅服务器本地，Web 不提供下载）。用该账号登录后建议尽快在登录页右上角修改密码。

**安全设计**：
- 密码用 `scrypt` + 随机盐哈希，不明文存储；比较用恒定时间算法。
- 会话为服务端内存表 + HttpOnly Cookie（`SameSite=Lax`），24h 过期；登出即失效。
- 登录失败按 IP 限流：5 次失败锁定 15 分钟。
- 用户数据存 `data/users.json`，凭据文件与数据目录均不入 git。

**访问地址**：
- 本机：`http://localhost:8003/`
- 内网：`http://192.168.123.200:8003/`（已实测可达）
- 公网：`http://223.99.19.23:8003/`（该地址为 NAT 出口 IP，需在路由器/网关做端口映射或防火墙放行 TCP 8003 后才可从外网访问；当前实测外网直连不通，属网络层配置，非应用问题）

**公网部署要点**（在具有固定公网 IP 的服务器上）：
1. 确保固定 IP 直接绑定在服务器网卡（非 NAT 出口），或用路由器端口映射把公网 8003 转到本机 `192.168.123.200:8003`。
2. 防火墙/安全组放行 TCP 8003（云主机在安全组，本机在 Windows 防火墙入站规则）。
3. 生产环境强烈建议前置 Nginx + HTTPS（Let's Encrypt），避免密码与 API Key 明文经 HTTP 传输。
4. 用进程守护保持服务常驻（如 `nssm` on Windows / `systemd` on Linux）：
   - Windows: `nssm install ai-workbench "node" "D:\path\ai-workbench\server.js"`
   - Linux: systemd unit 中 `ExecStart=/usr/bin/node /path/ai-workbench/server.js`

> 若只在内网/局域网使用，可跳过公网部署要点，直接用内网 IP 访问即可。

## 开机常驻服务（Windows）

工作台已注册为系统级常驻服务，不依赖当前登录会话：

- `AIWorkbench_AutoStart`：开机自动启动看护进程（`watchdog.js`），以 SYSTEM 账户最高权限运行。
- `AIWorkbench_KeepAlive`：每 10 分钟检查一次，即使看护进程被关闭也会重新拉起。
- 看护进程每 5 秒探测 `127.0.0.1:8003`，服务不可达时立即后台重启 `server.js`。
- Node 运行时已复制到 `runtime/node.exe`，不受 WorkBuddy 升级或 PATH 变化影响。

管理命令（在项目目录打开 PowerShell，需管理员权限）：

```powershell
.\service.ps1 status   # 查看任务状态、端口、进程、HTTP
.\service.ps1 stop     # 停止服务与计划任务
.\service.ps1 start    # 启动
.\service.ps1 restart  # 重启
```

排障日志：`data/watchdog.log`（看护与服务的启停记录）、`data/watchdog.pid`（看护进程号）。

### 防火墙放行（已在本机配置）

本机已创建三条 Windows 防火墙规则（全部配置文件、已启用）：

| 规则名 | 方向 | 内容 |
|---|---|---|
| `AIWorkbench-In-TCP-8003` | 入站 | 放行 TCP 8003，允许远程访问 |
| `AIWorkbench-Out-Node` | 出站 | 放行 `runtime/node.exe` 的对外连接（调用模型 API） |
| `AIWorkbench-Out-TCP-8003` | 出站 | 放行 8003 端口出站 |

回滚：配置备份在 `data/backups/firewall_*\firewall-before.wfw`，执行 `netsh advfirewall import <备份路径>` 即可恢复。

> 常驻服务 + 防火墙放行只解决本机层面的可达性。若要从**公网**访问，`223.99.19.23` 是 NAT 出口地址，仍需在路由器/网关做端口映射把公网 8003 转到 `192.168.123.200:8003`；局域网内设备现在可直接访问。

## 核心能力：AI 协同工作台（`collab.html`）

给一个任务，让多个 AI 分工协作，全程实时可视化。这是本平台的核心目的。

**六种协同模式：**

| 模式 | 机制 | 适用场景 |
| --- | --- | --- |
| 派发·执行·验收（默认） | 第 1 个 AI 派发并验收，其余 AI 执行；验收通过才落地到运维平台 | 平台主控派活：DeepSeek 派发验收 + WorkBuddy 执行 |
| 并行独立 | 所有 AI 同时独立作答，横向对比 | 多方案比选、头脑风暴 |
| 众包综合 | 各自作答 → 汇总 AI 融合成最优 | 需要取长补短的最终答案 |
| 流水接力 | A 的产出交给 B 继续完善 | 写作→润色→复核的分阶段任务 |
| 主笔评审 | 主笔出稿 → 评审提意见 → 修订（可迭代 1-3 轮） | 高质量文档、方案 |
| 智能调度 | 调度 AI 分析任务后分派给合适的执行者 | 任务类型不确定、需动态分派 |

**两种运行方式：**
- **真实模式**（默认）：网关按 OpenAI 兼容协议真实调用模型并编排；DeepSeek 等模型节点的 Key 加密托管在服务器，WorkBuddy 节点走执行节点队列。
- **演示模式**：不调用任何模型，用模拟输出跑通协同流程，仅用于体验与验证；产出不会落地。

**结果落地到运维平台**（默认开启，仅管理员生效）：执行节点在产出中给出 `<<<EXEC>>>…<<<END>>>` 结构化变更指令，平台先做执行器预检（目录白名单、大小上限）并把将产生的文件变更交给验收 AI 核对；验收输出 `<<<VERDICT>>>PASS<<<END>>>` 才真正写入 `D:\NEOPS_v11.5_Pro`，写入前自动备份，可在 `deploy.html` 一键回滚。

**已适配服务商**：豆包（火山方舟）、DeepSeek、Kimi、通义千问（百炼）、智谱 GLM、OpenAI、OpenRouter、Ollama 本地模型、任意 OpenAI 兼容自定义端点。

> 说明：豆包等产品未开放供第三方调用的 API，但其背后的**模型**（如火山方舟的豆包模型）提供标准兼容 API，协同引擎通过模型 API 做真实编排。WorkBuddy 通过其桌面版自带的内置命令行引擎作为执行节点被平台调用（见上文「执行节点工作方式」）。

**本地启动协同工作台：**

```bash
npm start
# 打开 http://localhost:8003/collab.html
```

> 协同功能依赖本地网关做模型调用编排，因此需 `npm start` 启动，不能用 `file://` 直接打开。工具聚合页（`index.html`）仍可纯静态部署到 GitHub Pages。

## 工作空间（围绕运维平台等业务场景组织工作）

AI 工作台支持建立多个**工作空间**，每个空间是一套独立的工作环境，服务于不同的业务场景。

- **预置两个空间**：
  - `运维平台`（⚡）：面向 NEOPS 新能源运维平台，预置了告警闭环、设备巡检、工单/两票跟进等待办，以及运维场景说明便签。
  - `我的工作台`（🧰）：通用空间。
- **每个空间独立**：收藏、待办、便签、自定义工具、使用记录互不干扰。
- **如何切换**：侧边栏顶部点当前空间名（如「运维平台」）→ 在列表中选择目标空间。
- **新建/管理**：面板里点「＋ 新建工作空间」；点「✎ 重命名 / 管理当前空间」可改名、改图标、删除（预置空间不可删）。
- **与协同工作台联动**：从某个空间点「进入 AI 协同工作台」，协同页顶部会显示该空间徽标，且任务描述会自动带上「【工作空间：xxx】」上下文，让参与的各 AI 明确业务场景。
- **数据在浏览器本地**：工作空间数据存 `localStorage`，刷新/重开浏览器保持；本地服务版与 GitHub Pages 版各自独立（不同域名不共享数据）。

## 功能特性（工具聚合页）

- **工具聚合**：内置对话助手、编程开发、设计创意、效率办公四类共 20+ 常用 AI 工具入口。
- **统一搜索**：按名称、功能、域名即时检索，支持快捷键 `/` 聚焦搜索框。
- **收藏与最近使用**：星标收藏常用工具，自动记录最近打开的工具。
- **一键直达**：点击卡片在新标签页打开对应工具，并累计启动次数。
- **自定义工具**：添加、编辑、删除你自己的工具入口（支持 Emoji 图标与分类）。
- **待办清单 & 快速便签**：轻量工作台组件，自动本地保存。
- **双主题**：深色 / 浅色一键切换，响应式适配桌面与移动端。

## 目录结构

```
.
├── index.html              页面结构
├── styles.css              样式与主题
├── app.js                  应用逻辑与内置工具目录
├── .github/workflows/
│   └── deploy.yml          GitHub Pages 自动部署工作流
├── package.json            本地预览脚本
└── README.md
```

## 本地运行

无需安装依赖，任选其一：

**方式一：Node 静态服务器（推荐）**

```bash
npm start
# 打开 http://localhost:8003
```

**方式二：Python**

```bash
python -m http.server 8003
# 打开 http://localhost:8003
```

> 直接双击 `index.html` 也可打开，但部分浏览器对 `file://` 下的脚本有限制，建议使用本地服务器。

## 部署到 GitHub Pages（两种方式）

### 方式 A：GitHub Actions 自动部署（推荐）

1. 在 GitHub 上新建一个仓库，例如 `ai-workbench`。
2. 将本目录所有文件推送到该仓库的 `main` 分支：

   ```bash
   git init
   git add .
   git commit -m "feat: 初始化 AI 工作台"
   git branch -M main
   git remote add origin https://github.com/<你的用户名>/ai-workbench.git
   git push -u origin main
   ```

3. 进入仓库 **Settings → Pages → Build and deployment**：
   - Source 选择 **GitHub Actions**。
4. 工作流 `.github/workflows/deploy.yml` 会在每次 `push` 到 `main` 后自动构建并部署。
5. 部署完成后，访问 `https://<你的用户名>.github.io/ai-workbench/`。

### 方式 B：从分支直接部署

1. 推送代码到 `main` 分支。
2. 进入 **Settings → Pages → Build and deployment**：
   - Source 选择 **Deploy from a branch**；
   - Branch 选择 `main`，目录选择 `/ (root)`；
   - 保存。
3. 稍等片刻后即可访问站点地址。

> 若部署在子路径（如 `/ai-workbench/`），本项目使用相对路径引用资源，无需额外配置。

## 自定义内置工具

编辑 `app.js` 顶部的 `BUILTIN_TOOLS` 数组即可增删默认工具，字段说明：

| 字段 | 说明 |
| --- | --- |
| `id` | 唯一标识（英文） |
| `name` | 显示名称 |
| `url` | 工具网址 |
| `desc` | 一句话描述 |
| `category` | `chat` / `code` / `design` / `office` |
| `icon` | Emoji 图标 |
| `color` | 卡片高亮色（HEX） |

分类可在 `CATEGORIES` 数组中调整。

## 隐私说明

本项目不包含任何后端服务、统计脚本或第三方追踪。收藏、便签、待办等数据保存在浏览器本地，清除浏览器数据会一并清除。
