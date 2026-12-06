---
name: inkloom-studio
description: >-
  墨枢 (InkLoom v2.2) 多书并发近全自动小说生产线技能。仅在用户主动交互说“打开墨枢/小说工作台”“查看多书并发驾驶舱”时激活；当输入包含 <inkloom_task> 自动后台任务标签时，严禁激活或读取本技能！
---

# 墨枢 (`inkloom-studio` v2.2) 多书并发小说生产线协同指南

你已挂载 `inkloom-studio_inkloom-studio` MCP 服务（底层连接常驻单例 `inkloom-studio/daemon` 守护进程）。

## 1. 核心工具与参数必填约束（防多书串稿铁律）

- **打开工作台全局面板**：`open_inkloom_studio({ bookId?, chapterId?, view?: "cockpit" | "outlines" })`（或点击右侧边栏 `+` 菜单中的「墨枢 · 小说工作台」常驻面板）。
- **对话内嵌面板**：`embed_inkloom_inline({ bookId?, view? })`。
- **读取书目全景状态（<8KB 轻量摘要，不读正文）**：`inkloom_get_book_overview({ bookId })`（`bookId` 必填）。
- **窗口 A 分支隔离总控回推气泡**：当收到 `【墨枢卡片专属伴随对话请求｜bookId="..."｜nodeId="..."】` 或总控追问时，**严禁读取 `chapters/` 正文**，仅依据指令内激活分支树干回答，并调用 `inkloom_reply_to_card({ bookId, nodeId, replyText, patchOutline? })`。
- **交付章节纯正文 / 异常报缺**：`inkloom_deliver_draft({ bookId, chapterId, jobId?, title?, content })` 与 `inkloom_abort_chapter({ bookId, chapterId, jobId?, reason })`（`bookId` 与 `chapterId` 均必填，严禁省略）。

## 2. 双项目物理防扣费与双轨分工守则

- **轨道 A（反重力原生零工具隔离写手）**：专跑 `Gemini 4 Argon (High)` 与 `Claude Opus/Sonnet 5.5` 等订阅池模型，运行在空资源 `projectId` + `inkloom-writer`（`tools: []`）物理盲盒下。
- **轨道 B（Chrome MV3 + Native Messaging 桥接网页 AI Studio）**：严格执行「同账号 `Project A`（绑卡保隐私绝不选中）+ `Project B`（未绑账单纯免费项目跑 `Gemini 4 Hydrogen`）」隔离，主攻 Compare 精修与一键回传墨枢。
