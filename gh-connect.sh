#!/usr/bin/env bash
# 一键接入 GitHub：创建仓库 → 推送代码 → 开启 Pages
# 用法：GH_TOKEN=<你的token> bash gh-connect.sh
set -euo pipefail

export PATH="$PATH:/c/Program Files/GitHub CLI"

if [ -z "${GH_TOKEN:-}" ]; then
  echo "错误：请先设置 GH_TOKEN 环境变量"
  echo "用法：GH_TOKEN=xxx bash gh-connect.sh"
  exit 1
fi

echo "=== 1. 验证 token ==="
LOGIN=$(curl -s --max-time 15 -H "Authorization: Bearer $GH_TOKEN" \
  -H "Accept: application/vnd.github+json" https://api.github.com/user \
  | python -c "import sys,json; d=json.load(sys.stdin); print(d.get('login','') or 'ERR:'+str(d.get('message')))" 2>/dev/null || true)
echo "账号: $LOGIN"
case "$LOGIN" in ERR:*|"") echo "token 无效"; exit 1;; esac

echo "=== 2. 创建仓库（已存在则跳过） ==="
if gh repo view "$LOGIN/ai-workbench" >/dev/null 2>&1; then
  echo "仓库已存在，跳过创建"
  git remote remove origin 2>/dev/null || true
  git remote add origin "https://github.com/$LOGIN/ai-workbench.git"
else
  gh repo create ai-workbench --public \
    --description "AI 工作台 —— 多 AI 协同工作平台" \
    --source=. --remote=origin --push
fi

echo "=== 3. 推送全部提交 ==="
git push -u origin master

echo "=== 4. 开启 GitHub Pages ==="
# GitHub CLI 无原生 pages 命令，用 API；若已开启会返回 409，忽略
curl -s -o /dev/null -w "Pages 启用 HTTP=%{http_code}\n" \
  -X POST -H "Authorization: Bearer $GH_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  -H "Content-Type: application/json" \
  "https://api.github.com/repos/$LOGIN/ai-workbench/pages" \
  -d '{"source":{"branch":"master","path":"/"}}'

echo "=== 5. 结果 ==="
echo "仓库地址: https://github.com/$LOGIN/ai-workbench"
echo "Pages 地址: https://$LOGIN.github.io/ai-workbench/"
echo "提示: Pages 首次部署需 1-2 分钟，若 404 请稍后刷新"
