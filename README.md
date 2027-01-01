<div align="center">

<img src="plugins/zcode-imager/assets/icon.png" alt="ZCode Imager" width="96" height="96">

# ZCode Imager

**在 ZCode 对话里生成、批量生成和编辑图片。**
接入任意 OpenAI 兼容的图片接口——官方 OpenAI，或任何中转站 / 第三方服务。

[![Version](https://img.shields.io/badge/version-0.3.0-blue)](./marketplace.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![Plugins](https://img.shields.io/badge/plugins-2-ff69b4)](#市场里的插件)
![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![Runtime](https://img.shields.io/badge/runtime-ZCode%20built--in-lightgrey)

</div>

![ZCode 插件市场中的 ZCode Imager](docs/plugin-detail.png)

## 市场里的插件

本仓库是一个 ZCode 插件市场，围绕「生图」提供两个插件：

| 插件 | 做什么 | 详情 |
|---|---|---|
| **ZCode Imager** | 通用生图：文生图、批量生成、图生图 / 编辑 | [plugins/zcode-imager](plugins/zcode-imager/README.md) |
| **ZCode 电商套图** | 电商套图：按平台出方案 → 合规门控 → 调用 Imager 出图 → 验收 | [plugins/zcode-shopshots](plugins/zcode-shopshots/README.md) |

添加一次市场即可看到两个插件；安装 **ZCode 电商套图** 时会自动带上它依赖的 **ZCode Imager**。下文先介绍 ZCode Imager，电商套图见[后文](#zcode-电商套图)。

## 为什么用它

- **说一句话就能出图** —— 写文档、做 PPT、建网站、设计角色，只要需要配图，直接说。
- **接入你自己的接口** —— 填中转站或 OpenAI 官方的地址和 Key 即可，不绑定任何服务商。
- **零依赖，不碰你的环境** —— 不需要安装 Node.js，不执行 `npm install`，由 ZCode 内置运行时拉起。
- **密钥不出本机** —— API Key 在设置页掩码显示，错误信息自动脱敏，永不写进对话或文件。
- **在对话里管理配置** —— 拉取上游可用模型、切换模型、改默认参数，说一句就生效。

## 安装

### 从 GitHub 安装（推荐）

1. 打开 ZCode 的 **插件市场**
2. 点击 **添加 → 添加插件市场**，填入 `Yue-Zeyi/zcode-imager`，点 **添加**
3. 左侧切到 **个人**，找到 **zcode-imager-market**，点击 **ZCode Imager → 安装**

以后有更新，在市场页点「刷新该市场」再点「更新」即可。

### 用 zip 包安装

解压 [Releases](https://github.com/Yue-Zeyi/zcode-imager/releases) 中的 zip 到一个固定目录，然后在「添加插件市场」里选择该目录。其余步骤相同。

## 配置

安装后打开 **设置 → 插件 → ZCode Imager**，填写前三项：

| 字段 | 说明 | 示例 |
|---|---|---|
| **API Key** | 服务商提供的密钥 | `sk-…` |
| **接口地址（Base URL）** | OpenAI 兼容接口的根地址，填到 `/v1` 这一级 | `https://api.openai.com/v1` |
| **文生图模型** | 模型 ID，以服务商提供的名称为准 | `gpt-image-1`、`gpt-image-2.6-flare` |

其余项保持默认即可。不确定模型名？先随便填一个，装好后问一句"看看有哪些图片模型"。

> **保存后 API Key 输入框仍显示为空，这是正常的。** ZCode 不会回显已保存的密钥。
> 想确认是否配置成功，在对话里问：**"检查一下图片接口配置是否正常"**。

<details>
<summary>全部配置项</summary>

| 字段 | 默认 | 说明 |
|---|---|---|
| 图生图 / 编辑模型 | 空 | 留空则与文生图模型相同 |
| 默认尺寸 | `auto` | `auto` 或 `宽x高`，如 `1024x1024`、`1536x1024` |
| 默认质量 | 空 | `auto` / `low` / `medium` / `high`；留空则不发送，由服务商决定 |
| 保存目录 | `images` | 项目目录内的子目录 |
| 超时时间 | `180` 秒 | 单次请求最长等待；大图可调到 `300` |
| 响应大小上限 | `50` MB | 超过则判定失败 |

</details>

## 使用

**新建一个任务**，然后用自然语言说出你的需求。

**生成图片**

```
生成一张 1024x1024 的图：一只戴红围巾的柯基犬坐在雪地里，柔光，插画风格，下方写「你好，冬天」
```

**批量生成** —— 多条描述各出一张，某一条失败不影响其他：

```
给搜索、收藏、分享、设置各画一个蓝色调的扁平图标
给这个童话故事画 6 格分镜
出 3 个海报方案：极简、复古、科技感
```

**编辑图片** —— 插件会记住最近生成的图片，直接说"刚才那张"就行：

```
把刚才那张图的背景换成海边，其他保持不变
把 docs/cover.png 改成水彩风格
```

**在对话里管理配置**

```
看看有哪些图片模型
换成 gpt-image-2.6-sunburst
默认质量用 high
恢复默认
```

### 小提示

- 生成通常需要 30–120 秒，**不要中途重复发送**，否则可能重复计费。
- 批量生成前 Agent 会先告诉你将生成几张（每张单独计费）。
- 临时换参数不必改配置，直接在请求里说，例如"用横版 16:9 生成"。
- 图片保存在 `<项目目录>/images/`，文件名形如 `image-xxxxxxxx.png`。

## 常见问题

<details>
<summary><b>设置页里 API Key 显示为空，我到底配置了没有？</b></summary>

输入框为空不代表没配置。ZCode 出于安全考虑不回显已保存的密钥——这是 ZCode 对所有插件密钥字段的统一行为，插件无法改变。在对话里问"检查一下图片接口配置是否正常"，它会明确回答"已配置（key 为 sk-\*\*\*xxxx）"或"尚未配置"。

</details>

<details>
<summary><b>提示"尚未配置 API Key"</b></summary>

去 **设置 → 插件 → ZCode Imager** 填写 API Key，然后**新建任务**重试（旧任务可能还保留着旧配置）。请不要把 Key 直接贴到对话里。

</details>

<details>
<summary><b>提示 HTTP 401 / 403</b></summary>

Key 不正确、已过期，或该 Key 没有访问此模型的权限。到服务商后台确认。

</details>

<details>
<summary><b>提示 HTTP 404 或"模型不存在"</b></summary>

检查接口地址是否填到 `/v1` 这一级；或模型名不被中转站支持——在对话里问"看看有哪些图片模型"，换成列表里的名字。

</details>

<details>
<summary><b>提示 HTTP 400 / 参数被拒绝</b></summary>

通常是模型不支持所填的尺寸。改用 `1024x1024`、`1536x1024`、`1024x1536` 或 `auto`（旧版 gpt-image 只支持这三种；gpt-image-2 系列支持任意 16 的倍数）。

</details>

<details>
<summary><b>生成超时</b></summary>

上游可能仍在生成并可能已计费。在设置页把「超时时间」调大（如 300 秒），或对 Agent 说"超时改成 300 秒"。

</details>

<details>
<summary><b>API Key 和接口地址能在对话里改吗？</b></summary>

不能，只能在 ZCode 设置页修改。这是有意设计的，避免密钥进入对话记录。

</details>

<details>
<summary><b>支持视频生成或其他厂商的私有接口吗？</b></summary>

不支持。本插件只调用 OpenAI 兼容的 `/images/generations` 与 `/images/edits` 两个接口。

</details>

## ZCode 电商套图

<img src="plugins/zcode-shopshots/assets/icon.png" alt="ZCode 电商套图" width="72" height="72" align="right">

把商品的**实拍图 + 卖点文案**变成一套平台合规、风格统一的电商图——白底图、主图、模特图、场景图、材质图、信任图、广告图、详情图，覆盖淘宝 / 京东 / 拼多多 / 小红书 / 抖音。

```
帮我给这个保温杯做一套淘宝主图，图在 D:\products\cup\，卖点是：一键开盖、316 不锈钢内胆、保温 12 小时
```

- **按平台出方案，默认全套** —— 说"一套淘宝套图"就是主图 5 张 + 详情页 4 段；小红书 9 宫格、抖音竖屏 3 张；另有模特图、材质图、大促包等可加片。多选平台就出多套，确认后才出图
- **图上文字只来自你确认的事实** —— Agent 推测的风格、人群只影响画面；价格、认证绝不编造
- **广告法违禁词拦截 + 单图字数上限** —— 命中即提示改写，不把半截词印到图上
- **商品一致性** —— 有实拍图全部图生图；没有就先生成一张底图，其余镜头以它为参考编辑
- **出图后验收** —— 齐不齐、尺寸对不对、哪些图文字多需要你校对

先在 **ZCode Imager** 的设置页填好 API Key，再安装 **ZCode 电商套图**（会自动带上 Imager）。用法、平台速查与自定义见 [plugins/zcode-shopshots/README.md](plugins/zcode-shopshots/README.md)。

## 工具一览

| 工具 | 接口 | 说明 |
|---|---|---|
| `generate_image` | `POST {base_url}/images/generations` | 文生图；支持 `size` / `quality` / `n` / `background` / `output_format` |
| `generate_images` | 同上，逐条调用 | 批量：多条描述各出一张，单条失败不影响其余；`concurrency` 控制并发 |
| `edit_image` | `POST {base_url}/images/edits` | 图生图；多图用 `image[]`，可选 PNG 蒙版，支持 `last_generated` 快捷方式 |
| `check_connection` | `GET {base_url}/models` | 报告密钥状态、列出图片模型、显示当前生效设置；不产生费用 |
| `configure` | — | 持久化修改默认设置，立即生效；自动核对模型是否在上游列表 |

配置的优先级：`每次调用的参数 > 对话中保存的值 > 设置页的值 > 内置默认`。

## 实现要点

- **零依赖 MCP 服务** —— 单文件 `dist/mcp/server.js`，只使用 Node 内置的 `fetch` / `FormData`。ZCode 安装时自动改写启动命令为内置运行时，用户无需安装 Node。
- **尺寸不做严格校验** —— 各家中转站的尺寸契约不同，只检查格式；由上游报错时把原文（已脱敏）转述给用户。
- **密钥脱敏** —— 所有错误信息经过处理，`sk-…`、`Bearer …`、`api_key=…` 等形态一律打码。
- **安全写入** —— 图片与配置均为临时文件 + 原子重命名；输出目录限制在项目目录内（含符号链接检查）；URL 下载仅允许 http/https，内网地址仅当接口本身就在内网时才允许。
- **客户端超时** —— ZCode 对 MCP 工具调用默认 30 秒超时，而生图远不止；插件配置里把上限抬高，实际等待时长由「超时时间」控制。

## 开发与测试

```bash
node test/static-check.mjs .          # 清单 ↔ MCP 配置 ↔ userConfig ↔ 文件 一致性
node test/e2e.mjs host                # 端到端：mock 中转站 + 真实 MCP stdio（通过 ZCode 插件宿主）
node test/e2e.mjs node                # 同上，用本地 node
```

接口细节与踩坑经验参考了 [shanliuling/dsh-image-gen](https://github.com/shanliuling/dsh-image-gen)（DeepSeek Harness 插件，Apache-2.0）。

## License

[MIT](./LICENSE)
