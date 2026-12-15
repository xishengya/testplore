# testplore

供不同 Agent 使用的后台 Web 测试工具，通过 **MCP stdio 或 CLI** 接入，以独立 headless Chromium 进程和直接 CDP 执行测试。不依赖特定 Agent 宿主、Playwright 或 Puppeteer。

**当前版本：0.1.4** · **Node.js：>= 22.12.0** · **浏览器：另行安装 Chrome、Edge 或 Chromium**

[已发布版本](https://github.com/xishengya/testplore/releases) · [完整使用说明](USAGE.txt) · [项目配置示例](examples/project.example.json) · [测试计划示例](examples/plan.example.json) · [MCP 配置示例](examples/mcp.example.json)

> 只测试明确授权的目标。默认限制为只读请求，但 GET 和登录仍可能产生服务端副作用。负向测试也可能被错误接受并写入，不能因为“预期失败”而跳过写入授权。

## 能做什么

- **后台交互测试**：导航、点击、填表、按键、悬停、滚动和调整视口；不接管用户的浏览器、鼠标或键盘。
- **明确的结果断言**：可见性、文字、必显字段非空、交互属性、操作在当前视口内、值、数量、URL、动作后的网络事件，以及独立 API 状态码和 JSON 检查。接口通过不代表 UI 流程通过。
- **异步终态与链接**：用有界 `wait` 检查同一任务的完成/失败状态，超出观察窗口默认待确认；用 `link` 检查指定锚点目标的新主文档 HTTP 状态，保持来源限制，不把地址变化或请求已接受当作业务完成。
- **负向业务约束**：对已确认的重名、必填、格式、范围、引用、权限和状态规则，联合核验拒绝与新的可见错误反馈，区分缺失提示、旧提示、错误放行和请求受阻。
- **响应式布局检查**：多视口、宽度扫描、明确的同排/不重叠规则，以及溢出、文字重叠和表格操作被横向裁切等候选发现；合法滚动不自动判错，几何候选和像素变化仍需复核。
- **可追溯证据**：JSON/HTML 报告、页面快照、PNG 截图、运行状态、用例重放，以及需要明确确认的证据清理。
- **可控的测试范围**：精确来源、逐项写请求授权、拒绝路径、角色、预算和 TLS 证书指纹约束。

主 Agent 负责理解需求、确定验收依据、制定计划并复核证据；工具不会自动提供业务正确性的判断标准，也不调用模型 API。

## 下载与安装

请在 [v0.1.4 发行页](https://github.com/xishengya/testplore/releases/tag/v0.1.4) 的 **Assets** 中选择以下安装包，GitHub 自动生成的 `Source code (zip/tar.gz)` 是源码，不是免构建的运行包。

| 文件 | 用途 |
| --- | --- |
| `testplore-0.1.4.zip` | 解压后直接通过 CLI/MCP 运行 |
| `testplore-0.1.4.tgz` | 通过 npm 安装到指定目录，供 Node.js/MCP 宿主使用 |
| `SHA256SUMS.txt` | 两种安装包的 SHA-256 完整性校验值 |

两种安装包均包含编译后的 `dist`、生产依赖、通用示例、Skill 和说明文档；不包含本项目开发源码、回归测试、私有项目配置、凭据、视觉基线或测试证据。**不需要再运行 `npm ci` 或构建**，但 Node.js 和浏览器必须单独准备。此版本不发布到 npm 公共注册表。

### 1. 校验下载

在下载目录执行并与 `SHA256SUMS.txt` 逐项比较：

```powershell
# Windows PowerShell
Get-FileHash .\testplore-0.1.4.zip -Algorithm SHA256
Get-FileHash .\testplore-0.1.4.tgz -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

```sh
# Linux / Git Bash
sha256sum -c SHA256SUMS.txt

# macOS
shasum -a 256 -c SHA256SUMS.txt
```

校验值用于检测下载损坏或文件变化，不替代签名及来源验证。

### 2A. ZIP：直接解压运行

将 ZIP 解压到一个独立、可写的目录；根目录应直接包含 `package.json`、`dist/cli.js` 和 `node_modules`，没有额外的包名目录层。

解压后即可使用 CLI；MCP 按下文接入自己的 Agent 宿主。安装包**不会自动注册 MCP、配置项目、注入凭据或连接被测系统**。

### 2B. tgz：本地 npm 安装

以下路径是占位符，需替换成自己的实际路径：

```sh
npm install --prefix "<安装目录>" "<tgz绝对路径>" --offline --ignore-scripts --no-audit --no-fund
```

插件根目录为 `<安装目录>/node_modules/testplore`。建议使用新的专用目录，避免已有项目的依赖影响离线安装；无需全局安装。包中已捆绑生产依赖，`--offline` 禁止 npm 从注册表下载依赖。

## 首次运行

以下命令均在**插件根目录**执行。`--config`、`--plan` 的相对路径按当前工作目录解析；跨目录使用时优先传入带引号的绝对路径。插件目录需可写，以保存运行报告。

### 1. 检查环境

```sh
node dist/cli.js doctor
node dist/cli.js schema --kind config
node dist/cli.js schema --kind plan
```

`doctor` 只检查运行条件，不启动浏览器或访问目标。找不到浏览器时，可通过环境变量 `TESTPLORE_BROWSER` 或项目配置的 `browser.executable` 指定其可执行文件绝对路径；工具不会自动下载浏览器。

### 2. 建立自己的配置与计划

复制通用示例，避免把私有配置写回示例文件：

```sh
node -e "const fs=require('node:fs'); for(const n of ['project','plan']) fs.copyFileSync('examples/'+n+'.example.json','examples/'+n+'.local.json',fs.constants.COPYFILE_EXCL)"
```

该命令不会覆盖已有的本地文件。编辑两个 `.local.json`，确认：

- `baseUrl` 是已授权目标；示例中的 `http://127.0.0.1:3000` 只是占位，本工具不会为它自动启动站点。
- `allowedOrigins` 只增加明确授权的精确来源；`baseUrl` 的来源始终包含在范围内。跨源脚本、字体和 API 也受此限制。
- `allowedWrites` 默认 `[]`，只在另获授权后逐项填写必要的方法和路径；登录请求和业务写请求分别授权。
- 角色、视口、资源预算、截图遮罩和断言符合实际需求；凭据只通过环境变量提供。
- 用例的 `source.reference` 填写真正的需求或确认依据，不把源码推断伪装成已确认规则。

### 3. 校验，再执行

```sh
node dist/cli.js validate --config examples/project.local.json --plan examples/plan.local.json
node dist/cli.js inspect --config examples/project.local.json --url / --role anonymous
node dist/cli.js run --config examples/project.local.json --plan examples/plan.local.json
node dist/cli.js run --config examples/project.local.json --plan examples/plan.local.json --case home-observation
```

最后一条的用例 ID 须与自己的计划一致。`validate` 成功只代表配置和计划校验通过，不证明目标可访问或业务通过。

示例计划仅用于发现页面，`source.kind` 为 `inferred`，没有已确认的业务断言；正常完成时应视为 **`inconclusive`（待确认）**，不是产品验收通过。增加真实断言并获得确认后，才可能得到 `passed`。

## MCP 与 Agent 接入

将下面两处路径替换为真实绝对路径，再按宿主的 MCP 配置方式添加；Windows JSON 路径建议使用 `/`。该服务依赖自己的 Node.js 运行环境，不自动修改任何 Agent 设置。

```json
{
  "mcpServers": {
    "testplore": {
      "command": "node",
      "args": [
        "/absolute/path/to/testplore/dist/cli.js",
        "mcp",
        "--config",
        "/absolute/path/to/project.local.json"
      ]
    }
  }
}
```

`mcpServers` 是常见容器格式，不保证所有宿主完全相同；通用接入协议是 **MCP stdio**。若宿主找不到 `node`，将 `command` 换为 Node.js 可执行文件绝对路径。凭据由宿主的安全配置或环境变量注入，不能把密码或 token 填进项目 JSON、测试计划或仓库。

服务启动时固定项目授权范围；修改配置后需由用户重新启动服务。同一服务一次只运行一个任务，多服务仍会叠加 CPU 和内存占用。

| 工具 | 作用 |
| --- | --- |
| `describe_project` | 查看授权范围和能力 |
| `inspect_target` | 异步观察页面，返回运行 ID |
| `create_test_plan` | 校验 Agent 提出的计划，不自动生成验收依据 |
| `start_test_run` | 异步执行计划 |
| `get_run_status` | 查询本服务中的进度、结果和证据编号 |
| `get_evidence` | 按编号读取结构化观察或 PNG |
| `replay_test_case` | 重放当前服务会话中的用例；超出保留范围或重启后使用原始计划文件 |
| `cancel_test_run` | 取消本服务的运行并回收其后台浏览器 |
| `purge_test_run` | 明确确认后删除指定已结束运行的证据 |

接入后可向 Agent 提出：

> 使用 testplore 检查已配置项目。先读取授权范围并列出页面、角色、宽度及状态矩阵，只在已有授权内执行；不得扩大写权限。区分通过、失败、受阻、待确认和未测，提供复现证据，不把接口通过当成 UI 通过。

没有 MCP 时也可使用 CLI；可供 Agent 参考的测试工作流见 [skills/test-app/SKILL.md](skills/test-app/SKILL.md)。

## 结果、证据与清理

| 结果 | 含义 |
| --- | --- |
| `passed` | 已声明的明确断言通过，来源不是推断，关键动作得到验证 |
| `failed` | 实际结果违反明确断言 |
| `blocked` | 授权、环境、账号、前置条件、驱动能力或清理受阻 |
| `inconclusive` | 缺少断言、使用推断规则、动作效果未证实，或候选发现需要复核 |
| `skipped` / 未执行 | 未执行的步骤或范围，不计为通过 |
| `cancelled` | 运行被取消 |

CLI 执行测试的退出码：`0` 通过、`1` 失败、`2` 受阻或取消、`3` 待确认。**`inspect` 成功观察时返回 `0`，不代表业务验收通过**；`doctor`、`validate` 等命令的 `0` 仅表示对应检查成功。

轮询时可给 MCP 的 `get_run_status` 传入 `summary: true`，或给 CLI 的 `status` 加上 `--summary`。摘要中的 `counts` 按已执行完的用例和视口组合统计，`currentCase` 单列正在执行的用例。等运行结束后，省略摘要参数即可查看完整步骤、网络记录和证据编号。HTML 报告顶部的非零计数可跳到对应的用例目录，点击用例标题查看详情。

完整报告在结束后写入插件根目录的 `.runs/<运行ID>/report.json` 和 `report.html`。运行中的进度通过同一 MCP 服务查询；独立 CLI 的 `status` 只读取已落盘报告。页面台账和选择器计数不是全站覆盖率，必须另外列出未测页面、角色、宽度和数据状态。

```sh
node dist/cli.js status --config examples/project.local.json --run <运行ID> [--summary]
node dist/cli.js purge --config examples/project.local.json --run <运行ID> --yes
```

第二条会删除该已结束运行的证据，执行前确认不再需要。仅清理本工具带所有权标记的运行目录，不要用通配删除清理被测项目。取消后仍应检查报告中的 `cleanup.browserClosed` 和 `cleanup.temporaryProfilesRemoved`，不能仅凭取消请求已返回就认定清理完成。

## 安全与能力边界

- 默认允许 `GET/HEAD/OPTIONS`；其他方法须在 `allowedWrites` 逐项授权。路径默认精确匹配，末尾 `*` 才是前缀匹配；`deniedPaths` 优先拒绝，不要用全路径授权绕过拦截。
- `reject` 即使预期客户端校验阻止提交，也会预检潜在请求的写入授权。需事先约定受控数据和意外写入的恢复方式；删除、创建、部署、构建等操作均不自动获得授权。
- 拒绝检查只关联本次动作观察窗口内的精确同源路径和方法。HTTP 2xx 必须配业务值检查；旧提示不是新反馈。`unchanged` 只验证声明的页面条件，不能证明数据库没有写入。完整字段与判定边界见 [USAGE.txt](USAGE.txt)。
- 私有 HTTPS 证书须经用户核对后配置 `tlsPins`；不提供全局忽略 TLS 错误的降级方式。
- 回环代理和 CDP 策略控制正常应用的请求范围，不是抵御恶意浏览器漏洞或本机进程的完整沙箱。不可信站点应在专用虚拟机及系统防火墙内测试。
- 密码框默认遮罩，可通过 `artifacts.masks` 增补。脱敏不保证识别所有秘密，截图、快照和报告仍按敏感资料管理；不自动上传到外部视觉服务，不记录请求头、Cookie 或请求/响应 body。
- 视觉基线必须由用户确认并放入 `baselines`；像素差异和布局几何发现不自动等同产品缺陷，也不是完整 WCAG 审计。
- 当前主要支持普通文档 CSS 定位；完整 iframe、Shadow DOM、自绘 canvas、原生弹窗、文件对话框、桌面 IPC、WebSocket 业务流和跨浏览器兼容性不在首版保证范围。
- 无任意 JavaScript MCP 工具、强制点击、系统输入降级或自动全站点击爬虫；没有远程 Worker 调度协议。后台运行仍消耗本机资源，严格隔离需专用机器。

## 跨项目使用

把环境和测试意图分开。每个站点单独配置地址、来源、角色、视口、遮罩和请求权限。计划只写这个站点已确认的页面、操作和预期。内置探针读取标准 DOM、CSS、ARIA 及浏览器加载状态，无需指定前端框架。示例中的选择器、文案和路径都可替换。

| 场景 | 推荐做法 | 结果解释 |
| --- | --- | --- |
| 文档、资讯、长文章 | 用 `inspect` 观察结构，用 `screenshot` 触发分段补拍 | 结合正文和图片实际位置复核，不以首屏推断全文 |
| 动态表单、搜索结果 | 配置 `stability.busySelectors`，用 `wait` 等待明确的业务结果 | 页面安静时业务请求仍可能在进行 |
| 横向画廊、分栏工作区、宽表 | 查看 `scroll.ancestors` 和 `revealedSelectors` | 需要首屏即见时，操作前声明 `in-viewport` |
| 持续更新的页面 | 用 `layout.ignoreSelectors` 排除明确无需检查的动态区域 | 忽略范围会影响布局检查和稳定观察，应在交付中说明 |

### 渲染与截图

`inspect`、`layout`、显式 `screenshot`、滚动补拍及 `visual` 会等待渲染稳定。可单独加入下列步骤，等待后再执行交互。

```json
{"type":"waitForStable","quietMs":250,"timeoutMs":3000}
```

项目的 `stability.quietMs` 默认 150 毫秒，`timeoutMs` 默认 1500 毫秒。前者须短于后者。可用 `busySelectors` 指定本项目可见的加载标记，默认空数组。观察项包括 DOM 变化、布局采样、字体、可见图片和可见的 `aria-busy="true"`。超过等待上限或采样不完整时，请查看快照的 `stability` 和报告限制。观察窗口不能证明请求已完成，业务结果仍需显式断言。

补拍在预算内优先检查滚动轴端点，可组合横纵偏移、补拍中间位置，并在移动后查找新露出的内层容器。每条路径最多记录三层移动。补拍图的 `scroll.findings` 列出当前视口内的异常候选，含图片解码失败或不可用（`broken-image`）、无省略提示的文本裁切（`clipped-text`）、祖先裁切控件（`clipped-control`）及中心遮挡（`covered-control`）。请核对截图与设计要求。仅滚动可达、尚未观察和疑似异常应分别记录。

### 从 0.1.3 升级

- 计划、用例、步骤和断言会拒绝未知字段。API 的每项 `jsonChecks` 至少应包含 `equals`、`type` 或 `minLength`。仅校验状态码时省略数组。CLI `validate` 和 MCP `create_test_plan` 会提示缺少验收检查的计划。
- `retainedRuns` 控制单个服务内存保留的最近运行数（默认 8，范围 1 到 100，含当前运行）。更早的报告和证据仍可按编号读取，重放须使用原始计划。磁盘文件不会自动删除。
- HTML 写入成功后才会写入最终 JSON，两个文件均已写入才发布正常完成状态。写入异常时应查看运行错误，不能把不完整报告当作通过。

## 滚动补拍与复核

页面检查（`CLI inspect`、`MCP inspect_target`）、计划里的 `screenshot` 和按策略保存的 `layout` 截图都会保留原图，再对长页面和当前可见的可滚动容器横向或纵向补拍。每张补拍图重新应用遮罩，拍完恢复原滚动位置。HTML 图注和 JSON 的 `artifacts[].scroll` 记录实际偏移，省略 `selector` 表示整页。复核内容缺失前，请先看同一步的补拍图。每次从前 300 个常用控件中选取最多 50 个原本被裁切的控件，按选择器复查。scroll.revealedSelectors 列出补拍时通过视口与遮挡检查的选择器。动态列表可能复用同一选择器，请结合行内容判断。未列出的控件仍需复核。

每次默认最多补拍 4 张，可在项目配置中设置 `artifacts.maxScrollShots`（0 至 20，0 关闭）。滚动可能触发懒加载和页面事件，恢复位置不会撤销这些副作用。抽样可能漏掉长列表、虚拟列表和首屏外的容器。需要精确复核时，使用 `scroll` 后接 `screenshot`，例如 `{"type":"scroll","selector":"#table","deltaX":500,"deltaY":0}`。单张截图没显示某项内容，不能据此认定内容缺失。`in-viewport` 仍检查当前视口，`visual` 基线对比仍只使用原位置。

## 从源码开发与验证

仅在源码仓库执行以下流程；预构建安装包不包含本项目 `src`、`test` 和 TypeScript 构建配置。

```sh
git clone https://github.com/xishengya/testplore.git
cd testplore
npm ci
npm run typecheck
npm test
```

`npm test` 会先构建，再使用本地临时模拟站点回归交互、负向约束、错误反馈、布局、范围拦截、取消清理、MCP、报告注入防护和图像比较。必须先安装支持的浏览器，不会自动下载。测试结束时清理本次临时站点和文件，保留内置测试源码。

这些自检不访问或验证任何业务服务器；通过自检不代表真实业务已覆盖，也不能证明偶发取消清理问题在所有环境中消失。当前版本没有完整的跨操作系统认证结果。

构建后可生成 npm 包（不会发布到注册表）：

```sh
npm run build
npm pack --pack-destination releases
```

ZIP 使用同一个 npm 包的 `package/` 内容作为根目录，保留点文件及生产依赖，不要直接压缩整个工作区。打包后核对两个 manifest 的版本、ZIP 根结构、依赖可加载性及双包内容一致性，并更新 `SHA256SUMS.txt`；文档变更也会改变安装包的校验值。

`*.local.json`、`.env*`、`.runs`、`.scratch`、`baselines` 和本地配置不能进入源码提交或发行包。不要为发布复制现有项目的服务器地址、账号、证书指纹或测试截图。

## 更新与卸载

更新前停止 MCP 服务和正在运行的测试，保留仍需使用的本地配置与证据；新版本安装到独立目录，再更新宿主中的绝对路径。卸载时，在停止服务、确认数据保留范围后移除专用安装目录，并从宿主删除对应 MCP 条目。

从 `v0.1.0` 升级到 `v0.1.1` 时，使用新的包名和 MCP 服务键 `testplore`、浏览器环境变量 `TESTPLORE_BROWSER`，并更新安装及配置的绝对路径。历史 `v0.1.0` 保留，不重写旧 tag。旧证据保留，不自动迁移或删除；新版拥有者标记随工具改名，旧运行如需清理，须由原版本在原目录管理，并另行获得明确确认。

本仓库尚未声明开源许可证；公开访问不等同于获得开源再分发授权，捆绑的第三方依赖遵循各自许可证。
