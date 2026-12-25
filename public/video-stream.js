// Only handle synthetic playback URLs. The originating tab owns credentials and cached bytes.
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (url.origin !== self.location.origin || !url.pathname.startsWith("/__stratchat_video/")) return;
	event.respondWith(streamVideo(event, url.pathname));
});

async function streamVideo(event, path) {
	const client = event.clientId && (await self.clients.get(event.clientId));
	if (!client) return Response.error();
	const { port1, port2 } = new MessageChannel();
	let cancelPending;
	function receive() {
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				port1.close();
				reject(new Error("Video timeout"));
			}, 30000);
			cancelPending = () => {
				clearTimeout(timeout);
				reject(new Error("Cancelled"));
			};
			port1.onmessage = ({ data }) => {
				cancelPending = undefined;
				clearTimeout(timeout);
				if (data) resolve(data);
				else {
					port1.close();
					reject(new Error("Video unavailable"));
				}
			};
		});
	}
	client.postMessage({ videoPath: path }, [port2]);
	const { size, type } = await receive();
	const range = event.request.headers.get("Range");
	const parts = range && /^bytes=(\d*)-(\d*)$/i.exec(range);
	let offset = 0,
		end = size;
	if (range) {
		if (parts && parts[1]) {
			offset = Number(parts[1]);
			if (parts[2]) end = Math.min(size, Number(parts[2]) + 1);
		} else offset = parts ? Math.max(0, size - Number(parts[2])) : size;
		if (offset >= end) {
			port1.close();
			return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
		}
	}
	const headers = new Headers({
		"Content-Type": type,
		"Content-Length": String(end - offset),
		"Accept-Ranges": "bytes",
		"Cache-Control": "no-store",
	});
	if (range) headers.set("Content-Range", `bytes ${offset}-${end - 1}/${size}`);
	const body = new ReadableStream({
		async pull(controller) {
			port1.postMessage({ offset, end });
			const bytes = await receive();
			controller.enqueue(new Uint8Array(bytes));
			offset += bytes.byteLength;
			if (offset === end) {
				controller.close();
				port1.close();
			}
		},
		cancel() {
			cancelPending?.();
			port1.postMessage(null);
			port1.close();
		},
	});
	return new Response(body, { status: range ? 206 : 200, headers });
}
