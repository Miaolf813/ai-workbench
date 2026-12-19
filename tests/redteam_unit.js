// tests/redteam_unit.js — 红队单元验证：孤儿回收、JSONL 压缩、记忆可见性/抽取、技能中文 id、Agent 策略
// 运行：runtime\node.exe tests\redteam_unit.js
const fs = require("fs");
const path = require("path");
const ROOT = path.resolve(__dirname, "..");
process.chdir(ROOT);

const results = [];
function chk(name, ok, detail) { results.push({ name, ok: !!ok, detail: String(detail == null ? "" : detail) }); }

const store2 = require("../core/store2");
const memory = require("../core/memory");
const skills = require("../core/skills");
const agents = require("../core/agents");
const model = require("../core/model");

/* 1) JSONL 压缩：同一 id 写 2000 次 → 体积超阈值后 ensure() 重写为每 id 一条 */
const runId = "run_rt_compact";
for (let i = 0; i < 2000; i++) {
  store2.update("runs", { id: runId, title: "压缩验证 " + i, status: "done", createdAt: "2026-01-01T00:00:00.000Z", pad: "x".repeat(200) });
}
const beforeBytes = fs.statSync(path.join(store2.DB, "runs.jsonl")).size;
store2.ensure();
const afterBytes = fs.statSync(path.join(store2.DB, "runs.jsonl")).size;
const lines = fs.readFileSync(path.join(store2.DB, "runs.jsonl"), "utf8").split("\n").filter(Boolean);
const dupLines = lines.filter((l) => { try { return JSON.parse(l).id === runId; } catch (e) { return false; } }).length;
chk("JSONL 压缩生效", afterBytes < beforeBytes && dupLines === 1, "before=" + beforeBytes + "B after=" + afterBytes + "B 同id行数=" + dupLines);

/* 2) 孤儿运行回收：残留 running → 开机判 failed 且可重跑 */
store2.update("runs", { id: "run_rt_orphan", title: "孤儿运行", status: "running", userId: "u_test", createdAt: model.now() });
store2.recoverOrphans();
const orphan = store2.getRun("run_rt_orphan");
chk("重启孤儿运行被判失败", orphan && orphan.status === "failed" && /重启/.test(orphan.error || ""), "status=" + (orphan && orphan.status) + " error=" + (orphan && orphan.error));

/* 3) 记忆抽取：兼容 "- 事实：" / "**事实：**" / "1. 事实：" 三种写法 */
const run = { id: "run_rt_propose", title: "抽取验证", status: "done" };
const text = "- 事实：客户要求全量数据本地化部署\n**事实：**验收必须包含压测报告\n1. 事实：交付物需附回滚脚本";
const cand = memory.propose("u_rt", run, text, []);
chk("记忆抽取兼容列表/加粗/编号", cand.length === 3, "抽出=" + cand.length + " 条：" + cand.map((c) => c.text).join(" | "));

/* 4) 记忆可见性：个人记忆只对本人可见 */
const mine = memory.add({ scope: "user", ownerId: "u_rt", kind: "fact", text: "红队私有记忆关键词 zebra7788" });
const hitOther = memory.search("zebra7788", "u_other").length;
const hitMine = memory.search("zebra7788", "u_rt").length;
chk("个人记忆不跨用户泄露", hitOther === 0 && hitMine >= 1, "他人命中=" + hitOther + " 本人命中=" + hitMine);
memory.remove(mine.id);

/* 5) factsCount 只统计 active */
const c1 = memory.factsCount();
memory.add({ scope: "user", ownerId: "u_rt", kind: "fact", text: "待删除计数验证 item-x" });
const c2 = memory.factsCount();
const tmp = memory.search("item-x", "u_rt")[0];
memory.remove(tmp.id);
chk("长期记忆计数排除已删除", memory.factsCount() === c1 && c2 === c1 + 1, "基线=" + c1 + " 新增后=" + c2 + " 删除后=" + memory.factsCount());

/* 6) 技能中文 id 能取到正文（旧实现会被清成空串） */
skills.ensure();
const zh = skills.list().find((s) => /[\u4e00-\u9fa5]/.test(s.id));
chk("中文 id 技能可取正文", zh ? skills.body(zh.id).indexOf("---") === 0 : false, zh ? "id=" + zh.id + " bytes=" + skills.body(zh.id).length : "无中文技能可测");
chk("非法 id 拒绝取正文", skills.body("../../server.js") === "" && skills.body("a/b") === "", "路径穿越被拒");

/* 7) Agent 策略：停用不可用、兜底必须能力交集 */
const reg = agents.list();
const disabled = reg.find((a) => a.enabled !== false);
if (disabled) {
  agents.upsert({ id: disabled.id, enabled: false });
  const r = agents.resolve([disabled.id], {});
  chk("停用 Agent 不可被调用", r.length === 0, "resolve 返回 " + r.length);
  agents.upsert({ id: disabled.id, enabled: true });
}
const fb = agents.fallbacks({ id: "doubao", provider: "doubao", caps: ["text", "reasoning"], fallback: [] }, {});
chk("兜底链按能力交集筛选", fb.every((a) => (a.caps || []).some((c) => ["text", "reasoning"].indexOf(c) >= 0)) && fb.every((a) => a.kind !== "queue-node"), "兜底=" + fb.map((a) => a.id + "[" + (a.caps || []).join("+") + "]").join(", "));

/* 8) 状态机：landing 态可取消 */
let ok = false;
try { model.transition({ status: "landing" }, "run", "cancelled"); ok = true; } catch (e) { ok = false; }
chk("landing 状态可取消", ok, "状态机允许 landing→cancelled");

/* 清理本轮造数 */
store2.update("runs", { id: "run_rt_orphan", status: "failed", title: "孤儿运行(已清理)", createdAt: model.now(), error: "测试残留" });
const pass = results.filter((r) => r.ok).length;
results.forEach((r) => console.log((r.ok ? "[PASS] " : "[FAIL] ") + r.name + " :: " + r.detail));
console.log("\n[REDTEAM-UNIT] 合计 " + results.length + " 项，通过 " + pass + "，失败 " + (results.length - pass));
fs.mkdirSync(path.join(ROOT, "data", "backups"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "data", "backups", "redteam_unit_result.json"), JSON.stringify(results, null, 2), "utf8");
process.exit(pass === results.length ? 0 : 1);
