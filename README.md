# PCR Timeline Tuner AI Assistant（PCR 摸轴器 AI 助手）

> 英文名：**PCR Timeline Tuner AI Assistant** · 仓库 `pcr-timeline-tuner-ai`

一个连接 **PCR 摸轴器**、外接 **AI（DeepSeek / 本地 Ollama）** 的白色桌面程序。可二次开发框架。

一个连接 **PCR 摸轴器**、外接 **AI（DeepSeek / 本地 Ollama）** 的白色桌面程序。
核心定位：**方便二次开发** —— 代码模块化、接口清晰、注释充分，pcrtool 作者可以在此基础上二次添加创作。

## 技术栈

- **Electron**（Node.js 桌面框架，白色界面）
- 零第三方业务依赖：HTTP 用 Node 原生 `http`，zip/gzip 用内置 `zlib`，无需额外装库

## 目录结构

```
pcr-mzq-ai/
├── package.json          # 项目配置 + electron-builder 打包配置
├── README.md             # 本文档
├── scripts/              # Python 优化脚本（命令行版，可独立跑，需 openpyxl）
│   ├── optimize_axis.py  #   轴文件解析 + 基线复现
│   ├── optimize_set.py   #   贪婪逐帧微调（命令行版）
│   └── reproduce_set.py  #   复现/对照脚本
└── src/
    ├── main.js           # 主进程：窗口管理 + 模块注册（二次开发先看这里）
    ├── preload.js        # 安全桥接：暴露 window.api 给前端
    ├── modules/          # ★ 业务模块（新增功能就加在这里）
    │   ├── mzq.js        #   摸轴器连接 + 8080 模拟
    │   ├── ai.js         #   AI 外接（多后端，OpenAI 兼容为主）
    │   ├── axis.js       #   轴文件读写（xlsx / json）
    │   ├── team.js       #   队伍配置（选角色 + 练度 + 装备 → 构建模拟请求）
    │   └── optimize.js   #   轴优化（贪婪逐帧微调）
    └── renderer/         # 前端界面（白色 UI）
        ├── index.html
        ├── style.css
        └── renderer.js
```

## 功能一览

| 功能 | 说明 |
|---|---|
| 摸轴器连接 | 启动摸轴器 + 8080 模拟服务，跑模拟拿伤害/刀数 |
| 队伍配置 | 在 exe 里选角色（下拉 341 个皮肤）、设等级/星数/品级/专武，一键满练度 |
| 轴优化 | 跑全 SET 拿落地帧 → 贪婪逐帧微调（±N 帧多轮）榨伤害 |
| 遗传搜索 | 种群进化全局找轴（精英保留 + 变异 + 交叉），从导入轴/全SET 大范围搜最优轴 |
| 时序转轴 | 贴游戏结算页「连结爆发发动时间」，整秒对齐+同秒错开，自动转成可导入连点轴 |
| AI 识别轴图 | 贴轴图截图，多模态 AI 自动识别角色+时间 → 转轴 |
| 转语义 UB | 把固定帧轴语义化成可读描述（条件触发规则） |
| 轴文件管理 | 导入 xlsx/json 轴文件、保存手动轴 |
| AI 外接 | DeepSeek / 智谱 / Kimi / 通义千问 / 豆包 / 硅基流动 / OpenRouter / OpenAI / 自定义 / 本地 Ollama |

### 轴优化（optimize.js）

- 核心函数 `optimize({ simulateFn, buildRequest, ubExec, rounds, delta, threshold, names, onProgress })`。
- 流程：先全 SET 跑一遍拿各角色落地帧（`Stats.UBTime`）作为初始帧 → 逐角色逐 UB 帧做 `±delta` 帧微调 → 保留伤害提升的改动 → 多轮迭代直到收敛。
- 前端「轴优化」卡片：设搜索幅度（±帧）和轮数，点「开始优化」，实时输出进度与最终帧轴。
- **遗传搜索** `optimizeGenetic({...})`：模仿摸轴器「自动优化」的种群进化，精英保留 + 变异（帧微调/插刀/删刀）+ 交叉，从导入轴/全SET 起步大范围搜轴（比逐帧微调探索更广，但更慢）。
- **转语义 UB** `toSemanUB({...})`：把固定帧轴语义化成可读描述 + 字段骨架（语义 UB 完整格式为摸轴器闭源二进制，暂产出可读描述供理解/改造）。
- **已知结论**（库露露队实测）：摸轴器 TP 模型比游戏更严格，同帧多人连点必须错开 1 帧；这套队优化后稳定 32020w/47 刀，逐帧微调/插刀/删刀均已验证无法再提升，属摸轴器模型下稳定最优；游戏实际约 34158w（高 ~2kw），是游戏 TP 模型更宽松的正常差异。

### 时序转轴 & AI 识别轴图（renderer.js）

- **时序转轴**：贴游戏结算页「连结爆发发动时间」→ `timelineToFrames` 解析 → `alignWholeSeconds` 做「整秒对齐 + 同秒错开」（消除浮点帧与同帧多人冲突，避免摸轴器吞刀）→ 写 xlsx。
- **AI 识别轴图**：选图片 → 读 base64 → 调当前多模态 AI 后端 → 识别出「角色名+时间」→ 自动填入时序文本框并解析。需 AI 后端支持多模态（image_url）。

### 队伍配置（team.js）

- 角色列表来自摸轴器数据目录 `server/Data/StreamingAssets/Datas/UnitNickNameDic.json`（皮肤 ID → 中文昵称）。
- 全满练度默认值：等级 364 / R39 / 专武 370 / 属性技能 1000 / 大师技能 638:5 / 合流（大师技能 MP）最高 112 / 职阶全满。
- 构建的请求体结构见 `team.js` 的 `buildRequest`（PlayerList 每项 = UnitData 字段）。

### AI 外接（ai.js）

内置多后端，绝大多数为 OpenAI 兼容协议（`base_url + api_key + model`）：

| 后端 | base_url | 默认模型 |
|---|---|---|
| DeepSeek | `https://api.deepseek.com/v1` | deepseek-chat |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | glm-4.6-flash |
| 月之暗面 Kimi | `https://api.moonshot.cn/v1` | kimi-k3.1-pro |
| 通义千问（百炼） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | qwen-plus |
| 豆包（火山方舟） | `https://ark.cn-beijing.volces.com/api/v3` | doubao-seed-2-1-lite-260915 |
| 硅基流动 | `https://api.siliconflow.cn/v1` | deepseek-ai/DeepSeek-V4.1-Flash-1017 |
| OpenRouter（聚合） | `https://openrouter.ai/api/v1` | deepseek/deepseek-chat |
| OpenAI | `https://api.openai.com/v1` | gpt-6-luna |
| 自定义（OpenAI 兼容） | 自行填写 | 自行填写 |
| 本地 Ollama | `http://localhost:11434` | qwen2.5:7b |

- 每个后端只需在控制台自建 API Key（无公开/共享 Key，避免被封和计费风险）。
- 「自定义」后端可填任意 OpenAI 兼容 base_url（含 /v1），支持接入任何同类服务。
- 新增后端：在 `ai.js` 的 `OPENAI_COMPAT` 表加一行即可。

## 如何二次开发

### 1. 新增一个业务模块（最常用）

在 `src/modules/` 新建一个文件，例如 `myfeature.js`：

```js
// myfeature.js
function register(ipcMain, state) {
  // 注册一个 IPC 处理器，供前端调用
  ipcMain.handle('myfeature:doSomething', async (e, arg) => {
    // 你的业务逻辑
    return { ok: true, data: arg };
  });
}
module.exports = { register };
```

然后在 `src/main.js` 的 `MODULES` 数组里加一行：

```js
const MODULES = [
  require('./modules/mzq'),
  require('./modules/ai'),
  require('./modules/axis'),
  require('./modules/myfeature'),  // ← 新增
];
```

在 `src/preload.js` 里暴露给前端：

```js
contextBridge.exposeInMainWorld('api', {
  // ...
  myFeature: (arg) => ipcRenderer.invoke('myfeature:doSomething', arg),
});
```

前端 `renderer.js` 里即可调用 `window.api.myFeature(xxx)`。

### 2. 新增一个 AI 后端

大多数后端是 OpenAI 兼容协议，在 `src/modules/ai.js` 的 `OPENAI_COMPAT` 表里加一行即可：

```js
const OPENAI_COMPAT = {
  // 已有 deepseek、zhipu、kimi、qwen、doubao、siliconflow、openrouter、openai、custom...
  myshu: {
    name: '我的AI',
    baseUrl: 'https://api.myshu.com/v1',
    defaultModel: 'myshu-chat',
    keyField: 'myshuKey',      // 对应 config 里存 Key 的字段名
    modelField: 'myshuModel',  // 对应 config 里存模型的字段名
  },
};
```

前端下拉框会自动根据 `ai:listProviders` 动态生成，无需手改 HTML。

### 3. 连接摸轴器的接口

- 摸轴器模拟服务：`POST http://127.0.0.1:8080/simulate`
- 请求体：`BattleSimulationRequest[]`（数组）
- 关键字段：`PlayerList`、`GuildEnemyList`、`TalentSkillLevels`、`MasterSkillNodeLevels`、`RoleMastery`、`UBExecTimeList`、`IsSetMode`、`IsAutoMode`、`BattleTime`、`WaveGroupId`
- 返回：`Stats.TotalDamage`（总伤害）、`Stats.UBTime`（各角色 UB 落地帧）、`Stats.PlayerDamageList`（各角色伤害）、`OnceResult.backTime`（剩余时间）

### 4. 摸轴器路径

默认：`<你的用户目录>/Desktop/软件/PCRCalculator-2.11.1-win-x64/2.11.1`（主目录自动推导，例 `C://Users//你//Desktop//...`）
可在界面「摸轴器目录」输入框修改。

## 运行与打包

```bash
# 安装依赖
npm install

# 开发运行
npm start

# 打包成 exe（portable 单文件）
npm run dist
```

## 常见问题

- **无法连接模拟服务**：先点「启动摸轴器」，它会同时启动 8080 服务；或手动运行 `server/PCRCalculatorServer.exe --server --port 8080 --host localhost`。
- **AI 无回复**：DeepSeek 需要填 API Key；Ollama 需要本机先启动 `ollama serve` 并拉取模型。
