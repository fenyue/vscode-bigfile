/**
 * Slice window caps shared by the extension host (request clamp + serving) and
 * the webview (window sizing). protocol.ts is types-only by design, and the
 * duplicated literals drifted apart once — one module keeps both ends in
 * lockstep (T12b P1-15).
 */

/** Single slice request/window cap, in characters. The webview never asks for
 * more and the host never serves more from one slice reply. */
export const MAX_SLICE_CHARS = 262144;

/** Lower clamp for a webview-requested slice budget, in characters. */
export const MIN_SLICE_CHARS = 64;
