import { t } from "./i18n";
import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { Sheet } from "./WorkspaceUI";

type Point = { x: number; y: number };
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

export function AvatarCrop({ image, finish }: { image: ImageBitmap; finish: (jpeg?: string) => void }) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const pointers = useRef(new Map<number, Point>());
	const side = Math.min(image.width, image.height);
	const initial = { x: image.width / 2, y: image.height / 2, zoom: 1 };
	const [crop, setCrop] = useState(initial);
	const size = side / crop.zoom;

	useLayoutEffect(() => {
		const ctx = canvas.current!.getContext("2d")!;
		ctx.fillStyle = "#111";
		ctx.fillRect(0, 0, 900, 900);
		const scale = 720 / size;
		const x = 450 - crop.x * scale;
		const y = 450 - crop.y * scale;
		ctx.fillStyle = "white";
		ctx.fillRect(x, y, image.width * scale, image.height * scale);
		ctx.drawImage(image, x, y, image.width * scale, image.height * scale);
		ctx.beginPath();
		ctx.rect(0, 0, 900, 900);
		ctx.rect(90, 90, 720, 720);
		ctx.fillStyle = "rgba(0,0,0,.65)";
		ctx.fill("evenodd");
		ctx.strokeStyle = "white";
		ctx.lineWidth = 2;
		ctx.strokeRect(90, 90, 720, 720);
		ctx.strokeStyle = "rgba(255,255,255,.5)";
		ctx.beginPath();
		for (const d of [330, 570]) {
			ctx.moveTo(d, 90);
			ctx.lineTo(d, 810);
			ctx.moveTo(90, d);
			ctx.lineTo(810, d);
		}
		ctx.stroke();
	}, [crop, image, size]);

	function bounded(x: number, y: number, zoom: number) {
		const r = side / (2 * zoom);
		return { x: clamp(x, r, image.width - r), y: clamp(y, r, image.height - r), zoom };
	}

	function gesture() {
		const [a, b] = pointers.current.values();
		const end = b ?? a;
		return { x: (a.x + end.x) / 2, y: (a.y + end.y) / 2, distance: Math.hypot(a.x - end.x, a.y - end.y) };
	}

	function move(e: PointerEvent<HTMLCanvasElement>) {
		if (!pointers.current.has(e.pointerId)) return;
		const before = gesture();
		pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
		const after = gesture();
		const rect = e.currentTarget.getBoundingClientRect();
		const cx = rect.left + rect.width / 2,
			cy = rect.top + rect.height / 2;
		setCrop((prev) => {
			const zoom = clamp(prev.zoom * (before.distance ? after.distance / before.distance : 1), 1, 6);
			const unit = side / (rect.width * 0.8);
			return bounded(
				prev.x + unit * ((before.x - cx) / prev.zoom - (after.x - cx) / zoom),
				prev.y + unit * ((before.y - cy) / prev.zoom - (after.y - cy) / zoom),
				zoom,
			);
		});
	}

	function confirm() {
		const output = document.createElement("canvas");
		output.width = output.height = 256;
		const ctx = output.getContext("2d")!;
		ctx.fillStyle = "white";
		ctx.fillRect(0, 0, 256, 256);
		ctx.drawImage(image, crop.x - size / 2, crop.y - size / 2, size, size, 0, 0, 256, 256);
		finish(output.toDataURL("image/jpeg", 0.85));
	}

	return (
		<Sheet
			title={t("profile.moveAndScale")}
			close={() => finish()}
			footer={
				<>
					<button onClick={() => finish()}>{t("common.cancel")}</button>
					<button onClick={() => setCrop(initial)}>{t("common.reset")}</button>
					<button className="primary" onClick={confirm}>
						{t("common.done")}
					</button>
				</>
			}
		>
			<canvas
				ref={canvas}
				width={900}
				height={900}
				aria-label={t("profile.cropArea")}
				style={{
					display: "block",
					width: "min(100%, 54dvh)",
					margin: "auto",
					touchAction: "none",
					cursor: "move",
				}}
				onPointerDown={(e) => {
					e.currentTarget.setPointerCapture(e.pointerId);
					pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
				}}
				onLostPointerCapture={(e) => pointers.current.delete(e.pointerId)}
				onPointerMove={move}
			/>
			<input
				aria-label={t("profile.zoom")}
				type="range"
				min="1"
				max="6"
				step="0.01"
				value={crop.zoom}
				style={{ width: "100%", marginTop: 15 }}
				onChange={(e) => setCrop(bounded(crop.x, crop.y, Number(e.target.value)))}
			/>
		</Sheet>
	);
}
