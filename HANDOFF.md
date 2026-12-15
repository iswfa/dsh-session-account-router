# 交接文档 · dsh-session-account-router

> 给负责在官网发布此插件的 agent。读完这份就能独立完成，不需要再问原作者。
>
> **文档版本**：0.2.1 对应，写于 2026-12-14
> **状态**：已发布到 npm，官网页面尚未创建

---

## 1. 这是什么

**DSH（DeepSeek Harness）的一个插件。**

**一句话功能**：把某个会话固定绑定到一个 WorkBuddy 账号——该会话此后所有请求串行走这个账号，其他会话照旧跟随全局账号池。

**它解决的痛点**：

`dsh-connect-workbuddy`（上游插件）的账号池排程是全局的，每条请求前重新排序选号。同一会话的第 1 发和第 200 发是各自独立选号的。而 WorkBuddy 上游的前缀缓存**按账号隔离**——换号后整段历史按原价重读。

长会话（几十万 token 上下文）一旦中途被换号，成本会翻几倍。

本插件让"这个会话锁这个账号"，禁止无故障时漂移。

**它不修改上游插件任何代码**，只调用 `dsh-connect-workbuddy` 导出的类。

---

## 2. 发布信息（已就绪）

| 项 | 值 |
|---|---|
| **npm 包名** | `dsh-session-account-router` |
| **当前版本** | `0.2.1` |
| **npm 页面** | https://www.npmjs.com/package/dsh-session-account-router |
| **tarball 直链** | https://registry.npmjs.org/dsh-session-account-router/-/dsh-session-account-router-0.2.1.tgz |
| **npm 发布账号** | `cinbeho` |
| **作者（公开署名）** | 李星星 · https://dabangui.com · 抖音 `103991452` |
| **许可** | MIT |
| **首次发布** | 2026-12-14 06:50 UTC |
| **最新更新** | 2026-12-14 07:01 UTC |

### 安装命令（用户视角，可直接抄到官网）

```bash
dsh plugin --profile desktop add dsh-session-account-router
```

### 硬性依赖

| 依赖 | 要求 | 说明 |
|---|---|---|
| DSH | `>=0.2.1-rc.1 <0.4.0-0` | 实测 `0.3.0-rc.1` |
| Node.js | `^22.19.0 \|\| >=24.0.0` | |
| **`dsh-connect-workbuddy`** | **`>=5.21.0`** | **必须先装，这是 peerDependency** |

**没有它跑不起来。官网页面必须显著提示"请先安装 dsh-connect-workbuddy"。**

---

## 3. 官网页面需要呈现的信息

### 3.1 必备内容

| 项 | 内容 |
|---|---|
| **标题** | dsh-session-account-router |
| **副标题/一句话** | 为每个会话固定一个 WorkBuddy 账号，互不串味 |
| **安装命令** | `dsh plugin --profile desktop add dsh-session-account-router` |
| **前置依赖** | 必须先装 `dsh-connect-workbuddy`（≥5.21.0） |
| **npm 链接** | https://www.npmjs.com/package/dsh-session-account-router |
| **作者与官网** | 李星星 · dabangui.com |
| **许可** | MIT |

### 3.2 建议呈现的三块功能说明

**① 会话级绑定**
- 输入框下方有账号按钮，点开可看到账号列表
- 每行多一个「仅本会话」选项
- 选中后按钮显示 `🔒 账号名`
- 再点一次回到跟随全局，显示 `🌐 全局·账号名`
- 其他会话完全不受影响

**② 会话内串行**
- 同一会话不会出现「这一发走 A、下一发走 B」
- 这是长会话保住缓存的关键

**③ 失败记录**
- 账本页显示两路来源，用 `source` 区分：
  - `test-batch` / `probe`：官方插件记录的（未绑定会话）
  - `router`：本插件记录的（绑定会话走独立栈，官方看不到）

### 3.3 截图建议

**当前没有官方截图。** 如需配图，建议从实际界面截取：
- 输入框下方的账号按钮（未绑定态 `🌐 全局·xxx`）
- 点开后的账号面板（含「仅本会话」选项）
- 绑定后的 `🔒 账号名` 状态
- 账本页

**截图前请先脱敏**（遮住账号昵称、积分数字、会话标题）。

---

## 4. 技术亮点（可作为卖点，也可不写）

### 4.1 发布前刚修复的一个重要 bug

**问题**：`WorkBuddyUpstreamClient` 的第二个构造参数是出站身份，其中 `stableConversationId` 决定 `X-Conversation-ID` 发什么。我们不传时就拿到 `undefined`，于是每个请求都生成一个**新的随机 UUID**。

**后果**：上游按这个键分片 prompt 缓存。随机键 = 同一份前缀在分片间漂移，字节没变但缓存命中率会在 0% 和 99% 之间跳。

**实测数据（修复前）**：

```
step 4  cache=768       0.1%    ← 低
step 5  cache=566656   99.3%   ← 5 秒后正常
step 6  cache=3328      0.6%    ← 低
step 7  cache=570880   99.8%   ← 6 秒后正常
```

**修复后（同一会话 26 次请求）**：

```
key 分布: {'8f7f933d': 26}   ← 全程恒定
KEY-CHANGED: 0
低命中: 1 次（仅冷启动）
第 2 轮: 16 次请求, 未缓存 8,182, 命中 99.9%
```

**成本差约 200 倍**（每请求 10 万未缓存 → 511 token）。

**这个修复的详细说明在 README 的「前缀缓存：必须知道的一件事」一节。**

### 4.2 自证工具

**包内附带 `tools/affinity-report.mjs`**，可把插件写的亲和键日志与会话缓存命中率对齐：

```bash
node tools/affinity-report.mjs --hours 3
```

**只读，不发请求。** 这是给用户自查用的。

---

## 5. 版本规则（发版时必须遵守）

**原文照抄**：

> 版本规则：**中间位 = 功能性改动，末位 = 文档/关键词等非功能性改动，末位累计到 10 进位到中间位。**

**举例**：

| 改动 | 版本变化 |
|---|---|
| 修 bug、加功能、适配新宿主 | `0.2.1` → `0.3.0` |
| 改文档、扩关键词、修错字 | `0.2.1` → `0.2.2` |
| 末位到 10 | `0.2.9` → `0.3.0` |

---

## 6. 发版流程（给能操作 npm 的 agent）

### 6.1 前置

```bash
# 确认 npm 登录态
npm whoami
# 应输出 cinbeho
```

**如果未登录，需要 granular access token（必须勾选 Bypass 2FA）**，写入 `~/.npmrc`：

```
registry=https://registry.npmjs.org/
//registry.npmjs.org/:_authToken=<token>
```

**注意**：该 npm 账号开启了 2FA，普通 token 发布会报 `E403 ... granular access token with bypass 2fa enabled is required`。

### 6.2 改版本号

**两个地方必须同时改，否则会被 README 版本号不一致卡住**：

1. `package.json` 的 `version`
2. `README.md` 表格里的 `| 版本 | x.y.z |`

**同时更新 `README.md` 的「更新日志」一节。**

### 6.3 发布前审计（必做）

```bash
# 1. 扫描真实凭据
grep -rEn "npm_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{20,}|LTAI[A-Za-z0-9]{12,}|AIza[A-Za-z0-9_-]{30,}" .

# 2. 扫描个人/环境信息
grep -rEn "[0-9a-f]{24}|session-[0-9a-f]{8}-|Administrator|[A-Za-z]:\\\\" .

# 3. 确认 tarball 内容
npm pack --dry-run
```

**预期 tarball 只包含 7 个文件**：

```
LICENSE
README.md
client.js
cordis.patch.yml
index.js
package.json
tools/affinity-report.mjs
```

**任何多出来的文件（.bak、.tgz、.log）都不应发布。** `package.json` 的 `files` 字段已做了白名单。

### 6.4 发布

```bash
npm publish
```

**注意**：npm 的 staged publishing 有延迟。`npm publish` 返回成功后，registry 可能仍显示旧版本或 `0.0.0-stage` 占位。**等 1-2 分钟**，然后用下面的命令确认：

```bash
curl -s https://registry.npmjs.org/dsh-session-account-router | grep -o '"latest":"[^"]*"'
```

**预期输出**：`"latest":"<你刚才发的版本>"`

### 6.5 发版后

1. **撤销本次使用的 token**（如果是一次性生成的）
2. 确认 npm 页面正确渲染：https://www.npmjs.com/package/dsh-session-account-router
3. 更新官网版本号与 tarball 链接

---

## 7. 文件位置

### 源码目录

```
C:\DOCS\deepseek-harness\default-workspace\dsh-session-account-router\
```

| 文件 | 作用 |
|---|---|
| `index.js` | 宿主半包：路由、账本、独立栈构建、HTTP 路由 |
| `client.js` | 客户端半包：输入框下方的账号选择器 |
| `cordis.patch.yml` | 插件挂载声明 |
| `package.json` | 元数据（**含 keywords，发版时别丢**） |
| `README.md` | 完整文档（**含版本号，必须与 package.json 同步**） |
| `LICENSE` | MIT |
| `tools/affinity-report.mjs` | 亲和键自查工具 |

### 不发布但保留的文件（`files` 白名单已排除）

```
index.js.bak-20261204212544
cordis.patch.yml.bak-1795610351
dsh-session-account-router-0.2.0.tgz
```

---

## 8. 已知限制（官网"常见问题"可用）

| 限制 | 说明 |
|---|---|
| **只接管 `provider === "workbuddy"`** | 用 trae、豆包等其他 provider 的会话不受影响 |
| **必须装 `dsh-connect-workbuddy`** | 这是 peerDependency，没装跑不起来 |
| **不做账号 failover** | 绑定的账号失败就是失败，不静默换号——静默换号会让整段历史按原价重读，比报错更贵 |
| **绑定会话拿不到 `credit` 字段** | 因为走独立 shim，官方插件的 `onUpstreamUsage` 不触发。本插件的账本自己记另一路 |
| **每个绑定账号会建一套独立 shim** | 内存开销略增，换来的是一会话一账号的确定性 |

---

## 9. 需要原作者确认的事

**以下事项超出本文档授权范围，发官网前建议确认：**

1. **官网具体页面位置与 URL 路径**（本文档只提供素材，不决定放哪）
2. **是否需要英文版页面**（当前 README 只有中文）
3. **截图是否由原作者提供**（本文档建议了截什么，但没有实际图片）
4. **是否要在官网提供 tarball 直下**（npm 已有，重复托管的意义需确认）
5. **作者署名与联系方式是否就按 README 现状**（`李星星` / `dabangui.com` / 抖音 `103991452`）

---

## 10. 快速核对清单

**发布官网页面前，逐项确认：**

- [ ] npm 上 `latest` 版本 = 官网写的版本
- [ ] 安装命令可直接复制执行
- [ ] 前置依赖 `dsh-connect-workbuddy` 有显著提示
- [ ] 作者信息与 README 一致
- [ ] 许可标注 MIT
- [ ] 没有泄露任何凭据、账号 ID、会话 ID、本地路径
- [ ] UI 描述准确（**不是悬浮球，是输入框下方的账号按钮 + `🔒`/`🌐` 两种状态**）
- [ ] 版本号符合"中间位功能、末位文档"的规则

---

**文档结束。有疑问请向原作者确认，不要自行推断。**
