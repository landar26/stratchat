const maxPreview = 96 * 1024;
export type Thumbnail = { key: string; size: number };

export function thumbnailFor(key: string, value: unknown): Thumbnail | undefined {
	const thumb = value as Partial<Thumbnail> | null;
	if (
		thumb?.key === key + ".thumb.jpg" &&
		typeof thumb.size === "number" &&
		Number.isSafeInteger(thumb.size) &&
		thumb.size > 0 &&
		thumb.size <= maxPreview
	)
		return { key: thumb.key, size: thumb.size };
}

// R2 and local Cache Storage may return application/octet-stream.
// Limit inline rendering to known media types, independent of the uploader's Content-Type.
const visualTypes = new Map(
	Object.entries({
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		png: "image/png",
		gif: "image/gif",
		webp: "image/webp",
		heic: "image/heic",
		heif: "image/heif",
		avif: "image/avif",
		bmp: "image/bmp",
		tif: "image/tiff",
		tiff: "image/tiff",
		mp4: "video/mp4",
		mov: "video/quicktime",
		m4v: "video/mp4",
		webm: "video/webm",
		mkv: "video/x-matroska",
		avi: "video/x-msvideo",
		"3gp": "video/3gpp",
		mpeg: "video/mpeg",
		mpg: "video/mpeg",
	}),
);

export function visualType(name: string) {
	return visualTypes.get(/\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? "");
}

export function visualKind(name: string) {
	return visualType(name)?.split("/")[0];
}

export function previewSize(width: number, height: number) {
	const scale = Math.min(1, 480 / Math.max(width, height));
	return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

async function encode(frame: CanvasImageSource, width: number, height: number) {
	if (!width || !height) return;
	const canvas = document.createElement("canvas");
	[canvas.width, canvas.height] = previewSize(width, height);
	const context = canvas.getContext("2d");
	if (!context) return;
	context.drawImage(frame, 0, 0, canvas.width, canvas.height);
	for (const quality of [0.76, 0.58, 0.4, 0.25]) {
		const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
		if (jpeg?.type === "image/jpeg" && jpeg.size && jpeg.size <= maxPreview) return jpeg;
	}
}

function ready(media: HTMLMediaElement, event: string) {
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(fail, 8000);
		function cleanup() {
			clearTimeout(timer);
			media.removeEventListener(event, done);
			media.removeEventListener("error", fail);
		}
		function done() {
			cleanup();
			resolve();
		}
		function fail() {
			cleanup();
			reject(new Error("Preview unavailable"));
		}
		media.addEventListener(event, done);
		media.addEventListener("error", fail);
	});
}

// Only local files enter the decoder. Unsupported codecs still upload as attachments.
export async function makePreview(file: File): Promise<{ jpeg?: Blob; duration?: number }> {
	const kind = visualKind(file.name);
	let duration: number | undefined;
	try {
		if (kind === "image") {
			const image = await createImageBitmap(file);
			try {
				return { jpeg: await encode(image, image.width, image.height) };
			} finally {
				image.close();
			}
		}
		if (!kind && !file.type.startsWith("audio/")) return {};
		const media = document.createElement("video");
		media.muted = media.playsInline = true;
		media.preload = kind ? "auto" : "metadata";
		const url = URL.createObjectURL(file);
		try {
			media.src = url;
			await ready(media, kind ? "loadeddata" : "loadedmetadata");
			if (media.duration > 0 && media.duration <= 86400) duration = Math.max(1, Math.round(media.duration));
			if (kind) {
				if (duration) {
					media.currentTime = Math.min(0.5, media.duration / 10);
					await ready(media, "seeked");
				}
				return { duration, jpeg: await encode(media, media.videoWidth, media.videoHeight) };
			}
		} finally {
			media.removeAttribute("src");
			media.load();
			URL.revokeObjectURL(url);
		}
	} catch {
		/* Leave a clickable placeholder when no frame can be decoded. */
	}
	return { duration };
}
