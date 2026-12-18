# 部署说明（已完成）

## 已上线的地址

- 仓库：`https://github.com/Miaolf813/ai-workbench`
- GitHub Pages（公网）：`https://miaolf813.github.io/ai-workbench/`
- 本地常驻服务：`http://192.168.123.200:8003/`（开机自启、崩溃自愈）

## 两者的分工（重要）

| 入口 | 用途 | 说明 |
|---|---|---|
| GitHub Pages | 纯静态访问 | 只能打开工具聚合页 `index.html`，作为作品展示/入口页 |
| 本地 8003 服务 | 完整功能 | 登录、协同工作台、附件上传、密钥托管、集成中心，全部依赖后台服务 |

Pages 是纯静态托管，没有 Node 后端，因此 `collab.html`、`login.html` 在 Pages 上虽然能打开页面文件，但所有 `/api/*` 请求都会失败（无后端）。**完整功能必须用本地 8003 服务**。

## 后续推送代码

```bash
cd ai-workbench
git add -A && git commit -m "说明"
git push origin master
```

推送后 Pages 约 30 秒自动重新部署。

## 安全提醒

用于推送的 token 曾以明文出现在对话中。建议到 `https://github.com/settings/tokens` 删除该 token 并重新生成。项目内无任何 token 落盘（已检索确认）。
