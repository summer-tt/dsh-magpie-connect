# dsh-magpie-connect

把 Magpie 网关上的模型接进 DeepSeek Harness（DSH）的模型选择器。

装好之后，你就能在 DSH 里直接选用网关提供的模型，不需要额外跑进程，也不用配代理。

<p align="center">
  <img src="docs/image/screenshot-settings.png" alt="Magpie 网关设置页" width="50%">
</p>

## 功能

- **模型自动同步** — 网关列出的模型全部进入 DSH 模型选择器，想显示哪些由你决定。
- **图片识别** — 网关声明支持图片的模型可以直接发图。
- **思考档位** — 网关支持的思考档位（含 `none`、`ultra`）原样出现在选择器里。
- **网页搜索切换** — 注册为 DSH 的独立搜索提供方（复用已保存的网关地址与 API Key），在设置页一键切换 DSH 的 `web_search` 到 Magpie；默认沿用 Magpie 自身的代搜模型或 Search API 配置（无需在资源库开启 MCP 路由），也支持指定 Magpie 模型（Messages API）并随时在页面切换，无需手改 `cordis.patch.yml`。
- **MCP 服务接入（可选，默认关闭）** — 在设置页勾选后，把 Magpie 的 MCP Hub（`/mcp/magpie/hub`：网页搜索、浏览器、图像等工具，以及资源库中勾选的服务）接入 DSH，作为 `mcp__magpie__<tool>` 原生工具供模型调用。**默认不启动**：只有勾选并保存后才会建立连接，复用上方已保存的地址与 Key，取消勾选即时注销；卡片与网页搜索、界面增强一样可收缩/展开。
- **路由浮窗** — 输入框右侧的 Magpie 图标，桌面悬停（手机端点按）即显示网关路由的压缩视图：当前会话最近一次请求走了哪条路由、命中/避开了哪些账号/模型及耗时；无会话时回退显示整份 trace 里最新的一条路由。数据由插件在 Host 侧用已保存的 Key 读取（`/api/magpie-trace`，聚合网关的 `/v1/magpie/quotas`、`/v1/magpie/concurrency`、`/v1/magpie/route` 与 Web 的 `/api/gateway/trace`），浏览器不接触 Key；账号持有人只以首字符形式出现在页面上。

## T3 会话推理等级、速度与上下文窗口

网关目录公布了推理档位时，支持运行中编辑的 T3 Model Picker 可以在普通会话执行期间调整推理等级或恢复模型默认值。模型无需配置速度或上下文窗口。无论会话空闲还是运行中，调整和重置推理等级都只影响当前会话，DSH 的全局默认模型与推理等级保持不变。可续聊子 Agent 的推理等级由 DSH 子 Agent 服务管理。

速度和上下文窗口由 Magpie Connect 的 Cordis 配置 `sessionControlRoutes` 逐个模型指定。**升级时请将需要保留的档位写入配置。** 省略清单或设为 `[]` 时，所有模型都沿用网关速度策略和模型目录的窗口。插件不再内置特定模型的档位或根据模型名称的后缀推断默认值。

下面的配置为两个模型设置不同的速度档位，并仅为第一个模型开启窗口选择。

```yaml
providerId: magpie
sessionControlRoutes:
  - provider: magpie
    model: codex/gpt-6.2-sol
    speed: { options: [standard, fast, ultrafast], default: fast }
    contextWindow: { options: [272000, 500000, 872000], default: 500000 }
  - provider: magpie
    model: codex/gpt-6.3-astra
    speed: { options: [standard, fast], default: fast }
```

- `provider` 应与插件的 `providerId` 一致。`model` 按完整模型 ID 精确匹配。每个组合只能出现一次，带后缀的 Group 模型需要单独列出。
- `speed`、`contextWindow` 可以分别省略。`options` 至少提供一个不重复的值，`default` 必须在其中。单个值表示固定档位。窗口使用正整数 token 数。重载配置后，已保存的速度或窗口档位失效时使用新的默认值。
- 省略 `efforts` 时允许模型目录公布的全部推理档位。可选的 `efforts: [low, high]` 只保留与目录重合的档位。交集为空时不能调整推理等级，也不能重置。速度和窗口仍按各自的配置生效。

支持草稿设置的 T3 Model Picker 可以在新会话发出第一条消息前调整速度、推理等级和上下文窗口，首轮请求会采用已选设置。普通新会话未在草稿中调整的速度和窗口沿用同一 provider 和完整模型 ID 最近一次手动选择，现有会话恢复自己的设置。Group 仍由网关按该组的配置路由，实际服务速度也受组成员配置和上游能力影响。

侧边会话和子 Agent（含 `subagent_fork`）使用与父会话相同的 provider 和完整模型 ID 时，创建时复制一次父会话的速度和上下文窗口。之后可以分别调整，互不影响。即使主会话已退出内存，侧边会话也可以沿用主会话为该模型保存的设置。

在同一个 `config` 中可以对全部模型独立关闭两项功能。下面的示例仅关闭速度控制。

```yaml
sessionSpeedEnabled: false
sessionContextWindowEnabled: true
```

两个开关默认都为 `true`。关闭速度控制后，普通请求沿用网关默认策略。开启时，Standard 省略 `service_tier`，Fast 请求 `priority`，Ultrafast 请求 `ultrafast`。关闭上下文控制后，DSH 恢复使用网关模型目录的窗口和相应的默认输出上限。滑杆上的 872K 是 DSH 的本地预算，上游实际接受的长度取决于路由。两项设置均不改变请求模型 ID。

支持批量保存的 T3 Model Picker 会在收起菜单时一并提交修改过的推理等级、速度和窗口，按 Escape 放弃本次编辑。后续模型请求采用新设置，已发出的请求及其普通重试沿用原 step 的设置。旧版 T3 仍在会话空闲时保存设置。

运行中保存要求 Host 持有当前网关最近 10 分钟内成功获取的目录，且最近一次刷新没有失败，模型仍在目录中并已启用。磁盘缓存和内置快照可以供选择器展示模型。只有在线目录通过检查后，Host 才允许在执行期间保存设置。

运行中缩小窗口时，当前窗口保持生效，直到 Host 确认下一次模型请求的输入和输出预算适合新窗口。DSH 可以先尝试自动压缩。如果无法确认预算或新窗口装不下请求，T3 显示 DSH 通知，Host 保留原窗口并应用同批提交的速度和推理等级。若原窗口也装不下请求，Host 会在发送前终止该请求。通过检查的新窗口只更新当前会话，新会话仍沿用最近一次直接保存的窗口。

Host 的 `/api/magpie-session-controls` 仅供 owner 使用。支持运行中编辑时，GET 和保存回执提供 `runningEdits: true`，提交批次时需传 `allowRunning: true` 和最新的 `expectedRevision`。`contextWindow.value` 始终表示已生效的窗口。`pendingWindow` 提供候选的 `id` 和 `target`，`windowWarning` 提供被拒候选的 `id`、`target`、`retained` 和 `reason`。警告原因包括 `unavailable`、`measurement-failed` 和 `over-budget`。

## 安装

```sh
dsh plugin --profile web add git+https://github.com/summer-tt/dsh-magpie-connect.git
```

这条命令安装带 T3 会话设置的 fork，默认使用 `main` 分支。Host 和客户端构建产物随源码提交。要固定版本，可在 URL 末尾加 `#` 和完整 commit SHA。

如果使用上游 npm 发行版，可运行 `dsh plugin --profile web add dsh-magpie-connect`。

安装后重启 `dsh web`。更新时使用对应来源的安装命令。

全新 profile 使用 pnpm 12 时，如果提示 `ERR_PNPM_IGNORED_BUILDS` 并列出 `@google/genai` 和 `protobufjs`，可在该 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 中把这两项设为 `false` 后重新安装，明确跳过这两个间接依赖的构建脚本。已有配置按 profile 原有策略处理。

使用 DSH 的 web profile，并确保 Host 能访问网关。插件声明支持的 DSH 版本范围为 `>=0.2.0-rc.1 <0.2.1-0 || >=0.2.1-alpha.1 <0.4.0-0`。运行时还需满足所用 DSH 版本对 Node.js 的要求。虽然包清单的 Node.js 下限是 20，读取和保存会话偏好、保存网关设置都需要可用的内置 `node:sqlite` 和支持 SQLite 文件锁的文件系统，Node.js 20 无法提供这些功能。DSH `0.3.0-rc.2` 要求 Node.js `^24.22.3 || >=26.13.1`。

## 使用

### 第一步：填网关地址和 Key

打开 **设置 → Magpie 网关**，填两项：

- **API 地址** — 网关地址，**要带版本号**（默认 `http://127.0.0.1:3425/v1`）。
- **API Key** — 网关凭据，必填。

点「保存」，再点「测试连接」确认能通。Key 保存后不再回显，留空表示沿用已保存的值。地址必须带版本段（如 `/v1`）；网关升级到 `/v2`、`/v3` 时改这一个字符串即可。

### 第二步：选择要显示的模型

点 **获取可用模型**，在弹窗里勾选想要的模型，再点「应用选择」。弹窗支持搜索、全选、取消全选，查询用的是当前填的地址和 Key（不必先保存）。

模型列表是**白名单**：列表里有什么，选择器就提供什么。不想要的模型点行末「删除」即可移除；想加回来或加入网关新上架的模型，再到弹窗里勾选并应用。删除和增删都**自动保存**，不用点任何按钮。「恢复默认模型」会清空列表，回到「直接使用网关完整目录」（注意：列表为空 `[]` 表示一个模型都不提供，和「继承网关目录」不同）。

使用当前保存的网关地址和凭据“获取可用模型”会同步本地目录，网关已下架的模型会随之消失。手动获取与后台刷新同时进行时，以最后发起的请求为准。读取失败时保留本地缓存，暂停运行中的设置调整，直到在线目录刷新成功。使用尚未保存的地址或凭据时，结果仅供预览。行末的“内置快照”标签表示这条记录来自插件随附的离线目录。

### 第三步：切换网页搜索到 Magpie（可选）

在 **设置 → Magpie 网关 → 网页搜索** 中勾选 **将 DSH 网页搜索切换到 Magpie** 即可（复用已保存的地址和 Key，不覆盖 DSH 内置配置；取消勾选恢复自动选择）。

搜索方式有两种：**跟随 Magpie 网关搜索设置（默认）** 直接沿用 Magpie 自身的配置；**指定 Magpie 模型（Messages API）** 可随时从网关模型列表切换搜索模型。切换方式或模型后点「保存搜索设置」生效，点「测试搜索」可即时验证。

### 第四步：接入 Magpie MCP 服务（可选）

Magpie 网关把资源库里的 MCP 服务聚合成一个 MCP 服务器。在 **设置 → Magpie 网关 → MCP 服务** 中勾选 **在 DSH 中启用 Magpie MCP Hub** 并保存，插件就会通过 DSH 的 `ctx.tools` 把这些工具接进来。

- **默认不启动**：不勾选就不会发起 MCP 连接；勾选并保存后建立连接，取消勾选即时注销。
- **按需加载**：本地和远程网关都优先请求 `/mcp/magpie/hub/dsh`。从 Magpie v0.1.4808 起，工具超过 10 个时由网关按需提供。旧版或 agent 未返回工具时，插件回退到 `/mcp/magpie/hub`，并在工具超过 10 个时按需加载。可用 `mcpAgent: all` 直接使用全应用地址。
- **复用凭据**：使用上方已保存的地址与 Key，改动后自动重刷工具集，无需重启。
- **测试 MCP**：点「测试 MCP」探测与正式注册相同的地址，不保存也不注册工具。

勾选并保存后卡片标题显示 **已开启**，正文显示已注册工具数或按需加载状态；点 **测试 MCP** 可先验证连通性。

## 常见问题

**模型选择器是空的？**

先确认地址和 Key 都填了并且已经保存，再点「测试连接」。最常见的原因是地址缺了版本段
（比如填成 `http://127.0.0.1:3425`，而应该是 `http://127.0.0.1:3425/v1`）。

**删掉的模型怎么加回来？**

点「获取可用模型」，在弹窗里勾上它再「应用选择」。弹窗列出的是网关当前提供的全部
模型，勾选会**替换**整份列表——只想保留某几个，就只勾那几个。

**网关新加了模型，为什么列表里没有？**

白名单语义：新模型需要你在「获取可用模型」里勾选并应用后才会出现。

**从旧版本升级，我原来的删除记录还在吗？**

首次启动时，插件等模型目录预热后，再将旧的 `hiddenModels`（黑名单）换算成 `enabledModels`（白名单）。预热期间保存其他设置会保留旧列表。如果你已主动保存模型列表，插件优先采用你的选择。没有可用目录时，插件继承网关目录。

> 配置文件位置：从 0.5.0 起写在 `$DSH_HOME/storages/magpie-connect/settings.json`
>（默认 `~/.dsh/storages/magpie-connect/settings.json`）。`DSH_HOME` 支持 `~`、`~/` 和 `~\`，留空时使用默认目录。老版本的
> `~/.dsh-magpie-connect/settings.json` **不迁移、不删除**，只做只读兼容——升级后不改任何文件；
> 你第一次在设置页保存（或删除模型触发自动保存）时，新配置才会写入新位置，同时清掉旧文件。

**多个进程共用设置目录时怎样保存？**

每次保存时，插件在文件锁内读取最新配置，只合并本次提交的字段。多个进程修改同一字段时，以最后一次成功保存的值为准。写入需要 Node.js 内置的 `node:sqlite` 和支持 SQLite 文件锁的文件系统。运行期间请保留同目录的 `settings.json.lock`。如果无法取得文件锁，插件会拒绝写入。使用旧版插件或手动编辑文件时，请避免与设置页同时保存。

`session-controls.json` 单独保存会话偏好、最近选择、窗口调整状态和草稿初始化回执。共用 `dataDir` 的进程通过 `session-controls.json.lock` 协调写入，请保留这个文件。保存时若其他进程正在写入，或批次携带的 `expectedRevision` 已过期，接口返回 `409`。重新读取当前值、核对自己的修改后再提交。旧版单字段请求没有版本号，按成功保存的顺序更新指定字段。

写入进程会持有排他锁，直到 DSH 确认原生模型选择或插件完成回滚。其他进程读取期间如果遇到写锁，会沿用上一次确认的快照。没有可用快照时，接口返回 `409`。子 Agent 启动时如果已经取得父会话偏好但无法立即写入，插件会在内存中保留这份继承值，下次访问时重试保存。保存成功或子 Agent 销毁时清理这份临时记录。

进程退出时系统释放文件锁。重启后插件读取上次原子替换成功的 JSON 文件，不会导入遗留的临时文件。如果文件损坏，请先停止共用该目录的写入进程，备份损坏文件并从可信备份恢复。推理等级由 DSH 会话单独记录，若进程在更新两个文件之间退出，请同时核对推理等级和会话偏好。

**升级前曾将 `DSH_HOME` 设为以 `~` 开头的路径，怎样找回设置？**

例如 `DSH_HOME='~/custom'`，旧版可能将配置写入启动目录下名为 `~` 的子目录，文件相对路径为 `./~/custom/storages/magpie-connect/settings.json`。新版使用系统主目录下的 `~/custom/storages/magpie-connect/settings.json`，不会自动导入启动目录中的文件。新位置没有配置时，插件仍可能使用 0.4.x 留下的网关地址和凭据。请在启用前核对地址和密钥，确认原启动目录及文件可信后，备份并手动迁移设置，或在设置页重新填写。不要直接导入来源不明的文件。

**为什么我删掉的模型又出现了？**

不应该再出现：删除记录会原样保存（网关某轮没列出它也不会被忘掉），而「获取可用模型」
只改动它这次列出的模型。如果你在**旧版本**上删过模型，那份删除记录可能已被旧逻辑丢掉，
升级后重新删一次即可。

**网关下架了某个模型，列表里为什么还显示？**

现在不会了：点一次「获取可用模型」，本地目录就会同步成网关当前目录，下架的模型随之消失。
如果它仍显示，说明本地目录还停在旧快照上——看列表下方是否报了网关错误。

**改了网关地址，模型列表没变？**

保存后列表会重新拉取。如果新网关暂时不通，会先用本地缓存。

**页面提示「未配置」？**

地址和 Key 缺任意一项都会这样——此时选择器是空的，调用也会直接失败并给出提示。

**发图失败？**

只有明确支持图片的模型才能收图。图片需要通过 Harness 的附件服务读取，缺少该服务时无法发送。

在提供 `LlmRuntime.assertImageBatch` 的 Core 中，跨会话转图会先按目标模型和本地附件检查整批图片，无需请求网关。Magpie 使用每张编码后 1 MiB 的上限，批次检查采用 DSH pi-ai 的默认预算，最多 50 张，转成 base64 后共 20 MiB。重复图片每次都计入预算。消息工具或 Host 还可以设置更低的上限。预检只覆盖本次发送的图片，实际请求还受历史内容和网关限制。

## 进阶用法

### 用配置文件代替设置页

除了设置页，也可以在 profile 的 `cordis.patch.yml` 里配置：

```yaml
- id: dsh-magpie-connect
  name: 'dsh-magpie-connect'
  config:
    providerId: dsh-magpie-connect
    displayName: Magpie
    baseUrl: http://127.0.0.1:3425/v1   # 带版本号的完整地址
    apiKey: not-needed           # 网关通常不校验，但必须非空
    refreshSeconds: 300
    maxRetries: 2
    timeoutMs: 300000
    firstEventTimeoutMs: 90000
    idleTimeoutMs: 60000
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `providerId` | `dsh-magpie-connect` | 注册到 DSH 的 provider 名称。 |
| `displayName` | `Magpie` | 模型选择器里的分组名。 |
| `sessionControlRoutes` | `[]` | 按 provider 和完整模型 ID 指定窗口、速度和可选的推理等级限制。 |
| `sessionSpeedEnabled` | `true` | 开启已配置的速度控制。 |
| `sessionContextWindowEnabled` | `true` | 开启已配置的上下文窗口控制。 |
| `baseUrl` | `http://127.0.0.1:3425/v1` | 带版本号的 API 地址。 |
| `apiKey` | `''`（未配置） | 网关凭据。必填，即使网关不校验——地址有默认值，Key 没有。 |
| `dataDir` | `$DSH_HOME/storages/magpie-connect` | 状态目录（状态快照、设置文件、模型缓存）。默认 `~/.dsh/storages/magpie-connect`；显式指定后不会读写旧目录。 |
| `refreshSeconds` | `300` | 模型目录刷新间隔（秒）。 |
| `maxRetries` | `2` | 遇到 429/5xx 时的连接重试次数。 |
| `timeoutMs` | `300000` | 单次请求的总超时（毫秒）。 |
| `firstEventTimeoutMs` | `90000` | 等待首个上游事件的超时（毫秒）。 |
| `idleTimeoutMs` | `60000` | 上游事件之间的静默超时（毫秒）。 |
| `searchMode` | `'mcp'` | 网页搜索方式：`'mcp'` 沿用 Magpie 自身的代搜模型或 Search API（内置 `/mcp/magpie/web-search`，无需开启资源库 MCP 路由），`'model'` 通过 `/messages` 调用指定模型搜索。 |
| `searchModel` | `''` | `'model'` 搜索模式下使用的 Magpie 模型 ID。 |
| `searchMaxUses` | `5` | `'model'` 搜索模式下单次请求最大 `web_search` 使用次数（1–20）。 |
| `searchTimeoutMs` | `120000` | 单次网页搜索请求的总超时（毫秒）。 |
| `mcpToolCallTimeoutMs` | `120000` | 接入 DSH 的 Magpie MCP Hub 的单次工具调用超时（毫秒）。 |
| `mcpAgent` | `''` | 本地和远程网关都默认使用 `dsh`（Magpie 资源库中的 DeepSeek Harness）。可填其他 agent ID，或设为 `all` 使用全应用地址。旧版网关或 agent 工具列表为空时，自动使用全应用地址。 |

优先级：设置页 > `cordis.patch.yml` > 默认值。设置页只覆盖你保存过的字段。

### 工作原理

```
DSH 会话
   │  harness 数据块（block-start / text-delta / usage / finish …）
   ▼
MagpieAdapter（注册为 DSH 的 LlmAdapter）
   │  pi-ai openai-completions 流（默认）/
   │      openai-responses 流（目录选定走 responses 的模型）
   ▼
http://127.0.0.1:3425/v1  ← 按目录的 native_endpoints 与 magpie_prefers 选 chat/completions 或 responses
```

- **模型目录** — 全量接入网关 `GET {baseUrl}/models`，不做付费过滤。网关不可用时，选择器仍可使用磁盘缓存和打包时嵌入的
  [离线模型快照](src/adapter/static-models.json)。暴露集合一旦变化（隐藏/显示、换网关地址、
  刷新后模型增删、某个模型换了协议），会发出 `llm/adapters-updated` 让浏览器重读缓存——否则选择器会
  一直显示旧列表直到下次重启。
- **请求协议** — 插件只会说 Chat Completions 和 Responses 两种协议，按目录为每个模型
  选定一种，模型 ID 保持原样、tier 不受影响。网关只公布一种插件支持的 `native_endpoints`
  时直接用它；公布多种时，采用 `magpie_prefers` 指定的那一种，前提是它既是插件支持的、
  也在 `native_endpoints` 之中，否则保持 Chat Completions 优先。`native_endpoints` 为空
  或缺失时，`magpie_prefers` 可以是任一插件支持的协议，缺失或无法识别则回落 Chat
  Completions。若 `native_endpoints` 非空但没有插件支持的协议（例如只有 Anthropic
  Messages），不采用列表之外的偏好，沿用原有的兼容翻译。读取目录时不发送
  `X-Magpie-Drawers`。同一个请求的出站协议与 assistant 历史消息的协议标记一致。
- **思考档位** — 有档位阶梯的模型进入选择器；没有阶梯但可思考的模型保持可思考
  （显式档位直通网关）；`none` 关闭思考，`ultra` 直通网关，不在本地截断。
- **图片** — 带图的请求经 harness 附件服务取字节后上行；文本模型收到图片会直接
  失败（harness 已按模型声明的输入类型做过门控）。
- **输出预算** — 模型目录保留网关声明的最大输出能力；每次请求的默认输出预算沿用
  Magpie 的 DSH 策略，为上下文和压缩保留空间。例如 500,000 上下文、393,216 最大
  输出的模型默认预留 184,464 输出。显式设置的请求输出预算保持原值，读图能力不变。
- **容错** — 启动即注册，目录在后台预热；静默挂起会被看门狗快速判为超时；
  上游截断如实上报，不做自动续写。

运行状态快照写在 `<dataDir>/adapter-status.json`（默认 `~/.dsh/storages/magpie-connect/adapter-status.json`），设置与缓存在同一目录。

## 开发

```sh
pnpm install
pnpm run check          # 类型检查 + 测试 + 构建
pnpm run deploy:local   # 构建并同步到 web profile
```

`lib/` 是提交进仓库的构建产物，所以 profile 安装时不需要现场构建。

发布由 `.github/workflows/release.yml` 负责：把 `package.json` 和
`dsh.plugin.json` 的版本号改成一致后提交推送，流水线会打 tag、建 GitHub Release
并发布到 npm。版本号带 `-`（如 `0.3.0-rc.1`）时自动标记为预发布。

## 许可证

[MIT](./LICENSE)
