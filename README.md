# StratChat IM

Web 客户端和 Cloudflare Worker 共用消息协议。Apple 客户端位于同级的 `stratchat_apple`，底层同步与本地存储位于 `stratchat_core`。

## 开发和测试

使用支持 `--experimental-strip-types` 的 Node.js 22，运行 `npm ci`。从 `.dev.vars.example` 创建 `.dev.vars`，填写独立的开发密钥。仅在本地设置 `DEV_EXPOSE_OTP=1`，留空真实的邮件、推送和 R2 凭据。

- `npm run dev` 应用本地迁移后启动 Vite。
- `npm test` 构建应用并启动独立的本地 Worker。测试结束后自动清理临时数据。
- `STRATCHAT_URL=http://127.0.0.1:8787 npm run e2e` 对指定的测试服务写入用户、会话、消息和附件。测试会检查 WebSocket 关闭码，推荐直连 Wrangler。

## 语言

Web 默认按浏览器的语言偏好匹配简体中文、繁体中文或英文，未匹配时使用英文。在「设置 → 语言」中选择的语言保存在当前浏览器。界面文案统一使用语义化英文 key，三语翻译分别位于 `src/react-app/zh-Hans.json`、`src/react-app/zh-Hant.json` 和 `src/react-app/en.json`，并在编译期校验三份词表键集一致。用户输入的昵称、群名和消息保持原文。

接口通过 `code` 返回错误码。新增错误时同步更新 `src/shared/errors.ts`、Web 三语词典和 Apple 字符串目录中的 `error.<code>`。验证码邮件使用发送请求中的语言，推送使用每个登录会话注册 APNs 时提交的语言。

## 数据与同步

D1 保存用户、登录会话、验证码、好友关系、会话和成员。每个会话的 ConversationDO 保存消息和已读游标。客户端用 client_msg_id 重试发送，用 seq 拉取增量。UserInboxDO 将会话更新分发到用户的各个设备。附件由 R2 存储。

首次部署使用新的 D1 与 Worker 命名空间，按顺序应用 `migrations/` 下的迁移，并使用 `im-v1` Durable Objects 基线。已有 IM 基线库按顺序补齐尚未应用的迁移，包括 `0002_device_language.sql` 和 `0003_inbox_presence.sql`，无需清空用户数据。配置实际的数据库 ID、R2 桶、签名凭据和 Web 来源的 CORS。生产环境关闭开发验证码，按需配置 APNs 并在真机验证后台通知。

## 分页和网络诊断

先部署支持分页的 Worker，再更新客户端。`GET /api/v1/conversations/{id}/messages` 的三种查询均按消息序号升序返回。

- `before_seq=latest&limit=50` 读取最近 50 条。
- `before_seq=56&limit=50` 读取第 56 条之前的最多 50 条，不包含第 56 条。
- `since_seq=105&limit=200` 从第 106 条开始补齐，直至到达 `latest_seq`。同一请求不能同时使用两个游标。

打开会话时，原生 Core 从 SQLite 恢复连续的历史记录，Web 在当前标签页的 `sessionStorage` 按账号和登录会话缓存最多 20 个会话，每个最多 100 条已确认消息。Web 退出登录时清理该标签页的历史缓存，浏览器不允许存储时退回内存缓存。

iOS 和 macOS 优先显示内存中的最近消息。缓存缺失或落后时，客户端在后台直接读取 SQLite，无需等待登录刷新或网络同步。内存缓存按最近使用顺序保留最多 12 个会话，每个最多 50 条，总量按估算的 4 MiB 控制。退出登录、切换账号或更换服务器时清空。首屏读取不触发已读回执，后续由 Core 同步消息和已读状态。

缓存序号与会话摘要一致时跳过历史请求。落后 1 至 49 条时按 `since_seq` 补齐。没有可用缓存或新消息达到 50 条时，先取最新 50 条，更早的内容按需读取。重连时还会检查会话摘要，原生端同时通过会话 WebSocket 握手核对服务端序号。

Web 控制台执行 `window.stratChatNetworkStats()` 可查看当前页面的 API 请求和收件箱握手统计。原生 Core 的 `snapshot` 命令返回 `network_stats`，包括 HTTP、收件箱连接和会话连接。次数、成功率和平均毫秒数只保存在内存中。Web HTTP 耗时统计到响应头，Core HTTP 耗时包含响应体，原生重连耗时包含重试等待。两端均不统计 R2 直传耗时。比对网络时，在同一客户端、同一版本和相同消息量下分别测试。

## 聊天媒体缓存

Web、iOS 和 macOS 在发送图片或视频时，从本地原文件生成独立的 JPEG 缩略图或视频封面。预览最长边为 480 像素，最多 96 KiB，原文件保持不变。聊天记录只加载预览。点击查看时，客户端先查原文件缓存，未命中才下载原图或按需读取视频分段。旧消息或无法生成预览的文件显示可点击的占位符。

上传时，客户端在 `POST /api/v1/media/upload` 中附带可选的 `thumbnail_size`，取得两个签名地址并分别上传。消息的 `metadata_json` 保留原有的 `key`、`size` 和 `name`，可另含 `thumbnail: { key, size }` 和时长 `duration`（秒）。预览的 key 固定为原文件 key 加 `.thumb.jpg`。服务端检查两个对象的归属和大小，签名地址不写入消息。上线时先更新 Worker，再更新客户端，无需迁移旧消息。

图片、语音和视频按附件对象的 key 复用，上传成功后即可使用本地文件。下载时先检查本地文件大小，命中后跳过签名接口和文件下载。相同附件同时打开时，同一个客户端实例会合并请求。普通文档不进入持久媒体缓存。

- iOS 和 macOS 按服务器和账号隔离，保存在应用的 Caches 目录。每个账号最多 256 MiB、512 个文件，空间不足时优先淘汰最久未访问的文件。播放器和预览窗口各持有独立临时副本。
- Web 按当前站点、账号和登录会话隔离。Cache Storage 最多保存 128 MiB、256 个文件，按写入顺序淘汰。内存缓存最多 64 MiB，浏览器禁用持久存储时仍可在当前页面复用。
- 退出登录或切换账号时清理缓存。系统或浏览器可能提前回收缓存，缺失时会重新请求下载地址。缓存不包含临时签名链接。

## 视频播放

`r2-cors.json` 保存了 `stratchat-media` 桶为正式站点配置的分段读取规则。它仅允许 `https://stratchat.app` 使用 GET 和 Range 分段读取、使用 PUT 和 Content-Type 签名直传，并向脚本公开 Content-Range 与 Accept-Ranges。用 `npx wrangler r2 bucket cors list stratchat-media` 核对线上配置。Wrangler 的 `cors set` 会替换整份规则，更新前先合并桶中已有的其他规则。

跨域预检成功只说明浏览器可以发送请求。私有桶的读取仍需要有效签名。当前代码使用 `R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID` 和 `R2_SECRET_ACCESS_KEY` 生成签名。读写请求均须持有有效的临时签名地址。

iOS、macOS 和 Web 播放原视频时按需读取 512 KiB 的分段，支持从任意位置拖动播放。已有的完整文件缓存可以直接播放。分段与其他媒体共享缓存容量和账号隔离规则，重播只补齐缺失部分。Web 点击下载时按顺序补齐缺失分段并保存完整文件。

播放器通过同一个 R2 签名地址发起单段 HTTP Range 请求。收到 401 或 403 时重新获取地址并重试一次。每段必须返回 206，长度必须与请求范围相符。开发环境的本地 Worker 支持指定区间、开放结尾、末尾字节和越界 416 响应。

Web 通过 HTTPS 或 localhost 下的 `/video-stream.js` Service Worker 将浏览器的播放请求转给当前页面。仅处理 `/__stratchat_video/` 下的临时地址。无法注册时，浏览器直接播放签名地址，这种模式不提供应用层分段缓存。部署时请确保该脚本能以 JavaScript 类型加载，R2 CORS 允许 Web 来源的 GET 和 Range 请求，建议公开 Content-Range 响应头。视频格式和编码需受当前设备支持，无需转码或更改历史消息。

## 自托管部署配置

1. 在 `wrangler.json` 中替换 `d1_databases[0].database_id`（`YOUR_D1_DATABASE_ID`）为你自己的 Cloudflare D1 数据库 ID，并按需修改 `routes` 域名。
2. 从 `.prod.vars.example` 生成 `.prod.vars`（`npm run secrets:init`），填写 `SESSION_SECRET`、`RESEND_API_KEY`、`EMAIL_FROM`、R2 签名凭据以及 Apple 推送与 Universal Links 配置（`APPLE_TEAM_ID`、`IOS_BUNDLE_ID`、`MAC_BUNDLE_ID`、`APNS_*`）。
3. 执行 `npm run secrets:push` 推送密钥，然后运行 `bash scripts/deploy.sh` 完成构建、远程 D1 迁移与部署。

## License

本项目基于 [MIT License](./LICENSE) 开源。
