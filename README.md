# xunji-mcp

[训记](https://www.xunjiapp.cn) Open API 的 **非官方** MCP Server。接入后，在 Codex、Claude 等 AI 里一句话就能读写自己的训记数据：训练、有氧、身体数据、饮食、官方计划和 Agent 模版。不再需要每次复制 Skill 文档。

> 本项目与训记官方无关，只调用训记官方开放给用户的 Open API。接口说明来自训记 App 内分发的官方 Skill 文档；使用前请确认符合训记的使用条款，部分接口需要训记 VIP。

## 和"复制 Skill"相比

- **配置一次，长期可用**：Key 放在本地环境变量里，不用每次粘贴文档。
- **云端 AI 也能用**：部署成远程服务后，ChatGPT、豆包、Claude 网页版都能直接连接（见[远程模式](#远程模式chatgpt豆包claude-网页版)）。
- **工具有明确参数**：AI 不用自己拼 HTTP 请求和训记的原生 JSON，重量、次数、RPE 的格式由工具负责转换。
- **动作名自动对齐**：内置训记 1213 个标准动作名，从 [Foveluy/Xunji-movements](https://github.com/Foveluy/Xunji-movements) 下载并在本地缓存 7 天。"卧推"这类没有歧义的说法会自动记成"杠铃卧推"；有歧义的（比如"高位下拉"）返回候选让你选。
- **组间可以逐个动作记**：当天已有训练时自动追加。追加前会读取完整数据，原有动作、备注、心率、时间都原样保留。
- **遵守官方规则**：
  - 所有写入都先预览：能预检的交给训记服务端 `dry_run`，你确认后才真正写入。
  - 自动遵守限频（同一天训练写入 45 秒一次等）。
  - 同一天的数据会缓存，不重复请求。
  - 重试不会重复写入。

## 工具

| 类别 | 工具 |
| --- | --- |
| 基础 | `xunji_status` 连接状态与今天日期、`xunji_find_movement` 查标准动作名 |
| 训练 | `xunji_get_trains` 读取（最多 14 天）、`xunji_log_workout` 记录力量训练、`xunji_log_cardio` 记录有氧、`xunji_upsert_trains` 修改旧训练（RPE、完成感受、颜色、超级组等） |
| 官方计划（只读） | `xunji_list_plans`、`xunji_get_plan` |
| 身体数据 | `xunji_get_body`、`xunji_log_body` |
| 饮食 | `xunji_search_food`、`xunji_get_meals`、`xunji_log_food`、`xunji_upsert_custom_food` |
| Agent 模版 | `xunji_get_templates`、`xunji_mutate_templates` |
| 确认 | `xunji_confirm`：用户同意预览后才调用 |

## 安装

需要 Node.js 24 及以上。

```bash
git clone https://github.com/yangyi-nju/xunji-mcp.git && cd xunji-mcp
npm install
npm test
```

## 获取 Key

在训记 App 里分别申请训练、饮食、身体数据、Agent 模版的数据 Skill，每份 Skill 文档的"鉴权"一节里有对应的 Key：

| 环境变量 | 对应 Key | 用于 |
| --- | --- | --- |
| `XUNJI_TRAIN_KEY` | 训练数据 Skill，`xjllm_` 开头 | 训练记录、官方计划 |
| `XUNJI_FOOD_KEY` | 饮食数据 Skill，`xjfood_` 开头 | 饮食记录、自定义食物 |
| `XUNJI_FOOD_SEARCH_KEY` | 饮食数据 Skill 中"食物搜索接口"的 Key | 搜索食物库 |
| `XUNJI_BODY_KEY` | 身体数据 Skill，`xjbody_` 开头 | 身体数据 |
| `XUNJI_TEMPLATE_KEY` | Agent 个人模版 Skill，`xjtpl_` 开头 | Agent 模版 |

只填需要的就行；没填的功能会提示"未配置"。

> ⚠ 这些 Key 能读写你的训记数据。Skill 文档里就带着 Key，不要把文档或配置文件发给别人、提交到 Git。泄露后请在 App 里重新申请。

可选环境变量：`XUNJI_TZ`（默认 `Asia/Shanghai`）、`XUNJI_MAX_WAIT_SEC`（限频时最多自动等待的秒数，默认 50）、`XUNJI_MOVEMENTS_CACHE`（动作名表缓存路径）。

## 接入 AI

### Codex

在 `~/.codex/config.toml` 末尾加上下面的配置，把 Key 换成自己的，然后重启 Codex：

```toml
[mcp_servers.xunji]
command = "/opt/homebrew/bin/node"   # 用 `which node` 查看
args = ["/path/to/xunji-mcp/src/index.ts"]
tool_timeout_sec = 120               # 遇到限频时工具会等待，留足时间

[mcp_servers.xunji.env]
XUNJI_TRAIN_KEY = "xjllm_..."
XUNJI_FOOD_KEY = "xjfood_..."
XUNJI_FOOD_SEARCH_KEY = "..."
XUNJI_BODY_KEY = "xjbody_..."
XUNJI_TEMPLATE_KEY = "xjtpl_..."
```

### Claude Code

```bash
claude mcp add xunji -e XUNJI_TRAIN_KEY=xjllm_... -e XUNJI_BODY_KEY=xjbody_... -- node /path/to/xunji-mcp/src/index.ts
```

Claude Desktop、Cursor 等其他支持 stdio MCP 的客户端，按各自格式配置 `command`、`args` 和 `env` 即可。

## 远程模式：ChatGPT、豆包、Claude 网页版

云端 AI 连不到你电脑上的本地进程，需要把 xunji-mcp 部署到服务器上，以 HTTPS 地址提供服务（Streamable HTTP）。远程模式是**单用户**的：服务器上放的是你自己的训记 Key，访问要用你设置的访问密码。

| 客户端 | 怎么连 |
| --- | --- |
| 豆包（桌面客户端） | 连接器 → 新建自定义连接器，传输类型 HTTP，URL 填 `https://你的域名/mcp`，Header 填 `Authorization: Bearer <访问密码>` |
| ChatGPT（网页版） | Plugins → Add custom MCP server，Server URL 填 `https://你的域名/mcp`，认证选 OAuth；跳出授权页后输入访问密码 |
| Claude 网页版 / Desktop | 设置 → Connectors → 添加自定义连接器，填 `https://你的域名/mcp`，同样走 OAuth 授权页 |
| Claude Code 等 | `claude mcp add --transport http xunji https://你的域名/mcp --header "Authorization: Bearer <访问密码>"` |

各家入口和套餐限制变化很快，以客户端当前界面为准。

### 部署（Linux 服务器 + Caddy）

需要一个解析到服务器的域名（ChatGPT 只接受 HTTPS）。服务器在中国大陆的话，域名需要先完成 ICP 备案才能用 80/443 端口。

```bash
# 1. 安装 Node.js 24+ 和 Caddy，创建运行用户
sudo useradd -m -s /usr/sbin/nologin xunji
sudo git clone https://github.com/yangyi-nju/xunji-mcp.git /opt/xunji-mcp
cd /opt/xunji-mcp && sudo npm ci --omit=dev

# 2. 配置：填域名、访问密码（openssl rand -hex 32）和训记 Key
sudo mkdir -p /etc/xunji-mcp
sudo cp deploy/xunji-mcp.env.example /etc/xunji-mcp/xunji-mcp.env
sudo chmod 600 /etc/xunji-mcp/xunji-mcp.env && sudo nano /etc/xunji-mcp/xunji-mcp.env

# 3. 启动服务
sudo cp deploy/xunji-mcp.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now xunji-mcp

# 4. HTTPS：把 deploy/Caddyfile 里的域名改成你的，放到 /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl https://你的域名/healthz   # {"ok":true}
```

远程模式的环境变量：

| 变量 | 说明 |
| --- | --- |
| `XUNJI_TRANSPORT=http`（或启动参数 `--http`） | 启用远程模式 |
| `XUNJI_PUBLIC_URL` | 对外地址，如 `https://xunji.example.com`（只取域名部分） |
| `XUNJI_MCP_TOKEN` | 访问密码，至少 16 个字符 |
| `PORT` / `XUNJI_HTTP_HOST` | 监听端口和地址，默认 `8787` / `127.0.0.1`（由反向代理对外） |
| `XUNJI_STATE_FILE` | OAuth 客户端和令牌的保存位置，默认 `~/.local/state/xunji-mcp/oauth.json` |

### 安全说明

- 知道访问密码就能读写你的训记数据。不要把密码发给别人；泄露后修改 `XUNJI_MCP_TOKEN` 并重启服务即可，同时删掉 `XUNJI_STATE_FILE` 让所有 OAuth 令牌失效。
- OAuth 令牌有效期 7 天，可刷新 180 天；服务器只保存令牌的哈希值。授权页连续输错 10 次密码会锁定 15 分钟。
- 训记 Key 只在服务器的环境变量文件里，权限设为 600。
- 写入仍然遵守“先预览、用户确认后再写入”。预览在服务器内存里保存 30 分钟，重启服务后需要重新预览。

## 试一试

- "看看我这周练了什么"
- "今天卧推 80 公斤 8 个 3 组，最后一组 RPE 9；引体自重 10 个 3 组"，然后在 AI 展示预览后回复"确认"
- "早上跑了 5 公里，30 分钟"
- "早上体重 78.4"
- "早餐两个鸡蛋一杯牛奶"
- "根据我最近 4 周的训练，帮我做一个推拉腿的 Agent 模版"
- "把昨天卧推的最后一组 RPE 改成 9.5"

## 验证情况

**已用真实账号验证（只读）**：
- 鉴权、gzip 和返回结构，覆盖训练（普通和完整模式）、身体数据、食物搜索、饮食查询、官方计划列表和日历、Agent 模版。
- 摘要格式按真实数据调整过：
  - 负重组的 `time` 字段不当作时长显示；
  - 非单边动作的 `leftWeight` 不显示；
  - 计划里负重组的 `duration_seconds` 不显示。

**还没有验证（写入相关）**：
- `dry_run` 预检是否也计入写入限频。目前按"计入"处理，所以预览后马上确认，可能要等几十秒。
- 完整读取的训练能否原样写回。追加动作依赖这一点；官方文档的 RPE 修改流程也是这样做的。
- 除"跑步"外，其他有氧类型用的动作名（步行、骑行等）能否被服务端正确识别。
- 饮食记录不为空时 `days[]` 里面的具体结构。摘要做了几种兼容，看不懂的会原样返回 JSON 给 AI。

## 开发

```bash
npm test          # 40 个测试，使用模拟服务端，不会访问训记
npm run typecheck
```

代码结构：`src/api.ts`（鉴权、限频、gzip、缓存、错误处理）、`src/movements.ts`（动作名表）、`src/tools.ts`（MCP 工具）、`src/format.ts`（摘要格式化）、`src/http.ts`（远程模式：Streamable HTTP + OAuth）、`src/index.ts`（入口）。

## 开源协议

[MIT](LICENSE)。本项目与训记官方无关，"训记"名称和接口归训记所有；使用训记 Open API 时请遵守训记的用户协议。
