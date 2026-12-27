# 补充场所入库记录（30 条，2026-12-01）

**状态**：已入库。`mcp/data/venue.json` 从 43 条增至 **73 条**。
**批次文件**：`mcp/incoming/yuquan-supplementary-2026-12-01/venue.json`（可重放）
**回滚**：`cp mcp/data/venue.json.bak-2026-12-01T0303 mcp/data/venue.json`

## 起因

`place-context` 里有 31 个 `x_` 实体（kind=place，`legacy_curated_identity`），但 venue 四表没有对应点位。
结果是两个工具互相矛盾：`search_context` 查得到「校医院」，`resolve_place` 说不认识。
**「没数据」和「两套数据打架」不是同一件事，后者更难排查。**

## 决策

| # | 决策 | 理由 |
|---|---|---|
| 1 | 30 条转入 venue，**`x_yq_living`（玉泉校区生活区）不转** | 生活区是片区不是点位。转进去会和 zone 层同类相撞：一个点和一片区域并列，检索语义立刻混乱 |
| 2 | 别名按「官方图例名 → 常见叫法」定稿，**剔除过泛别名** | `x_yq_hospital` 不给「医院」、正大门不给「大门」——泛词会在别处静默误命中，检索错了比搜不到更难发现 |
| 3 | **新增 4 个 category**：`research_building` `office_building` `service_point` `medical` | 这批里一半是实验楼、办公楼、服务窗口、医疗点。硬塞进 `college_building`/`retail`，问「有哪些实验楼」就会答偏——类别同时是检索维度，不只是标签 |
| 4 | 坐标一律 `pending`，不写近似值 | 高德 POI 未命中同名点。宁可空着，也不要把隔壁楼写成本楼（`v_yq_j1` 踩过这个坑） |
| 5 | `x_` 与 `v_` 仍不建桥 | context 侧这 31 个实体只有 `legacy.name` + `mapped_in_scope` 两条主张，没有可追问的内容。桥接收益为零，等上下文补出开放时间/访客政策再建 |

类别分布（30 条）：`research_building` 12 · `gate` 5 · `service_point` 3 · `retail` 3 · `college_building` 2 · `office_building` 2 · `medical` 1 · `teaching_building` 1 · `plaza` 1

## 校验

十道校验全绿，**0 错误 0 警告**：

| 检查 | 结果 |
|---|---|
| V1 id 格式 | ✅ 30/30 `v_yq_*` |
| V2 坐标合法性 | ✅（全部 pending，无坐标） |
| V3 重复点 | ✅ |
| V4 POI 名称一致性 | ✅ |
| V5 外键（zone_ids / source_ids） | ✅ |
| S1 必填与枚举 | ✅（删掉「aliases 为空」20 条） |
| S2 信源与时效 | ✅ |
| S3 tags ≥3 | ✅（3–5 个） |
| S4 L1 结构 / S5 时效 | ✅ |

**别名冲突**：跨点位无重名、无重别名；新别名与旧点位名/旧别名零交叠。

**检索实测**（40 个说法，其中 39 命中）：

- 上一轮六个未命中的：`电机工程实验楼` `校医院` `玉泉校区正大门` `永谦广场` `则通楼` `麦思威教四店` → 全部 **exact**
- 「北门 / 南门 / 新桥门 / 小桥门 / 行政楼 / 校园卡 / 校车 / 班车 / 高分子 / 低温 / 液压 / 生仪 / 竺可桢 / 管院大楼 / 产业楼 / 教四咖啡 / 永谦咖啡 / 计算机学院咖啡 / 数学大楼 / 高科技楼 / 智泉 / 科工 / 欧阳纯美 / 李达三 / 热能楼 / 国际教育大楼 / 邮局 / 北门邮局」→ 全部 **exact**
- `校医院急诊` → contains（符合预期）
- **`生活区` → 未命中**，只给 1 个 fuzzy 候选。这是刻意的：它属于 zone 层，不该被解析成某个点位

> 排查时踩了自己的坑：第一次测试把 `r.candidates[0]` 当成命中结果，误报「生活区被错配到永谦活动中心」。
> 实际 `matched:false`。判命中只能看 `r.venue`。

## 连带改动

- `mcp/src/tools.mjs`：`CATEGORY_LABEL` 26 → **30 个值**（`server.mjs` 的 `category` 参数从它派生，自动跟上）
- `docs/PLACE-KNOWLEDGE-SPEC.md` §4.5：同步为 30 个值，否则采集方按旧文档产出会被拦
- `mcp/data/place-context/meta.json`：venue.json 变了，重跑 `import-context.mjs --write` 重新记指纹。**七个数据文件内容一字未动**，只 `imported_at` 和两个指纹变了——确认是空操作，不是重新导入

## 仍开着的事

1. **35 个点位无坐标**（原有 36 减 1 + 本批 30，全部 `pending`）。没有坐标就无法在图上打点、也无法几何核对边界归属
2. **下次采集要以 `v_` id 产出这些点位**。当前快照仍把它们记作 `x_`，再跑一遍会把同样的 31 条又提一次；要么给 `x_`→`v_` 的映射表，要么采集侧改用 venue 口径
3. **生活区应归 zone 层**：要么扩 `z_yuquan` 的子区域，要么单建 `z_yuquan_living`。现在问「生活区在哪」只能得到 fuzzy 候选
4. **班车时刻表未核实**：`v_yq_bus` 只保留了官方查询入口，没有时刻
5. `v_yq_cafe_cs`（计算机学院店）服务页标「维修改造中」，营业状态待核
