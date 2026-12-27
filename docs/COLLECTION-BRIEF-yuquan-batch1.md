# 采集作业书 · 玉泉校区第一批

> 配套文档：`docs/PLACE-KNOWLEDGE-SPEC.md`（采集标准 v1.0）
> 本文件已填好范围与 id，**整段复制给执行采集的 AI 即可开工**，不需要它再读别的材料。
> 生成日期：2026-11-30 ｜ 覆盖：浙江大学玉泉校区 9 个点位

---

## 0. 一句话任务

为浙江大学玉泉校区的 **9 个点位**采集"地点知识"，产出符合《采集标准》§9 的 JSON 交付包。
核心要求只有三条：**查不到就留空、每条事实带出处、用户会用的词要能被搜到。**

---

## 1. 范围（已定，不要增删）

### 第一批 A：坐标已核实的 5 个（优先）

| # | id | 名称 | 类别 | 采集重点 |
|---|---|---|---|---|
| 1 | `v_yq_yongqian` | 永谦学生活动中心 | 活动中心 | **琴房/排练厅怎么约**、有哪些厅、办过什么标志性活动 |
| 2 | `v_yq_library` | 玉泉图书馆 | 图书馆 | **馆史（建成年份、几经改造）**、分区与楼层、入馆规矩、考研季避坑 |
| 3 | `v_yq_tiyuguan` | 邵逸夫体育馆 | 体育馆 | 开放时段、**怎么预约场地**、收费、校运会/体测用途 |
| 4 | `v_yq_cgb` | 曹光彪大楼 | 学院楼 | **命名的由来（曹光彪是谁、捐资背景）**、驻着哪些学院、有没有对外报告厅 |
| 5 | `v_yq_science` | 邵逸夫科学馆 | 科学馆 | 主要用途（学术会议/国际交流）、有哪些报告厅、进出是否受限 |

### 第一批 B：坐标待处理或次要的 4 个

| # | id | 名称 | 类别 | 采集重点 |
|---|---|---|---|---|
| 6 | `v_yq_track` | 玉泉田径场 | 体育场 | 开放时段（**夜间是否开放**）、跑道规格、校运会记录 |
| 7 | `v_yq_pool` | 玉泉室外游泳池 | 游泳池 | **季节性开放（几月到几月）**、票价、深水区测试要求 |
| 8 | `v_yq_j1` | 第一教学大楼 | 教学楼 | 驻着哪个学院（信电）、主要用途、教室编号规则、**补给坐标时要给 amap_poi_name** |
| 9 | `v_yq_j3` | 第三教学大楼 | 教学楼 | 驻着哪个学院（光电）、报告厅在哪、**补给坐标时要给 amap_poi_name** |

### 单位表（填 `organizer_org_id` 时用这些 id，不要新造）

| id | 简称 | 驻在 |
|---|---|---|
| `o_cs` | 计算机学院 | 曹光彪大楼 |
| `o_isee` | 信电学院 | 第一教学大楼 |
| `o_opt` | 光电学院 | 第三教学大楼 |
| `o_cse` | 控制学院 | — |
| `o_math` | 数学学院 | — |
| `o_zju` | 学校 | — |

---

## 2. 硬性要求（违反即返工）

1. **宁缺毋假。** 查不到就写 `null` 或不写这个字段，**绝不估算、绝不"根据常识推测"后当事实填**。
   - "约 1980 年代建成" → 写 `open_questions`，不写 `history`
   - "大概能坐 500 人" → `capacity` 留空
2. **每个事实字段都要能追溯到 `source{title, url, retrieved_at}`。** 没有出处的信息不进 `history`/`capacity`。
3. **坐标必须是 GCJ-02，且必须是这栋楼本身的 POI。**
   - 必须同时给出 `amap_poi_id` 和 `amap_poi_name`（POI 的原始名称）
   - 只拿到"整个校区"或"附属中学某楼"的 POI，`coord_status` 填 `pending`，**不要填 `verified`**
   - 实测教训：搜"第一教学大楼"会返回"浙江大学附属中学玉泉校区求是楼""软件楼""浙江大学(玉泉校区)"，全都坐标合法但都是错的楼
4. **用户会用来搜的词必须进 `aliases` 或 `tags`。** 写在 `note` 里的内容永远不会被检索到。
   - 例：永谦有琴房 → `tags` 里要有"琴房""排练"，`practical.good_for` 里要有"排练"
5. **历史只采有出处的**：官网历史沿革、校史馆、地方志、权威媒体。传说与轶事放 `lore` 数组并标 `"confidence": "reported"`。
6. **拿不准的一律写进 `open_questions`**，不要自己裁决。`confidence` 为 `inferred` 的内容必须同时出现在 `open_questions`。

---

## 3. 交付物

目录名：`delivery-yuquan-20261201/`

```
delivery-yuquan-20261201/
├── venue.json          # 只交这 9 条（增量，按 id 合并，不必全量）
├── event.json          # 活动，见 §5
├── knowledge/          # L1 知识层，一场所一文件，文件名 = id
│   ├── v_yq_library.json
│   ├── v_yq_yongqian.json
│   └── ...（9 个）
├── MANIFEST.json       # 本批次覆盖了什么、哪些没查到、下一步计划
└── COLLECTION-LOG.md   # 查了哪些源、哪些打不开、哪条存疑
```

`venue.json` 外壳与单条结构严格按《采集标准》§9.2 / §9.4。**可以只交改动字段**——没提到的字段入库时会保留原值。

---

## 4. 每个点位必须回答的用户问题

采完对照这张表自检：**每一行都得有字段能答上，答不上就在 `open_questions` 里说明为什么。**

| 用户会问 | 靠哪个字段 |
|---|---|
| 今天几点关门 / 周末开不开 | `access.hours[]`（分时段，`days` 用 mon…sun） |
| 学生才能进吗 / 要预约吗 | `access.mode`（`always_open` / `reservation` / `scheduled` / `seasonal` / `unknown`） |
| 几楼有什么 | `floors[{level, functions[]}]` |
| 有没有琴房 / 报告厅 | `rooms[]` + `tags` |
| 能坐多少人 | `capacity`（只填官方数字） |
| 收费吗 / 停车怎么解决 | `practical.cost` / `practical.parking` |
| 有什么规矩 / 有什么坑 | `practical.rules` / `practical.pitfalls` |
| 适合干什么 | `practical.good_for` |
| 这楼什么来头 / 为什么叫这个名字 | `history[]` + `narrative` + `significance` |
| 有什么传说 | `lore[]`（标 `reported`） |

---

## 5. 活动（L2）：另交一批

活动时效只有几天，**一次采一批近期即可**，不要试图采全历史。

- 时间窗：交付日起 **未来 30 天**
- 来源：各学院官网"学术活动/通知公告"栏、学校官网讲座预告、图书馆讲座页、体育馆赛事通知
- 每条必带：`title`（原文标题不改写）、`start_at`（带 `+08:00`）、`venue_name_raw`（原文地点描述）、`campus`、`public`（内部会议必须 `false`）、`tags`（**含主题词**）
- `venue_id` 能对上就填，对不上填 `null` 但 `venue_name_raw` 必须写原文
- `end_at` 不知道就 `null`，**不要编**

已收录但**全部过期**的 8 条活动覆盖 11-19 ~ 11-28，所以"这周有什么活动"现在是空的——这批活动是本次交付里最要紧的部分。

---

## 6. 交之前逐条打勾（写进 COLLECTION-LOG.md）

- [ ] 9 条 `venue` 都有 `id`/`name`/`aliases`(≥1)/`campus`/`zone_ids`/`category`/`address`/`access`/`tags`(3–8)/`source`
- [ ] `coord_status` 为 `verified` 的都有 `amap_poi_id` + `amap_poi_name`，且 POI 名与场地名对得上
- [ ] 所有坐标在杭州范围内（`lng 118–120.9 / lat 29.1–30.7`），没有两条完全重合
- [ ] `access.mode` 在五个枚举内；`hours[].days` 只用三字母小写；`open`/`close` 是 `HH:MM`
- [ ] `category` 只用标准 §4.5 里的 26 个值
- [ ] 每条 `history[]` 有 `year`/`type`/`event`/`source`，`type` 取自七类
- [ ] 所有 `inferred` 的内容都同时出现在 `open_questions`
- [ ] 每条 `event.start_at` 带 `+08:00`，`time_precision` 与实际精度相符
- [ ] 用户高频问法对应的词都进了 `tags`/`aliases`（对照 §4 那张问题表）
- [ ] `MANIFEST.json` 写了覆盖范围、没查到的字段、下一步计划
- [ ] `COLLECTION-LOG.md` 列了每个源的 URL 和抓取日期

---

## 7. 交回来之后我方做什么（不用你操心，但你需要知道会被拦什么）

```bash
cd amap-explorer/mcp
node scripts/import-knowledge.mjs <交付目录>          # 干跑，出报告
node scripts/import-knowledge.mjs <交付目录> --write   # 全过才写，自动备份
```

会拦的东西（全部硬失败，整批拒收）：

| 关卡 | 典型触发 |
|---|---|
| id 格式 | `v_yuquan_lib`（应用 `v_yq_lib`）、同批 id 重复 |
| 坐标范围 | 坐标落在别的城市；`crs` 写成 `WGS-84` |
| 重复点 | 两个点位相距 < 5m |
| 名称一致性 | `amap_poi_name` 与 `name`/`aliases` 无任何字面重合（POI 命错） |
| 外键 | `venue_id` / `organizer_org_id` / `zone_ids` 指向不存在的 id |
| 枚举 | `category` 写了不在 26 个值里的类型 |
| 信源 | 新增条目没有 `source.retrieved_at` |

写完之后跑 `npm run guards`（94 条断言）+ `curl -X POST .../agent/reload`，然后按标准 §10.4 的七句问法验收。

---

*本作业书随数据缺口更新。采完 A 批之后，B 批与下一轮活动可以复用同一份，只改 §1 的范围表与日期。*
