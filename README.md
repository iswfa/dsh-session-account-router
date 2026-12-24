# dsh-session-account-router

🎁 [通过我的邀请链接下载注册 WorkBuddy 即可获取 2000 积分](https://www.workbuddy.cn/events/invite?inviteCode=ixzv7812t3)

会话级账号路由：把某个 DSH 会话**固定**到 WorkBuddy 账号池里的**一个**账号——该会话此后所有请求都串行走这个账号，其余会话照旧跟随全局。

**一句话：一个会话锁一个账号，互不串味。**

[![npm](https://img.shields.io/npm/v/dsh-session-account-router)](https://www.npmjs.com/package/dsh-session-account-router)

| | |
|---|---|
| 安装 | `dsh plugin --profile desktop add dsh-session-account-router` |
| npm | https://www.npmjs.com/package/dsh-session-account-router |
| 版本 | 0.13.1 |
| 宿主 | DSH `>=0.2.1-rc.1 <0.4.0-0`（实测 `0.3.0-rc.1`） |
| 依赖 | `dsh-connect-workbuddy`（本插件只调用它导出的类，不改它一行代码） |
| 作者 | **李星星** · 抖音 `103991452` · [dabangui.com](https://dabangui.com) |
| 许可 | MIT |

## 快速开始

```bash
# 1. 装插件
dsh plugin --profile desktop add dsh-session-account-router

# 2. 重启 DSH
# 3. 在建言框下方点账号按钮 → 选一个账号（出现 🔒 即为已绑定）
# 4. 再点一次 → 解除绑定，回到跟随全局
```

## 适合谁

- 手上**多个 WorkBuddy 账号**，想让不同项目各烧各的积分，而不是被全局池轮着换
- 跑**长会话**（几十万 token 上下文），最怕账号中途被换走导致缓存全废
- 想**复现和排查**某个账号的扣费，需要会话级别锁定

---

## 它解决什么

`dsh-connect-workbuddy` 的账号池排程是**全局**的：每条请求前把池里排名最前的可用账号设为运行时覆盖值。会话之间没有区别——你没法让一个会话固定用 A 的积分、另一个固定用 B，除非每次手动切全局账号。

本插件在宿主与 workbuddy 之间加一层**会话级**路由：

- 输入框下方的账号按钮点开，账号面板每行多一个「仅本会话」选项
- 选它 → 当前会话之后所有回合都走那个账号（按钮显示 `🔒 账号名`）
- 再点一次 → 本会话回到跟随全局（按钮显示 `🌐 全局·账号名`）
- **其他会话完全不受影响**
- **同一会话内串行**：不会出现这一发走 A、下一发走 B 的情况

---

## 怎么工作

**不修改 `dsh-connect-workbuddy` 的任何代码。** 本插件只 `require` 它导出的类，为每个绑定账号建一套独立栈：

```
绑定账号 A → WorkBuddyCredentialStore.selectAccount(A)
           → WorkBuddyUpstreamClient + WorkBuddyCatalog
           → createWorkBuddyShim（独立本地网关）
           → createWorkBuddyAdapter

宿主请求（llm/stream 瀑布）
    ↓ 会话有绑定 → 返回 A 栈的 stream（完全接管）
    ↓ 会话无绑定 → next()，走 workbuddy 原生路径
```

账本：`$DSH_HOME/session-accounts.cn.json`

```jsonc
{
  "version": 2,
  "bindings": { "session-<uuid>": "<accountId>" },
  "facts":    { "session-<uuid>": { "accountId": "...", "atMs": 0 } },
  "log":      [ /* 失败记录，见下 */ ]
}
```

绑定存在磁盘，重启保留；删除文件即全部回到全局。

---

## 两个职责

### 1. 会话 ↔ 账号绑定

`POST /plugins/dsh-session-account-router/bindings`

```json
{ "sessionId": "session-<uuid>", "accountId": "<24 位十六进制>" }
```

`accountId: ""` 表示清除绑定、回到全局。

### 2. 记录并展示上游失败

面板「账本」页显示两路来源，用 `source` 区分：

| source | 谁记录的 | 场景 |
|---|---|---|
| `test-batch` / `probe` | 官方插件的 `.workbuddy-pool.<region>.json` | 未绑定会话走官方路径 |
| **`router`** | 本插件账本 `log` | **绑定会话走独立栈，官方看不到** |

第二路是本插件必须自己写的原因：绑定的请求根本不经过官方 shim，官方那张表永远不会记到它们。写入走官方 `onAccountFailure` 回调的同款签名 `(accountId, { status, kind, message, modelId })`。

`GET /plugins/dsh-session-account-router/bindings?sessionId=<uuid>&log=1`

```json
{ "ok": true, "sessionId": "...", "accountId": "...", "fact": {...}, "failures": [...] }
```

---

## 前缀缓存：必须知道的一件事

**这套路由最初有一个隐蔽的 bug，会让长会话的缓存命中率在一轮内反复掉到 1%。**

`WorkBuddyUpstreamClient` 的第二个构造参数是**出站身份**：

```js
constructor(onFallback, identity = {}, options = {})
```

`identity.stableConversationId` 决定 `X-Conversation-ID` 发什么：

```js
"X-Conversation-ID": stableConversationId ?? id()
//                                          ↑ 未设置时 = randomUUID()，每次请求都不同
```

上游按这个键分片 `prompt` 缓存。**每请求一个新的随机键 = 同一份前缀在分片之间漂移**：字节完全没变，但一次请求读到 56 万 token 的缓存，下一次只剩 system prompt（约 7.7K）。

官方插件里该字段默认 `true`，而我们是自己 `new` 的 client，传了 `{}`，于是拿到 `undefined`。表现是：

```
step 4  cache=768       0.1%    ← 低
step 5  cache=566656   99.3%   ← 5 秒后正常
step 6  cache=3328      0.6%    ← 低
step 7  cache=570880   99.8%   ← 6 秒后正常
```

**修复：显式传 `{ stableConversationId: true }`，与官方默认值对齐。** 不是新增行为，是补齐漏传的字段。

### 自证方法

`tools/affinity-report.mjs` 把插件写的 `affinity` 行与会话的 cache 命中率对齐：

```bash
node tools/affinity-report.mjs            # 最近 3 小时
node tools/affinity-report.mjs --hours 12
node tools/affinity-report.mjs --all
```

插件在每个请求上记一行（`onRequestBody`，官方在 `prepareChatBody` 之后调用）：

```
<ms> affinity account=<8位> key=<8位> bodyBytes=<n> stable=1
```

`KEY-CHANGED from=<旧key>` 只在键真的翻转时追加。脚本输出会把低命中行标出来，并判断它们是否伴随 key 翻转：

- 低命中 **伴随** `key翻转` → 亲和键是成因
- 低命中 **不伴随** → 亲和键不是成因，去查 `Δbody` 突变或请求间隔

只读，不发请求，不写文件。

---

## 安装

```bash
dsh plugin --profile desktop add "路径/dsh-session-account-router"
```

`cordis.patch.yml` 只做一件事：

```yaml
- insert:
    - id: dsh-session-account-router
      name: dsh-session-account-router
```

**不需要给 `dsh-connect-workbuddy` 打任何补丁** —— 早期版本需要，现在完全靠它导出的公开类。

---

## HTTP 路由

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/plugins/dsh-session-account-router/bindings?sessionId=&log=1` | 读绑定 + 失败记录 |
| POST | `/plugins/dsh-session-account-router/bindings` | 设/清绑定 |
| GET | `/plugins/dsh-session-account-router/usage?...` | 用量 |
| POST | `/plugins/dsh-session-account-router/selftest` | 用指定账号发一条真实小请求 |

全部只接受 loopback 的 Host 与 Origin。

---

## 安全

- HTTP 路由只接受 loopback 的 Host 与 Origin，与 workbuddy 同款约束。
- `accountId` 只接受 24 位十六进制（vault 账号 id 的真实形状），杜绝路径注入。
- 账本只含 `{ sessionId, accountId }` 映射与失败元数据，**无任何凭据**。
- 凭据由 workbuddy 自己的 vault 管理（DPAPI / AES-256-GCM），本插件不读、不写、不转存。

---

## 已知边界

1. **只接管 `provider === "workbuddy"` 的请求。** 硬编码在 `llm/stream` 监听器里。用 trae、豆包等其他 provider 的会话不受本插件影响。
2. **本插件为每个绑定账号建独立 shim**，因此官方插件的 `onRequestBody` / `onUpstreamUsage` 不会对绑定请求触发——这正是「账本」需要自己写那一路的原因，也是为什么绑定会话的 `credit` 字段拿不到（官方路径有）。
3. **不做账号 failover。** 绑定的账号失败就是失败，不会静默换号——静默换号会让整段历史按原价重读，比报错更贵。

---

## 更新日志

版本规则：**中间位 = 功能性改动，末位 = 文档/关键词等非功能性改动，末位累计到 10 进位到中间位。**

### 0.13.0

**修复厂商新增模型后，绑定会话报「栈未就绪」。**

**症状**：官方卡片已能显示并服务新模型（实测 `hy4.1-flash` / `hy4.1-flash-paid`，官方目录 22 → 26），但绑定该账号的会话报 `会话绑定的账号栈无法服务模型 hy4.1-flash（栈未就绪）`。

**根因在我们这里。** `seedCatalogFromMain` 只在建栈时跑**一次**，而栈按进程生命周期缓存、`invalidate` 存了却从未调用。厂商后来发布的模型因此永远不在已有栈的目录里，`prepareCall` 失败。

**两条修复，互为兜底：**

1. **跟随宿主的目录变更事件** `llm/models-updated(provider)` → 按 provider 推区域 → 重新种子该区域全部栈，清 `preparedCalls` 并调 `adapter.invalidate()`。记 `catalog-refresh region=… stacks=N`。
2. **`prepareCall` 失败时按需自愈**：重新种子一次并**只重试一次**；成功记 `reseed-ok region=… model=…`。重种子失败则**抛出原错误**，不吞、不做无谓重试。

**为什么两条都要**：事件可能漏发或宿主不发；按需自愈覆盖那种情况，事件则让新模型在第一次请求前就位。

**实测 17/17**：接线 10 项；新模型首次失败 → 重种子 → 重试成功（种子 1 次、prepare 2 次、缓存清空、invalidate 调用）；重种子失败时保留原错误且不重试。

### 0.12.1

文档：补写 0.12.0 实际一并发布、但当时条目漏记的**派发投影修复**（见下）。代码无改动。

### 0.12.0

**补发双区完整实现。** 0.9.0–0.11.0 的 README 已描述双区支持、图片修复与目录种子修复，但当时发布的包里 index.js 仍是单区旧版。本版把工作区里已完成的双区实现完整发布：REGIONS / PROVIDER_BY_REGION 精确映射、账本按区域分文件（session-accounts.cn.json / session-accounts.global.json）、栈缓存键带区域、provider id 按区域传（workbuddy / workbuddy-global），以及区域化的写入串行队列。现有 cn 账本无需迁移。

**同时修复：接管 `llm/stream` 时绕过了宿主的派发投影。**

**症状**（同一会话、同一账号，官方路径正常、绑定路径失败）：

- `pi-ai tool update references undeclared tool "team_task_create"`
- `pi-ai model "…" does not support image input`

**根因。** 宿主的正常派发在调 adapter 之前依次做四件事：

```
resolveCallWithInfo → projectFilesToText → projectImagesForTextModel → projectToolUpdates
```

本插件在 waterfall 里直接 `call.stream()` 短路，这四步全部跳过，于是 pi-ai 收到的是**未经投影的 transcript**，被它拒绝。两次报错都不是账号、凭据、体积或模型的问题。

**为什么不能改成「让宿主自己派发」。** 核实过两条路都不可行：

- `llm/stream` 的 `next()` **零参数**，且 loop 构造的请求**深冻结、改写即抛**，无法把改写后的 provider 传下去。
- `agent/request` **显式禁止**改 provider/model：`agent/request proposed "X/Y" after step preparation fixed "A/B"`。

**所以在本插件内补上投影，并尽量用宿主公开原语：**

| 投影 | 做法 |
|---|---|
| **文件** | 文件块交给公开的 **`llm.fileRequestText(ref)`**，措辞永不与宿主漂移 |
| **图片** | 模型 `input` 不含 `image` 时，图片块换成与宿主逐字一致的占位文本 |
| **工具** | 滤掉 `role === "developer"` 的消息，并剥离 tools 的 `deferLoading` |

**工具投影为什么只是一个 filter，而不是抄一套状态机**（源码链条，非假设）：

```
官方 toPiModel 的 compat 只设 supportsReasoningEffort / supportsMidConvoSystemMessages
  → 宿主 conversationUpdates() 里 toolUpdate 恒为 undefined
  → projectToolUpdates 走 undefined 分支
  → 该分支只做 withoutDeveloperMessages(messages) + 剥 deferLoading
```

**这个推导每次请求重新判定，不写死。** 若将来上游给 compat 加了 `supportsMidConvoToolAdditions`，`toolUpdate` 不再为 undefined，本简化即失效——此时**不动 transcript**，改为写 `projection-gap` 日志并 `logger.warn`，宁可暴露缺口也不静默套用过期规则。

**无改动时保持 `messages` 原引用**，不影响上游前缀缓存。

**实测**：单元 20/20（developer 滤除、deferLoading 剥离、图片占位逐字一致、多模态模型图片保留、文件走公开原语、无改动保持原引用、未来能力变化时不静默、三种块混合一次全投）。真机：`projected messages=156→154`（正好对应会话里那两条 developer 消息）→ `affinity bodyBytes=137195` → **error 0 / failure-cb 0 / projection-gap 0**。

**尚未真机覆盖**：图片与文件两个投影只有单元验证，实测那次请求未带附件。

### 0.11.0

**目录种子不再「拿 cn 的形状套 global」：逐字段原样透传，缺失就保持缺失。**

0.10.0 只修了图片那一个字段。但根因是**整个映射都在给缺失字段拍默认值**，而那些默认值是照 cn 的投影形状定的。实测两区字段覆盖率：

| 字段 | cn | global |
|---|---|---|
| `creditMultiplier` | 22/22 | **0/37** |
| `reasoning` | 22/22 | **0/37** |
| `supportsImages` | 22/22 | **0/37** |
| `promos` | 10/22 | **0/37** |

**四个字段在 global 全部缺失，于是三个 invented 默认值在 37 行上全部生效：**

- `creditMultiplier: 0` —— **付费孪生 `deepseek-v4.1-flash-sg` 被显示成 `x0.00`（看起来免费）**。上游 `workBuddyDisplayName` 的规则是「乘数缺失就保持裸名」，填 0 反而伪造了一个「免费」声明。
- `supportsImages: false` —— 0.10.0 已修的图片问题。
- `supportsToolCall: true` —— 上游 `parseUpstreamModel` 只在原始文档真的带 boolean 时才保留该字段，我们无条件填 true。

**现在与上游同款规则：** 字段存在才带，类型不符就丢弃。`nativeContextWindow` / `creditMultiplier` / `supportsImages` / `reasoning` / `supportsToolCall` / `busyLevel` / `promos` 全部透传。

**唯一推导的字段是 `multimodal`** —— 因为 `workBuddyModelInput` 读它，而 usage 投影不携带该区域的有效图片集，只能推导（平台标志 ∪ 上游文档模态，见 0.10.0）。

**为什么 global 这么稀疏**：实测该区目录当前走的是**静态兜底** `FALLBACK_WORKBUDDY_MODELS_GLOBAL`，它本身只有 `id / name / contextWindow / maxTokens` 四个字段。**上游自己在 global 也没有 reasoning 与乘数**——所以稀疏是真实状态，不该被我们补成 cn 的样子。

**实测 20/20**：缺失字段保持缺失、付费孪生显示裸名而非 x0.00、cn 全部字段原样保留（含 `x0.11` 显示）、平台 `false` 一票否决、helper 缺席时退回旧行为不抛。

**同类嫌疑点已复查**：宿主与客户端里再无「cn 形状」硬编码，剩下的 `cn` 字面量只有区域常量与向后兼容的缺省值。

### 0.10.0

**修复国际版所有模型被误判为「不支持图片」。**

**症状**：国际版会话带图片时被拒 —— `pi-ai model "deepseek-v4.1-flash" does not support image input`。

**根因在我们这里。** 目录种子原来直接取 usage 投影的 `supportsImages`。但上游 `toWebModel` 在字段缺失时**整个丢掉它**，而国际版目录恰恰没有这个字段：实测 **cn 22/22 行带 `supportsImages: true`，global 0/37 行带这个字段**。于是我们把 37 个国际版模型全标成纯文本。

**上游自己的判据是导出函数 `imageDefaultFor`**：平台 `supportsImages: false` 一票否决，否则看 `NATIVE_MODALITY_BY_MODEL_ID` 里记录的原生模态。实测它把 `deepseek-v4.1-flash` 判为 **multimodal**——即使没有 `supportsImages` 字段。

**修法取并集，不是替换：**

```
multimodal = supportsImages === true || imageDefaultFor(model) === true
```

**并集在两个方向上都必要。** 只用 `imageDefaultFor` 会让 **cn 退步**：`glm-5.4` 在 cn 带 `supportsImages: true`，而它的 id 不在上游那张表里、`imageDefaultFor` 答 false——替换会剥掉 cn 本来就有的能力。上游的有效集本身也是「已保存 ∪ 厂商默认」的并集，这里与它同形。

**实测（真实上游导出）**：`deepseek-v4.1-flash` / `glm-5.3-flash` / `hy4flash-free` / `hy4std` / `minimax-m3.1-flash` 在无字段时为 true；`gpt-6-sol` / `gemini-4-hydrogen` / `kimi-k3.1-pro` / `glm-5.4` / `hy3` 为 false（上游刻意不猜未记录的 id）；平台 `supportsImages: false` 一律否决。

新增 `pickExport(name)`：按路径缓存读取上游命名导出，缺失时返回 undefined 让调用方退回旧行为，而不是让整个路由器挂掉。

### 0.9.0

**双区支持：国内版 `workbuddy` 与国际版 `workbuddy-global` 都能按会话绑定账号，账本分得清。**

此前本插件只接管 `workbuddy`（cn），国际版请求直接放行给官方默认路径——既不路由也不记账。现在两区都接管。

**区域从不猜测。** 请求侧取宿主自己的 `options.provider`；面板侧取模型选择器写入的 `modelSelection` 投影。`workbuddy` → cn，`workbuddy-global` → global，其它 provider 一律不画、不起请求。

**账本按区域分文件，零迁移。** `session-accounts.cn.json` / `session-accounts.global.json`。**区域隐含在文件名里，所以 `bindings` / `facts` / `log` 的结构一个字都没改**，现有 cn 账本原样可用。这也与上游 `.workbuddy-pool.<region>.json` 的惯例一致。

**一个会话可以同时记住两区各自的账号。** 绑定索引键是 `region\0sessionId`，切换模型区域不再顶掉另一区的绑定。

**栈缓存键必须带区域。** `accountId = sha256("workbuddy\0"+uin)`，同一个人登录两区可能产生**同一个 id**，而两区的 vault 目录、目录、凭据都是分开的。只按 id 键会把国际版请求交给 cn 的栈——凭据错、目录错、账单落错区。

**其余全部区域化：** provider id（`regionOfProvider` 是精确匹配，国际版必须传 `workbuddy-global`，否则会被错误打上 CN-only 的 `supportsMidConvoSystemMessages`）、模型目录种子（两区目录完全不同）、池探活文件、分区设置读取（含「自动刷新即将过期的登录」）、写队列（一区一条，互不阻塞）。

**UI：**

- 药丸标签带区域：`国内·🔒 账号 · 积分` / `国际·池·账号 · 积分`。原来的 `🌐 全局·` 改成 `池·`——「全局」在双区语境下会被误读成国际版，它实际的含义是「跟随账号池」。
- **面板 560px → 700px**，并用 `min(700px, calc(100vw - 24px))` 钳制窄窗；居中从 `marginLeft` 改为 `transform`。它是固定居中浮层、选完即关，加宽不占永久布局。
- **账本新增独立「区域」列**（34px，国际版用品牌色）。账本取 `region=all`，**两区合并显示**，每行标明来源；账号页仍只显示当前模型所属区域。
- 跨区不串：行 key / 展开态按 `region|id` 隔离；不借用另一区的账号名；不继承另一区的积分（id 可能相同而余额无关）；切区立即清空列表。

**实测**：门控与接线 30/30；分区隔离 15/15（同一 accountId 在两区互不覆盖、绑定各自独立、两区各 20 次并发共 40 次零丢失、缺省 region 落 cn）；宽度压测 23040 组合零破版，最窄情况下模型列仍有 303.5px 余量，视口 360px 也不溢出。

**国际版已知坑（上游文档载明，非本插件缺陷）**：目录里有两个同名的 Deepseek-V4.1-Flash——`deepseek-v4.1-flash`（免费）与 **`deepseek-v4.1-flash-sg`（付费 x0.03）**，名称与能力字段逐字相同，只有乘数后缀能区分；零积分账号选到付费那个会得到 429 / `14018`，此时「额度已用尽」是正确的。国际版没有签到功能。

### 0.8.0

**与官方参数对齐：把「自建栈」漏掉的装配项补齐。**

先说清一件事：**本插件不是转发器。** 它用官方导出的类**另建一整套** store / client / catalog / shim / adapter，然后接管 `llm/stream` 直接返回自己的流——绑定会话的请求**完全不经过官方那套栈**。所以官方传了而我们没传的每一个选项，都是绑定会话上悄悄缺失的功能。

**补齐的（读官方同一份设置，实时读取，不采样）：**

| 位置 | 选项 | 缺失时的后果 |
|---|---|---|
| adapter | **`resolveContextRescue`** | **唯一与配置无关、一直生效的缺口**：绑定会话撞「上下文超窗 / 体积超限」拒绝后不会折叠历史重发，同一段超长历史反复重放；未绑定会话则会折叠恢复 |
| adapter | `defaultThinkingEfforts` | 卡片里设的每模型默认推理档被忽略 |
| adapter | `dropForeignThinking` / `dropAllThinking` | 两个思考剥离开关对绑定会话无效 |
| adapter | `sessionConversationId` | 路线 B 开关无效 |
| adapter | `imageRequestBudgetMiB` | 图片预算被忽略 |
| adapter | `onForeignThinking` | 丢弃外来 thinking 时不留痕 |
| shim | `channelPerturbation` / `keepPromptLast` / `sessionConversationId` / `extraInjectedPrefixes` / `sessionTitle` | 五个 prompt/渠道开关对绑定会话无效 |
| client | `usageIdentity` / `wireProfile` | 两个身份开关对绑定会话无效 |
| store | 区域「自动刷新即将过期的登录」 | 开关关掉后我们仍会提前刷新——**而刷新会轮换 refresh token，这正是可能让同一账号在别处失效的动作**（上游 #439 / #451） |

**上下文折叠的实现**：`createContextRescue` 不在官方导出里，因此按官方 `src/context-rescue.ts`（MIT，© 2026 LaoDing）的行为与常量在本包内实现，用同样三个宿主服务 `tokenMeter` / `compaction` / `agents`。**成因判定仍在上游**——`withContextRescue` 自己调 `rescueCauseOf`，只对 `window` / `body-bytes` 调我们。

**刻意不镜像的：**

- **`cnBase`（CN 网关覆盖）**：它决定 bearer token 发给**哪台主机**。客户端契约是「值已由官方允许清单校验过」，而校验器 `resolveCnGateway` 未导出。转发未校验的字符串等于让任意主机收到凭据，**宁可缺失也不能猜**。
- **设备身份三项**（`deviceProfiles` / `realDevice` / `deviceTokenFile`）：本机 `mode: virtual`、无每账号覆盖、SDK 关闭，传与不传逐字节相同；接线需要官方 SDK 读取器，同样未导出。
- **`prepareAccount` / `failoverAccount` / `failoverShortfall`**：池路由会改掉「本会话用哪个账号」，那正是本插件存在的理由，必须不接。
- **`onRequestModel` / `onUpstreamUsage` / `onStreamSummary` / `reportRefusal`**：这四个写的是**官方进程内的累计状态**，我们够不到；失败记录由本插件自己的账本承担。

**实测**：参数对齐 16/16；折叠行为 7/7（超限折叠、未超限不动、body-bytes 用测量值 0.9 而非窗口、无进展即停、服务缺席返回 false 不抛、范围被拒收缩后放弃、同会话并发去重）。

### 0.7.0

**修掉一个资源泄漏：卸载时不关 loopback 服务器。**

`createWorkBuddyShim` 每个栈起一个 loopback HTTP 服务，并返回 `close()` 用来关它。本插件原来 `release: () => {}` 是空函数，而卸载 disposer 会对每个栈调 `stack.release()` —— 于是**每个绑定账号泄漏一个服务器和它的连接**，插件热重载/卸载一次泄漏一批。

- `release` 接到 `shim.close()`。
- disposer 改为 `async`，先清 `stacks` 再 `await Promise.allSettled` 等所有 close 完成；单个 close 抛错不影响其余。
- 实测：3 个栈全部关闭后 disposer 才返回；一个 release 抛错时其余 2 个仍正常关闭。

### 0.6.0

**两处修复。第一处让模型拿回 CN 兼容标记，第二处修掉账本并发写丢失。**

**1. provider id 改用上游认识的那个**

原来给官方 adapter 工厂传的是私有 id `workbuddy-acct-<24hex>`。但 `createWorkBuddyAdapter` 用 `regionOfProvider(providerId)` 推导模型的 CN 兼容标记，而那个函数是**精确匹配** `{cn:"workbuddy", global:"workbuddy-global"}`——私有 id 匹配不上，返回 `undefined`，于是模型丢了 `compat.supportsMidConvoSystemMessages`，宿主按「非 CN 路线」装配 prompt。

现在传 `workbuddy`。**安全前提**：本插件从不把 adapter 注册给宿主（`ctx.llm.registerAdapter` 在本包里 0 处），这个 id 只在自己的栈内部流转，不会和官方注册冲突；按账号隔离靠 `stacks` 的键，不靠 provider id。

**2. 账本读-改-写串行化**

官方 shim 按账号回调失败，一轮可能同时来好几个（重试风暴尤其）。原来每个回调各自 `readState → 改 → writeState`，两个后果：并发写互相覆盖（**已上报的失败在账本里查不到**），tmp→rename 提交也会撞同一目标。

0.4.2 加的 `failure-cb` 诊断抓到了实证：**一天 35 次回调里 17 次 `result=threw`**。

现在所有外部写路径都过一条 Promise 队列；队列挂在**前一个任务的 settle**（不是仅成功）上，一次写失败不会卡死后续。

**实测**：40 次并发回调（4 账号 × 10 模型）→ `written=40 / threw=0`，账本 40 行、40 个唯一 key，无丢失；同账号同模型连写 5 次仍只留最新一条。

**尚未证明的**：第一处是确切的代码缺陷，但**没有证明它就是 `ECONNRESET` 的成因**。已排除 wireProfile（默认都是 balanced）、stableConversationId（都是 true）、设备头（本机 virtual 且无覆盖，传 `{}` 与官方等效）、token 吊销（7 账号积分全读到）、请求体过大（官方同量级 6.45–6.49 MB 正常）。修完需要真实会话复现来判定。

### 0.5.0

**药丸只在选中 workbuddy 模型时出现。选别的 provider 时不画、也不起任何请求。**

- 读宿主给 `conversation.input.right` 每个占位者的 `useProjection` 席位，取 `modelSelection` 投影——那是模型选择器写入、下一次请求真正会用的值，所以药丸不会和实际生效的模型不一致。
- `next` 优先于 `lastUsed`：已经切了但还没发出的选择，仍然是输入框显示的那个。
- 只认本路由器自己的 `workbuddy`（region cn）。选 trae / dumate / `workbuddy-global` 一律返回 `null`。该席位是 `list`，返回 `null` 是真的移除单元格。
- Vision Router 会把会话切到 `<provider>-vision` 孪生路由，**只剥一层后缀**映射回源路由，避免开了识图药丸就消失。
- **隐藏时不起 fetch 循环**：绑定读取、名单轮询、账本读取三个 effect 都在非激活时直接返回；离开 workbuddy 路由时顺手关掉已展开的面板。
- 老宿主不提供该席位时保持原行为（照常显示），不会把所有会话的药丸都藏掉。
- 实测：10 个 provider 场景全部符合预期，且各场景 React hook 调用顺序完全一致（不违反 hook 规则）。

### 0.4.2

诊断：**账本少一条记录时，能直接从日志看出是「上游没回调」还是「我们跳过了」。**

- `onAccountFailure` 每次被调用都写一行 `failure-cb account=… kind=… status=… model=… result=…` 到 `router-listener.log`。
- `recordAccountFailure` 现在返回判定结果：`written` / `skip:bad-account` / `skip:bad-failure` / `skip:empty-kind` / `skip:ok` / `threw`。
- 动机：曾出现「会话里明明收到 429、日志也有 `affinity` 证明请求走了本插件，但账本没有那一行」。此前无法区分两种成因，因为回调本身不留痕。现在留痕了。
- 不改路由行为，不改上游。

### 0.4.1

文档：把 0.4.0 的性质说清楚——**它是对上游缺陷的兜底，不是根因修复**。新增下面「已知上游缺陷与本插件的边界」一节。代码无改动。

### 0.4.0

**后台轮询不再逐账号查积分。这是对上游缺陷的「降低触发频率」兜底，不是修复。**

- `/accounts` 现在只在带 `?credits=1` 时才转发上游的 `account-credits`。那条路由是**每账号一次上游读**，上游卡片自己只在面板打开时才调它。
- 客户端：**面板打开**时每 20 秒带 `credits=1` 刷新；**面板关闭**时每 60 秒只读账号列表，不再逐账号扇出。
- 药丸标签保留上一次已知的积分数值，不会在两次打开面板之间闪成 `—`。
- 动机：每一次逐账号积分读都是一次网关可能答 401 的机会。上游收到边缘 401 会把那份凭据文件**降级**（`demoteEdgeRejectedFile`），而只存在于 vault 的账号被降级后**不会**被恢复进名单——它就从上游账号列表里消失，直到宿主重启。原来每个会话的药丸都在后台每 60 秒触发一轮逐账号读，开着 N 个会话就是 N 倍。
- **它不能做什么**：已经被降级的账号不会因此回来；重新扫码登录也仍然无效。那两件事只能等上游修，或重启宿主。详见下一节。

---

## 已知上游缺陷与本插件的边界

本插件只做三件事：**路由、转发、记录**。它不修改 `dsh-connect-workbuddy` 的任何代码，只 `require` 它导出的类。因此上游的缺陷会直接透传到本插件的界面上——**上游给几个账号，这里就显示几个**。

下面是实测确认的上游缺陷（`dsh-connect-workbuddy` 5.40.1）。记录在这里，是为了让使用者知道「这不是路由器坏了」，以及现在能做什么、不能做什么。

### 缺陷：降级名单只增不减，重新登录也不解除

上游用一个进程内的 `Set` 记录「被网关边缘 401 拒绝过的凭据文件路径」。该 `Set` 在整个包里只出现四处：声明、`add`、以及两处读取判断。**没有任何 `delete` / `clear` / 重新赋值。**

后果分两层：

1. **重新登录无效。** 扫码登录走 `addOAuthAccount`，它把全新 token 写回**同一个文件路径**，并失效扫描缓存，但**不把该路径从降级名单里移除**。下一次扫描仍然跳过它，于是「登录提示成功，账号就是不出现」。
2. **只有 vault 账号会彻底消失。** 桌面候选文件被降级后有恢复兜底（`rejectedById`），只存在于 vault 的账号被降级后**没有**兜底。所以同一次 401，两类账号的结果不同。

**可观测特征：** 新起的 CLI 进程（`dsh-connect-workbuddy status --json`）能列出全部账号，而运行中的宿主 `/usage` 少几个——同一批文件、同一份代码，差别只在进程是否新起。

### 现在能做 / 不能做

| 想做的事 | 结果 |
|---|---|
| 重启宿主 DSH | ✅ 降级名单随进程清空，账号回来 |
| 重新扫码登录该账号 | ❌ 无效（路径仍在降级名单里） |
| 升级本插件 | ❌ 无效，本插件改不了上游的名单 |
| 升级到 0.4.0+ | ⚠️ 只降低「再次被降级」的频率，救不回已消失的账号 |

### 证据边界（哪些是实测，哪些是推断）

**实测确认：** 新进程 7 个 / 宿主 4–6 个；重新登录后的新凭据各项校验全部通过（`version`、`accountId` 与文件名一致、明文 JWT、未过期、区域归类正确）却仍不显示；降级名单无删除路径；两类账号的兜底不对称。

**属于推断：** 「那些 401 具体由本插件的后台轮询打出」——上游没有暴露降级名单，也没有对应日志落盘，无法逐次归因。0.4.0 的改动按「减少无谓的上游扇出」这一独立理由也是正确的（上游自己就只在面板打开时才逐账号读），但它能减少多少实际降级次数，没有量化数据。

**上游追踪：** https://github.com/dingminhua/dsh-connect-workbuddy/issues/429

> **更新提示（2026-12-16）：上游已修复该缺陷。** `dsh-connect-workbuddy` 的 PR #434（merge commit `d0c8992`）已合入 main：统一 vault 写入口在内容替换成功后解除路径降级、vault-only 被降级时保留 last-resort 可见性、vault 签发更新时胜过陈旧 live、导入凭据保留权威签发时间。**但该修复尚未随版本发布**——实测 5.40.1 仍是旧行为。升级到含该修复的版本后，本节描述的「账号消失 / 重新登录无效」现象应不再出现。本节保留作为历史记录，解释 0.4.0 那次改动的动机。
>
> **撤回一个兜底做法（2026-12-17）。** 曾一度在桌面 auth 目录放 `workbuddy-desktop.router-keepalive-*.info` 快照，让 vault-only 账号借用「桌面候选有恢复兜底」这条路径保持可见。**该做法已废弃并全部删除**：上游 token 是**每天自动轮换**的（不只在你重新登录时变），快照因此每天变旧；一旦 vault 路径被降级，兜底就把账号钉在昨天的 token 上，表现为「账号可见但恒定 401」，而且逐账号积分读会把 401 扩散到更多路径。实测代价大于收益，故移除。
>
> **在含修复的版本发布之前，唯一可靠的处理是：账号从列表消失时重启宿主**（降级名单随进程清空）。不需要额外脚本，也不需要重新登录。

### 0.3.0

账本重构：**账号为第一级，模型为第二级。**

- **按账号分组**。原来每个（账号, 模型）平铺一行，同一个账号换个模型就多一行，看起来像四五个问题账号。现在一个账号一行，账号下有几个模型才展开。
- **多模型折叠**。账号下有 2 个以上不同模型时，行尾出现 `▸`，点一下展开每个模型的明细（`▾` 收起）；只有 1 个模型时直接显示模型名，不折叠。
- **只保留最新**。同一（账号, 模型）只留最新一条失败——三周前的报错留着没意义，账本是"现在什么坏了"，不是历史归档。
- **恢复时间独立成列**。上游给了 `retryAtMs` 就显示「约3小时」「约2天」，不拼绝对时刻（放不下，且用户要的是还要等多久）；没给就不显示。
- 失败类型补 `soft_rate`（软限流）、`transport`（网络中断）、`timeout`（超时）三种映射，认不出的原样显示，不臆造分类。
- **布局压测**：面板实际 560px，可用 520px。全组合枚举 160/160 通过，最窄情况下模型列仍有 250px 余量；账号列 80px、结果列 92px、恢复列自适应、时间列固定，全部可省略号收缩，不会破版。

### 0.2.1

- 文档：修正 UI 描述（不是悬浮球，是输入框下方的账号按钮 + `🔒` / `🌐 全局·` 两种状态）。
- 关键词扩充，覆盖 `session-account`、`account-pool`、中文 `账号`/`会话`/`积分` 等检索词。
- 代码无改动。

### 0.2.0

- **修复前缀缓存漂移**：`WorkBuddyUpstreamClient` 显式传 `stableConversationId: true`，对齐官方默认值。修复前长会话在一轮内会反复出现「约 7.7K 命中 / 其余全价」，单轮多花数十积分。实测同一会话 26 次请求，key 全程恒定，缓存单调累积，低命中 0 次。
- 接上 `onAccountFailure`，绑定会话的失败也进账本（`source: "router"`）。
- 新增 `onRequestBody` 亲和键日志与 `tools/affinity-report.mjs`。
- 宿主范围上界 `<0.3.0-0` → `<0.4.0-0`（DSH 0.3.0-rc.1 已逐项核对：`llm/stream`、`prepareCall`、`webServer.register`、`slots.inject/register`、`window.__ModuleLoader__` 均未变）。
- `workbuddyPath()` 不再硬编码 `profiles/desktop`，改为 `DSH_WORKBUDDY_PATH` → 兄弟依赖 → 扫 profile 三层查找，支持发布到任意 profile 名。
- 首次发布到 npm。

### 0.1.0

- 首个版本：会话级绑定 + 输入框下方的账号选择器。

---

## 🔗 相关地址

| 渠道 | 地址 |
|---|---|
| **官网作品页**（含界面演示与安装说明） | https://www.dabangui.com/app/dsh-session-account-router/ |
| **npm 包** | https://www.npmjs.com/package/dsh-session-account-router |
| **GitHub 源码** | https://github.com/iswfa/dsh-session-account-router |

## 👤 作者

**李星星**

- 抖音：`103991452`
- 官网：[dabangui.com](https://dabangui.com)

## 📄 许可协议

MIT License © 2026 李星星
