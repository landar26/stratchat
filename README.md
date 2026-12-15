# StratChat V1

此目录包含 Web 客户端和 Cloudflare Worker。Apple 客户端和 C++ Core 在同级的 `stratchat_apple` 和 `stratchat_core` 仓库。

## 本地验证

用支持 `--experimental-strip-types` 的 Node.js，运行 `npm ci`。首次启动时从 `.dev.vars.example` 复制一份 `.dev.vars`，使用单独的开发密钥并留空真实邮件、推送和 R2 凭据。仅在本地设置 `DEV_EXPOSE_OTP=1`。启动 `npm run dev` 会先应用本地 D1 迁移。

在另一个终端运行以下命令，端口按本地服务实际地址调整。

```sh
STRATCHAT_URL=http://127.0.0.1:5173 npm run e2e
npm run build
```

端到端测试会写入测试用户、群组、消息、任务和附件。请使用隔离的本地数据库和存储。A2A 测试会启动仅监听本机回环地址的临时服务。开发模式下，附件通过短时有效的本地凭证访问 R2 模拟存储。

## 上线前核对

- `wrangler.json` 的 D1 ID 默认是占位值。核实目标数据库，备份后按顺序应用迁移，已有首版数据的环境需要 `migrations/0002_inbox_tasks.sql`。代码的 Git 标签不包含 D1、R2 或 Durable Objects 的线上数据。
- `.prod.vars.example` 列出配置项，真实密钥留在部署环境。保持 `SESSION_SECRET` 稳定，它也用于加密 A2A 凭据和签名回调。仅在审核期启用专用审核账号。
- `R2_BUCKET` 要与 `MEDIA` 绑定一致。给签名凭据授予目标桶的读写权限，并在桶的 CORS 中允许 Web 来源的 `GET`、`PUT` 和 `Content-Type` 头。附件上限 50 MB，签名有效期 5 分钟。
- iOS 和 Mac 的 APNs topic 分别用 `APNS_BUNDLE_ID` 和 `APNS_MAC_BUNDLE_ID`。需核对签名中的推送环境、关联域名以及 `APPLE_TEAM_ID`。真机验证应覆盖后台通知和从通知打开任务。
- 日、月额度按 UTC 计算。每分钟限频统计最近 60 秒已受理的请求。累计 Token 以 Agent 终态上报的用量为准，达到上限后拦截新任务。未上报用量的接入方无法精确计量。

<details>
<summary>原始 Cloudflare 模板说明</summary>

# Durable Chat App

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cloudflare/templates/tree/main/durable-chat-template)

![Template Preview](https://imagedelivery.net/wSMYJvS3Xw-n339CbDyDIA/da00d330-9a3b-40a2-e6df-b08813fb7200/public)

<!-- dash-content-start -->

With this template, you can deploy your own chat app to converse with other users in real-time. Going to the [demo website](https://durable-chat-template.templates.workers.dev) puts you into a unique chat room based on the ID in the url. Share that ID with others to chat with them! This is powered by [Durable Objects](https://developers.cloudflare.com/durable-objects/) and [PartyKit](https://www.partykit.io/).

## How It Works

Users are assigned their own chat room when they first visit the page, and can talk to others by sharing their room URL. When someone joins the chat room, a WebSocket connection is opened with a [Durable Object](https://developers.cloudflare.com/durable-objects/) that stores and synchronizes the chat history.

The Durable Object instance that manages the chat room runs in one location, and handles all incoming WebSocket connections. Chat messages are stored and retrieved using the [Durable Object SQL Storage API](https://developers.cloudflare.com/durable-objects/api/sql-storage/). When a new user joins the room, the existing chat history is retrieved from the Durable Object for that room. When a user sends a chat message, the message is stored in the Durable Object for that room and broadcast to all other users in that room via WebSocket connection. This template uses the [PartyKit Server API](https://docs.partykit.io/reference/partyserver-api/) to simplify the connection management logic, but could also be implemented using Durable Objects on their own.

<!-- dash-content-end -->

## Getting Started

Outside of this repo, you can start a new project with this template using [C3](https://developers.cloudflare.com/pages/get-started/c3/) (the `create-cloudflare` CLI):

```
npm create cloudflare@latest -- --template=cloudflare/templates/durable-chat-template
```

A live public deployment of this template is available at [https://durable-chat-template.templates.workers.dev](https://durable-chat-template.templates.workers.dev)

## Setup Steps

1. Install the project dependencies with a package manager of your choice:
   ```bash
   npm install
   ```
2. Deploy the project!
   ```bash
   npx wrangler deploy
   ```
3. Monitor your worker
   ```bash
   npx wrangler tail
   ```\n\n</details>\n