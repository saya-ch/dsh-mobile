import { webview } from '@kit.ArkWeb'
import { common } from '@kit.AbilityKit'
import { cryptoFramework } from '@kit.CryptoArchitectureKit'
import { fileIo, picker } from '@kit.CoreFileKit'
import {
  GatewayOrigin,
  isAllowedDownload,
  MAX_DOWNLOAD_BYTES,
  resolveDownloadFilename,
  resolveDownloadMimeType,
  sanitizeDownloadFilename,
  STALE_DOWNLOAD_AGE_MS,
} from '../security/GatewayPolicy'
import { ClientLog } from './ClientLog'

export type DownloadEventKind = 'STARTED' | 'SAVED' | 'CANCELLED' | 'FAILED' | 'TOO_LARGE' | 'BLOCKED'

export interface ActiveDownload {
  guid: string
  filename: string
  mimeType: string
  stagedPath: string
}

const STAGING_SUBDIR: string = 'dsh-downloads'
const STAGING_PREFIX: string = 'dsh-dl-'
const STAGING_SUFFIX: string = '.tmp'
const MAX_STAGING_PATH_BYTES: number = 255
let fallbackStagingCounter: number = 0

function stagingBytesToHex(bytes: Uint8Array): string {
  const alphabet: string = '0123456789abcdef'
  let out: string = ''
  for (let index: number = 0; index < bytes.length; index++) {
    const value: number = bytes[index]
    out += alphabet[value >>> 4] + alphabet[value & 15]
  }
  return out
}

/**
 * Same-origin bounded ArkWeb download staging and DocumentViewPicker save helper.
 * Uses short temporary filenames inside cacheDir to satisfy ArkWeb path-length limits.
 */
export class DownloadManager {
  private readonly context: common.UIAbilityContext
  private readonly stagingDir: string
  private readonly origin: GatewayOrigin
  private readonly onEvent: (kind: DownloadEventKind, filename: string) => void
  private readonly activeDownloads: Map<string, ActiveDownload> = new Map<string, ActiveDownload>()
  private readonly activeItems: Map<string, webview.WebDownloadItem> = new Map<string, webview.WebDownloadItem>()

  constructor(
    context: common.UIAbilityContext,
    origin: GatewayOrigin,
    onEvent: (kind: DownloadEventKind, filename: string) => void,
  ) {
    this.context = context
    this.stagingDir = context.cacheDir + '/' + STAGING_SUBDIR
    this.origin = origin
    this.onEvent = onEvent
  }

  static createStagingId(): string {
    try {
      const randomBytes: Uint8Array = cryptoFramework.createRandom().generateRandomSync(8).data
      return stagingBytesToHex(randomBytes)
    } catch (_) {
      fallbackStagingCounter += 1
      return Date.now().toString(16) + '-' + String(fallbackStagingCounter)
    }
  }

  static ensureStagingDir(cacheDir: string): string {
    const dir: string = cacheDir + '/' + STAGING_SUBDIR
    try {
      if (!fileIo.accessSync(dir)) {
        fileIo.mkdirSync(dir, true)
      }
    } catch (_) {
      try {
        fileIo.mkdirSync(dir, true)
      } catch (_) {
        // Callers surface IO failures during staged write/start.
      }
    }
    return dir
  }

  static cleanupStaleFiles(cacheDir: string): void {
    const dir: string = cacheDir + '/' + STAGING_SUBDIR
    try {
      if (!fileIo.accessSync(dir)) return
      const entries: string[] = fileIo.listFileSync(dir)
      const nowMs: number = Date.now()
      for (const name of entries) {
        if (!name.startsWith(STAGING_PREFIX) && !name.startsWith('dsh-save-')) continue
        if (!name.endsWith(STAGING_SUFFIX)) continue
        const fullPath: string = dir + '/' + name
        try {
          const stat: fileIo.Stat = fileIo.statSync(fullPath)
          const modifiedMs: number = stat.mtime * 1000
          if (nowMs - modifiedMs > STALE_DOWNLOAD_AGE_MS) {
            fileIo.unlinkSync(fullPath)
          }
        } catch (_) {
          // Skip files that vanish or cannot be stat'd.
        }
      }
    } catch (_) {
      // Cache cleanup failure never blocks startup.
    }
  }

  static unlinkQuietly(path: string): void {
    if (path.length === 0) return
    try {
      if (fileIo.accessSync(path)) {
        fileIo.unlinkSync(path)
      }
    } catch (_) {
      // Ignore missing or already-removed staging files.
    }
  }

  /** Shared DocumentViewPicker save helper reused by both ArkWeb downloads and bridge files.save.finish. */
  static async saveStagedTransfer(
    context: common.UIAbilityContext,
    stagedPath: string,
    filename: string,
    _mimeType: string,
    maxBytes: number = MAX_DOWNLOAD_BYTES,
  ): Promise<DownloadEventKind> {
    const safeName: string = sanitizeDownloadFilename(filename)
    try {
      if (!fileIo.accessSync(stagedPath)) return 'FAILED'
      const stat: fileIo.Stat = fileIo.statSync(stagedPath)
      if (stat.size > maxBytes) {
        return 'TOO_LARGE'
      }
      const docPicker: picker.DocumentViewPicker = new picker.DocumentViewPicker(context)
      const saveOptions: picker.DocumentSaveOptions = {
        newFileNames: [safeName],
      }
      const uris: string[] = await docPicker.save(saveOptions)
      if (uris.length === 0 || uris[0].length === 0) {
        return 'CANCELLED'
      }
      const destUri: string = uris[0]
      let srcFile: fileIo.File | null = null
      let dstFile: fileIo.File | null = null
      try {
        srcFile = fileIo.openSync(stagedPath, fileIo.OpenMode.READ_ONLY)
        dstFile = fileIo.openSync(destUri, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC)
        fileIo.copyFileSync(srcFile.fd, dstFile.fd)
        return 'SAVED'
      } finally {
        if (srcFile !== null) {
          try {
            fileIo.closeSync(srcFile)
          } catch (_) {
            // Ignore close error.
          }
        }
        if (dstFile !== null) {
          try {
            fileIo.closeSync(dstFile)
          } catch (_) {
            // Ignore close error.
          }
        }
      }
    } catch (_) {
      ClientLog.warn('download', 'Failed saving staged file via document picker')
      return 'FAILED'
    } finally {
      DownloadManager.unlinkQuietly(stagedPath)
    }
  }

  attach(delegate: webview.WebDownloadDelegate): void {
    delegate.onBeforeDownload((item: webview.WebDownloadItem) => {
      this.handleBeforeDownload(item)
    })
    delegate.onDownloadUpdated((item: webview.WebDownloadItem) => {
      this.handleDownloadUpdated(item)
    })
    delegate.onDownloadFinish((item: webview.WebDownloadItem) => {
      this.handleDownloadFinish(item)
    })
    delegate.onDownloadFailed((item: webview.WebDownloadItem) => {
      this.handleDownloadFailed(item)
    })
  }

  dispose(): void {
    this.activeItems.forEach((item: webview.WebDownloadItem) => {
      try {
        item.cancel()
      } catch (_) {
        // Ignore cancel failure during teardown.
      }
    })
    this.activeItems.clear()
    this.activeDownloads.forEach((record: ActiveDownload) => {
      DownloadManager.unlinkQuietly(record.stagedPath)
    })
    this.activeDownloads.clear()
  }

  private nextStagingPath(): string {
    DownloadManager.ensureStagingDir(this.context.cacheDir)
    return this.stagingDir + '/' + STAGING_PREFIX + DownloadManager.createStagingId() + STAGING_SUFFIX
  }

  private handleBeforeDownload(item: webview.WebDownloadItem): void {
    let url: string = ''
    let guid: string = ''
    let suggested: string = ''
    let reportedMime: string = ''
    let totalBytes: number = 0
    try {
      url = item.getUrl()
      guid = item.getGuid()
      suggested = item.getSuggestedFileName()
      reportedMime = item.getMimeType()
      totalBytes = item.getTotalBytes()
    } catch (_) {
      try {
        item.cancel()
      } catch (_) {
        // Ignore cancel failure.
      }
      this.onEvent('FAILED', 'download')
      return
    }

    const fallbackName: string = suggested.trim().length > 0
      ? sanitizeDownloadFilename(suggested)
      : resolveDownloadFilename(url, null)

    if (!isAllowedDownload(this.origin, url)) {
      ClientLog.warn('download', 'Blocked disallowed download target')
      try {
        item.cancel()
      } catch (_) {
        // Ignore cancel failure.
      }
      this.onEvent('BLOCKED', fallbackName)
      return
    }

    if (totalBytes > MAX_DOWNLOAD_BYTES) {
      ClientLog.warn('download', 'Rejected download exceeding size limit')
      try {
        item.cancel()
      } catch (_) {
        // Ignore cancel failure.
      }
      this.onEvent('TOO_LARGE', fallbackName)
      return
    }

    const stagedPath: string = this.nextStagingPath()
    if (stagedPath.length > MAX_STAGING_PATH_BYTES) {
      try {
        item.cancel()
      } catch (_) {
        // Ignore cancel failure.
      }
      this.onEvent('FAILED', fallbackName)
      return
    }

    const mimeType: string = resolveDownloadMimeType(fallbackName, reportedMime.length > 0 ? reportedMime : null)
    try {
      item.start(stagedPath)
      const previous: ActiveDownload | undefined = this.activeDownloads.get(guid)
      if (previous !== undefined) {
        DownloadManager.unlinkQuietly(previous.stagedPath)
      }
      this.activeDownloads.set(guid, {
        guid,
        filename: fallbackName,
        mimeType,
        stagedPath,
      })
      this.activeItems.set(guid, item)
      this.onEvent('STARTED', fallbackName)
    } catch (_) {
      DownloadManager.unlinkQuietly(stagedPath)
      try {
        item.cancel()
      } catch (_) {
        // Ignore cancel failure.
      }
      this.onEvent('FAILED', fallbackName)
    }
  }

  private handleDownloadUpdated(item: webview.WebDownloadItem): void {
    try {
      const guid: string = item.getGuid()
      const record: ActiveDownload | undefined = this.activeDownloads.get(guid)
      if (record === undefined) return
      if (item.getReceivedBytes() > MAX_DOWNLOAD_BYTES) {
        this.activeDownloads.delete(guid)
        this.activeItems.delete(guid)
        try {
          item.cancel()
        } catch (_) {
          // Ignore cancel failure.
        }
        DownloadManager.unlinkQuietly(record.stagedPath)
        this.onEvent('TOO_LARGE', record.filename)
      }
    } catch (_) {
      // Ignore transient progress inspection errors.
    }
  }

  private handleDownloadFinish(item: webview.WebDownloadItem): void {
    let guid: string = ''
    try {
      guid = item.getGuid()
    } catch (_) {
      this.onEvent('FAILED', 'download')
      return
    }
    const record: ActiveDownload | undefined = this.activeDownloads.get(guid)
    if (record === undefined) return
    this.activeDownloads.delete(guid)
    this.activeItems.delete(guid)
    DownloadManager.saveStagedTransfer(this.context, record.stagedPath, record.filename, record.mimeType)
      .then((outcome: DownloadEventKind) => {
        this.onEvent(outcome, record.filename)
      })
      .catch(() => {
        this.onEvent('FAILED', record.filename)
      })
  }

  private handleDownloadFailed(item: webview.WebDownloadItem): void {
    let guid: string = ''
    try {
      guid = item.getGuid()
    } catch (_) {
      this.onEvent('FAILED', 'download')
      return
    }
    const record: ActiveDownload | undefined = this.activeDownloads.get(guid)
    if (record === undefined) {
      this.onEvent('FAILED', 'download')
      return
    }
    this.activeDownloads.delete(guid)
    this.activeItems.delete(guid)
    DownloadManager.unlinkQuietly(record.stagedPath)
    this.onEvent('FAILED', record.filename)
  }
}
