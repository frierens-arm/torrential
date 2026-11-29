/**
 * Container classification shared by the HTTP layer and the phone UI.
 *
 * A container question ("can a phone play this inline?") is not the server's
 * business any more: the stream screen warns before the QR is scanned, and the
 * phone page decides whether to autoplay or lead with a player hand-off. Both
 * read the same rule from here.
 */

/**
 * Containers a mobile browser can actually demux. Most TV releases are MKV,
 * which neither iOS Safari nor Chrome on Android can play — handing the phone
 * an autoplaying <video> for one of those shows a black rectangle and no
 * explanation, which reads exactly like "the phone feature is broken".
 *
 * `.mov` counts as playable: it is ISO-BMFF like MP4, and Safari/Chrome both
 * handle H.264/AAC in it. A ProRes or PCM MOV fails at the phone, where the
 * page's error path hands it to VLC.
 */
const BROWSER_PLAYABLE = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogv'])

export function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  return dot < 0 ? '' : fileName.slice(dot)
}

/** True when a browser can be expected to play this file inline. */
export function browserPlayable(fileName: string): boolean {
  return BROWSER_PLAYABLE.has(extensionOf(fileName).toLowerCase())
}

/** Container label for warnings: `episode.mkv` → `MKV`. */
export function containerLabel(fileName: string): string {
  return extensionOf(fileName).replace(/^\./, '').toUpperCase()
}
