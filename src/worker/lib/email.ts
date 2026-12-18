import { Resend } from "resend";
import type { Env } from "../env";

const DEFAULT_FROM = "StratChat <noreply@stratchat.app>";

export class EmailSendError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = "EmailSendError";
		this.status = status;
	}
}

export async function sendLoginCodeEmail(
	env: Env,
	to: string,
	code: string,
	language: "zh-Hans" | "zh-Hant" | "en",
): Promise<{ deliveredVia: "resend" | "dev_log" }> {
	const apiKey = env.RESEND_API_KEY?.trim();
	if (!apiKey) {
		if (env.DEV_EXPOSE_OTP === "1") {
			console.log(`[StratChat DEV OTP] ${to} => ${code}`);
			return { deliveredVia: "dev_log" };
		}
		throw new EmailSendError(503, "Email login is not configured on this server.");
	}

	const [title, instructions, footer] = {
		"zh-Hans": [
			"StratChat 验证码",
			"请使用以下验证码登录 StratChat，验证码 10 分钟内有效。",
			"如果不是你本人操作，请忽略这封邮件。",
		],
		"zh-Hant": [
			"StratChat 驗證碼",
			"請使用以下驗證碼登入 StratChat，驗證碼 10 分鐘內有效。",
			"如果不是你本人操作，請忽略這封郵件。",
		],
		en: [
			"StratChat Verification Code",
			"Use the code below to sign in to StratChat. It expires in 10 minutes.",
			"If you didn't request this code, you can ignore this email.",
		],
	}[language];
	const resend = new Resend(apiKey);
	const from = env.EMAIL_FROM?.trim() || DEFAULT_FROM;
	const { error } = await resend.emails.send({
		from,
		to: [to],
		subject: `${title} · ${code}`,
		text: [instructions, code, footer].join("\n\n"),
		html: `
<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111827;">
  <h2 style="margin:0 0 12px;font-size:20px;font-weight:600;">${title}</h2>
  <p style="margin:0 0 20px;font-size:15px;line-height:1.5;color:#4b5563;">${instructions}</p>
  <div style="font-size:32px;font-weight:700;letter-spacing:8px;padding:16px 20px;background:#f3f4f6;border-radius:10px;text-align:center;color:#111827;font-variant-numeric:tabular-nums;">${code}</div>
  <p style="margin:20px 0 0;font-size:13px;line-height:1.5;color:#6b7280;">${footer}</p>
</div>`.trim(),
	});

	if (error) {
		console.error("resend_send_failed", error);
		throw new EmailSendError(502, "Could not send the verification email. Please try again.");
	}

	return { deliveredVia: "resend" };
}
