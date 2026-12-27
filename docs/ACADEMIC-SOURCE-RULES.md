# 学术知识源使用规则（玉泉人物 / 论文 / 奖项）

> 适用范围：`mcp/data/academic.json`（来自 `academic-20261130` 扩展批次）。
> 数据基准：2026-11-30。**这是公开来源的首批样本，不是全量普查。**

这份文档写给"下一次要回答学术问题的人（或 AI）"。它约束的不是文风，而是**哪些话有资格说**。

---

## 1. 先查新鲜度，再查内容

每次开查前先看 `MANIFEST.json` 有没有变：

```bash
cd mcp && node scripts/import-academic.mjs <交付包> --check
```

- 输出「资料已变」→ 先 `--write` 再 `/agent/reload`，**不要用旧结果回答新问题**。
- 工具返回里的 `source_check` 是同一件事的运行时版本：
  `changed: true` 说明源包与已导入版本不一致；`checked: false` 表示源包不在本机——
  这时只能声明"数据基准 2026-11-30"，**不能声称是最新**。

## 2. 检索 → 命中记录 → 字段证据 → 来源

不要拿检索摘要直接作答。固定四步：

1. `search_academics` 拿 id（看 `matched_on` 判断是命中姓名还是撞了"学院"这种泛词）；
2. `get_academic_detail` 拿完整记录 + `provenance`；
3. `provenance[].claim_type` 判断这句话的性质（见 §3）；
4. `provenance[].sources[]` 给出处：机构/页面名 + `retrieved_at`，必要时带 `source_updated_at`。

`provenance` 已经是一条走通的链，不需要再自己拼。

## 3. 三种不能混为一谈的"事实"

| 标记 | 含义 | 说法 |
|---|---|---|
| `claim_type: source_fact` | 来源原文直述 | 可直接陈述，附来源 |
| `claim_type: editorial_summary` | 本批整理者的概括 | 要说"据本批整理"，不能当成原文 |
| `verification_status: government_register_verified` | 政府目录核实 | 可称获奖；按 `contributors_in_source_order` 说位次 |
| `verification_status: author_homepage_reported_pending_organizer_confirmation` | 仅作者主页自述 | 必须说"作者主页自述、组委会页面未独立确认"；**荣誉提名不得写成最佳论文主奖** |

论文作者角色同理：`local_author_roles` 写的是本校作者的角色（如 `corresponding_author`），
`first_listed_author` 可能是外校的。**通讯作者 ≠ 第一作者**，回答里要分开。

## 4. 三类"地址"不是一回事

| 想说的 | 数据支持吗 |
|---|---|
| "他的公开工作地址写的是工控新楼 304" | ✅ 可（`campus_association.published_address`） |
| "他现在就在工控新楼" | ❌ `current_address_independently_confirmed: false`，且教师主页自维护 |
| "可以去那儿找他 / 能预约参观" | ❌ 未核实门禁与接待，`freshness: older_address_needs_recheck` 的更要打问号 |

同理，论文的 `campus_attribution` 只说明"署名关联"，**不等于实验在玉泉完成**。

## 5. 不推断的清单

- 不据检索为 0 推断"该校没有此人/此方向"——只能说"本批未收录"。
- 不做论文影响力排名、不据篇数比较学院强弱（`ranking` / `citation_count` 在这批里**故意为空**）。
- 不推断招生名额、可访问实验室、参观接待。
- 不补全没有的字段：`null` 就是未知，不用常识填。

## 6. 覆盖边界（回答范围外问题时先读这段）

- 10 位教师、5 个学院、2 个研究组、8 篇论文、5 项奖项、19 张问答卡。
- 缺口见 `academic-20261130/coverage-gaps.json`：全量教师名录、材料/电气/光电/仪器学科、
  统一口径引用数、专利与转化、会议奖项的组委会页面，**都还没有**。
- 8 篇论文集中在软体机器人、储能、移动系统——这是"容易核验"的偏差，不是学科强弱。

---

**一句话原则**：这批数据的价值不在于多，而在于每句话都能退回一个 URL 和一个日期。
把元字段丢掉，答案会变漂亮，也会变成过度断言。
