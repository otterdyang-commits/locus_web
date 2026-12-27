# place-context 接入契约（context-0.1）

本文是**两端的精确输入输出契约**：玉泉 MCP 服务端（`amap-explorer/mcp`）与 Locus 连接器
（`01-Arctec/mcp-connectors`）。数据侧语义见 `PLACE-KNOWLEDGE-SPEC.md`，
本批数据自身的口径见交付包 `SCHEMA.md`；本文只管"接口上约定什么"。

修订：`yq_20261130_b3d1584d91f2558c`（读 `mcp/data/place-context/meta.json` 确认实际值）

---

## 1. 为什么新增一套契约，而不是复用 0.1

连接器原有的 `service-0.1` 契约要求：所有证据必须落在 `[valid_from, valid_until)` 且
`observed_at` 不超龄。这对"今天几点关门"是对的，对地方情境是**错杀**：

| 场景 | 0.1 的结果 | 实际应为 |
|---|---|---|
| 1954 年建校史 | `OUTSIDE_VALIDITY` 拒收 | 合法历史事实 |
| 教师主页地址（未标更新日） | `STALE_EVIDENCE` 拒收 | 合法但须标注"不能推定现在成立" |
| 「这周有什么活动」而本批 0 条 | 只能 available / unknown | 需要 empty（查过了但没有） |

反过来把 0.1 放宽也不行：实时问题会退化成"可能过时"。
所以两套契约**并存**，由 `registry.json` 里每个工具的 `contract` 字段显式选择，
0.1 的严格校验一行不改。

---

## 2. 服务端：输出形状

所有工具都声明 `outputSchema` 并返回 `structuredContent`（同时保留 `content[].text` 的 JSON，
兼容现有宿主）。两套形状：

### 2.1 `legacy-0.1`（既有 8 个工具）

```jsonc
{ "contract_version": "legacy-0.1", "data_as_of": "2026-11-30", /* 业务字段... */ }
```

业务字段因工具而异，由提供方拥有。**没有逐条证据**，因此不要绑到 `context-0.1` 的 binding 上。

### 2.2 `context-0.1`（5 个 place-context 工具）

```jsonc
{
  "contract_version": "context-0.1",
  "provider_id": "zju-yuquan-context",
  "resource_id": "z_yuquan",          // 连接器按 binding.resource_id 校验，不匹配即 SCOPE_MISMATCH
  "scope_id": "z_yuquan",
  "revision": "yq_20261130_b3d1584d91f2558c",
  "knowledge_revision": "yq_20261130_b3d1584d91f2558c",   // 必须与 revision 相同
  "data_as_of": "2026-11-30",         // 有结论（ok/partial/empty）时不得为 null
  "status": "partial",                // 见 §3
  "query": { "...": "回显查询条件，用于判断这页结果对应哪个查询" },
  "payload": { "...": "业务内容；unknown/conflict/blocked/failed 时必须为 null" },
  "claims":   [ /* 本次实际用到的主张，带 temporal 与 evidence_ids */ ],
  "evidence": [ /* claims 点到的证据，带 claim_type/evidence_type 与 source_ids */ ],
  "sources":  [ /* evidence 点到的来源，带 url/retrieved_at/access_status */ ],
  "limitations": [ "至少一条：partial/empty/unknown/conflict/blocked/failed 必须说明限制" ],
  "coverage": { "whole_campus_completeness": null, "open_gap_ids": ["G01", "G04"] },
  "pagination": {
    "cursor": "base64url 或 null", "has_more": false, "returned": 6,
    "offset": 0, "total": 6, "max_bytes": 24000, "bytes": 8123
  },
  "provenance": { "snapshot_schema": "place-context-snapshot-0.1", "legacy_fingerprint": "…" }
}
```

**三条硬约束由服务端与连接器双重强制执行**：

1. `claim.evidence_ids ⊆ evidence[].id`，`evidence[].source_ids ⊆ sources[].id`。
   断链的结果不是报错而是"看起来有依据"——所以逐级校验。
2. `status ∈ {ok, partial, empty, unknown, conflict, blocked, failed}`。
   本提供方**从不返回 `ok`**：`whole_campus_completeness` 恒为 null，没有资格宣称普查完毕。
   契约层面：若某提供方返回 `ok`，必须给出非 null 的 `whole_campus_completeness`。
3. `revision == knowledge_revision`。两者不一致说明是拼接结果，直接拒。

### 2.3 主张（claim）字段要点

| 字段 | 说明 |
|---|---|
| `predicate` | 英文谓词，**不要**按自然语言关系名猜（见交付包 `SCHEMA.md` 的谓词表） |
| `object_id` | 关系目标是实体；属性主张为 null（值在 `value`） |
| `qualifiers` | 来源自带限制，如 `venue_link_precision: building_group`、`campus_completion_not_established: true` |
| `temporal.state` | `current_window` / `historical` / `undated_source_statement` / `undated_current_claim` / `window_expired` / `not_yet_valid` / `unknown_temporal` |
| `temporal.usable_now` | `true` / `false` / `null`（**null 表示既不能推定成立，也不能推定失效**） |
| `value_truncated` | 超 600 字符被截断，附 `value_bytes` 原始字节数；不是数据缺失 |

日期口径三者不可互换：
`checked_date`（本次抓取）≠ `qualifiers.source_updated_at`（来源自身更新）≠ `value.start_at` / `observed_at`（事实发生）。

---

## 3. 状态语义（回答措辞直接取决于它）

| status | 含义 | 典型触发 | 回答应怎么写 |
|---|---|---|---|
| `partial` | 有据但不全 | 检索有命中、办公室路径找到 | 给结论 + 说明覆盖与限制 |
| `empty` | **查过了，本批没收录** | 检索 0 条 | "本批没有收录到"，**不能说"现实中不存在"** |
| `unknown` | 证据不足，无法判断 | 实体 id 未收录、无关系路径 | 说明缺什么，不猜 |
| `conflict` | 请求与数据状态冲突 | 游标绑定的查询/修订/scope 变了 | 要求重发查询，不返回旧页结果 |
| `blocked` | 跨作用域或权限问题 | `scope=z_zijingang` 查玉泉 | 说明只覆盖玉泉，需另行采集 |
| `failed` | 参数或实现层面的失败 | 超过 2 跳、检索词过短、投影未导入 | 说明原因与替代做法 |
| `ok` | 完整且可宣称齐全 | 本提供方**不产生** | 仅当 `whole_campus_completeness` 非 null 才允许 |

---

## 4. 服务端工具（5 个）

| 工具 | 用途 | 关键入参 | 关键出参 |
|---|---|---|---|
| `search_context` | 检索实体（人/场所/机构/成果/服务/规则） | `query`（关键词，2 字以上）、`kinds`、`limit`、`cursor`、`max_bytes`、`scope` | `payload.items[]`（含 `matched_on`）、`claims`（命中理由） |
| `get_context_entity` | 取实体全部主张 + 证据链 | `id`、`cursor`、`max_bytes`、`scope` | `payload.attributes/relations`、`temporal_summary`、分页 |
| `get_context_relations` | 关系路径，1~2 跳 | `id`、`predicate`、`direction`、`hops`(≤2)、`cursor` | `payload.paths[]`（逐边 `claim_id`+`evidence_ids`+`temporal`） |
| `get_office_path` | 公开办公室固定三段路径 | `name` 或 `id`、`organization_id` | `payload.answers[].paths[].segments[]`、`path_complete`、`break_reason`、`disambiguation` |
| `get_context_coverage` | 覆盖矩阵与已知缺口 | — | `payload.open_gaps/conflicts/not_claimed` |

`get_office_path` 是**专用有限路径能力**，固定三段
`published_office_at → part_of → mapped_in_scope`，不开放遍历，因此不受"通用关系查询 ≤2 跳"限制。

---

## 5. 分页与预算

- 服务端默认 `max_bytes=24000`，连接器默认 `max_result_bytes=32768`；服务端先按预算收手。
- **在条目边界切割**，不截断 JSON、不丢证据。实测踩过的坑：只量 payload 不量 claim/evidence，
  8KB 预算出了 16KB 包，被连接器 `RESULT_TOO_LARGE` 拒掉。
- 游标是 `base64url({o:offset, k:查询指纹, r:修订, s:scope})`。
  三者任一不匹配 → `conflict`，**不返回任何条目**（避免把"第 2 页当第 1 页"造成重漏）。
- `has_more=true` 时 `cursor` 必须非 null，且 `returned>0`。

---

## 6. 连接器侧需要什么（本次已实现）

| 项 | 位置 | 说明 |
|---|---|---|
| 新契约模型 | `contracts_context.py` | `ContextResult` + 语义校验（状态/载荷/闭合/分页） |
| 契约分派 | `connector.py::validate_result` | 按 `binding.contract` 走 0.1 或 context-0.1，0.1 原样保留 |
| 非 Python 服务 | `contracts.py::Connection.command` | 原实现硬编码 `sys.executable`，Node 服务起不来 |
| 注册与绑定 | `registry.json` → `zju_yuquan_context` | 5 个工具，`contract: "context-0.1"`，`resource_id: z_yuquan` |
| 测试 | `tests/test_context_contract.py` | 17 项：11 条结构红线 + 真实 Node MCP 端到端 |

连接器**不加时间校验**（这正是新契约的意义），但保留：`read_only_hint` 强制、
工具白名单、`startup/call` 超时、32KB 预算、`SCOPE_MISMATCH`、错误码不泄露远端细节。

ID 映射（三套 ID 不要混用）：

| 层 | 值 | 用途 |
|---|---|---|
| 授权 `resource_id` | `z_yuquan` | 连接器 binding 校验 |
| 业务 `scope_id` | `z_yuquan` | 服务端作用域闸门；传其他值 → `blocked` |
| 实体 ID | `p_… / v_yq_… / room_… / work_…` | 工具入参 |
| MCP 资源 URI | 暂未实现 | 若接入 `resources/read`，建议 `zju://z_yuquan/entity/<id>` |

---

## 7. 仍未做（明确遗留）

1. `supplementary-places.json` 的 31 个 `x_` 实体仍未入库（需先扩 `CATEGORY_LABEL`）。
2. 活动→场所没有解析出实体边（`concerns_place` 只覆盖历史事件），
   活动只能给 `place_raw` 原文，不能给"在哪栋楼"。
3. 不提供 `resources/read`；客户端只能靠工具取数据。
4. `ok` 状态没有产生条件——除非后续做到某个领域的完整普查。
5. 连接器的 `max_age_seconds` 对 context 工具无实际作用（保留字段以兼容 schema），
   时效判断下移到逐条 `temporal`。
