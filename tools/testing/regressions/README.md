# 回归用例清单

修复完成后，验证计划会把清单里的永久回归用例并入本次专项。新增用例用 `added`，强化已有用例用 `strengthened`。通过由实际验证报告证明，高风险缺陷补基线失败证据。见[公共测试规范](../../../docs/common/TESTING.md#6-bug-回归门禁与红绿记录)。

```json
{
  "schemaVersion": 1,
  "taskId": "bug-20261222-abcd1234",
  "bugs": [
    {
      "id": "entry-gate",
      "domain": "supermarket",
      "trigger": "带购物车靠近入口",
      "expected": "获准入场时打开闸门",
      "rootCause": "漏接闸门感应",
      "tests": [
        {
          "runner": "vitest",
          "file": "game/tests/unit/supermarket/marketSpatial.test.ts",
          "case": "entry gate opens only for an eligible approaching actor",
          "kind": "strengthened"
        }
      ]
    }
  ]
}
```
