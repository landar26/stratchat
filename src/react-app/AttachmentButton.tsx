import { openVideo, type VideoStream } from "./videoStream";
import { useEffect, useRef, useState } from "react";
import { t } from "./i18n";
import { thumbnailFor, visualKind, visualType } from "./mediaPreview";
import { Icon } from "./WorkspaceUI";
import type { WorkspaceModel } from "./useAppViewModel";

function save(blob: Blob, name: string) {
	const link = document.createElement("a");
	link.href = URL.createObjectURL(blob.slice(0, blob.size, "application/octet-stream"));
	link.download = name;
	link.click();
	setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function useObjectURL(blob?: Blob) {
	const [url, setURL] = useState<string>();
	useEffect(() => {
		const next = blob && URL.createObjectURL(blob);
		setURL(next);
		return () => {
			if (next) URL.revokeObjectURL(next);
		};
	}, [blob]);
	return url;
}

export function AttachmentButton({
	fileKey,
	name,
	meta,
	loadFile,
	run,
}: {
	fileKey: string;
	name: string;
	meta: Record<string, unknown>;
	loadFile: WorkspaceModel["chats"]["loadFile"];
	run: (action: () => Promise<unknown>) => void;
}) {
	const button = useRef<HTMLButtonElement>(null);
	const dialog = useRef<HTMLDialogElement>(null);
	const [cover, setCover] = useState<Blob>();
	const [original, setOriginal] = useState<Blob>();
	const [stream, setStream] = useState<VideoStream>();
	useEffect(() => () => stream?.close(), [stream]);
	const [loading, setLoading] = useState(false);
	const poster = useObjectURL(cover);
	const full = useObjectURL(original);
	const kind = visualKind(name);
	const thumb = kind ? thumbnailFor(fileKey, meta.thumbnail) : undefined;
	const size = Number(meta.size);

	useEffect(() => {
		const element = button.current;
		if (!element || !thumb) return;
		let cancelled = false;
		const observer = new IntersectionObserver((entries) => {
			if (!entries.some((entry) => entry.isIntersecting)) return;
			observer.disconnect();
			void loadFile(thumb.key, "preview.jpg", thumb.size)
				.then((blob) => {
					if (!cancelled && blob) setCover(blob.slice(0, blob.size, "image/jpeg"));
				})
				.catch(() => {
					/* Keep the clickable file name on a cache or network miss. */
				});
		});
		observer.observe(element);
		return () => {
			cancelled = true;
			observer.disconnect();
		};
	}, [thumb?.key, thumb?.size, loadFile]);

	async function open() {
		setLoading(true);
		try {
			if (kind === "video") {
				const video = await openVideo(fileKey, size, visualType(name)!);
				if (!dialog.current) return video.close();
				setStream(video);
				dialog.current.showModal();
				return;
			}
			const blob = await loadFile(fileKey, name, size);
			if (!blob || !button.current) return;
			if (!kind) return save(blob, name);
			setOriginal(blob.slice(0, blob.size, visualType(name)));
			dialog.current?.showModal();
		} finally {
			setLoading(false);
		}
	}

	return (
		<>
			<button
				ref={button}
				className={"file" + (thumb ? " media-cover" : "")}
				aria-label={name}
				disabled={loading}
				onClick={() => run(open)}
			>
				{poster ? (
					<img src={poster} alt={name} />
				) : (
					<>
						<Icon name="file" />
						{name}
						<small>{Math.ceil(size / 1024)} KB</small>
					</>
				)}
				{kind === "video" && <span>▶</span>}
				{loading && <span>…</span>}
			</button>
			{kind && (
				<dialog
					className="media-viewer"
					ref={dialog}
					aria-label={name}
					onClose={() => {
						setOriginal(undefined);
						setStream(undefined);
					}}
				>
					{stream && <video controls autoPlay playsInline poster={poster} src={stream.url} />}
					{original && full && <img src={full} alt={name} />}
					<footer>
						<button
							onClick={() =>
								run(async () => {
									if (stream) save(await stream.complete(), name);
									else if (original) save(original, name);
								})
							}
						>
							{t("common.download")}
						</button>
						<button onClick={() => dialog.current?.close()}>{t("common.close")}</button>
					</footer>
				</dialog>
			)}
		</>
	);
}
