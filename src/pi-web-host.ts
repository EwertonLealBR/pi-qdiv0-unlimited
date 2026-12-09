/**
 * PI WEB host detection for this package.
 *
 * PI WEB's daemon deliberately shadows `registerVirtualModel`/`unregisterVirtualModel`
 * on the shared model runtime with throwing stubs (`globalProviderPolicy.js`):
 * virtual-model routers close over session-bound extension context, which cannot
 * be shared across sessions. The throw is not observable inside the extension
 * factory — pi queues factory-time calls and only surfaces the rejection when
 * the runner binds — so detection must come from the host's documented marker:
 * `PI_WEB_SESSION=1` is set by the session daemon for itself and every nested
 * process (pi-web docs/config.md, "Runtime environment").
 */

/** Whether the current process runs under a PI WEB session daemon. */
export function isPiWebHost(): boolean {
	return process.env.PI_WEB_SESSION === "1";
}
