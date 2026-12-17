# AI 工作台 · Workbench

> 一站式 AI 工具聚合工作平台 —— 把豆包、WorkBuddy 等常用 AI 工具聚合到一个页面，统一搜索、分类浏览、一键直达。

零后端、零依赖、纯静态。所有个性化数据（收藏、待办、便签、自定义工具、主题）仅保存在你自己的浏览器 `localStorage` 中，不上传任何服务器。

## 功能特性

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
# 打开 http://localhost:5173
```

**方式二：Python**

```bash
python -m http.server 5173
# 打开 http://localhost:5173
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
