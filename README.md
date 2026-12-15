# dsh-session-account-router

会话级账号路由：把某个 DSH 会话**固定**到 WorkBuddy 账号池里的**一个**账号——该会话此后所有请求都串行走这个账号，其余会话照旧跟随全局。

**一句话：一个会话锁一个账号，互不串味。**

[![npm](https://img.shields.io/npm/v/dsh-session-account-router)](https://www.npmjs.com/package/dsh-session-account-router)

| | |
|---|---|
| 安装 | `dsh plugin --profile desktop add dsh-session-account-router` |
| npm | https://www.npmjs.com/package/dsh-session-account-router |
| 版本 | 0.3.3 |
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
| **官网作品页**（含界面演示与安装说明） | https://www.dabangui.com/skill/dsh-session-account-router/ |
| **npm 包** | https://www.npmjs.com/package/dsh-session-account-router |
| **GitHub 源码** | https://github.com/dabangui/dsh-session-account-router |

## 👤 作者

**李星星**

- 抖音：`103991452`
- 官网：[dabangui.com](https://dabangui.com)

## 📄 许可协议

MIT License © 2026 李星星
