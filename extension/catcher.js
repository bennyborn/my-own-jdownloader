import { api, getCnlTarget, getSettings, withDevice } from './api.js'

// Intercepts browser downloads when enabled (opt-in via optional "downloads" permission)
// and forwards matching HTTP(S) URLs to JDownloader via /api/linkgrabber/add.

export const DEFAULT_CATCH_EXTENSIONS = [
  'zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst',
  'iso', 'img', 'dmg', 'pkg', 'nsp', 'xci', 'nsz', 'xcz', 'cia', '3ds', 'wbfs', 'rvz', 'chd', 'bin', 'cue', 'rom',
  'mkv', 'mp4', 'mov', 'avi', 'm4v', 'webm', 'flac', 'm4b', 'mp3', 'wav',
  'exe', 'msi', 'apk', 'deb', 'rpm', 'appimage', 'part', 'r00', 'r01'
]

export const CATCHER_DEFAULTS = {
  catchDownloads: false,
  catchAutoStart: true,
  catchMode: 'smart',
  catchMinSizeMB: 50,
  catchMinExtSizeMB: 5,
  catchExtensions: DEFAULT_CATCH_EXTENSIONS,
  catchExcludedDomains: [],
  catchSkipLocal: true,
  catchNotify: true
}

// How long the browser download stays on hold while the backend takes the link.
const SEND_TIMEOUT_MS = 20_000
let listenerAttached = false

export const getCatcherSettings = async () => {
  const stored = await chrome.storage.local.get(Object.keys(CATCHER_DEFAULTS))
  const s = { ...CATCHER_DEFAULTS, ...stored }
  s.catchDownloads = Boolean(s.catchDownloads)
  s.catchAutoStart = s.catchAutoStart !== false
  s.catchMode = s.catchMode === 'all' ? 'all' : 'smart'
  s.catchMinSizeMB = Math.max(0, Number(s.catchMinSizeMB) || 0)
  s.catchMinExtSizeMB = Math.max(0, Number(s.catchMinExtSizeMB) || 0)
  s.catchExtensions = Array.isArray(s.catchExtensions)
    ? s.catchExtensions.map((e) => String(e).trim().toLowerCase().replace(/^\./, '')).filter(Boolean)
    : DEFAULT_CATCH_EXTENSIONS
  s.catchExcludedDomains = Array.isArray(s.catchExcludedDomains)
    ? s.catchExcludedDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
    : []
  s.catchSkipLocal = s.catchSkipLocal !== false
  s.catchNotify = s.catchNotify !== false
  return s
}

const isLocalHost = (hostname) => {
  const h = (hostname || '').toLowerCase()
  if (!h) return true
  if (h === 'localhost' || h === '::1' || h === '[::1]' || h.endsWith('.local')) return true
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true
  const m = /^172\.(\d+)\./.exec(h)
  return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31)
}

const matchesDomainList = (hostname, list) => {
  const h = (hostname || '').toLowerCase()
  return list.some((entry) => h === entry || h.endsWith('.' + entry))
}

const hostOf = (url) => {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

const basename = (filepath) => (filepath ? filepath.split(/[\\/]/).pop() || '' : '')

const extractExtension = (filename, url) => {
  const name = basename(filename)
  const fromName = name.includes('.') ? name.split('.').pop().toLowerCase() : ''
  if (fromName && /^[a-z0-9]{1,10}$/.test(fromName)) return fromName
  try {
    const seg = new URL(url).pathname.split('/').pop() || ''
    const fromUrl = seg.includes('.') ? seg.split('.').pop().toLowerCase() : ''
    if (fromUrl && /^[a-z0-9]{1,10}$/.test(fromUrl)) return fromUrl
  } catch {
    /* ignore invalid URL */
  }
  return ''
}

const derivePackageName = (filename, url) => {
  let name = basename(filename)
  if (!name) {
    try {
      name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '')
    } catch {
      name = ''
    }
  }
  if (!name) return ''
  if (/\.part\d+\.(rar|zip|7z)$/i.test(name)) name = name.replace(/\.part\d+\.(rar|zip|7z)$/i, '')
  else if (/\.tar\.(gz|bz2|xz|zst)$/i.test(name)) name = name.replace(/\.tar\.(gz|bz2|xz|zst)$/i, '')
  else name = name.replace(/\.[a-z0-9]{1,10}$/i, '')
  return name.trim().slice(0, 200)
}

const formatBytes = (bytes) => {
  if (typeof bytes !== 'number' || bytes <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = bytes
  let idx = 0
  while (val >= 1000 && idx < units.length - 1) {
    val /= 1000
    idx++
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`
}

const shouldIntercept = (item, settings) => {
  if (!settings.catchDownloads) return false
  if (item.byExtensionId && item.byExtensionId === chrome.runtime.id) return false
  const rawUrl = item.finalUrl || item.url || ''
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (settings.catchSkipLocal && isLocalHost(parsed.hostname)) return false
  // The clicked address and the one after redirects (github.com serves releases from another host).
  if ([item.url, rawUrl].some((u) => matchesDomainList(hostOf(u), settings.catchExcludedDomains))) return false
  if (settings.catchMode === 'all') return true

  const size = typeof item.fileSize === 'number' ? item.fileSize : -1
  if (size > 0 && size >= settings.catchMinSizeMB * 1024 * 1024) return true

  const ext = extractExtension(item.filename, rawUrl)
  if (ext && settings.catchExtensions.includes(ext)) {
    return size <= 0 || size >= settings.catchMinExtSizeMB * 1024 * 1024
  }
  return false
}

const notify = (id, title, message, settings) => {
  if (!settings.catchNotify) return
  try {
    chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/icon128.png', title, message })
  } catch {
    /* ignore notification errors */
  }
}

// The browser download is only paused while the link goes to the backend, and cancelled once that has worked:
// if it fails, it carries on in the browser and nothing is lost.
const handleDownload = async (item, suggest) => {
  let paused = false
  let sent = false
  let settings
  const targetUrl = item.finalUrl || item.url || ''
  const displayName = basename(item.filename) || derivePackageName('', targetUrl) || targetUrl
  const entryId = `${Date.now()}-${item.id}`
  try {
    settings = await getCatcherSettings()
    if (!shouldIntercept(item, settings)) return suggest?.()

    // Fails for a download that is already complete (Firefox, small files); it is sent all the same.
    paused = await chrome.downloads.pause(item.id).then(() => true, () => false)
    const device = await getCnlTarget()
    await api(withDevice('/api/linkgrabber/add', device), {
      method: 'POST',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      body: JSON.stringify({
        links: targetUrl,
        packageName: derivePackageName(item.filename, targetUrl) || undefined,
        autostart: settings.catchAutoStart,
        autoExtract: false,
        deepDecrypt: false,
        overwritePackagizerRules: false
      })
    })
    sent = true
    await chrome.downloads.cancel(item.id).catch(() => {})
    await chrome.downloads.erase({ id: item.id }).catch(() => {})
    const sizeText = formatBytes(item.fileSize)
    const mode = settings.catchAutoStart ? 'Auto-started' : 'Added to LinkGrabber'
    notify(`catch-ok:${entryId}`, 'Download sent to JDownloader', `${displayName}${sizeText ? ` (${sizeText})` : ''} · ${mode}`, settings)
  } catch (err) {
    if (sent) return
    if (paused) await chrome.downloads.resume(item.id).catch(() => {})
    suggest?.()
    const msg = err instanceof Error ? err.message : String(err)
    if (settings) notify(`catch-err:${entryId}`, 'Could not send download to JDownloader', `${displayName}: ${msg}. It continues in the browser.`, settings)
  }
}

const attachListener = () => {
  if (listenerAttached || !chrome.downloads) return
  if (chrome.downloads.onDeterminingFilename) {
    chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
      void handleDownload(item, suggest)
      return true
    })
  } else if (chrome.downloads.onCreated) {
    chrome.downloads.onCreated.addListener((item) => {
      void handleDownload(item)
    })
  }
  listenerAttached = true
}

export const initCatcher = () => {
  attachListener()
  chrome.permissions?.onAdded?.addListener((perms) => {
    if (perms.permissions?.includes('downloads')) attachListener()
  })
}

export const handleCatcherNotificationClick = async (notificationId) => {
  if (!notificationId.startsWith('catch-ok:')) return
  const [{ backendUrl }, { catchAutoStart }] = await Promise.all([getSettings(), getCatcherSettings()])
  if (backendUrl) await chrome.tabs.create({ url: `${backendUrl}/#${catchAutoStart ? 'downloads' : 'linkgrabber'}` })
}
