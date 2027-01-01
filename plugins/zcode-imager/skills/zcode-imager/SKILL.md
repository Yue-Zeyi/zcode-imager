---
name: zcode-imager
description: Generate, batch-generate or edit images through the configured OpenAI-compatible Images API (gpt-image), and manage the plugin's settings. Use whenever the user wants an image for ANY project or task — illustrations, diagrams, posters, icons, logos, covers, concept art, storyboards, character/scene variants, social-media graphics, slide or document illustrations, UI mockups, reference sheets, photo restyling or retouching — or wants to change an existing image, or asks to pick a model / change defaults. Works in any project directory; images are saved under the current project.
---

# 图像生成（zcode-imager）

通过插件提供的 MCP 工具调用 OpenAI 兼容的 Images 接口。五个工具：

| 工具 | 用途 | 费用 |
|---|------|---|
| `generate_image` | 单张（或同一描述出 n 张变体） | 按张计费 |
| `generate_images` | 批量：多条描述各出一张，一条失败不影响其余 | 按张计费 |
| `edit_image` | 图生图 / 编辑，支持「刚才那张图」快捷方式 | 按张计费 |
| `check_connection` | 校验配置、报告密钥状态、拉取上游模型、显示当前设置 | 免费 |
| `configure` | 持久化修改默认设置（模型、尺寸、质量、超时、保存目录） | 免费 |

## 什么时候主动使用

**任何项目里**只要用户需要一张图，或者想改一张图，就用这个插件——不要只在用户明确说"用生图插件"时才用。典型信号：

- "画 / 生成 / 做 / 来一张 … 图"、"配一张插图"、"封面 / 海报 / 头像 / 图标 / logo"
- "给这个 PPT / 文档 / README / 页面配图"、"做几个方案 / 版本 / 风格对比"
- "把这张图 …"（换背景、改颜色、改成水彩风、去掉某物、合成两张、加文字）
- "角色设定 / 三视图 / 分镜 / 表情包 / 一套图标"

不需要的情况：用户只是要**查看**已有图片（用 Read）、或要做**确定性的图形**（流程图用 Mermaid、图表用代码生成）。

## 工作流

### 0. 首次使用 / 报错时
先调 `check_connection`。它返回 `setup.api_key.configured`——**每次都要把这个状态告诉用户**（"密钥已配置，当前为 sk-***xxxx" 或 "尚未配置密钥，请到设置页填写"）。
注意：ZCode 设置页对密钥字段**永远显示为空**，用户无法从页面判断是否已配置，所以这句话很重要。

### 1. 写 prompt
一条好的视觉描述 = 主体 + 构图/视角 + 风格 + 光线/色调 + 需要精确出现的文字。用户只给一句话时按常识补全细节，但不要改变用户明确要求的内容。中文 prompt 可直接发送；要求图里出现文字时把文字用「」括起来写清楚。

### 2. 选择工具

| 用户想要 | 用 |
|---|---|
| 一张图 | `generate_image` |
| 同一个描述出多个版本 | `generate_image` + `n` |
| **多条不同的描述**各出一张（一套图标、几个方案、分镜） | `generate_images` |
| 改已有图片 | `edit_image` |

`generate_images` 的规则：
- 每条描述独立，失败的在 `failures` 里，成功的照常保存——汇报时两部分都要说。
- 默认顺序执行（对中转站友好）。用户赶时间且中转站不限流时，可传 `concurrency`（1–4）。
- **调用前把数量告诉用户并确认**（"将生成 6 张，每张单独计费，开始吗？"），除非用户已经明确给出了数量或完整列表。
- 结果按输入顺序排列，逐条用 Markdown 链接列出：`[图 1](路径)`。

### 3. 改图：三种指定方式
1. **用户给了路径** → 直接用 `image_paths`。
2. **用户说"刚才那张 / 上面那张 / 刚生成的"** → `image_paths: ["last_generated"]`（第 N 近：`"last_generated:1"`）。这是本插件最近在本项目保存的图，按保存时间排序。
3. **用户说"这张图"但没给路径，而且不是插件生成的** → 问用户要路径；不要猜。

编辑时描述"改什么 + 保留什么"。要保持人物/角色/物体一致，明确写"保持同一主体，只改场景/服装/姿势/光线/风格"。
局部修改可提供 PNG 蒙版（`mask_path`，透明区域 = 可编辑区域）。

### 4. 参数默认值
不传 `size` / `quality` / `model`，让配置的默认值生效。只在用户明确要求时覆盖（"横版 16:9" → `size: 1536x1024` 或 `2048x1152`；"透明背景" → `background: transparent`）。
尺寸规则：旧版 gpt-image 只接受 1024x1024 / 1536x1024 / 1024x1536；gpt-image-2 系列接受任意 16 的倍数（见 `check_connection` 的 `notes`）。

### 5. 呈现结果
工具返回 `images[].path`（绝对路径）、宽高、字节数。直接用 Markdown 链接给用户，多张时逐行列出并附上对应描述。
**不要**再用 Read/Bash 去定位或校验文件；只有当用户要求你评价画面内容时才用 Read 打开看图。
生成通常需要 30–120 秒，提前告诉用户稍等；**不要在中途重复发起请求**（会重复计费）。

## 配置模型 / 修改默认参数

用户问"有哪些模型""换一个模型""默认质量用 high""超时改成 300""恢复默认"时：

1. 调 `check_connection`，把 `image_models` **编号列出**，同时说明当前生效值（`effective`）和来源（`sources`）。
2. 让用户选择；用户已明确说了就直接执行。
3. 调 `configure`，**只传要改的字段**。返回里 `model_check.warning` 表示模型不在上游列表——必须告知用户。
4. 回报：改了什么、现在的生效值、已立即生效。设置页显示的仍是初始值；撤销用 `configure({ reset: "all" })` 或按字段 `reset: ["model"]`。

规则：模型名只能来自 `image_models` 或用户明确给出的名字，**绝不臆造**。`api_key` 与 `base_url` 只能在 ZCode「设置 → 插件」修改，`configure` 不支持；也绝不要让用户把 key 贴到对话里。

## 出错时

工具返回 `isError: true` 时正文里有中文说明和建议，按建议处理：
- **未配置 API Key** → 引导去「设置 → 插件 → zcode-imager」填写；提醒"保存后输入框仍为空是正常的"，填完再问一句"检查配置"即可确认。
- **400 参数被拒** → 按错误调整（常见：模型不支持该尺寸 → 改回三种标准尺寸或 `auto`；模型名不存在 → `check_connection` 重新选），不要用相同参数反复重试。
- **超时** → 上游可能已扣费，告知用户后再决定是否重试；愿意等更久可 `configure({ timeout_sec: 300 })`。
- **429 / 5xx** → 稍后重试一次即可，连续失败就停下来告诉用户。
- **批量部分失败** → 只重跑 `failures` 里的那几条，不要整体重来。

## 安全

- 生成的图片保存在项目目录的 `output_dir`（默认 `images/`）下，文件名形如 `image-<hash>.png`；任何项目都可以用。
- 不要把 API Key 写入任何文件、命令行参数或对话输出。
