import { escHtml as esc } from "/assets/markdown.js";

const ICON_ATTR =
  'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"';

export const MEDIA_ICONS = {
  image: `<svg width="14" height="14" ${ICON_ATTR}><rect x="3" y="3" width="18" height="18" rx="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>`,
  video: `<svg width="14" height="14" ${ICON_ATTR}><rect x="2" y="5" width="15" height="14" rx="2"></rect><polygon points="23 7 17 12 23 17 23 7"></polygon></svg>`,
  audio: `<svg width="14" height="14" ${ICON_ATTR}><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`,
};

const activeImageLoads = new Map();
const imageBlobCache = new Map(); // targetUrl -> { blobUrl, meta }
const MAX_IMAGE_BLOB_CACHE = 12;

function getCachedImageBlob(targetUrl) {
  if (!targetUrl || !imageBlobCache.has(targetUrl)) return null;
  const entry = imageBlobCache.get(targetUrl);
  imageBlobCache.delete(targetUrl);
  imageBlobCache.set(targetUrl, entry);
  return entry;
}

function putCachedImageBlob(targetUrl, entry) {
  if (!targetUrl || !entry?.blobUrl) return;
  if (imageBlobCache.has(targetUrl)) {
    const prev = imageBlobCache.get(targetUrl);
    if (prev?.blobUrl && prev.blobUrl !== entry.blobUrl) {
      try {
        URL.revokeObjectURL(prev.blobUrl);
      } catch {}
    }
    imageBlobCache.delete(targetUrl);
  }
  imageBlobCache.set(targetUrl, entry);
  while (imageBlobCache.size > MAX_IMAGE_BLOB_CACHE) {
    const oldestKey = imageBlobCache.keys().next().value;
    if (!oldestKey) break;
    const evicted = imageBlobCache.get(oldestKey);
    imageBlobCache.delete(oldestKey);
    if (evicted?.blobUrl) {
      try {
        URL.revokeObjectURL(evicted.blobUrl);
      } catch {}
    }
  }
}

function formatShortType(mime, fileName) {
  const m = String(mime || "").toLowerCase();
  if (m === "image/png") return "PNG";
  if (m === "image/jpeg" || m === "image/jpg") return "JPG";
  if (m === "image/webp") return "WEBP";
  if (m === "image/gif") return "GIF";
  if (m === "image/svg+xml") return "SVG";
  if (m === "image/bmp") return "BMP";
  if (m === "image/x-icon") return "ICO";
  const dot = String(fileName || "").lastIndexOf(".");
  if (dot >= 0 && dot < String(fileName).length - 1) {
    return String(fileName).slice(dot + 1).toUpperCase();
  }
  return "IMG";
}

function formatTemplate(tpl, vars) {
  let out = String(tpl || "");
  for (const [k, v] of Object.entries(vars || {})) {
    out = out.replaceAll(`{${k}}`, String(v ?? ""));
  }
  return out;
}

/**
 * Resolve an appropriate icon for a workspace file-list entry.
 */
export function renderWorkspaceEntryIcon(ent, defaultIcons) {
  if (ent.kind === "dir") return defaultIcons.folder;
  if (ent.mediaKind === "image") return MEDIA_ICONS.image;
  if (ent.mediaKind === "video" || ent.mediaKind === "unsupported_media") return MEDIA_ICONS.video;
  if (ent.mediaKind === "audio") return MEDIA_ICONS.audio;
  return defaultIcons.fileRead;
}

/**
 * Release all cached object URLs and cancel any pending media fetches.
 */
export function disposeWorkspaceMediaState(file) {
  for (const ctrl of activeImageLoads.values()) {
    try {
      ctrl.abort();
    } catch {}
  }
  activeImageLoads.clear();

  if (file?.mediaState) {
    file.mediaState.loading = false;
  }
}

/**
 * Initialize media preview state for an opened file and kick off image fetch if needed.
 */
export function initWorkspaceMediaPreview(file, { onUpdate } = {}) {
  disposeWorkspaceMediaState(null);
  if (!file) return;
  if (file.kind === "image") {
    const p2pFetch = typeof globalThis.__lmcpP2pFetch === "function" ? globalThis.__lmcpP2pFetch : null;
    const mobileFetch = typeof globalThis.__lmcpMobileFetch === "function" ? globalThis.__lmcpMobileFetch : null;
    const canDirectImg = Boolean(!p2pFetch && !mobileFetch && !file.willTranscodePreview && file.previewUrl);
    file.mediaState = {
      mode: "preview",
      loading: !canDirectImg,
      error: "",
      previewBlobUrl: "",
      rawBlobUrl: "",
      previewFormat: canDirectImg ? formatShortType(file.mime, file.name).toLowerCase() : "",
      previewSize: canDirectImg ? Number(file.size || 0) : 0,
      originalSize: Number(file.size || 0),
      originalType: String(file.mime || ""),
      previewWidth: 0,
      previewHeight: 0,
      originalWidth: 0,
      originalHeight: 0,
      cacheStatus: canDirectImg ? "DIRECT" : "",
    };
    if (canDirectImg) {
      onUpdate?.();
    } else {
      void fetchImageChannel(file, "preview", { onUpdate });
    }
  } else if (file.kind === "video" || file.kind === "audio") {
    file.mediaState = {
      playbackError: false,
    };
  }
}

/**
 * Fetch either the lightweight preview channel or the original raw image channel.
 */
export async function fetchImageChannel(file, mode, { onUpdate } = {}) {
  if (!file || file.kind !== "image") return;
  const ms = file.mediaState || {};
  file.mediaState = ms;
  ms.mode = mode === "raw" ? "raw" : "preview";
  ms.error = "";

  const existingUrl = ms.mode === "raw" ? ms.rawBlobUrl : ms.previewBlobUrl;
  if (existingUrl) {
    ms.loading = false;
    onUpdate?.();
    return;
  }

  const targetUrl = ms.mode === "raw" ? file.rawUrl || file.previewUrl : file.previewUrl;
  if (!targetUrl) {
    ms.loading = false;
    ms.error = "Missing preview URL";
    onUpdate?.();
    return;
  }

  const cached = getCachedImageBlob(targetUrl);
  if (cached?.blobUrl) {
    const meta = cached.meta || {};
    if (meta.originalSize > 0) ms.originalSize = meta.originalSize;
    if (meta.originalType) ms.originalType = meta.originalType;
    if (ms.mode === "preview") {
      ms.previewBlobUrl = cached.blobUrl;
      ms.previewFormat = meta.previewFormat || ms.previewFormat;
      if (meta.previewSize > 0) ms.previewSize = meta.previewSize;
      if (meta.previewWidth > 0 && meta.previewHeight > 0) {
        ms.previewWidth = meta.previewWidth;
        ms.previewHeight = meta.previewHeight;
      }
      if (meta.originalWidth > 0 && meta.originalHeight > 0) {
        ms.originalWidth = meta.originalWidth;
        ms.originalHeight = meta.originalHeight;
      }
      ms.cacheStatus = "MEM";
    } else {
      ms.rawBlobUrl = cached.blobUrl;
    }
    ms.loading = false;
    ms.error = "";
    onUpdate?.();
    return;
  }

  const reqKey = `${file.path}:${ms.mode}`;
  if (activeImageLoads.has(reqKey)) return;

  const ctrl = new AbortController();
  activeImageLoads.set(reqKey, ctrl);
  ms.loading = true;
  onUpdate?.();

  try {
    const p2pFetch = typeof globalThis.__lmcpP2pFetch === "function" ? globalThis.__lmcpP2pFetch : null;
    const mobileFetch = typeof globalThis.__lmcpMobileFetch === "function" ? globalThis.__lmcpMobileFetch : null;
    const fetchImpl = p2pFetch || mobileFetch;
    const res = fetchImpl
      ? await fetchImpl(targetUrl, { signal: ctrl.signal })
      : await fetch(targetUrl, {
          credentials: "same-origin",
          signal: ctrl.signal,
        });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const origSizeHdr = Number(res.headers.get("x-original-size") || 0);
    const origTypeHdr = String(res.headers.get("x-original-type") || "");
    const previewFmtHdr = String(res.headers.get("x-preview-format") || "").toLowerCase();
    const previewSizeHdr = Number(res.headers.get("x-preview-size") || 0);
    const pwHdr = Number(res.headers.get("x-preview-width") || 0);
    const phHdr = Number(res.headers.get("x-preview-height") || 0);
    const owHdr = Number(res.headers.get("x-original-width") || 0);
    const ohHdr = Number(res.headers.get("x-original-height") || 0);
    const cacheHdr = String(res.headers.get("x-cache-status") || "");

    const blob = await res.blob();
    if (ctrl.signal.aborted) return;

    const blobUrl = URL.createObjectURL(blob);

    if (origSizeHdr > 0) ms.originalSize = origSizeHdr;
    if (origTypeHdr) ms.originalType = origTypeHdr;
    if (ms.mode === "preview") {
      ms.previewBlobUrl = blobUrl;
      ms.previewFormat = previewFmtHdr || formatShortType(blob.type || file.mime, file.name).toLowerCase();
      ms.previewSize = previewSizeHdr > 0 ? previewSizeHdr : blob.size;
      if (pwHdr > 0 && phHdr > 0) {
        ms.previewWidth = pwHdr;
        ms.previewHeight = phHdr;
      }
      if (owHdr > 0 && ohHdr > 0) {
        ms.originalWidth = owHdr;
        ms.originalHeight = ohHdr;
      }
      ms.cacheStatus = cacheHdr;
    } else {
      ms.rawBlobUrl = blobUrl;
      if (origSizeHdr <= 0 && blob.size > 0) ms.originalSize = blob.size;
    }
    putCachedImageBlob(targetUrl, {
      blobUrl,
      meta: {
        originalSize: ms.originalSize,
        originalType: ms.originalType,
        previewFormat: ms.previewFormat,
        previewSize: ms.previewSize,
        previewWidth: ms.previewWidth,
        previewHeight: ms.previewHeight,
        originalWidth: ms.originalWidth,
        originalHeight: ms.originalHeight,
      },
    });
    ms.loading = false;
    ms.error = "";
    onUpdate?.();
  } catch (err) {
    if (ctrl.signal.aborted) return;
    ms.loading = false;
    ms.error = err?.message || "Failed to load image";
    onUpdate?.();
  } finally {
    activeImageLoads.delete(reqKey);
  }
}

/**
 * Toggle between WebP preview and full original image.
 */
export function toggleImagePreviewChannel(file, { onUpdate } = {}) {
  if (!file || file.kind !== "image" || !file.mediaState) return;
  const nextMode = file.mediaState.mode === "raw" ? "preview" : "raw";
  void fetchImageChannel(file, nextMode, { onUpdate });
}

/**
 * Compute compact header metadata and controls for media previews (single-row IDE header).
 */
export function getWorkspaceMediaHeaderMeta(file, { wb, formatBytes }) {
  if (!file) return null;
  const resolveUrl = typeof globalThis.__lmcpResolveApiUrl === "function" ? globalThis.__lmcpResolveApiUrl : (u) => u;
  const downloadUrl = resolveUrl(file.downloadUrl);

  if (file.kind === "image") {
    const ms = file.mediaState || {};
    const mode = ms.mode === "raw" ? "raw" : "preview";
    const origFmt = formatShortType(ms.originalType || file.mime, file.name);
    const origSize = formatBytes(ms.originalSize || file.size || 0);
    const previewSizeNum = Number(ms.previewSize || 0);
    const previewSize = previewSizeNum > 0 ? formatBytes(previewSizeNum) : "";
    const isWebpPreview = ms.previewFormat === "webp";
    const canToggleRaw = Boolean(file.rawUrl && (isWebpPreview || file.willTranscodePreview || mode === "raw"));

    let fullSummary = `${origFmt} · ${origSize}`;
    let compactBadge = `${origFmt} · ${origSize}`;
    if (mode === "preview" && isWebpPreview && previewSize) {
      fullSummary = formatTemplate(
        wb.filesPreviewWebpLabel || "WebP {previewSize} · Original {origFmt} {origSize}",
        { previewSize, origFmt, origSize }
      );
      if (ms.previewWidth > 0 && ms.previewHeight > 0) {
        fullSummary += ` (${ms.previewWidth}x${ms.previewHeight})`;
      }
      compactBadge = `WEBP · ${previewSize}`;
    } else if (mode === "raw") {
      fullSummary = formatTemplate(wb.filesOriginalLabel || "Original {origFmt} {origSize}", {
        origFmt,
        origSize,
      });
      if (ms.originalWidth > 0 && ms.originalHeight > 0) {
        fullSummary += ` (${ms.originalWidth}x${ms.originalHeight})`;
      }
    }

    return {
      compactBadge,
      fullSummary,
      canToggleRaw,
      mode,
      loading: Boolean(ms.loading),
      downloadUrl,
      downloadLabel: wb.filesDownloadOriginal || wb.filesDownload || "Download Original",
      toggleLabel:
        mode === "raw"
          ? wb.filesViewPreview || "WebP Preview"
          : wb.filesViewOriginal || "View Original",
    };
  }

  if (file.kind === "video" || file.kind === "audio") {
    const extFmt = formatShortType(file.mime, file.name);
    const sizeText = formatBytes(file.size || 0);
    const badge = `${extFmt} · ${sizeText}`;
    return {
      compactBadge: badge,
      fullSummary: badge,
      canToggleRaw: false,
      mode: "stream",
      loading: false,
      downloadUrl,
      downloadLabel: wb.filesDownload || wb.filesDownloadOriginal || "Download File",
      toggleLabel: "",
    };
  }

  return null;
}

/**
 * Render the body and comparison toolbar for image, video, audio, or unsupported media files.
 */
export function renderWorkspaceMediaBody(file, { wb, icons, formatBytes, hideBar = false }) {
  if (!file) return "";
  const resolveUrl = typeof globalThis.__lmcpResolveApiUrl === "function" ? globalThis.__lmcpResolveApiUrl : (u) => u;
  const downloadUrl = resolveUrl(file.downloadUrl);
  const streamUrl = resolveUrl(file.streamUrl);
  const previewUrl = resolveUrl(file.previewUrl);
  const rawUrl = resolveUrl(file.rawUrl);

  if (file.kind === "image") {
    const ms = file.mediaState || {};
    const mode = ms.mode === "raw" ? "raw" : "preview";
    const meta = getWorkspaceMediaHeaderMeta(file, { wb, formatBytes });
    const summaryText = meta?.fullSummary || "";
    const canToggleRaw = Boolean(meta?.canToggleRaw);

    const activeSrc = mode === "raw" ? ms.rawBlobUrl : ms.previewBlobUrl;
    const loadingText =
      mode === "raw"
        ? wb.filesRawLoading || "Loading original..."
        : wb.filesImageLoading || "Loading preview...";

    let stageHtml = "";
    if (ms.loading && !activeSrc) {
      stageHtml = `
        <div class="skel-wb-media-stage" aria-busy="true" aria-label="${esc(loadingText)}">
          <div class="lmcp-skel skel-wb-media-box"></div>
          <div class="skel-wb-media-caption">${esc(loadingText)}</div>
        </div>
      `;
    } else if (ms.error && !activeSrc) {
      stageHtml = `
        <div class="wb-download-card" style="width:100%;max-width:440px;">
          <div style="font-weight:600;word-break:break-all;">${esc(file.name)}</div>
          <div class="field-hint">${esc(ms.error)}</div>
          <div>
            <a class="btn btn-gold" href="${esc(downloadUrl)}" download="${esc(file.name)}">
              ${icons.download}
              <span>${esc(wb.filesDownloadOriginal || wb.filesDownload || "Download Original")}</span>
            </a>
          </div>
        </div>
      `;
    } else {
      const imgSrc = activeSrc || (mode === "raw" ? rawUrl : previewUrl);
      stageHtml = `
        <div class="wb-image-checker">
          <img src="${esc(imgSrc)}" alt="${esc(file.name)}" decoding="async" />
        </div>
      `;
    }

    const mediaBarHtml = hideBar
      ? ""
      : `
      <div class="wb-media-bar" id="wb-media-bar">
        <span class="wb-media-stats">${esc(summaryText)}</span>
        <div class="wb-media-actions">
          ${
            canToggleRaw
              ? `<button type="button" class="btn btn-compact${mode === "raw" ? " btn-gold" : ""}" data-action="file-toggle-raw" ${ms.loading ? "disabled" : ""}>${esc(mode === "raw" ? wb.filesViewPreview || "WebP Preview" : wb.filesViewOriginal || "View Original")}</button>`
              : ""
          }
          <a class="btn btn-compact" href="${esc(downloadUrl)}" download="${esc(file.name)}">
            ${icons.download}
            <span>${esc(wb.filesDownloadOriginal || wb.filesDownload || "Download Original")}</span>
          </a>
        </div>
      </div>
    `;

    return `
      ${mediaBarHtml}
      <div class="wb-image-wrap" id="wb-media-stage">
        ${stageHtml}
      </div>
    `;
  }

  if (file.kind === "video" || file.kind === "audio") {
    const extFmt = formatShortType(file.mime, file.name);
    const sizeText = formatBytes(file.size || 0);
    const ms = file.mediaState || {};
    const downloadLabel = wb.filesDownload || wb.filesDownloadOriginal || "Download File";

    if (ms.playbackError) {
      const errBarHtml = hideBar
        ? ""
        : `
        <div class="wb-media-bar" id="wb-media-bar">
          <span class="wb-media-stats">${esc(`${extFmt} · ${sizeText}`)}</span>
          <div class="wb-media-actions">
            <a class="btn btn-gold btn-compact" href="${esc(downloadUrl)}" download="${esc(file.name)}">
              ${icons.download}
              <span>${esc(downloadLabel)}</span>
            </a>
          </div>
        </div>
      `;
      return `
        ${errBarHtml}
        <div class="wb-scroll">
          <div class="wb-download-card">
            <div style="font-weight:600;word-break:break-all;">${esc(file.name)}</div>
            <div class="wb-file-meta">${esc(`${extFmt} · ${sizeText}`)}</div>
            <div class="field-hint">${esc(wb.filesMediaPlaybackError || "Browser playback failed; download the original file instead.")}</div>
            <div>
              <a class="btn btn-gold" href="${esc(downloadUrl)}" download="${esc(file.name)}">
                ${icons.download}
                <span>${esc(downloadLabel)}</span>
              </a>
            </div>
          </div>
        </div>
      `;
    }

    const playerHtml =
      file.kind === "video"
        ? `
          <div class="wb-media-stage" id="wb-media-stage">
            <video
              class="wb-video-player"
              controls
              preload="metadata"
              playsinline
              src="${esc(streamUrl)}"
              data-media-player="video"
            ></video>
          </div>
        `
        : `
          <div class="wb-media-stage" id="wb-media-stage">
            <div class="wb-audio-card">
              <div class="wb-audio-header">
                <span class="wb-audio-icon">${MEDIA_ICONS.audio}</span>
                <div class="wb-audio-meta">
                  <div class="wb-audio-title">${esc(file.name)}</div>
                  <div class="wb-file-meta">${esc(`${extFmt} · ${sizeText}`)}</div>
                </div>
              </div>
              <audio
                class="wb-audio-player"
                controls
                preload="metadata"
                src="${esc(streamUrl)}"
                data-media-player="audio"
              ></audio>
            </div>
          </div>
        `;

    const mediaBarHtml = hideBar
      ? ""
      : `
      <div class="wb-media-bar" id="wb-media-bar">
        <span class="wb-media-stats">${esc(`${extFmt} · ${sizeText}`)}</span>
        <div class="wb-media-actions">
          <a class="btn btn-compact" href="${esc(downloadUrl)}" download="${esc(file.name)}">
            ${icons.download}
            <span>${esc(downloadLabel)}</span>
          </a>
        </div>
      </div>
    `;

    return `
      ${mediaBarHtml}
      ${playerHtml}
    `;
  }

  return "";
}
