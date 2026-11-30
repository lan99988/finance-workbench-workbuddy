# 财务工作台

工作台以飞书多维表格为主账。支持账单预览与去重、手动分类和习惯学习、代买报销核对、物品档案，以及网页和飞书上的月度资产与收支对比。

## 在 WorkBuddy 云电脑使用

1. 在 WorkBuddy 左上角选「云电脑」，创建任务，在输入框的「+ → 技能 → 从本地添加技能」选择财务工作台技能包。也可以在有 GitHub 私有仓库访问权限的云端目录使用本仓库。
2. 在云端环境安全配置专用连接参数。可以接入现有的私人财务服务，飞书中已有的账单和分类规则继续由该服务读取。
3. 先检查 `get_finance_status` 是否连通。导入使用账单原文件，核对预览和账户归属后再确认入账。遇到超时或结果未知，先查原请求号。

WorkBuddy 可上传独立技能。云电脑显示该环境支持的连接器。 [WorkBuddy 云电脑说明](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Cloud-Computer)

### 云端连接参数

| 环境变量 | 值 |
| --- | --- |
| `FINANCE_WORKBUDDY_ENDPOINT` | 你拥有的私人财务 Sites 服务的 HTTPS 完整地址，路径为 `/agent/mcp` |
| `FINANCE_WORKBUDDY_CLIENT_TOKEN` | 财务服务为 WorkBuddy 登记的客户端凭据 |
| `FINANCE_WORKBUDDY_SITES_TOKEN` | 同一私人 Sites 服务的访问凭据 |
| `FINANCE_WORKBUDDY_ALLOWED_ROOTS` | 云电脑账单目录的 JSON 数组，例如 `["/workspace/finance-files"]`，以任务中实际目录为准 |

在运行环境的私有设置中配置凭据。财务服务用 `FINANCE_AGENT_CLIENTS_JSON` 绑定 WorkBuddy 客户端、维护人和客户端凭据的 SHA-256 摘要。仓库与技能压缩包均不需要凭据。两个访问凭据均应来自所配置的同一私人服务。

环境具备 Node.js 并已配置参数时，在仓库根目录运行：

```sh
node workbuddy/src/cli.mjs get_finance_status < /dev/null
node workbuddy/src/cli.mjs --list
```

工具参数从标准输入传 JSON。银行 PDF、交行信用卡 EML、微信及支付宝 CSV／XLSX，以及交易截图支持原件传输。路径须对应云任务允许的目录。命令行输出是该次工具结果。

### MCP 接口

已有的财务 Worker 提供 MCP。WorkBuddy 的适配器把任务目录中的账单转换成已校验的附件传给同一服务。支持 stdio 的环境可将启动命令设为 `node`，参数设为 `workbuddy/src/server.mjs` 的实际绝对路径，由运行环境注入上述变量。已有 Windows 安装可继续传 `--config` 和本机保护配置路径。

## 本地验证

使用 Node.js 22.13 或更高版本。构建 Worker 还需要 Bun。

```sh
npm ci
npm test
npm run build
```

构建输出为 `dist/server/index.js`。用于独立部署时，从你自己的站点获取 `.openai/hosting.json`，在部署环境应用 `drizzle/` 内的 D1 迁移，并配置飞书授权和表绑定。网页和主 MCP 路径应部署在提供可信用户身份的私人 Sites 入口之后。飞书事实表与账单凭证表的初始化默认输出计划，执行前应指定自己的资源。环境变量名见 `.env.example`。

银行格式适配保留了 Bill File Converter 的上游出处与许可证。 [第三方声明](licenses/bill-file-converter.txt)
