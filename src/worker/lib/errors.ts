import { zValidator } from "@hono/zod-validator";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import type { errors } from "../../shared/errors";

export class ApiError extends HTTPException {
	constructor(
		status: ConstructorParameters<typeof HTTPException>[0],
		readonly code: keyof typeof errors,
		readonly retryAfter?: number,
	) {
		super(status, { message: code });
	}
}

export function validateBody<T extends z.ZodTypeAny>(schema: T) {
	return zValidator("json", schema, (result) => {
		if (result.success) return;
		const field = result.error.issues[0]?.path[0];
		throw new ApiError(
			400,
			field === "email" ? "invalid_email" : field === "code" ? "invalid_code" : "invalid_request",
		);
	});
}
