---
name: zcode-shopshots
description: Plan and produce a complete e-commerce product shot set (白底图 / 主图 / 模特图 / 场景图 / 材质图 / 信任图 / 广告图 / 详情图) for 淘宝、京东、拼多多、小红书、抖音 or generic use. Use whenever the user wants to list or promote a product — "做一套电商套图 / 主图五张 / 详情页 / 白底图 / 卖点图 / 模特图 / 场景图 / 促销图 / 上架图 / 新品图", asks to turn product photos and copy into listing images, or asks which shots a product needs. Reads the product material, builds a reviewed shot plan with gated on-image text (facts only, Advertising-Law banned-word scan, per-image text cap), then renders every shot through zcode-imager. Requires the zcode-imager plugin.
---

# 电商套图（zcode-shopshots）

把商品素材（实拍图、详情文案、链接）变成**一套平台合规、风格统一的电商图**。本插件只负责"想"：分析商品 → 出方案 → 生成受检的提示词 → 交给 **zcode-imager** 出图 → 验收。五个工具全部免费，只有最后调用 imager 出图才计费。

| 工具 | 用途 |
|---|---|
| `list_recipes` | 浏览镜头库：8 类镜头、平台套包（淘宝全套 9 张、主图 5 件套、小红书 9 宫格…）、平台规则 |
| `analyze_product` | 校验商品档案：区分「事实」与「推断」，报告违禁词与缺失信息，给出场景/背景建议 |
| `suggest_shots` | 按平台出方案（默认全套 = 主图 + 详情页）：按分段列出每张图的镜头、尺寸、图上文字、是否需要实拍图，附可加片；不能出的镜头会列出原因 |
| `compose_prompts` | 生成最终提示词 + 对 imager 的调用清单（`calls`）；再次过违禁词与字数门控 |
| `check_set` | 出图后验收：齐不齐、文件在不在、尺寸对不对、哪些图需要用户校对文字 |

## 前置：zcode-imager 必须可用

开始前先调一次 imager 的 `check_connection`，把两件事拿到手：
1. **密钥状态**：`setup.api_key.configured` 为 false → 告诉用户去「设置 → 插件 → ZCode Imager」填 API Key，然后停止。
2. **模型是否支持任意尺寸**：当前模型是 gpt-image-2 系列 → `size_mode: "exact"`；旧版 gpt-image-1 / 不确定 → `size_mode: "legacy"`（小红书、抖音的尺寸会回退到 1024x1536 并提示后期裁切）。

如果 imager 的工具不在可用列表里：本插件依赖 ZCode Imager，请用户在同一市场里先安装它。

## 工作流

### 第 1 步：读素材，建档案

用 **Read 打开用户给的商品图**（支持 png/jpg/webp），结合文案填 `analyze_product` 的参数。铁律：

- **`facts`** = 用户说的、素材上写的。**只有 `facts` 里的内容会被印到图上。**
- **`inferred`** = 你推测的（风格、目标人群、场景灵感、模特描述）。只影响画面，永远不会变成文字。
- 价格、促销、认证、售后承诺：**用户没明确说的绝不填**。宁缺勿编。
- 用户给了实拍图 → 把绝对路径放进 `photo_paths`。

调用 `analyze_product`，然后按返回处理：
- `banned_hits` 非空 → 把命中的词和原句告诉用户，请用户改写（例如"全网最低价" → "限时特惠"）。**不要自己改成擦边说法。**
- `missing_facts` → **一次性**问全。用户要的是"一套套图"（默认全套，含详情页）时，详情页要用的**痛点标题、规格、包装清单、售后说明、常见问题**都会被印到图上，请一并确认；只做主图时只需核心卖点。
  用户没有现成文案 → 可以基于素材**代拟一版**（如 3 条 QA、一句痛点标题）给用户过目，**用户确认后才**写进 `facts`；用户不想补就跳过，对应镜头会被自动跳过并列出原因。
- `hints` 里的场景/背景建议可以直接采用，也可在后面的 `overrides` 里改。

### 第 2 步：确认平台，出方案

用户没说平台时，**让用户多选**（提问工具开多选，或用户直接说）：淘宝/天猫、京东、拼多多、小红书、抖音、通用。多选就出多套。

调 `suggest_shots({ profile, platforms, size_mode })`。**"一套 / 套图"默认就是全套**：淘宝 / 京东 / 拼多多 = 主图 5 张 + 详情页 4 段（9 张）；小红书 = 9 宫格；抖音 = 竖屏 3 张。用户明确**只要主图**时才传 `set: "main"`。可选：`bundles`（换套包或叠加，如 `festival-pack` 大促包、`trust-pack`）、`extra_shots` / `exclude_shots`。

把方案**按分段用表格展示给用户确认**（返回的 `by_type` 已分好：白底图 / 商品主图 / 场景图 / 详情图…），每个平台一组：

| # | 镜头 | 尺寸 | 图上文字 | 需要实拍图 |
|---|---|---|---|---|
| 1 | 白底正面图 | 1024x1024 | （无文字） | 建议 |
| 2 | 主视觉 + 卖点 | 1024x1024 | 一键开盖，316 不锈钢内胆，保温 12 小时 | 建议 |
| 6 | 详情页：痛点引入 | 1024x1536 | 拧盖费劲，水温凉得快 | — |

同时说明：
- `total_images`（共几张、**每张单独计费**）；
- `skipped` 里被跳过的镜头及原因（缺事实 / 违禁词）——缺事实的可以回到第 1 步补齐后重跑；
- `optional_shots` 是**可加片**（模特图、材质图、规格卡、促销图…），列出来让用户勾选，确认后作为 `extra_shots` 重跑；**不要擅自加进方案**；
- 模特图和材质微距**必须有实拍图**才能保证一致性。

用户要改就重跑 `suggest_shots`，或把改动留到第 3 步的 `overrides`。

### 第 3 步：生成提示词，确认后出图

调 `compose_prompts({ profile, plan, size_mode, overrides?, edits?, no_photo_strategy? })`：
- `overrides.global` / `overrides.by_shot[镜头 id 或 "镜头 id@平台"]`：改场景、背景、视角、光线、风格、模特描述，或 `skip: true` 跳过某张。
- `edits`：用户在确认方案时补充/修改的事实（如新卖点）。
- 没有实拍图时：默认 `base_then_edit`（先生成一张底图，其余镜头都以它为参考编辑，商品更一致）；用户赶时间可改 `batch`。

把 `shots[].on_image_text` 列给用户看（这是**将要印在图上的全部文字**），确认 `calls` 的张数后，**严格按 `calls` 的顺序调用 imager**：

- `calls.strategy === "edit_image"`（有实拍图）→ 对 `calls.edit_image[]` 每一项调用 imager 的 `edit_image`。逐张顺序执行，便于发现问题及时停。
- `calls.strategy === "base_then_edit"`（无实拍图）→ 先用 `calls.generate_image[0]` 调 imager 的 `generate_image` 生成底图；拿到返回的文件路径后，把 `calls.edit_image[]` 每一项里的 `"<base_image_path>"` **替换成这个真实路径**再逐张调用 `edit_image`。
  **不要用 `"last_generated"` 代替**——每编辑一次它就指向最新的图，底图会漂移。
- `calls.strategy === "batch"` → 对 `calls.generate_images[]` 每一项调用 imager 的 `generate_images`（已按尺寸分组、每批 ≤ 10 条）。

注意：
- 返回里 `composable` 为 false 的镜头 `call` 为 `null`（被违禁词拦截或缺事实），**不要调用**，告诉用户原因即可。
- 调用前再确认一次总数；生成过程中**不要重复发起**（重复计费）。
- 想把这一套图放进单独文件夹，可先用 imager 的 `configure` 临时改 `output_dir`（如 `images/云朵保温杯`），出完再 `reset`。

### 第 4 步：验收

把每次 imager 调用的结果整理成 `results`（`{ shot_id, platform, path, width, height }` 或 `{ shot_id, error }`）交给 `check_set({ plan, results })`，然后向用户汇报：
- 每个平台：应出几张、成功几张，逐张给 Markdown 链接。
- `to_proofread`：**带文字且难度高的图，提醒用户逐张核对中文**（图像模型可能写错字、漏字）。发现错字就用同一提示词重出那一张。
- `size_mismatches`、`failed_or_missing`：说明原因，只重跑这些项。

最后附一句合规提醒：`certifications` / `promo` 里印的都是用户确认的信息，发布前请再核对一次与资质、活动规则一致。

## 平台速查

| 平台 | "一套"默认出什么 | 比例 / 尺寸 | 只要主图 | 规则要点 |
|---|---|---|---|---|
| 淘宝/天猫、京东、拼多多 | 全套 9 张：白底 ×2、主视觉 ×2、场景 + 详情页 4 段（痛点 / 功能 / 规格售后 / QA） | 主图 1:1 · 1024x1024；详情 2:3 · 1024x1536 | `set: "main"` → 5 张 | 主图白底或浅底，商品占比大，首图纯白底，无水印边框 |
| 小红书 | 9 宫格：封面场景、生活、模特、材质、卖点 | 3:4 · 1152x1536 | 同一套（没有单独的主图概念） | 生活感、真实感；首图决定点击，建议有场景或人物 |
| 抖音 | 竖屏 3 张：氛围主视觉、促销、场景 | 9:16 · 864x1536 | 同一套 | 主体居中偏上，下方留文案区 |
| 通用 | 6 件套 | 1:1 · 1024x1024 | 同一套 | 独立站、朋友圈、宣传物料 |

小红书 / 抖音的原生尺寸需要 gpt-image-2 系列；旧版模型用 `size_mode: "legacy"`，工具会自动回退并在提示词里要求"重要内容居中，便于裁切"。详情图固定竖版 1024x1536，不受平台尺寸影响。大促节点叠加 `bundles: ["taobao-full", "festival-pack"]`（促销信息需用户提供，缺的镜头会被跳过）；模特图、材质图、规格卡、促销图等通过 `optional_shots` 勾选或 `extra_shots` 追加。

## 镜头类型（8 类 24 个）

白底图（正面 / 45° / 细节）· 商品主图（无文字 / +卖点 / 三格拆解）· 模特图（持物 / 特写）· 场景图（使用 / 氛围 / 生活方式）· 材质图（微距 / 标注 / 剖面）· 信任图（规格卡 / 对比 / 认证）· 广告图（促销 / 大促 / 新品）· 详情图（痛点 / 功能 / 规格售后 / QA）。需要某个镜头的单张时，直接在 `extra_shots` 里加它的 id。
