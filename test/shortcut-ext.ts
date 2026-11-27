// Test-only extension: a no-op alt+q shortcut, so the harness can check st.xkeys.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerShortcut("alt+q", { description: "editor-hints test shortcut", handler: () => {} });
}
