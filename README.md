# StratChat IM

Web 客户端和 Cloudflare Worker 共用消息协议。Apple 客户端位于同级的 `stratchat_apple`，底层同步与本地存储位于 `stratchat_core`。

## 开发和测试

使用支持 `--experimental-strip-types` 的 Node.js 22，运行 `npm ci`。从 `.dev.vars.example` 创建 `.dev.vars`，填写独立的开发密钥。仅在本地设置 `DEV_EXPOSE_OTP=1`，留空真实的邮件、推送和 R2 凭据。

- `npm run dev` 应用本地迁移后启动 Vite。
- `npm test` 构建应用并启动独立的本地 Worker。测试结束后自动清理临时数据。
- `STRATCHAT_URL=http://127.0.0.1:8787 npm run e2e` 对指定的测试服务写入用户、会话、消息和附件。测试会检查 WebSocket 关闭码，推荐直连 Wrangler。

## 语言

Web 默认按浏览器的语言偏好匹配简体中文、繁体中文或英文，未匹配时使用英文。在「设置 → 语言」中选择的语言保存在当前浏览器。界面文案以简体中文为键，翻译位于 `src/react-app/zh-Hant.json` 和 `src/react-app/en.json`。用户输入的昵称、群名和消息保持原文。

接口通过 `code` 返回错误码。新增错误时同步更新 `src/shared/errors.ts`、Web 词典和 Apple 字符串目录中的 `error.<code>`。验证码邮件使用发送请求中的语言，推送使用每个登录会话注册 APNs 时提交的语言。

## 数据与同步

D1 保存用户、登录会话、验证码、好友关系、会话和成员。每个会话的 ConversationDO 保存消息和已读游标。客户端用 client_msg_id 重试发送，用 seq 拉取增量。UserInboxDO 将会话更新分发到用户的各个设备。附件由 R2 存储。

首次部署使用新的 D1 与 Worker 命名空间，按顺序应用 `migrations/` 下的迁移，并使用 `im-v1` Durable Objects 基线。已有 IM 基线库只需追加 `0002_device_language.sql`，无需清空用户数据。配置实际的数据库 ID、R2 桶、签名凭据和 Web 来源的 CORS。生产环境关闭开发验证码，按需配置 APNs 并在真机验证后台通知。
