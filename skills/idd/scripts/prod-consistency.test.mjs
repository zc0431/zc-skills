// prod-consistency 场景 ID ↔ 测试标记对账（#1751）——pure 函数回归
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractScenarioIds, extractSpecMarkers, hasPrdStatus, reconcileScenarioCoverage } from "./prod-consistency.mjs";

test("hasPrdStatus: 全角/半角冒号+行尾括号明细均命中（旧正则只认半角且不容明细，27 域假阳）", () => {
  assert.equal(hasPrdStatus("- 状态：done（2026-09-12 首版，详见状态与裁决）"), true);
  assert.equal(hasPrdStatus("- 状态:done"), true);
  assert.equal(hasPrdStatus("- 状态：wip"), true);
  assert.equal(hasPrdStatus("正文\n- 状态：todo\n尾巴"), true);
});

test("hasPrdStatus: 逗号尾注/空 status/非列表行不命中", () => {
  assert.equal(hasPrdStatus("- 状态：done, see #123"), false);
  assert.equal(hasPrdStatus("- 状态："), false);
  assert.equal(hasPrdStatus("状态：done"), false);
  assert.equal(hasPrdStatus(null), false);
});

test("extractScenarioIds: 从 spec.md 内容抽取 <SEG>-<SEG>-NN 形态场景 ID，去重保序", () => {
  const doc = `| PAY-NOTIFY-01 | 验签失败 | ... |
| CRED-REFUND-02 | 退款 | ... |
| PAY-NOTIFY-01 | 重复行去重 |
| 小写 pay-notify-01 不命中 |
| PAY-1 单段不命中 |`;
  assert.deepEqual(extractScenarioIds(doc), ["PAY-NOTIFY-01", "CRED-REFUND-02"]);
});

test("extractScenarioIds: 空内容返回空数组", () => {
  assert.deepEqual(extractScenarioIds(""), []);
  assert.deepEqual(extractScenarioIds(null), []);
});

test("extractSpecMarkers: 抽取 // spec:<ID> 标记，容忍空格变体，块注释不算", () => {
  const C = (id) => "// " + "spec:" + id;
  const src = `${C("PAY-NOTIFY-01")}
test("x", () => {});  ${C("CRED-REFUND-02")}
/* spec:OTHER-01 块注释不算 */`;
  assert.deepEqual(extractSpecMarkers(src), ["PAY-NOTIFY-01", "CRED-REFUND-02"]);
});

test("reconcileScenarioCoverage: 双向差集——缺标记与悬空标记", () => {
  const r = reconcileScenarioCoverage(["PAY-NOTIFY-01", "PAY-NOTIFY-02"], ["PAY-NOTIFY-02", "GHOST-X1"]);
  assert.deepEqual(r.missingTests, ["PAY-NOTIFY-01"]);
  assert.deepEqual(r.dangling, ["GHOST-X1"]);
});

test("reconcileScenarioCoverage: 空侧容忍（存量域无 ID/无标记不误报）", () => {
  assert.deepEqual(reconcileScenarioCoverage([], []).missingTests, []);
  assert.deepEqual(reconcileScenarioCoverage([], []).dangling, []);
});
