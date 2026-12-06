# 墨枢 InkLoom Studio v2.0 架构蓝图（v2.2 双轮实证终极确立版）：多书并发近全自动小说生产线

> **状态**：经首轮全链路可行性审计 + 二轮对抗性二进制/RPC 深度复验 100% 闭环确立 · **全量工程实装基线**  
> **核心目标**：支撑**多本长篇小说跨书并行、单书内部串行安全接力**，将作者精力严格聚焦在**上游定调/做样本/拍板分支**与**下游异常章兜底**两个最高杠杆点，全程锁死**零意外 API 账单、零跨书串稿、零暗线剧透、零进程死锁**。

---

## 一、从 v1.x 到 v2.0 (v2.2 终极确立版) 的范式转向与除虫基线

| 维度 | v1.x 旧版病灶（源码实证） | v2.0 新版（v2.2 双轮实证确立架构） |
| :--- | :--- | :--- |
| **进程、锁与鉴权地基** | 多实例随机端口 stdio 进程、`CORS: *` 裸奔、全量 `saveSidecar` 覆写、缺省 `activeBookId` 串书 | **常驻单例 Sidecar 守护进程前置至一期第 1 步**：三端统一固定路径 `~/.gemini/antigravity/plugin_data/inkloom-studio/daemon-endpoint.json`；采用新实例夺权 + 旧实例排空自退防 `restart_policy: "always"` 重启风暴；**短临界区 `BookStateMutex`（`<50ms` 纯内存+落盘）与长耗时 `activeJob` 作业租约解耦防自死锁**；目标文件同目录隐藏 `.tmp` 原子 `rename` 防 `C:/D:` 跨盘 `EXDEV`；全路由含 `GET`/SSE 强制 Token 校验 + 严格同源/固定扩展 ID 白名单 |
| **设定挂载与防吃书** | 手动拖拽晶片；静默过滤 `已亡/伏诛备案`；硬编码 `chapNum - 1` 遇跳章断链；`stripXmlSkeletonTags` 误删正文竖线 `\|` | **砍掉全部手动晶片拖拽**；独立写作 Skill 托管于 `PLUGIN_DATA/writing_skills/` 开书一次性绑定；保留 `deceased_registry` 死人备案与设定冷热分层（`>12,000` 字自动折叠旧卷冷卡）；按大纲树前驱已完成节点寻址上章；保留正文竖线 `\|` |
| **大纲结构与会话隔离** | 扁平单卷 + 多行正则 `$` 锚点错误刷坏 `vol_01.md` | **自由多级懒展开大纲树**（`outline_tree.json` 单一多分支真值源，激活主干由内存 AST 整文件原子编译导出 `MASTER.md` / `vol_XX.md`）；总控会话**按 `branchId` 分叉绑定独立 `conversationId`**，显式注入主工作区 `projectId` 挂载 `novel-studio` |
| **文风锁死与批注合成** | 静态提示词约束 + `novel-plannotator` 全程弹窗打断 | **多节奏局部场景切片池**（`独立写作 Skill + 3×2000字长章局部场景切片含行内批注 ≤ 9,500 字`）；样本拷贝至 `staging/*.txt` 唤起 `plannotator.exe annotate`（激活 `XEe` 单块 DOM Range 1:1 UTF-16 精确偏移，规避 Markdown 剥离漂移与毁原章风险），经本地透明代理 **0 Token 确定性合成**样板 |
| **章节制片与幂等回流** | 无自动选卡；写前+写后 2 次调用既啃食共享池又有竞态；跨批次末章漏回流；挂机 ≥2 章新设定失忆吃书 | **基于 `lastRefluxedChapterId + lastRefluxedSha256` 游标的幂等「章际二合一制片官」**：自动识别未回流或人工改稿的前驱章，单次 Flash 调用完成上章回流（独立事务先提交）+ 下章选卡/选池/防吃书预检；设 **`pendingStagingCards` 内存暂存池**防跨章失忆；分槽临时态放宽至 **≤ 450 字/书**；门禁重摇复用已批计划不重跑制片官 |
| **双轨写手与零账单护栏** | `handleStartWriting` 漏传 `target: "new"`；展示名直传静默降级 `flash`；MCP 延迟加载缺 `view_file` 死局 | **轨道 A（主力无人值守）**：专用空资源 `projectId` + `agents/inkloom-writer.md`（`mainAgent: true, tools: []` **100% 物理零工具直出正文**，Sidecar 经 `hub_*.json` 提权调 `LanguageServerService` 监控 `IDLE` 并从会话日志提取正文，兼容 MCP 双通道）；**轨道 B（Compare 主场 + 免费补充轨）**：Chrome MV3 + 4字节 UTF-8 小端帧 Native Messaging，强制执行**「同账号双项目物理防扣费隔离」** |
| **质检门禁** | 原四项严苛阈值仅 4.5% 过关；漏检 `ch_0037.md` 单行 3520 字砖块文假高 IQR | **两级红黄牌本地硬门禁**：一级结构崩坏（动态字数、`IQR < 22`、`paraCount` 与单段 `≤480字` 防砖块文、黑名单 `≥5`、尾句截断含 `]`/`"`、首 500 字对上章全文 20-gram 防复读）打回重摇；二级零星口癖标黄放行接力 |

---

## 二、全景系统架构（v2.2 终极闭环版）

```mermaid
flowchart TD
    Init["1. 开书初始化: 绑定 PLUGIN_DATA/writing_skills 独立写作 Skill"] --> Tree["2. 自由多级大纲树 (outline_tree.json 激活主干整文件原子导出 MASTER.md / vol_XX.md)"]
    Tree --> |"中层分支按 branchId 分叉会话 (显式传工作区 projectId)"| Leaf["底层单章四步细纲 (勾选入队, BookQueueLease 租约推进)"]
    Leaf --> Cursor{"检查前驱章 ch_prev 回流游标 (lastRefluxedSha256)"}
    Cursor --> |"首章无前驱 或 前驱已回流"| PreOnly["制片官: 仅执行本章选卡/选池/防吃书预检"]
    Cursor --> |"前驱未回流 或 经精修改稿哈希变更"| Handover["3. 章际二合一制片官 (Flash 单次调用: 先独立提交 ch_prev 回流事务 + 再预检本章)"]
    Cards["cards/ 原文 (含 deceased_registry 冷热分层) + pendingStagingCards 暂存池"] --> Handover
    Cards --> PreOnly
    Pools["多节奏局部切片池 (Skill + 3×2000字局部切片含批注 ≤ 9,500 字)"] --> Handover
    Pools --> PreOnly

    Handover --> |"预检不通过"| Inbox["待人工处理收件箱 (拷贝临时副本唤起 Plannotator + 本地代理)"]
    PreOnly --> |"预检不通过"| Inbox
    Handover --> |"缓存 approvedWritingPlan (重摇直接复用)"| Router["4. 双轨写手路由器 WriterAdapter (hub 提权双检 5h + weekly & !disabled)"]
    PreOnly --> Router

    Router --> |"主力无人值守 (gemini-4-argon / claude-opus-5-5)"| TrackA["轨道 A: 空资源 projectId + inkloom-writer (mainAgent:true, tools:[] 零工具直出正文)"]
    Router --> |"前台 Compare 主场 + Hydrogen 免费补充轨"| TrackB["轨道 B: Chrome MV3 (固定 key) + Native Messaging (双项目防扣费隔离 + 块级双换行提取)"]
    TrackB -.-> |"遇 429 / 403 / 验证 0 重试秒冻结切轨"| TrackA

    TrackA --> Gate["5. 两级本地硬门禁 (动态字数 / IQR≥22 & 段数防砖块 / 全章20-gram防复读 / 截断拦截)"]
    TrackB --> Gate

    Gate --> |"一级红牌崩坏连返 1~2 次仍不过"| Inbox
    Gate --> |"通过 (二级微瑕标黄放行)"| Archive["同目录 .tmp 原子 rename 落盘 chapters/ + 导出 TXT + DeleteCascadeTrajectory 清理后台会话"]
    Archive --> |"释放 activeJob 租约并接力下一排队章"| Cursor
```

---

## 三、核心模块落地硬约束（v2.2 编码准则）

### 1. 模块 0：常驻单例 Sidecar、零自死锁锁模型与宿主协议桥
- **三端统一数据锚点**：所有组件（`sidecars/daemon`、`server/index.mjs`、`native_host/host.mjs`）统一通过 `resolveInkloomDataDir()` 锁定 `~/.gemini/antigravity/plugin_data/inkloom-studio`（测试环境支持 `--data_dir` 覆盖），在其中读写 `daemon-endpoint.json`（`{ port, token, pid, startedAt }`）。
- **防重启风暴夺权协议 & 目录句柄释放**：Sidecar 启动首行执行 `process.chdir(os.tmpdir())` 防止锁死插件目录；采用 `SidecarOwner` 新实例原子夺权写 `daemon-endpoint.json`，旧实例监听到失权后等待短临界区写盘完成即优雅关闭退出（严禁新实例抢锁失败自退触发宿主 `restart_policy: "always"` 死循环）。
- **激活配置与虚拟项目注册**：自动确保 `~/.gemini/config/projects/<sidecarProjectUuid>.json`（`projectResources: {}`、`sidecar: { sidecarId: "inkloom-studio/daemon" }`）存在，并在 `~/.gemini/config/config.json` 写入 `"inkloom-studio/daemon": { "enabled": true, "projectId": "<sidecarProjectUuid>", "schemaVersion": 1 }`。
- **读写互斥锁与作业租约解耦（杜绝自死锁与跨盘 `EXDEV`）**：
  - `BookStateMutex(bookId)` 仅包裹内存修改与磁盘原子写入（`< 50ms`，锁内严禁 `await` 网络/子进程/LLM）；长耗时生成由 `activeJob` 租约状态驱动；加锁顺序固定为 `globalMutex -> BookStateMutex(bookId)`。
  - `atomicWriteFile(targetPath, content)` 一律在 `path.dirname(targetPath)` 同目录生成 `.${basename}.${pid}.${uuid}.tmp`，捕获 Windows `EPERM/EACCES/EBUSY` 执行 `5 次 × 25ms` 退避重试 `rename`，目录扫描器严格过滤 `.` 开头及 `.tmp` 文件。
- **MCP App 纯工具化桥接与 CORS 收敛**：`sidecar.json` 挂载唯一 `SIDECAR_UI_ENTRYPOINT_AUX_PANE`（移除 MCP 侧重复 `aux_pane` 防双图标）；MCP 内嵌视图全部走 `mcpApp.callServerTool('app_rpc')`（含 `pollEvents` 增量事件拉取，不建 `EventSource` 彻底规避 iframe CSP 端口漂移）；HTTP 服务端对全部 `GET/POST` 及 `/api/events` 强制验 Token，CORS 仅放行同源与唯一固定 `chrome-extension://<ID>`。

### 2. 模块 1：自由多级懒展开大纲树 & 分支隔离总控台
- `PLUGIN_DATA/books/<bookId>/outline_tree.json` 为唯一多分支真值源（首次加载现有书目自动无损导入 `MASTER.md` 与 `vol_XX.md` 构建初始树），激活主干变更时整文件原子重写 `MASTER.md` 与 `vol_XX.md`。
- 前驱章节严格按激活主干上前驱已完成叶子节点的真实章节文件寻址；总控对话按 `branchId` 分叉隔离会话，调用 `agentapi` 时显式传入主工作区 `projectId`（`9c58e21d-...`）以挂载 `novel-studio` 铁律。

### 3. 模块 2：多节奏局部场景切片池 & Plannotator `.txt` 精确偏移合成
- 样本池容量硬上限 `独立写作 Skill + 3×2000字长章局部场景切片含批注 ≤ 9,500 字`，头部注入局部切片声明防拉短篇幅。
- **零错位确定性合成**：样本工坊绝不直开 `chapters/` 原稿，而是将选中文本归一化 `\n` 后拷贝至 `PLUGIN_DATA/samples/staging/<id>.txt`，以 `plannotator.exe annotate <copy.txt> --title "..." --gate --json --result-file <res.json> --browser none` 启动并挂载本地透明汉化代理；`.txt` 模式原生激活 `plannotator` 的 `XEe` 单块 DOM Range 精确偏移（`startOffset..endOffset` 与 UTF-16 字符索引 1:1 严格对齐），代理拦截 `/api/approve` 非重叠倒序插入 `【批注：...】` / 剔除 `DELETION` 一步合成入池。

### 4. 模块 3：基于回流游标的幂等「章际二合一制片官」
- 每书持久化 `lastRefluxedChapterId` 与 `lastRefluxedSha256`：发车 `ch_next` 前比对前驱章 `ch_prev`，未回流或哈希变更则自动执行二合一制片（先独立提交 `ch_prev` 的 `≤450字` 分槽临时态、幂等去重的 `pendingStagingCards` 提案与游标哈希，再判定 `ch_next` 预检）；已回流则仅跑写前预检；同章门禁红牌重摇直接复用缓存的 `approvedWritingPlan`。
- 设定卡保留 `deceased_registry` 死人备案，总字数 `> 12,000` 字时自动对完结旧卷非活跃配角卡启用冷备折叠。

### 5. 模块 4：纯双轨写手路由器（`WriterAdapter`）
- **轨道 A（主力无人值守）**：
  - 同时部署 `plugins/inkloom-studio/agents/` 与 `~/.gemini/config/agents/` 下的 `inkloom-writer.md` / `inkloom-producer.md`（`mainAgent: true, subagent: true, tools: []` **100% 物理零工具**）；Prompt 首行固定以 `<inkloom_task>` 起始（禁 `-` 开头），CRT 转义后总长守卫 `< 26,000` 字符（若检测到 `agy` CLI 或可选直连 API 亦支持无上限流式通道）。
  - 宿主桥通过读取 `~/.gemini/antigravity/daemon/*.json` 匹配存活 `language_server.exe` PID 与全权限 `csrfToken`，直调 `/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`（双检 `5h` + `weekly` & `!disabled`）、`GetAllCascadeTrajectories`（监控会话 `IDLE/DONE`）与 `DeleteCascadeTrajectory`（写完自动清理后台会话），并从 `~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl`（含 `transcript_full.jsonl` 兜底）零损耗提取最终正文 / 制片 JSON（同时保留 MCP `inkloom_deliver_draft` / `inkloom_abort_chapter` 双通道兼容）。
- **轨道 B（前台 Compare 精修主场 + 双项目防扣费免费补充轨）**：
  - 严守「同账号 `Project A`（绑卡留有正余额保持 `Paid` 态作隐私保护伞、绝不选中）+ `Project B`（未绑账单纯免费项目、AI Studio 内锁死选中并校验顶栏项目徽标）」铁律，专跑免费 `Gemini 4 Hydrogen` / `3.8 Flash`。
  - Native Messaging 采用 `@echo off` `host.cmd` + `console.log = console.error` 污染防护 + 裸 `Buffer` 循环粘包拆包 + `Buffer.byteLength(json, 'utf8')` `uint32LE` 帧头 + `>768KB` 自动分片重组 + `stdin` 关闭自退；页面端仅在 `ISOLATED` 世界按块级节点 `\n\n` 提取 Markdown（防 `textContent` 段落塌缩），遇 `429/403/verify-account` 0 重试秒冻结切回轨道 A。

### 6. 模块 5 & 6：两级红黄牌硬门禁、书库断档体检与双切主视图
- **硬门禁加固**：净洗寒暄壳与 `≤2` 处残留 `【批注】`（保留竖线 `|`）；一级红牌拦截动态字数越界（默认 `targetWords=4800`, `0.72×~1.45×`）、`IQR < 22`、**段落总数不足或单段 `>480` 字砖块文**、AI 黑名单 `≥5` 处、尾句非合法收束符（含 `。！？…”」』）】]"`）、**首 500 净字对上章全文 20-gram 重合率 `>25%`**（首章自动跳过）；二级黄牌（`1~4` 处零星口癖）标黄高亮直接放行落盘。
- **书库健康体检与双切工作台**：内置书库断档/残废章扫描器（一键识别残废测试章、单行砖块章与设定滞后区间并辅助生成待审提案），配合「多书并发队列驾驶舱 ⇄ 自由多级多分支大纲树 & 总控台 & 样本工坊」双切主视图闭环运行。
