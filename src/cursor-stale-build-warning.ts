import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionHandler, SessionStartEvent } from "@earendil-works/pi-coding-agent";

export const CURSOR_STALE_BUILD_WARNING =
	"pi-cursor-sdk changed on disk since pi loaded it, and /reload keeps running the old code. Quit pi and resume this session with pi -c to load the new version.";

export interface CursorStaleBuildWarningExtensionApi {
	on(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): void;
}

function readBuildIdentity(): string | undefined {
	try {
		const stats = statSync(fileURLToPath(import.meta.url), { bigint: true });
		return `${stats.ino}:${stats.mtimeNs}`;
	} catch {
		return undefined;
	}
}

const loadedBuildIdentity = readBuildIdentity();

export function registerCursorStaleBuildWarning(pi: CursorStaleBuildWarningExtensionApi): void {
	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "reload" || !ctx.hasUI || loadedBuildIdentity === undefined) return;
		if (readBuildIdentity() !== loadedBuildIdentity) ctx.ui.notify(CURSOR_STALE_BUILD_WARNING, "warning");
	});
}
