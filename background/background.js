import '../shared/imageMetadataCore.js';
import { createRefererRequestBroker } from '../shared/refererRequests.js';
import { createTabStateManager } from "./stateManager.js";
import { createComicPaginationJobManager } from "./comicPaginationJobs.js";
import { createDirectDownloadJobManager } from "./directDownloadJobs.js";
import { annotateComicPageImages } from "../shared/comicCore.js";
import {
  buildRefererModifyRule,
  normalizeDnrHostname,
  normalizeRefererOrigin,
  normalizeRefererTabOwners,
  reconcileRefererRuleSet,
  removeRefererTabOwner,
  serializeRefererTabOwners,
  setRefererTabOwner
} from "../shared/dnrCore.js";
import {
  DEFAULT_ZIP_PART_PRESET,
  formatFromUrl,
  inspectImagePayload,
  isTextErrorPayload,
  mimeFromFormat,
  normalizeZipPartOptions,
  resolveImagePayloadExtension,
  shouldConvertImageToJpg
} from "../shared/zipCore.js";
import { shouldResetForUrlOnlyNavigation } from "../shared/navigationCore.js";

const MSG = {
  SCAN: "SCAN",
  SCAN_IMAGES: "SCAN_IMAGES",
  INCREMENTAL_SCAN: "INCREMENTAL_SCAN",
  IMAGES_UPDATED: "IMAGES_UPDATED",
  AUTO_SCROLL_STATE_CHANGED: "AUTO_SCROLL_STATE_CHANGED",
  GET_IMAGES: "GET_IMAGES",
  TOGGLE_SELECT: "TOGGLE_SELECT",
  SET_SELECTION: "SET_SELECTION",
  SET_HIDDEN_IMAGES: "SET_HIDDEN_IMAGES",
  GET_SELECTED: "GET_SELECTED",
  GET_STATS: "GET_STATS",
  DOWNLOAD: "DOWNLOAD",
  DOWNLOAD_BATCH: "DOWNLOAD_BATCH",
  GET_DOWNLOAD_STATUS: "GET_DOWNLOAD_STATUS",
  COPY_TO_CLIPBOARD: "COPY_TO_CLIPBOARD",
  SET_CONFIG: "SET_CONFIG",
  GET_CONFIG: "GET_CONFIG",
  GET_COMIC_SEQUENCE: "GET_COMIC_SEQUENCE",
  GET_COMIC_PAGINATION: "GET_COMIC_PAGINATION",
  LOAD_COMIC_PAGINATION_PAGES: "LOAD_COMIC_PAGINATION_PAGES",
  CANCEL_COMIC_PAGINATION: "CANCEL_COMIC_PAGINATION",
  TOGGLE_RIGHT_CLICK: "TOGGLE_RIGHT_CLICK",
  START_AUTO_SCAN: "START_AUTO_SCAN",
  STOP_AUTO_SCAN: "STOP_AUTO_SCAN",
  START_AUTO_SCROLL: "START_AUTO_SCROLL",
  STOP_AUTO_SCROLL: "STOP_AUTO_SCROLL",
  AUTO_SCROLL_STOPPED: "AUTO_SCROLL_STOPPED",
  FOCUS_SOURCE_TAB_AND_START_AUTO_SCROLL: "FOCUS_SOURCE_TAB_AND_START_AUTO_SCROLL",
  DOWNLOAD_PROGRESS: "DOWNLOAD_PROGRESS",
  COPY_IMAGE_DATA_URL: "COPY_IMAGE_DATA_URL",
  PROBE_IMAGE_DIMENSIONS: "PROBE_IMAGE_DIMENSIONS",
  GET_IMAGE_PREVIEW: "GET_IMAGE_PREVIEW",
  UPDATE_IMAGE_METADATA: "UPDATE_IMAGE_METADATA",
  OPEN_DOWNLOAD_DIRECTORY: "OPEN_DOWNLOAD_DIRECTORY",
  OPEN_SOURCE_URL: "OPEN_SOURCE_URL",
  CLEAR_IMAGES: "CLEAR_IMAGES",
  CLEAR_RUNTIME_CACHE: "CLEAR_RUNTIME_CACHE",
  OFFSCREEN_ZIP_START: "OFFSCREEN_ZIP_START",
  OFFSCREEN_ZIP_PROGRESS: "OFFSCREEN_ZIP_PROGRESS",
  OFFSCREEN_ZIP_PART_READY: "OFFSCREEN_ZIP_PART_READY",
  OFFSCREEN_ZIP_PART_DONE: "OFFSCREEN_ZIP_PART_DONE",
  OFFSCREEN_ZIP_DONE: "OFFSCREEN_ZIP_DONE",
  OFFSCREEN_ZIP_STATUS: "OFFSCREEN_ZIP_STATUS"
};

const CONTEXT_MENU_IDS = {
  SCAN_OPEN_WORKSPACE: "pic-collector-scan-open-workspace",
  SCAN_OPEN_WORKSPACE_COMIC: "pic-collector-scan-open-workspace-comic",
  IMAGE_ACTIONS_PARENT: "pic-collector-image-actions-parent",
  VIEW_ORIGINAL_IMAGE: "pic-collector-view-original-image",
  COPY_ORIGINAL_IMAGE: "pic-collector-copy-original-image",
  DOWNLOAD_ORIGINAL_IMAGE: "pic-collector-download-original-image",
  TOGGLE_UNLOCK_RIGHT_CLICK: "pic-collector-toggle-unlock-right-click"
};
const SINAIMG_REFERER_RULE_ID = 10086;
const JPG_CONVERT_QUALITY = 1.0;
const OFFSCREEN_DOCUMENT_PATH = "offscreen/offscreen.html";
const OFFSCREEN_DOCUMENT_URL = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
const DOWNLOAD_STATUS_STORAGE_KEY = "pic_collector_download_status_v1";
const ZIP_PENDING_DOWNLOADS_STORAGE_KEY = "pic_collector_zip_pending_downloads_v1";
const ZIP_PREFERENCES_STORAGE_KEY = "pic_collector_zip_preferences_v1";
const IMAGE_REFERER_METADATA_STORAGE_KEY = "pic_collector_image_referer_rules_v1";
const UI_LANGUAGE_STORAGE_KEY = "pageImageCollector.language";
const DOWNLOAD_STATUS_PERSIST_DEBOUNCE_MS = 350;

const stateManager = createTabStateManager();
const TEXT_ENCODER = new TextEncoder();
const pendingFilenameHints = new Map();
const batchDownloadAdmissions = new Set();
const activeBatchDownloads = new Set();
const directDownloadJobs = createDirectDownloadJobManager({
  storage: chrome.storage.local,
  downloadImage: (image, options) => downloadImage(image, options),
  getDownloadState: (downloadId) => getDownloadStats(downloadId),
  waitForTerminal: (downloadId, timeoutMs, pending, sourceUrl) =>
    withImageRefererRequest(['data', 'blob'].includes(pending?.transport) ? '' : pending?.url, sourceUrl, () => waitForDownloadTerminal(downloadId, timeoutMs)),
  cancelDownload: (downloadId) => chrome.downloads.cancel(downloadId),
  onStatus: (tabId, status) => {
    if (status.active) activeBatchDownloads.add(tabId);
    else activeBatchDownloads.delete(tabId);
    emitDownloadStatus(tabId, status);
  },
  onImageResult: (tabId, image, result) => {
    if (result.success && image.id && image.hdSrc && image.hdSrc !== image.src) {
      stateManager.markHdRejected(tabId, image.id, result.fallbackUsed === true, image.collectionId);
    }
  }
});
const startingOffscreenZipTasks = new Set();
const batchDownloadStatusByTab = new Map();
const incrementalGenerationByTab = new Map();
const runtimeCacheClearDepthByTab = new Map();
const tabsNavigating = new Set();
const removedTabIds = new Set();
const collectionEpochByTab = new Map();
const comicPaginationJobs = createComicPaginationJobManager({
  closeTab: async (tabId) => {
    await chrome.tabs.remove(tabId);
  }
});
let collectionEpochSequence = 0;
let downloadStatusPersistTimer = null;
let downloadStatusesLoadTask = null;
let downloadStatusPersistTail = Promise.resolve();
const pendingZipPartDownloads = new Map();
let pendingZipPartDownloadsLoadTask = null;
let pendingZipPartDownloadsPersistTail = Promise.resolve();
const DOWNLOAD_STATUS_TTL_MS = 15 * 1000;
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const cloneDownloadStatus = (status) => (status ? { ...status } : null);

const getCollectionEpoch = (tabId) => collectionEpochByTab.get(tabId) || 0;

const invalidateCollectionEpoch = (tabId) => {
  if (!Number.isInteger(tabId)) return 0;
  backgroundDimensionProbeQueue.clear(context => JSON.parse(context).tabId === tabId);
  backgroundImagePreviewQueue.clear(context => JSON.parse(context).tabId === tabId);
  collectionEpochSequence += 1;
  collectionEpochByTab.set(tabId, collectionEpochSequence);
  return collectionEpochSequence;
};

const isRuntimeCacheClearActive = (tabId) =>
  (runtimeCacheClearDepthByTab.get(tabId) || 0) > 0;

const beginRuntimeCacheClear = (tabId) => {
  if (!Number.isInteger(tabId)) return;
  runtimeCacheClearDepthByTab.set(tabId, (runtimeCacheClearDepthByTab.get(tabId) || 0) + 1);
};

const endRuntimeCacheClear = (tabId) => {
  const depth = runtimeCacheClearDepthByTab.get(tabId) || 0;
  if (depth <= 1) {
    runtimeCacheClearDepthByTab.delete(tabId);
    return;
  }
  runtimeCacheClearDepthByTab.set(tabId, depth - 1);
};

const getZipPartPresetPreference = async () => {
  try {
    const stored = await chrome.storage.local.get(ZIP_PREFERENCES_STORAGE_KEY);
    return normalizeZipPartOptions({
      zipPartPreset: stored?.[ZIP_PREFERENCES_STORAGE_KEY]?.zipPartPreset
    }).zipPartPreset;
  } catch (_error) {
    return DEFAULT_ZIP_PART_PRESET;
  }
};

const setZipPartPresetPreference = async (zipPartPreset) => {
  const normalized = normalizeZipPartOptions({ zipPartPreset }).zipPartPreset;
  await chrome.storage.local.set({
    [ZIP_PREFERENCES_STORAGE_KEY]: { zipPartPreset: normalized }
  });
  return normalized;
};

const withZipPreferences = async (config = {}) => ({
  ...config,
  zipPartPreset: await getZipPartPresetPreference()
});

const ensureDownloadStatusesLoaded = async () => {
  if (!downloadStatusesLoadTask) {
    downloadStatusesLoadTask = (async () => {
      const stored = await chrome.storage.local.get(DOWNLOAD_STATUS_STORAGE_KEY);
      const raw = stored?.[DOWNLOAD_STATUS_STORAGE_KEY] || {};
      const now = Date.now();
      for (const [rawTabId, status] of Object.entries(raw)) {
        const tabId = Number(rawTabId);
        if (!Number.isInteger(tabId) || !status || batchDownloadStatusByTab.has(tabId)) continue;
        if (status.active !== true && Number(status.expiresAt) > 0 && Number(status.expiresAt) <= now) {
          continue;
        }
        batchDownloadStatusByTab.set(tabId, status);
      }
    })();
  }

  const task = downloadStatusesLoadTask;
  try {
    await task;
    return true;
  } catch (_error) {
    if (downloadStatusesLoadTask === task) {
      downloadStatusesLoadTask = null;
    }
    return false;
  }
};

const persistDownloadStatuses = () => {
  if (downloadStatusPersistTimer) {
    clearTimeout(downloadStatusPersistTimer);
    downloadStatusPersistTimer = null;
  }
  const task = downloadStatusPersistTail.then(async () => {
    if (!(await ensureDownloadStatusesLoaded())) return false;
    const payload = {};
    const now = Date.now();
    for (const [key, status] of batchDownloadStatusByTab.entries()) {
      if (!status) continue;
      if (status.active !== true && Number(status.expiresAt) > 0 && Number(status.expiresAt) <= now) {
        continue;
      }
      payload[String(key)] = status;
    }
    await chrome.storage.local.set({ [DOWNLOAD_STATUS_STORAGE_KEY]: payload });
    return true;
  });
  downloadStatusPersistTail = task.catch(() => {});
  return task;
};

const schedulePersistDownloadStatuses = (immediate = false) => {
  if (immediate) {
    return persistDownloadStatuses().catch(() => false);
  }
  if (downloadStatusPersistTimer) return;
  downloadStatusPersistTimer = setTimeout(() => {
    downloadStatusPersistTimer = null;
    persistDownloadStatuses().catch(() => {});
  }, DOWNLOAD_STATUS_PERSIST_DEBOUNCE_MS);
};

const cleanupExpiredDownloadStatuses = (tabId = null) => {
  const now = Date.now();
  if (Number.isInteger(tabId)) {
    const status = batchDownloadStatusByTab.get(tabId);
    if (status && status.active !== true && Number(status.expiresAt) > 0 && Number(status.expiresAt) <= now) {
      batchDownloadStatusByTab.delete(tabId);
    }
    return;
  }

  for (const [key, status] of batchDownloadStatusByTab.entries()) {
    if (status?.active === true) continue;
    if (Number(status?.expiresAt) > 0 && Number(status.expiresAt) <= now) {
      batchDownloadStatusByTab.delete(key);
    }
  }
};

const updateDownloadStatus = (tabId, patch = {}) => {
  if (!Number.isInteger(tabId)) return null;
  cleanupExpiredDownloadStatuses(tabId);
  const previous = batchDownloadStatusByTab.get(tabId) || {};
  const updatedAt = Math.max(Date.now(), (Number(previous.updatedAt) || 0) + 1);
  const next = {
    ...previous,
    ...patch,
    tabId,
    updatedAt
  };

  if (next.active === false) {
    next.expiresAt = Date.now() + DOWNLOAD_STATUS_TTL_MS;
  } else {
    delete next.expiresAt;
  }

  batchDownloadStatusByTab.set(tabId, next);
  schedulePersistDownloadStatuses(next.active === false);
  return cloneDownloadStatus(next);
};

const emitDownloadStatus = (tabId, patch = {}) => {
  const status = updateDownloadStatus(tabId, patch);
  if (!status) return null;
  chrome.runtime.sendMessage({
    type: MSG.DOWNLOAD_PROGRESS,
    payload: status
  }).catch(() => {});
  return status;
};

const getOffscreenZipTaskLiveness = async (taskId) => {
  if (!taskId) return false;
  try {
    if (!(await hasOffscreenDocument())) return false;
    const taskStatus = await chrome.runtime.sendMessage({
      type: MSG.OFFSCREEN_ZIP_STATUS,
      payload: { taskId }
    });
    if (taskStatus?.success !== true) return null;
    return taskStatus.active === true;
  } catch (_error) {
    return null;
  }
};

const recoverActiveDownloadStatus = async (tabId, status) => {
  if (status?.active !== true) return status;
  if (status.mode === "direct") {
    const saved = await directDownloadJobs.getStatus(tabId);
    const current = batchDownloadStatusByTab.get(tabId);
    if (current && (current.taskId !== status.taskId || current.updatedAt !== status.updatedAt)) return current;
    if (saved && (!status.taskId || status.taskId === saved.taskId)) {
      if (saved.active) {
        directDownloadJobs.resume(tabId).catch((error) => {
          console.error("[图片采集查看器] Failed to resume downloads:", error);
        });
      }
      return updateDownloadStatus(tabId, saved);
    }
  }
  const snapshotTaskId = String(status.taskId || "");
  const snapshotUpdatedAt = Number(status.updatedAt) || 0;

  let stillActive = null;
  if (status.mode === "zip") {
    stillActive = status.taskId
      ? startingOffscreenZipTasks.has(status.taskId) || await getOffscreenZipTaskLiveness(status.taskId)
      : activeBatchDownloads.has(tabId);
  } else {
    stillActive = activeBatchDownloads.has(tabId);
  }

  if (stillActive !== false) return status;
  const current = batchDownloadStatusByTab.get(tabId);
  if (
    !current ||
    current.active !== true ||
    String(current.taskId || "") !== snapshotTaskId ||
    (Number(current.updatedAt) || 0) !== snapshotUpdatedAt
  ) {
    return current || status;
  }
  activeBatchDownloads.delete(tabId);
  return updateDownloadStatus(tabId, {
    ...current,
    active: false,
    phase: "failed",
    error: "上次批量下载任务已中断，请重新开始"
  });
};

const getDownloadStatus = async (tabId) => {
  if (!Number.isInteger(tabId)) return null;
  await ensureDownloadStatusesLoaded();
  cleanupExpiredDownloadStatuses(tabId);
  let existing = batchDownloadStatusByTab.get(tabId);
  if (!existing || existing.mode === "direct") {
    const saved = await directDownloadJobs.getStatus(tabId);
    const current = batchDownloadStatusByTab.get(tabId);
    if (current && current !== existing) existing = current;
    else if (saved && (!existing || !existing.taskId || existing.taskId === saved.taskId)) {
      // A save failure can leave a recoverable job after the UI reported failure.
      existing = saved.active || !existing ? updateDownloadStatus(tabId, saved) : existing;
    }
  }
  if (!existing) return null;
  const recovered = await recoverActiveDownloadStatus(tabId, existing);
  return cloneDownloadStatus(recovered);
};

const ensurePendingZipPartDownloadsLoaded = async () => {
  if (!pendingZipPartDownloadsLoadTask) {
    pendingZipPartDownloadsLoadTask = (async () => {
      const stored = await chrome.storage.local.get(ZIP_PENDING_DOWNLOADS_STORAGE_KEY);
      const raw = stored?.[ZIP_PENDING_DOWNLOADS_STORAGE_KEY] || {};
      for (const [downloadId, record] of Object.entries(raw)) {
        const id = Number(downloadId);
        if (Number.isInteger(id) && record && !pendingZipPartDownloads.has(id)) {
          pendingZipPartDownloads.set(id, { ...record, downloadId: id });
        }
      }
    })();
  }

  const task = pendingZipPartDownloadsLoadTask;
  try {
    await task;
    return true;
  } catch (_error) {
    if (pendingZipPartDownloadsLoadTask === task) {
      pendingZipPartDownloadsLoadTask = null;
    }
    return false;
  }
};

const persistPendingZipPartDownloads = async () => {
  const task = pendingZipPartDownloadsPersistTail.then(async () => {
    if (!(await ensurePendingZipPartDownloadsLoaded())) return false;
    const payload = {};
    for (const [downloadId, record] of pendingZipPartDownloads.entries()) {
      payload[String(downloadId)] = record;
    }
    await chrome.storage.local.set({ [ZIP_PENDING_DOWNLOADS_STORAGE_KEY]: payload });
    return true;
  });
  pendingZipPartDownloadsPersistTail = task.catch(() => {});
  return await task.catch(() => false);
};

const savePendingZipPartDownload = async (record) => {
  if (!Number.isInteger(record?.downloadId)) return;
  await ensurePendingZipPartDownloadsLoaded();
  pendingZipPartDownloads.set(record.downloadId, record);
  await persistPendingZipPartDownloads();
};

const getPendingZipPartDownload = async (downloadId) => {
  if (!Number.isInteger(downloadId)) return null;
  await ensurePendingZipPartDownloadsLoaded();
  return pendingZipPartDownloads.get(downloadId) || null;
};

const removePendingZipPartDownload = async (downloadId) => {
  if (!Number.isInteger(downloadId)) return;
  await ensurePendingZipPartDownloadsLoaded();
  if (pendingZipPartDownloads.delete(downloadId)) {
    await persistPendingZipPartDownloads();
  }
};

const removePendingZipPartDownloadByObjectUrl = async (objectUrl) => {
  const url = String(objectUrl || "");
  if (!url) return;
  await ensurePendingZipPartDownloadsLoaded();
  let changed = false;
  for (const [downloadId, record] of pendingZipPartDownloads.entries()) {
    if (record?.objectUrl === url) {
      pendingZipPartDownloads.delete(downloadId);
      changed = true;
    }
  }
  if (changed) {
    await persistPendingZipPartDownloads();
  }
};

const hasOffscreenDocument = async () => {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [OFFSCREEN_DOCUMENT_URL]
    });
    return contexts.length > 0;
  }

  if (self.clients?.matchAll) {
    const clients = await self.clients.matchAll();
    return clients.some((client) => client.url === OFFSCREEN_DOCUMENT_URL);
  }

  return false;
};

let creatingOffscreenDocument = null;

const ensureOffscreenDocument = async () => {
  if (!chrome.offscreen?.createDocument) {
    throw new Error("当前 Chrome 不支持 offscreen document，无法使用可靠 ZIP 打包路径");
  }
  if (await hasOffscreenDocument()) return;
  if (!creatingOffscreenDocument) {
    creatingOffscreenDocument = chrome.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: ["BLOBS"],
      justification: "Build ZIP archives from selected page images and create blob URLs for download."
    }).finally(() => {
      creatingOffscreenDocument = null;
    });
  }
  await creatingOffscreenDocument;
};

const createZipTaskId = (tabId) => `zip_${tabId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const sendOffscreenMessage = async (type, payload = {}) => {
  await ensureOffscreenDocument();
  return await chrome.runtime.sendMessage({ type, payload });
};

if (chrome.downloads?.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
    const hint = pendingFilenameHints.get(downloadItem?.url || "");
    if (!hint) return;
    pendingFilenameHints.delete(downloadItem.url);
    suggest({
      filename: hint.filename,
      conflictAction: hint.conflictAction || "uniquify"
    });
  });
}

const IMAGE_REFERER_RULE_ID_START = 20000;
const IMAGE_REFERER_RULE_ID_MAX = 20200;
const IMAGE_REFERER_REQUEST_ID_START = 20200;
const IMAGE_REFERER_REQUEST_ID_MAX = 20400;
const IMAGE_REFERER_RULE_TTL_MS = 30 * 60 * 1000;
const IMAGE_REFERER_RESOURCE_TYPES = ["image"];
const imageRefererRuleMap = new Map();
const imageRefererConsumers = new Map();
const imageRefererOwnerByTab = new Map();
let imageRefererMetadataLoadTask = null;
let imageRefererMutationTail = Promise.resolve();
let imageRefererOwnerSequence = 0;
const IMAGE_REFERER_OWNER_SESSION_ID = Date.now().toString(36);

const createImageRefererOwnerToken = (tabId) =>
  IMAGE_REFERER_OWNER_SESSION_ID + ':' + tabId + ':' + (++imageRefererOwnerSequence);
const getImageRefererOwnerToken = (tabId) => {
  if (!Number.isInteger(tabId)) return '';
  if (!imageRefererOwnerByTab.has(tabId)) imageRefererOwnerByTab.set(tabId, createImageRefererOwnerToken(tabId));
  return imageRefererOwnerByTab.get(tabId);
};
const rotateImageRefererOwnerToken = (tabId) => {
  const token = createImageRefererOwnerToken(tabId);
  imageRefererOwnerByTab.set(tabId, token);
  return token;
};
const isImageRefererOwnerCurrent = (tabId, token) => imageRefererOwnerByTab.get(tabId) === token;
const imageRefererRuleIds = () => Array.from({ length: IMAGE_REFERER_RULE_ID_MAX - IMAGE_REFERER_RULE_ID_START }, (_, i) => IMAGE_REFERER_RULE_ID_START + i);
const queueImageRefererMutation = (operation) => {
  const task = imageRefererMutationTail.then(operation);
  imageRefererMutationTail = task.catch(() => {});
  return task;
};
const updateScopedDnrRules = async (update) => {
  if (!chrome.declarativeNetRequest?.updateSessionRules) throw new Error('Session Referer rules unavailable');
  await chrome.declarativeNetRequest.updateSessionRules(update);
};
const getScopedDnrRules = async () => await chrome.declarativeNetRequest.getSessionRules();
const persistImageRefererMetadata = async (records = imageRefererRuleMap) => {
  await chrome.storage.local.set({ [IMAGE_REFERER_METADATA_STORAGE_KEY]: Object.fromEntries(
    [...records].map(([key, record]) => [key, { ...record, tabOwners: serializeRefererTabOwners(record.tabOwners) }])
  ) });
};
const loadImageRefererMetadata = () => {
  if (!imageRefererMetadataLoadTask) {
    imageRefererMetadataLoadTask = (async () => {
      const stored = await chrome.storage.local.get(IMAGE_REFERER_METADATA_STORAGE_KEY);
      for (const [key, raw] of Object.entries(stored?.[IMAGE_REFERER_METADATA_STORAGE_KEY] || {})) {
        // Discard v1 host-wide metadata; it has no actual request context.
        if (!Array.isArray(raw.tabIds) || raw.tabIds.length !== 1 || !Number.isInteger(raw.tabIds[0]) ||
            !raw.initiatorDomains?.includes(chrome.runtime.id) || Number(raw.expiresAt) <= Date.now() ||
            !Number.isInteger(raw.sourceTabId) || !Number.isInteger(raw.ruleId) ||
            raw.ruleId < IMAGE_REFERER_RULE_ID_START || raw.ruleId >= IMAGE_REFERER_RULE_ID_MAX) continue;
        const record = { ...raw, tabOwners: normalizeRefererTabOwners(raw.tabOwners) };
        imageRefererRuleMap.set(key, record);
        imageRefererConsumers.set(raw.tabIds[0], raw.sourceTabId);
      }
      // Dynamic rules from earlier releases must never survive as ambient rules.
      // This cleanup is best effort: if Chrome cannot write its dynamic rule
      // store, the session rules below still work and must not be blocked.
      try {
        await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [SINAIMG_REFERER_RULE_ID, ...imageRefererRuleIds()] });
      } catch (error) {
        console.warn('[图片采集查看器] Legacy dynamic Referer rule cleanup failed:', error);
      }
      const rules = await getScopedDnrRules();
      const reconciliation = reconcileRefererRuleSet({ records: [...imageRefererRuleMap.values()], scopedRules: rules,
        ruleIdStart: IMAGE_REFERER_RULE_ID_START, ruleIdMax: IMAGE_REFERER_RULE_ID_MAX, resourceTypes: IMAGE_REFERER_RESOURCE_TYPES });
      const orphanRequests = rules.filter(rule => rule.id >= IMAGE_REFERER_REQUEST_ID_START && rule.id < IMAGE_REFERER_REQUEST_ID_MAX).map(rule => rule.id);
      await updateScopedDnrRules({ removeRuleIds: [...new Set([SINAIMG_REFERER_RULE_ID, ...orphanRequests, ...reconciliation.removeRuleIds])], addRules: reconciliation.addRules });
    })().catch(error => { imageRefererMetadataLoadTask = null; throw error; });
  }
  return imageRefererMetadataLoadTask;
};
// The fixed Sina rule is now applied only inside an actual extension request.
const ensureSinaimgRefererRule = () => loadImageRefererMetadata();
const originAndHostnameFromUrl = (url) => {
  try {
    const parsed = new URL(String(url || ''));
    return /^https?:$/.test(parsed.protocol) ? { origin: parsed.origin, hostname: parsed.hostname } : null;
  } catch { return null; }
};
const regexEscape = (text) => String(text).replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
const exactHostPattern = (hostname) => '^https?://' + regexEscape(hostname) + '\\.?(?::[0-9]+)?/';
const refererSnapshotText = (records) => JSON.stringify([...records].map(([key, record]) => [key, { ...record, tabOwners: serializeRefererTabOwners(record.tabOwners) }]));
const commitImageRefererRules = async (next) => {
  const before = imageRefererRuleMap;
  if (refererSnapshotText(next) === refererSnapshotText(before)) return;
  const previousRules = await getScopedDnrRules();
  const change = reconcileRefererRuleSet({ records: [...next.values()], scopedRules: previousRules,
    ruleIdStart: IMAGE_REFERER_RULE_ID_START, ruleIdMax: IMAGE_REFERER_RULE_ID_MAX, resourceTypes: IMAGE_REFERER_RESOURCE_TYPES });
  const changedRules = change.removeRuleIds.length || change.addRules.length;
  if (changedRules) await updateScopedDnrRules(change);
  try { await persistImageRefererMetadata(next); } catch (error) {
    if (changedRules) {
      try {
        await updateScopedDnrRules({ removeRuleIds: imageRefererRuleIds(),
          addRules: previousRules.filter(rule => rule.id >= IMAGE_REFERER_RULE_ID_START && rule.id < IMAGE_REFERER_RULE_ID_MAX) });
      } catch (rollbackError) {
        throw new Error('图片加载规则更新和恢复均失败: ' + (rollbackError?.message || rollbackError), { cause: error });
      }
    }
    throw error;
  }
  imageRefererRuleMap.clear();
  for (const [key, record] of next) imageRefererRuleMap.set(key, record);
};
const cleanupStaleImageRefererRulesUnlocked = async () => {
  await loadImageRefererMetadata();
  const next = new Map([...imageRefererRuleMap].filter(([_key, record]) => record.expiresAt > Date.now() && record.tabOwners.size));
  await commitImageRefererRules(next);
};
const cleanupStaleImageRefererRules = () => queueImageRefererMutation(cleanupStaleImageRefererRulesUnlocked);
const clearImageRefererRulesForTab = (tabId, options = {}) => queueImageRefererMutation(async () => {
  await loadImageRefererMetadata();
  const ownerOptions = options.preserveCurrentOwner ? { ...options, preserveOwnerToken: imageRefererOwnerByTab.get(tabId) || '' } : options;
  const next = new Map();
  for (const [key, old] of imageRefererRuleMap) {
    const record = { ...old, tabOwners: new Map(old.tabOwners) };
    const ownsView = record.tabIds.includes(tabId);
    const removed = removeRefererTabOwner(record, tabId, ownerOptions);
    if (!ownsView && !(removed && !record.tabOwners.size)) next.set(key, record);
  }
  await commitImageRefererRules(next);
  imageRefererConsumers.delete(tabId);
  if (removedTabIds.has(tabId)) {
    for (const [requestTabId, sourceTabId] of imageRefererConsumers) if (sourceTabId === tabId) imageRefererConsumers.delete(requestTabId);
  }
});

const updateImageRefererRulesForTab = async (tabId) => {
  const ownerToken = getImageRefererOwnerToken(tabId);
  const epoch = getCollectionEpoch(tabId);
  const isStale = () => removedTabIds.has(tabId) || tabsNavigating.has(tabId) || isRuntimeCacheClearActive(tabId) ||
    !isImageRefererOwnerCurrent(tabId, ownerToken) || getCollectionEpoch(tabId) !== epoch;
  if (isStale()) return;
  const tab = await chrome.tabs.get(tabId);
  const source = originAndHostnameFromUrl(tab?.url);
  if (!source) return;
  const groups = new Map();
  for (const image of stateManager.getAllImages(tabId)) {
    for (const url of [image.src, image.hdSrc, image.originalSrc, ...(image.candidateUrls || [])]) {
      const target = originAndHostnameFromUrl(url);
      if (!target || !normalizeDnrHostname(target.hostname)) continue;
      const origin = /(^|\.)sinaimg\.cn$/i.test(target.hostname) ? 'https://weibo.com' : (originAndHostnameFromUrl(image.sourceUrl) || source).origin;
      if (!groups.has(target.hostname)) groups.set(target.hostname, new Map());
      const byOrigin = groups.get(target.hostname);
      if (!byOrigin.has(origin)) byOrigin.set(origin, new Set());
      byOrigin.get(origin).add(new URL(url).href.split('#')[0]);
    }
  }
  return await queueImageRefererMutation(async () => {
    await loadImageRefererMetadata();
    if (isStale()) return;
    const desired = new Map();
    for (const [requestTabId, sourceTabId] of imageRefererConsumers) {
      if (sourceTabId !== tabId) continue;
      for (const [hostname, byOrigin] of groups) {
        for (const [sourceOrigin, urls] of byOrigin) {
          // Different origins in a paginated collection may share one CDN. Only
          // unambiguous candidate URLs can receive an origin in that same view.
          const patterns = [];
          if (byOrigin.size === 1) patterns.push(exactHostPattern(hostname));
          else {
            for (const url of urls) {
              if ([...byOrigin].some(([origin, other]) => origin !== sourceOrigin && other.has(url))) continue;
              patterns.push('^' + regexEscape(url) + '$');
            }
          }
          for (const regexFilter of patterns) {
            const key = JSON.stringify([requestTabId, hostname, sourceOrigin, regexFilter]);
            desired.set(key, { hostname, sourceOrigin, regexFilter, sourceTabId: tabId, tabIds: [requestTabId],
              initiatorDomains: [chrome.runtime.id], tabOwners: new Map([[tabId, ownerToken]]) });
          }
        }
      }
    }
    const next = new Map([...imageRefererRuleMap].filter(([key, record]) =>
      record.expiresAt > Date.now() && imageRefererConsumers.get(record.tabIds[0]) === record.sourceTabId &&
      (record.sourceTabId !== tabId || desired.has(key))));
    const used = new Set([...next.values()].map(record => record.ruleId));
    let installed = 0;
    for (const [key, fields] of desired) {
      const old = next.get(key);
      let ruleId = old?.ruleId;
      if (!ruleId) {
        for (let id = IMAGE_REFERER_RULE_ID_START; id < IMAGE_REFERER_RULE_ID_MAX; id++) if (!used.has(id)) { ruleId = id; break; }
      }
      if (!ruleId) continue;
      used.add(ruleId);
      installed += 1;
      next.set(key, { ...fields, ruleId,
        expiresAt: old && old.expiresAt > Date.now() + IMAGE_REFERER_RULE_TTL_MS / 2 ? old.expiresAt : Date.now() + IMAGE_REFERER_RULE_TTL_MS });
    }
    if (isStale()) return { degraded: true, stale: true, requested: desired.size, installed: 0 };
    await commitImageRefererRules(next);
    return { degraded: installed < desired.size, requested: desired.size, installed,
      reason: installed < desired.size ? 'capacity' : '',
      message: installed < desired.size ? '部分图片已切换到兼容加载方式，采集结果完整保留' : '' };
  });
};
const registerImageRefererConsumer = async (sourceTabId, sender) => {
  const url = String(sender?.url || sender?.tab?.url || '');
  if (!url.startsWith(chrome.runtime.getURL('workspace/')) && !url.startsWith(chrome.runtime.getURL('popup/'))) return;
  await loadImageRefererMetadata();
  const requestTabId = Number.isInteger(sender?.tab?.id) ? sender.tab.id : -1;
  const previous = imageRefererConsumers.get(requestTabId);
  imageRefererConsumers.set(requestTabId, sourceTabId);
  if (previous !== undefined && previous !== sourceTabId) await updateImageRefererRulesForTab(previous).catch(() => {});
  return await updateImageRefererRulesForTab(sourceTabId);
};
const imageRefererBroker = createRefererRequestBroker({ extensionId: chrome.runtime.id, updateRules: updateScopedDnrRules,
  ruleIdStart: IMAGE_REFERER_REQUEST_ID_START, ruleIdMax: IMAGE_REFERER_REQUEST_ID_MAX });
const withImageRefererRequest = async (url, sourceUrl, operation) => {
  await loadImageRefererMetadata();
  const token = await imageRefererBroker.acquire(url, sourceUrl);
  let operationError;
  try { return await operation(); } catch (error) {
    operationError = error;
    throw error;
  } finally {
    try { await imageRefererBroker.release(token); } catch {
      try { await imageRefererBroker.release(token); } catch (cause) {
        // A file may already be complete. Never start another download just
        // because Chrome rejected cleanup of its request rule.
        throw Object.assign(operationError || new Error('图片来源规则清理失败，请重试或重新加载扩展', { cause }), {
          cleanupError: cause,
          retryable: false, cleanupToken: token
        });
      }
    }
  }
};
const resolveImageRequestSource = async (tabId, url, image = null) => {
  if (image?.sourceUrl) return image.sourceUrl;
  if (!Number.isInteger(tabId)) return '';
  const indexed = stateManager.getImageRequestSource(tabId, url);
  if (indexed.ambiguous) return '';
  if (indexed.sourceUrl) return indexed.sourceUrl;
  try { return (await chrome.tabs.get(tabId))?.url || ''; } catch { return ''; }
};

const getImagesForTab = async (tabId, sender) => {
  if (!Number.isInteger(tabId)) return { success: false, error: 'No active tab id' };
  const initialCollectionId = stateManager.getCollectionId(tabId);
  let referer;
  try { referer = await registerImageRefererConsumer(tabId, sender) || { degraded: false }; }
  catch (error) {
    referer = { degraded: true, reason: 'unavailable', error: error?.message || String(error),
      message: '图片加载规则暂不可用，已切换到兼容加载方式' };
  }
  const collectionId = stateManager.getCollectionId(tabId);
  if (collectionId !== initialCollectionId) referer = { degraded: true, stale: true, message: '采集结果已更新，图片正在重新加载' };
  const config = stateManager.getConfig(tabId);
  const images = stateManager.getAllImages(tabId);
  return { success: true, images: images.map(image => withDisplaySource(image, config.enableHD)), count: images.length, collectionId, referer };
};

const timeout = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const getDownloadStats = async (downloadId) => {
  try {
    const result = await chrome.downloads.search({ id: downloadId });
    const item = result?.[0];
    return {
      state: String(item?.state || "unknown"),
      fileSize: Number(item?.fileSize) || Number(item?.bytesReceived) || 0,
      error: String(item?.error || "")
    };
  } catch (_error) {
    return { state: "unknown", fileSize: 0, error: "" };
  }
};

const waitForDownloadTerminal = async (downloadId, timeoutMs = 20 * 60 * 1000) => {
  if (!Number.isInteger(downloadId) || !chrome.downloads?.onChanged) {
    return { state: "unknown", error: "", fileSize: 0 };
  }

  const normalizedTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 20 * 60 * 1000;
  return await new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;

    const finalize = (result) => {
      if (settled) return;
      settled = true;
      try {
        chrome.downloads.onChanged.removeListener(onChanged);
      } catch (_error) {
        // Ignore remove listener errors.
      }
      clearTimeout(timer);
      clearTimeout(pollTimer);
      resolve(result);
    };

    const onChanged = async (delta) => {
      if (!delta || delta.id !== downloadId) return;
      const state = delta.state?.current;
      if (state === "complete") {
        const stats = await getDownloadStats(downloadId);
        finalize({
          state: "complete",
          error: "",
          fileSize: Number(stats.fileSize) || 0
        });
        return;
      }
      if (state === "interrupted") {
        const stats = delta.error?.current ? null : await getDownloadStats(downloadId);
        finalize({
          state: "interrupted",
          error: String(delta.error?.current || stats?.error || "download_interrupted"),
          fileSize: 0
        });
      }
    };

    const timer = setTimeout(() => {
      finalize({ state: "timeout", error: "download_timeout", fileSize: 0 });
    }, normalizedTimeout);

    chrome.downloads.onChanged.addListener(onChanged);

    const poll = async () => {
      if (settled) return;
      const polled = await getDownloadStats(downloadId);
      if (polled.state === "complete" || polled.state === "interrupted") {
        finalize(polled);
      } else if (!settled) {
        pollTimer = setTimeout(poll, 1500);
      }
    };
    // Subscribe before the first query so a fast download cannot finish in the gap.
    poll();
  });
};

const waitForDownloadNonZeroSize = async (downloadId, timeoutMs = 12_000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const stats = await getDownloadStats(downloadId);
    if (Number(stats.fileSize) > 0) {
      return Number(stats.fileSize);
    }
    await timeout(350);
  }
  return 0;
};

const notifyOffscreenZipPartDone = async (record, result) => {
  await sendOffscreenMessage(MSG.OFFSCREEN_ZIP_PART_DONE, {
    taskId: record.taskId,
    tabId: record.tabId,
    partId: record.partId,
    partIndex: record.partIndex,
    objectUrl: record.objectUrl,
    ...result
  }).catch(() => {});
};

const handleZipPartDownloadChanged = async (delta) => {
  const state = delta?.state?.current;
  if (state !== "complete" && state !== "interrupted") return;

  const record = await getPendingZipPartDownload(delta.id);
  if (!record) return;

  if (state === "complete") {
    const stats = await getDownloadStats(delta.id);
    let fileSize = Number(stats.fileSize) || 0;
    if (fileSize <= 0) {
      fileSize = await waitForDownloadNonZeroSize(delta.id);
    }
    const success = fileSize > 0;
    await notifyOffscreenZipPartDone(record, {
      success,
      downloadId: delta.id,
      fileSize,
      error: success ? "" : "Download complete but file is empty"
    });
    await removePendingZipPartDownload(delta.id);
    return;
  }

  await notifyOffscreenZipPartDone(record, {
    success: false,
    downloadId: delta.id,
    fileSize: 0,
    error: String(delta.error?.current || "download_interrupted")
  });
  await removePendingZipPartDownload(delta.id);
};

if (chrome.downloads?.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    handleZipPartDownloadChanged(delta).catch(() => {});
    if (delta?.state?.current === "complete" || delta?.state?.current === "interrupted") {
      stateManager.ensureReady().then(() => directDownloadJobs.resumeAll()).catch((error) => {
        console.error("[图片采集查看器] Failed to resume downloads:", error);
      });
    }
  });
}

chrome.runtime.onStartup.addListener(() => {
  stateManager.ensureReady().then(() => directDownloadJobs.resumeAll()).catch((error) => {
    console.error("[图片采集查看器] Failed to resume downloads:", error);
  });
});

const isTruthyFlag = (value) =>
  value === true ||
  value === 1 ||
  value === "1" ||
  String(value || "").toLowerCase() === "true";

const pad2 = (num) => String(num).padStart(2, "0");

const formatTimestampMinute = (date = new Date()) => {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hour = pad2(date.getHours());
  const minute = pad2(date.getMinutes());
  return `${year}${month}${day}-${hour}${minute}`;
};

const getTabHostname = async (tabId) => {
  if (!Number.isInteger(tabId)) return "unknown";
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = String(tab?.url || "");
    if (!url) return "unknown";
    const parsed = new URL(url);
    const host = String(parsed.hostname || "")
      .toLowerCase()
      .replace(/^www\./, "");
    return host || "unknown";
  } catch (_error) {
    return "unknown";
  }
};

const extensionFromUrl = (url, fallback = "jpg") => {
  if (!url) return fallback;
  const format = formatFromUrl(url);
  if (format) return format;
  return fallback;
};

const looksLikeImageUrl = (url) => {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname || "";
    if (/\.(jpg|jpeg|png|webp|gif|svg|avif|bmp)(?:$|[?#])/i.test(pathname)) return true;
    const format = parsed.searchParams.get("format");
    if (format && /^(jpg|jpeg|png|webp|gif|svg|avif|bmp)$/i.test(format)) return true;
    if (/\/media\//i.test(pathname) && /twimg\.com$/i.test(parsed.hostname)) return true;
    if (/sinaimg\.cn$/i.test(parsed.hostname)) return true;
    if (/\/imagecache\//i.test(pathname)) return true;
    return false;
  } catch (_error) {
    return false;
  }
};

const resolveOriginalImageUrl = (url) => {
  if (!url) return "";

  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname || "";

    if (/twimg\.com$/.test(host) && /\/media\//i.test(pathname)) {
      parsed.searchParams.set("name", "orig");
      return parsed.toString();
    }

    if (/sinaimg\.cn$/.test(host)) {
      const cropMatch = pathname.match(/\/crop\.[^/]+\/([^/?#]+\.(jpg|jpeg|png|webp|gif))$/i);
      if (cropMatch?.[1]) {
        return `https://wx2.sinaimg.cn/large/${cropMatch[1]}`;
      }

      parsed.pathname = pathname
        .replace(/\/(bmiddle|orj360|mw690|thumb150)\//i, "/large/")
        .replace(/\/wx\d+\//i, "/large/");

      return parsed.toString();
    }

    if (/\/imagecache\//i.test(pathname)) {
      parsed.pathname = pathname.replace(/\/imagecache\/[^/]+\//i, "/");
    }

    // "name.jpg_300x300.jpg" is a resized copy of "name.jpg"; nothing else to strip.
    const named = parsed.pathname.replace(/(\.(?:jpe?g|png|webp|gif))_\d{2,4}x\d{2,4}\.(jpg|jpeg|png|webp|gif|svg|avif|bmp)$/i, "$1");
    if (named !== parsed.pathname) {
      parsed.pathname = named;
      return parsed.toString();
    }

    parsed.pathname = parsed.pathname
      .replace(/-\d{2,4}x\d{2,4}(?=\.(jpg|jpeg|png|webp|gif|svg|avif|bmp)$)/i, "")
      .replace(/_(\d{2,4})x(\d{2,4})(?=\.(jpg|jpeg|png|webp|gif|svg|avif|bmp)$)/i, "");

    return parsed.toString();
  } catch (_error) {
    return url;
  }
};

const pickContextImageUrl = (info) => {
  const linkUrl = String(info?.linkUrl || "");
  const srcUrl = String(info?.srcUrl || "");

  if (linkUrl && looksLikeImageUrl(linkUrl)) {
    return linkUrl;
  }
  return srcUrl || linkUrl || "";
};

const filenameFromImageUrl = (url) => {
  const fallbackBase = `image_${Date.now()}`;
  try {
    const parsed = new URL(url);
    const ext = extensionFromUrl(url, "jpg");
    const pathParts = parsed.pathname.split("/").filter(Boolean);
    const lastPart = pathParts[pathParts.length - 1] || fallbackBase;
    const withoutExt = lastPart.replace(/\.[a-z0-9]+$/i, "");
    const safeBase = safeFilenamePart(withoutExt) || fallbackBase;
    return `${safeBase}.${ext}`;
  } catch (_error) {
    const ext = extensionFromUrl(url, "jpg");
    return `${fallbackBase}.${ext}`;
  }
};

const openOriginalImageInTab = async (url, sourceUrl = '') => {
  if (!url) return { success: false, error: "No image URL available" };
  const resolved = resolveOriginalImageUrl(url);
  const parsed = new URL(resolved);
  const sourceOrigin = /(^|\.)sinaimg\.cn$/i.test(parsed.hostname)
    ? 'https://weibo.com' : normalizeRefererOrigin(sourceUrl);
  if (!/^https?:$/.test(parsed.protocol) || !sourceOrigin || !normalizeDnrHostname(parsed.hostname)) {
    await chrome.tabs.create({ url: resolved });
    return { success: true, url: resolved };
  }
  const imageTab = await chrome.tabs.create({ url: 'about:blank' });
  let ruleId;
  try {
    ruleId = await queueImageRefererMutation(async () => {
      await loadImageRefererMetadata();
      const used = new Set((await getScopedDnrRules()).map(rule => rule.id));
      let id = 20400;
      while (used.has(id) && id < 20600) id += 1;
      if (id >= 20600) throw new Error('Too many pending image tabs');
      await updateScopedDnrRules({ addRules: [buildRefererModifyRule({
        id, hostname: parsed.hostname, refererOrigin: sourceOrigin,
        tabIds: [imageTab.id], resourceTypes: ['main_frame'],
        regexFilter: '^' + regexEscape(parsed.href.split('#')[0]) + '$'
      })] });
      return id;
    });
    await chrome.tabs.update(imageTab.id, { url: resolved });
    await waitForTabComplete(imageTab.id, 15000);
  } finally {
    if (ruleId) await queueImageRefererMutation(() => updateScopedDnrRules({ removeRuleIds: [ruleId] }));
  }
  return { success: true, url: resolved };
};

const decodeUrlMaybe = (value) => {
  if (!value) return "";
  let current = String(value);
  for (let i = 0; i < 2; i += 1) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      current = decoded;
    } catch (_error) {
      break;
    }
  }
  return current;
};

const resolveOpenableSourceUrl = (rawUrl) => {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    if (!/^https?:$/i.test(parsed.protocol)) return "";

    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname || "";

    if (/xiaohongshu\.com$/i.test(host) && /^\/404(?:\/|$)/i.test(path)) {
      const redirectPath = decodeUrlMaybe(parsed.searchParams.get("redirectPath") || "");
      if (redirectPath) {
        try {
          const redirected = new URL(redirectPath, `${parsed.protocol}//${parsed.host}`);
          if (/^https?:$/i.test(redirected.protocol)) {
            return redirected.toString();
          }
        } catch (_error) {
          // Ignore parse failures and fall through.
        }
      }
    }

    return parsed.toString();
  } catch (_error) {
    return "";
  }
};

const openSourceUrlInTab = async (tabId, url) => {
  let sourceUrl = String(url || "");
  if (!sourceUrl && Number.isInteger(tabId)) {
    try {
      const tab = await chrome.tabs.get(tabId);
      sourceUrl = String(tab?.url || "");
    } catch (_error) {
      sourceUrl = "";
    }
  }
  if (!sourceUrl) return { success: false, error: "No source URL available" };
  const resolved = resolveOpenableSourceUrl(sourceUrl);
  if (!resolved) {
    return { success: false, error: "Invalid source URL" };
  }
  try {
    await chrome.tabs.create({ url: resolved });
    return { success: true, url: resolved };
  } catch (error) {
    return { success: false, error: error?.message || "Failed to open source URL" };
  }
};

const downloadContextImageUrl = async (tabId, url) => {
  const filename = filenameFromImageUrl(url);
  const sourceUrl = await resolveImageRequestSource(tabId, url);
  try {
    const result = await downloadByUrl(url, filename, { sourceUrl, awaitCompletion: true });
    if (await removeTextDownload(result.downloadId, url, sourceUrl)) {
      return { success: false, error: "text response is not an image" };
    }
    return result;
  } catch (directError) {
    if (directError?.cancelled || directError?.retryable === false) return { success: false, final: true, cancelled: directError.cancelled === true, error: directError.message };
    try {
      const blob = await fetchBlob(url, 12000, sourceUrl);
      return await downloadByBlob(blob, filename, { awaitCompletion: true });
    } catch (blobError) {
      const final = blobError?.cancelled === true || blobError?.retryable === false;
      return {
        success: false,
        ...(final ? { final: true, cancelled: blobError.cancelled === true } : {}),
        error: blobError?.message || directError?.message || "Download failed"
      };
    }
  }
};

const downloadOriginalImageByUrl = async (tabId, url) => {
  if (!url) return { success: false, error: "No image URL available" };

  const resolved = resolveOriginalImageUrl(url);
  const result = await downloadContextImageUrl(tabId, resolved);
  // The rewritten address is only a guess; the page's own address still works.
  if (result.success || result.final || resolved === url) return result;
  return await downloadContextImageUrl(tabId, url);
};

const copyOriginalImageByUrl = async (tabId, url) => {
  if (!tabId) return { success: false, error: "No active tab id" };
  if (!url) return { success: false, error: "No image URL available" };

  const resolved = resolveOriginalImageUrl(url);
  const payload = await prepareClipboardPayload(
    {
      src: url,
      hdSrc: resolved,
      originalSrc: url,
      displaySrc: url,
      sourceUrl: await resolveImageRequestSource(tabId, resolved)
    },
    { preferredUrl: resolved, preferHD: true }
  );
  // A copied link always uses the page's own address: a rewritten one may only
  // have worked with the extension's temporary Referer.
  const response = await sendMessageToTab(tabId, {
    type: MSG.COPY_IMAGE_DATA_URL,
    payload: {
      dataUrl: payload?.success ? payload.dataUrl : "",
      fallbackUrl: url
    }
  });

  const mode = response?.mode || (payload?.success ? "image" : "url");
  return {
    success: response?.success !== false,
    mode,
    url: mode === "image" && payload?.success ? payload.sourceUrl : url
  };
};

const openWorkspaceAndScan = async (tabId, options = {}) => {
  if (!tabId) return { success: false, error: "No active tab id" };
  const params = new URLSearchParams({
    tabId: String(tabId),
    autoScan: "1"
  });
  if (options.comicMode === true) {
    params.set("comicMode", "1");
  }
  const workspaceUrl = chrome.runtime.getURL(`workspace/workspace.html?${params.toString()}`);
  await chrome.tabs.create({ url: workspaceUrl });
  return { success: true };
};

// === Comic Pagination Page Loading (Experimental, Isolated) ===

const COMIC_PAGE_GRACE_MS = 500;
const COMIC_PAGE_SETTLE_MIN_MS = 1000;
const COMIC_PAGE_SETTLE_MAX_MS = 12000;

const waitForTabComplete = (tabId, timeoutMs = 30000, cancellation = null) =>
  new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch { /* ignore */ }
      clearTimeout(timer);
    };
    const onUpdated = (id, info) => {
      if (id !== tabId || info.status !== "complete") return;
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => { cleanup(); resolve(); }, Math.max(5000, timeoutMs));
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId)
      .then((tab) => { if (tab?.status === "complete" && !settled) { cleanup(); resolve(); } })
      .catch(() => { cleanup(); resolve(); });
    if (cancellation) {
      Promise.resolve(cancellation).then(() => {
        if (!settled) {
          cleanup();
          resolve();
        }
      });
    }
  });

const loadComicPaginationPages = async (sourceTabId, startUrl, options = {}) => {
  const sourceCollectionId = options.collectionId || stateManager.getCollectionId(sourceTabId);
  const paginationJob = options.job || null;
  const paginationJobIsCurrent = () =>
    !paginationJob || comicPaginationJobs.isCurrent(sourceTabId, paginationJob);
  if (
    removedTabIds.has(sourceTabId) ||
    isRuntimeCacheClearActive(sourceTabId) ||
    tabsNavigating.has(sourceTabId) ||
    !paginationJobIsCurrent() || sourceCollectionId !== stateManager.getCollectionId(sourceTabId)
  ) {
    return {
      success: false,
      cancelled: true,
      error: "页面正在加载或清理采集结果"
    };
  }
  const maxPages = Math.max(1, Math.min(48, Number(options.limit) || 48));
  const waitMs = Math.max(1000, Math.min(30000, (Number(options.waitSeconds) || 6) * 1000));
  const results = [];
  const seen = new Set();
  const sourceCollectionEpoch = getCollectionEpoch(sourceTabId);
  const collectionChanged = () => getCollectionEpoch(sourceTabId) !== sourceCollectionEpoch ||
    sourceCollectionId !== stateManager.getCollectionId(sourceTabId);
  const paginationCancelled = () => !paginationJobIsCurrent();
  const operationCancelled = () => collectionChanged() || paginationCancelled();
  const pageIndexBase = stateManager.getMaxComicPageIndex(sourceTabId);
  let nextUrl = startUrl;
  let retryUrl = "";
  let cancelled = false;

  const waitForPaginationDelay = async (delayMs) => {
    if (!paginationJob?.cancellation) {
      await timeout(delayMs);
      return;
    }
    await Promise.race([timeout(delayMs), paginationJob.cancellation]);
  };

  const prepareComicPageForScan = async (tabId, budgetMs) => {
    const settleMs = Math.max(
      COMIC_PAGE_SETTLE_MIN_MS,
      Math.min(COMIC_PAGE_SETTLE_MAX_MS, Number(budgetMs) || COMIC_PAGE_SETTLE_MIN_MS)
    );
    if (operationCancelled()) return;
    await sendMessageToTab(tabId, { type: MSG.START_AUTO_SCAN }).catch(() => null);
    if (operationCancelled()) return;
    await sendMessageToTab(tabId, {
      type: MSG.START_AUTO_SCROLL,
      payload: { profile: "comic", ignoreUserInterrupt: true }
    }).catch(() => null);
    await waitForPaginationDelay(settleMs);
    if (operationCancelled()) return;
    await sendMessageToTab(tabId, { type: MSG.STOP_AUTO_SCROLL }).catch(() => null);
    await waitForPaginationDelay(COMIC_PAGE_GRACE_MS);
  };

  while (nextUrl && results.length < maxPages) {
    if (operationCancelled()) {
      cancelled = true;
      break;
    }
    if (seen.has(nextUrl)) {
      nextUrl = "";
      break;
    }
    seen.add(nextUrl);
    const url = nextUrl;
    nextUrl = null;
    let tab = null;
    try {
      const startedAt = Date.now();
      tab = await chrome.tabs.create({ url, active: false });
      if (
        paginationJob &&
        !comicPaginationJobs.attachTemporaryTab(sourceTabId, paginationJob, tab.id)
      ) {
        cancelled = true;
        break;
      }
      await waitForTabComplete(tab.id, waitMs, paginationJob?.cancellation);
      if (operationCancelled()) {
        cancelled = true;
        break;
      }
      const remainingWaitMs = Math.max(COMIC_PAGE_SETTLE_MIN_MS, waitMs - (Date.now() - startedAt));
      await prepareComicPageForScan(tab.id, remainingWaitMs);
      if (operationCancelled()) {
        cancelled = true;
        break;
      }

      const scan = await sendMessageToTab(tab.id, { type: MSG.SCAN_IMAGES });
      if (operationCancelled()) {
        cancelled = true;
        break;
      }
      const pageIndex = pageIndexBase + results.length + 1;
      if (scan?.success !== true || !Array.isArray(scan.images)) {
        throw new Error(scan?.error || "分页图片扫描失败");
      }
      if (scan.images.length > 0) {
        const sequenceResult = await sendMessageToTab(tab.id, { type: MSG.GET_COMIC_SEQUENCE });
        if (operationCancelled()) {
          cancelled = true;
          break;
        }
        const annotatedImages = annotateComicPageImages(scan.images, sequenceResult?.sequence || [], {
          pageIndex,
          pageUrl: url
        });
        const merge = stateManager.mergeImages(sourceTabId, annotatedImages);
        results.push({ url, success: true, added: merge.added || 0, pageIndex });
      } else {
        results.push({ url, success: true, added: 0, pageIndex });
      }

      const paginationResult = await sendMessageToTab(tab.id, { type: MSG.GET_COMIC_PAGINATION });
      if (operationCancelled()) {
        cancelled = true;
        break;
      }
      if (paginationResult?.success && paginationResult.pagination?.nextUrl) {
        nextUrl = paginationResult.pagination.nextUrl;
      }

      await updateImageRefererRulesForTab(sourceTabId).catch(() => {});
      if (operationCancelled()) {
        cancelled = true;
        break;
      }
      notifyImagesUpdated(sourceTabId);
    } catch (error) {
      if (operationCancelled()) {
        cancelled = true;
        break;
      }
      retryUrl = url;
      results.push({ url, success: false, error: error?.message || "加载失败" });
    } finally {
      if (tab?.id && !paginationCancelled()) {
        try { await sendMessageToTab(tab.id, { type: MSG.STOP_AUTO_SCAN }); } catch { /* ignore */ }
        try { await sendMessageToTab(tab.id, { type: MSG.STOP_AUTO_SCROLL }); } catch { /* ignore */ }
      }
      if (tab?.id) { try { await chrome.tabs.remove(tab.id); } catch { /* ignore */ } }
      if (tab?.id && paginationJob) {
        comicPaginationJobs.releaseTemporaryTab(paginationJob, tab.id);
      }
    }
  }

  if (!cancelled) {
    notifyImagesUpdated(sourceTabId);
  }
  const resumeUrl = nextUrl || retryUrl || "";
  return {
    success: !cancelled,
    cancelled,
    error: cancelled
      ? (
          collectionChanged()
            ? "原网页已切换或采集结果已清空"
            : "漫画分页加载已取消"
        )
      : "",
    results,
    loadedPages: results.length,
    nextUrl: resumeUrl,
    hasMore: Boolean(resumeUrl),
    retryable: Boolean(retryUrl && !nextUrl)
  };
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
const withTimeout = (promise, timeoutMs, errorMessage) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(errorMessage || "操作超时"));
    }, Math.max(0, Number(timeoutMs) || 0));

    Promise.resolve(promise)
      .then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
  });

const notifyImagesUpdated = (tabId) => {
  if (!Number.isInteger(tabId)) return;
  chrome.runtime.sendMessage({
    type: MSG.IMAGES_UPDATED,
    payload: { tabId, collectionId: stateManager.getCollectionId(tabId) }
  }).catch(() => {});
};

const notifyAutoScrollStateChanged = (tabId, payload = {}) => {
  if (!Number.isInteger(tabId)) return;
  chrome.runtime.sendMessage({
    type: MSG.AUTO_SCROLL_STATE_CHANGED,
    payload: {
      tabId,
      ...payload
    }
  }).catch(() => {});
};

const safeFilenamePart = (text) =>
  String(text || "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 80);

const normalizeDomainForFolder = (domain) =>
  String(domain || "")
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

const baseFilename = (image, index = 0) => {
  const idPart = safeFilenamePart(image?.id || `img_${Date.now()}`);
  return index > 0 ? `${idPart}_${index}` : idPart;
};

const buildBatchZipFilename = async (tabId) => {
  const domain = normalizeDomainForFolder(await getTabHostname(tabId)) || "unknown";
  return `${domain}-${formatTimestampMinute()}-images.zip`;
};

const buildBatchZipPartFilename = (baseZipFilename, partIndex, totalParts) => {
  if (!Number.isInteger(totalParts) || totalParts <= 1) return baseZipFilename;
  const base = String(baseZipFilename || "images.zip");
  const withoutExt = base.replace(/\.zip$/i, "");
  const current = String(partIndex + 1).padStart(3, "0");
  return `${withoutExt}.part${current}.zip`;
};

const ensureUniqueArchiveFilename = (filename, usedNames) => {
  const safe = safeFilenamePart(filename || "image") || "image";
  const match = safe.match(/^(.*?)(\.[a-z0-9]{1,8})$/i);
  const base = match ? match[1] : safe;
  const ext = match ? match[2] : "";
  if (!usedNames.has(safe)) {
    usedNames.add(safe);
    return safe;
  }
  let counter = 2;
  while (counter < 100000) {
    const candidate = `${base}_${counter}${ext}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
    counter += 1;
  }
  const fallback = `${base}_${Date.now()}${ext}`;
  usedNames.add(fallback);
  return fallback;
};

const calculateCrc32 = (bytes) => {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const toDosDateTime = (date = new Date()) => {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = Math.max(1, date.getMonth() + 1);
  const day = Math.max(1, date.getDate());
  const hour = Math.max(0, date.getHours());
  const minute = Math.max(0, date.getMinutes());
  const second = Math.max(0, date.getSeconds());

  const dosTime = ((hour & 0x1f) << 11) | ((minute & 0x3f) << 5) | ((Math.floor(second / 2)) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
};

const createZipLocalHeader = ({ filenameBytes, crc32, size, dosTime, dosDate }) => {
  const buffer = new ArrayBuffer(30 + filenameBytes.length);
  const view = new DataView(buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, dosTime, true);
  view.setUint16(12, dosDate, true);
  view.setUint32(14, crc32, true);
  view.setUint32(18, size, true);
  view.setUint32(22, size, true);
  view.setUint16(26, filenameBytes.length, true);
  view.setUint16(28, 0, true);
  new Uint8Array(buffer, 30, filenameBytes.length).set(filenameBytes);
  return new Uint8Array(buffer);
};

const createZipCentralHeader = ({ filenameBytes, crc32, size, dosTime, dosDate, localOffset }) => {
  const buffer = new ArrayBuffer(46 + filenameBytes.length);
  const view = new DataView(buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, dosTime, true);
  view.setUint16(14, dosDate, true);
  view.setUint32(16, crc32, true);
  view.setUint32(20, size, true);
  view.setUint32(24, size, true);
  view.setUint16(28, filenameBytes.length, true);
  view.setUint16(30, 0, true);
  view.setUint16(32, 0, true);
  view.setUint16(34, 0, true);
  view.setUint16(36, 0, true);
  view.setUint32(38, 0, true);
  view.setUint32(42, localOffset, true);
  new Uint8Array(buffer, 46, filenameBytes.length).set(filenameBytes);
  return new Uint8Array(buffer);
};

const createZipEndRecord = ({ entries, centralSize, centralOffset }) => {
  const buffer = new ArrayBuffer(22);
  const view = new DataView(buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, entries, true);
  view.setUint16(10, entries, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  view.setUint16(20, 0, true);
  return new Uint8Array(buffer);
};

const buildZipBlob = (entries) => {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const filenameBytes = TEXT_ENCODER.encode(entry.filename);
    const size = entry.bytes.length >>> 0;
    const crc32 = calculateCrc32(entry.bytes);
    const { dosTime, dosDate } = toDosDateTime(entry.date || new Date());

    const localHeader = createZipLocalHeader({ filenameBytes, crc32, size, dosTime, dosDate });
    localParts.push(localHeader, entry.bytes);

    const centralHeader = createZipCentralHeader({
      filenameBytes,
      crc32,
      size,
      dosTime,
      dosDate,
      localOffset: offset
    });
    centralParts.push(centralHeader);
    offset += localHeader.length + size;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const endRecord = createZipEndRecord({
    entries: entries.length,
    centralSize,
    centralOffset: offset
  });

  return new Blob([...localParts, ...centralParts, endRecord], { type: "application/zip" });
};

const getDownloadCandidates = (image, preferHD = true, preferredUrl = null) => {
  const first = preferHD ? image?.hdSrc || image?.src : image?.src || image?.hdSrc;
  const second = preferHD ? image?.src : image?.hdSrc;
  const base = [preferredUrl, first, second, ...(image?.candidateUrls || []), image?.originalSrc].filter(Boolean);
  const expanded = [];
  for (const url of base) {
    expanded.push(url);
    if (/\.webp(?:\?|$)/i.test(url)) {
      const jpgAlt = url.replace(/\.webp(?=\?|$)/i, ".jpg");
      if (jpgAlt !== url) expanded.push(jpgAlt);
    }
  }
  return [...new Set(expanded)];
};

const isNoReceiverError = (message) =>
  /Receiving end does not exist|Could not establish connection/i.test(String(message || ""));

const ensureContentScript = async (tabId) => {
  let alreadyReady = false;
  let parsersReady = false;
  try {
    const probe = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        contentReady: Boolean(globalThis.__PIC_COLLECTOR_CONTENT_READY__),
        parsersReady: Boolean(globalThis.PageImageCollectorParsers)
      })
    });
    alreadyReady = Array.isArray(probe) && probe.some((item) => item?.result?.contentReady === true);
    parsersReady = Array.isArray(probe) && probe.some((item) => item?.result?.parsersReady === true);
  } catch (_error) {
    // Ignore probe failures and try direct injection.
  }

  try {
    if (!parsersReady) {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["vendor/content-parsers.js"]
      });
    }
    if (alreadyReady) return;
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content/content.js"]
    });
  } catch (error) {
    const message = String(error?.message || error || "");
    if (/has already been declared|Identifier .* already been declared/i.test(message)) {
      return;
    }
    throw error;
  }
};

const sendMessageToTab = async (tabId, message, options = {}) => {
  const retryOnNoReceiver = options.retryOnNoReceiver !== false;
  if (!tabId) return null;
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    const errorMessage = error?.message || String(error);
    if (retryOnNoReceiver && isNoReceiverError(errorMessage)) {
      try {
        await ensureContentScript(tabId);
        return await chrome.tabs.sendMessage(tabId, message);
      } catch (retryError) {
        return { success: false, error: retryError?.message || String(retryError) };
      }
    }
    return { success: false, error: errorMessage };
  }
};

const fetchBlob = (url, timeoutMs = 8000, sourceUrl = '') =>
  withImageRefererRequest(url, sourceUrl, () => fetchBlobUnscoped(url, timeoutMs));

const fetchBlobUnscoped = async (url, timeoutMs = 8000, maxBytes = Infinity, signal) => {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) throw new Error('Image request cancelled');
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const baseOptions = {
      signal: controller.signal,
      cache: "no-store",
      redirect: "follow"
    };

    const tryFetch = async (extraOptions = {}) => {
      const response = await fetch(url, { ...baseOptions, ...extraOptions });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      if (!Number.isFinite(maxBytes)) return await response.blob();
      if (Number(response.headers.get('content-length')) > maxBytes) {
        await response.body?.cancel();
        throw new Error('图片超过兼容预览大小限制，请下载原图查看');
      }
      const reader = response.body?.getReader();
      if (!reader) {
        const blob = await response.blob();
        if (blob.size > maxBytes) throw new Error('图片超过兼容预览大小限制，请下载原图查看');
        return blob;
      }
      const chunks = []; let bytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > maxBytes) throw new Error('图片超过兼容预览大小限制，请下载原图查看');
          chunks.push(value);
        }
        return new Blob(chunks, { type: response.headers.get('content-type') || '' });
      } finally { await reader.cancel().catch(() => {}); }
    };

    const isSinaImage = (() => {
      try {
        const parsed = new URL(url);
        return /\.sinaimg\.cn$/i.test(parsed.hostname);
      } catch (_error) {
        return false;
      }
    })();

    try {
      return await tryFetch();
    } catch (error) {
      if (!isSinaImage) throw error;
      // 微博图床经常要求 Referer，扩展上下文请求容易 403。
      return await tryFetch({
        referrer: "https://weibo.com/",
        referrerPolicy: "strict-origin-when-cross-origin"
      });
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controller.abort();
  }
};

const arrayBufferToBase64 = (arrayBuffer) => {
  const bytes = new Uint8Array(arrayBuffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
};

const blobToDataUrl = async (blob, fallbackMime = "application/octet-stream") => {
  const arrayBuffer = await blob.arrayBuffer();
  const base64 = arrayBufferToBase64(arrayBuffer);
  const mime = blob.type || fallbackMime;
  return `data:${mime};base64,${base64}`;
};

const convertBlobToJpg = async (blob) => {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas context unavailable");
    // JPEG has no alpha; transparent pixels would otherwise encode as black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, bitmap.width, bitmap.height);
    context.drawImage(bitmap, 0, 0);
    return await canvas.convertToBlob({ type: "image/jpeg", quality: JPG_CONVERT_QUALITY });
  } finally {
    bitmap.close();
  }
};

const convertBlobToPng = async (blob) => {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas context unavailable");
    context.drawImage(bitmap, 0, 0);
    return await canvas.convertToBlob({ type: "image/png" });
  } finally {
    bitmap.close();
  }
};

const PROBE_HEADER_BYTES = 131072;

const parseJpegDims = (view) => {
  let o = 2;
  while (o < view.byteLength - 8) {
    if (view.getUint8(o) !== 0xFF) { o++; continue; }
    const m = view.getUint8(o + 1);
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xCC) {
      return o + 8 < view.byteLength
        ? { width: view.getUint16(o + 7), height: view.getUint16(o + 5) }
        : null;
    }
    if (m === 0xFF) { o++; continue; }
    if (m === 0x00 || m === 0x01 || (m >= 0xD0 && m <= 0xD9)) { o += 2; continue; }
    if (o + 3 < view.byteLength) { o += 2 + view.getUint16(o + 2); } else break;
  }
  return null;
};

const parseWebpDims = (view) => {
  if (view.byteLength < 30) return null;
  const c = (i) => String.fromCharCode(view.getUint8(i));
  const chunk = c(12) + c(13) + c(14) + c(15);
  if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3FFF, height: view.getUint16(28, true) & 0x3FFF };
  if (chunk === "VP8L" && view.byteLength >= 25) {
    const b = view.getUint32(21, true);
    return { width: (b & 0x3FFF) + 1, height: ((b >> 14) & 0x3FFF) + 1 };
  }
  if (chunk === "VP8X") return {
    width: (view.getUint8(24) | (view.getUint8(25) << 8) | (view.getUint8(26) << 16)) + 1,
    height: (view.getUint8(27) | (view.getUint8(28) << 8) | (view.getUint8(29) << 16)) + 1
  };
  return null;
};

const parseDimsFromHeader = (buf) => {
  if (!buf || buf.byteLength < 30) return null;
  const v = new DataView(buf);
  const b0 = v.getUint8(0), b1 = v.getUint8(1);
  if (b0 === 0xFF && b1 === 0xD8) return parseJpegDims(v);
  if (b0 === 0x89 && b1 === 0x50 && buf.byteLength >= 24) return { width: v.getUint32(16), height: v.getUint32(20) };
  if (b0 === 0x52 && b1 === 0x49 && v.getUint8(8) === 0x57) return parseWebpDims(v);
  return null;
};

const isImageCollectionCurrent = (scope) => !Number.isInteger(scope.tabId) || (
  Boolean(scope.collectionId) && stateManager.getCollectionId(scope.tabId) === scope.collectionId &&
  !removedTabIds.has(scope.tabId) && !tabsNavigating.has(scope.tabId) && !isRuntimeCacheClearActive(scope.tabId)
);
const backgroundDimensionProbeQueue = globalThis.PageImageCollectorMetadata.createDimensionProbeQueue({
  concurrency: 8, successTtlMs: 0, failureTtlMs: 0, maxEntries: 0,
  probe: async (url, signal, context) => {
    const scope = JSON.parse(context);
    if (signal.aborted || !isImageCollectionCurrent(scope)) return { success: false, stale: true, width: 0, height: 0 };
    try {
      const result = await withImageRefererRequest(url, scope.sourceOrigin, () =>
        signal.aborted || !isImageCollectionCurrent(scope)
          ? { success: false, stale: true, width: 0, height: 0 }
          : probeImageDimensionsUnscoped(url, signal));
      return signal.aborted || !isImageCollectionCurrent(scope)
        ? { success: false, stale: true, width: 0, height: 0 }
        : result;
    } catch (error) { return { success: false, error: error?.message || 'Probe failed', width: 0, height: 0 }; }
  }
});
const probeImageDimensions = (url, sourceUrl = '', scope = {}) =>
  backgroundDimensionProbeQueue.get(url, JSON.stringify({ sourceOrigin: normalizeRefererOrigin(sourceUrl), ...scope }));

const COMPATIBILITY_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;
const backgroundImagePreviewQueue = globalThis.PageImageCollectorMetadata.createDimensionProbeQueue({
  concurrency: 4, successTtlMs: 0, failureTtlMs: 0, maxEntries: 0,
  probe: async (url, signal, context) => {
    const scope = JSON.parse(context);
    if (signal.aborted || !isImageCollectionCurrent(scope)) return { success: false, stale: true };
    try {
      const blob = await withImageRefererRequest(url, scope.sourceOrigin, () => {
        if (signal.aborted || !isImageCollectionCurrent(scope)) throw new Error('Image collection changed');
        return fetchBlobUnscoped(url, 10000, COMPATIBILITY_PREVIEW_MAX_BYTES, signal);
      });
      if (signal.aborted || !isImageCollectionCurrent(scope)) return { success: false, stale: true };
      const inspection = inspectImagePayload({ bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type, url });
      if (!inspection.ok) return { success: false, error: inspection.reason || 'Non-image response' };
      const verifiedMime = inspection.mimeType || mimeFromFormat(inspection.extension) || 'image/png';
      const dataUrl = await blobToDataUrl(blob.slice(0, blob.size, verifiedMime));
      return signal.aborted || !isImageCollectionCurrent(scope)
        ? { success: false, stale: true }
        : { success: true, dataUrl, sourceUrl: url, collectionId: scope.collectionId };
    } catch (error) { return { success: false, error: error?.message || 'Preview failed' }; }
  }
});
const getImagePreview = async (tabId, payload = {}) => {
  const scope = { tabId, collectionId: payload.collectionId };
  if (!isImageCollectionCurrent(scope)) return { success: false, stale: true };
  const image = stateManager.getImageById(tabId, payload.imageId);
  const url = String(payload.url || '');
  if (!image || !/^https?:/i.test(url) || !getDownloadCandidates(image, true).includes(url)) return { success: false, error: 'Unknown image candidate' };
  const sourceOrigin = normalizeRefererOrigin(await resolveImageRequestSource(tabId, url, image));
  return await backgroundImagePreviewQueue.get(url, JSON.stringify({ ...scope, sourceOrigin }));
};

const probeImageDimensionsUnscoped = async (url, signal) => {
  if (!url || typeof url !== "string") {
    return { success: false, error: "Invalid image URL" };
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) return { success: false, stale: true, width: 0, height: 0 };
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(url, { signal: controller.signal, cache: "no-store", redirect: "follow" });
    if (!resp.ok) return { success: false, error: `HTTP ${resp.status}` };

    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < PROBE_HEADER_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    reader.cancel().catch(() => {});

    const merged = new Uint8Array(total);
    let off = 0;
    for (const ch of chunks) { merged.set(ch, off); off += ch.length; }

    const contentType = String(resp.headers.get("content-type") || "").toLowerCase();
    const inspection = inspectImagePayload({ bytes: merged, mimeType: contentType, url });
    const formatTrusted = inspection.ok && Boolean(inspection.extension);
    const format = formatTrusted ? inspection.extension : formatFromUrl(url);

    const dims = parseDimsFromHeader(merged.buffer);
    if (dims && dims.width > 0 && dims.height > 0) {
      return { success: true, width: dims.width, height: dims.height, format, formatTrusted };
    }

    const blob = new Blob([merged]);
    try {
      const bitmap = await createImageBitmap(blob);
      const w = bitmap.width || 0, h = bitmap.height || 0;
      bitmap.close();
      if (w > 0 && h > 0) return { success: true, width: w, height: h, format, formatTrusted };
    } catch (_) {}

    return { success: false, error: "Header parse failed", width: 0, height: 0 };
  } catch (error) {
    return { success: false, error: error?.message || "Probe failed", width: 0, height: 0 };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
};

const downloadByUrl = async (url, filename, options = {}) => {
  const awaitCompletion = options.awaitCompletion === true;
  const requireNonZeroSize = options.requireNonZeroSize === true;
  const downloadTimeoutMs = Number(options.downloadTimeoutMs) > 0
    ? Number(options.downloadTimeoutMs)
    : 20 * 60 * 1000;
  const targetFilename = String(filename || "").replace(/^[/\\]+/, "");
  const urlKey = String(url || "");
  let shouldCleanupHint = false;
  if (options.overrideFilenameByUrl === true) {
    pendingFilenameHints.set(urlKey, {
      filename: targetFilename,
      conflictAction: "uniquify"
    });
    shouldCleanupHint = true;
  }

  const operation = async () => {
    let downloadId;
    let succeeded = false;
    try {
      try {
        await options.onStarting?.({
          url, filename: targetFilename, candidateIndex: options.candidateIndex || 0,
          candidateUrl: options.candidateUrl || url, remainingCandidateUrls: options.remainingCandidateUrls,
          fallbackUsed: options.fallbackUsed === true, converted: options.converted === true, startedAt: Date.now()
        });
      } catch (error) {
        throw Object.assign(new Error(`Failed to save download progress: ${error?.message || error}`), {
          code: "DOWNLOAD_PROGRESS_SAVE_FAILED", retryable: false
        });
      }
      downloadId = await chrome.downloads.download({
        url,
        filename: targetFilename,
        saveAs: false,
        conflictAction: "uniquify"
      });
      try {
        await options.onQueued?.({
          downloadId, url, candidateIndex: options.candidateIndex || 0,
          candidateUrl: options.candidateUrl || url, remainingCandidateUrls: options.remainingCandidateUrls,
          fallbackUsed: options.fallbackUsed === true, converted: options.converted === true
        });
      } catch (error) {
        // An untracked browser download must not be followed by another candidate.
        try { await chrome.downloads.cancel(downloadId); } catch (_cancelError) { /* Report the original persistence failure. */ }
        throw Object.assign(new Error(`Failed to save download progress: ${error?.message || error}`), {
          code: "DOWNLOAD_PROGRESS_SAVE_FAILED", retryable: false, downloadId
        });
      }

      if (awaitCompletion) {
        let terminal = await waitForDownloadTerminal(downloadId, downloadTimeoutMs);
        let retryable = true;
        if (terminal.state === "timeout" || terminal.state === "unknown") {
          try {
            await chrome.downloads.cancel(downloadId);
          } catch (_cancelError) {
            const current = await getDownloadStats(downloadId);
            if (current.state === "complete" || current.state === "interrupted") terminal = current;
            else retryable = current.state === "interrupted";
          }
        }
        if (terminal.state !== "complete") {
          const cancelled = terminal.error === "USER_CANCELED";
          throw Object.assign(new Error(`Download ${terminal.state}${terminal.error ? `: ${terminal.error}` : ""}`), {
            code: terminal.error || terminal.state, cancelled, retryable: retryable && !cancelled, downloadId
          });
        }
        if (requireNonZeroSize && Number(terminal.fileSize) <= 0) {
          const confirmedSize = await waitForDownloadNonZeroSize(downloadId);
          if (confirmedSize <= 0) throw new Error("Download complete but file is empty");
        }
      }
      succeeded = true;
      return { success: true, downloadId, url, state: awaitCompletion ? "complete" : "in_progress" };
    } finally {
      if (shouldCleanupHint) {
        if (awaitCompletion || !succeeded) pendingFilenameHints.delete(urlKey);
        else setTimeout(() => pendingFilenameHints.delete(urlKey), 5 * 60 * 1000);
      }
    }
  };
  return await withImageRefererRequest(url, options.sourceUrl, operation);
};

const downloadBlobAsFile = async (
  blob,
  filename,
  fallbackMime = "application/octet-stream",
  options = {}
) => {
  const awaitCompletion = options.awaitCompletion === true;
  const revokeDelayMs = Number(options.objectUrlRevokeDelayMs) > 0
    ? Number(options.objectUrlRevokeDelayMs)
    : 5 * 60 * 1000;
  const canUseObjectUrl =
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof URL.revokeObjectURL === "function";

  if (canUseObjectUrl && options.forceDataUrl !== true) {
    const objectUrl = URL.createObjectURL(blob);
    try {
      return await downloadByUrl(objectUrl, filename, {
        ...options,
        awaitCompletion
      });
    } finally {
      const revoke = () => {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch (_error) {
          // Ignore revoke errors.
        }
      };
      setTimeout(revoke, awaitCompletion ? 30 * 1000 : revokeDelayMs);
    }
  }

  const dataUrl = await blobToDataUrl(blob, fallbackMime);
  return await downloadByUrl(dataUrl, filename, {
    ...options,
    awaitCompletion
  });
};

const downloadByBlob = async (blob, filename, options = {}) => {
  return await downloadBlobAsFile(blob, filename, "image/jpeg", options);
};

const buildZipEntryFromImage = async (image, options = {}) => {
  const { convertToJpg = false, index = 0, preferHD = true } = options;
  const candidates = getDownloadCandidates(image, preferHD);
  if (candidates.length === 0) {
    return { success: false, error: "No image URL available", fallbackUsed: false };
  }

  let lastError = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const url = candidates[i];
    try {
      let blob = await fetchBlob(url, 8000, image.sourceUrl);
      let filename = "";
      let converted = false;

      const type = String(blob.type || "").toLowerCase() || mimeFromFormat(formatFromUrl(url)).toLowerCase();
      const originalBytes = new Uint8Array(await blob.arrayBuffer());
      const inspection = inspectImagePayload({
        bytes: originalBytes,
        mimeType: type,
        url
      });
      if (!inspection.ok) {
        lastError = new Error(inspection.reason || "Non-image response");
        continue;
      }

      if (convertToJpg && shouldConvertImageToJpg({ inspection, mimeType: type, url })) {
        try {
          blob = await convertBlobToJpg(blob);
          filename = `${baseFilename(image, index)}.jpg`;
          converted = true;
        } catch (_convertError) {
          // Conversion failure should not break ZIP download; fallback to original blob.
          const ext = resolveImagePayloadExtension({
            inspection,
            mimeType: blob.type,
            url
          });
          filename = `${baseFilename(image, index)}.${ext}`;
        }
      } else {
        const ext = resolveImagePayloadExtension({
          inspection,
          mimeType: blob.type,
          url
        });
        filename = `${baseFilename(image, index)}.${ext}`;
      }

      const bytes = converted ? new Uint8Array(await blob.arrayBuffer()) : originalBytes;
      if (bytes.length === 0) {
        lastError = new Error("Empty image data");
        continue;
      }

      return {
        success: true,
        filename,
        bytes,
        converted,
        fallbackUsed: i > 0
      };
    } catch (error) {
      lastError = error;
    }
  }

  return {
    success: false,
    error: lastError?.message || "Download failed",
    fallbackUsed: false
  };
};

const finalizeZipPartDownload = async (tabId, entries, options = {}) => {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { success: true, partFilename: "" };
  }

  const partIndex = Number.isInteger(options.partIndex) ? options.partIndex : 0;
  const baseZipFilename = String(options.baseZipFilename || "images.zip");
  const partLabel = `${partIndex + 1}`;

  emitDownloadStatus(tabId, {
    active: true,
    mode: "zip",
    phase: "zip_part_build",
    partIndex: partIndex + 1
  });

  const partFilename = buildBatchZipPartFilename(baseZipFilename, partIndex, Number(options.partCount) || 1);
  const zipBlob = buildZipBlob(entries);
  if (!zipBlob || Number(zipBlob.size) <= 0) {
    return {
      success: false,
      error: `ZIP第 ${partLabel} 卷构建失败: Empty zip blob`,
      partFilename
    };
  }

  emitDownloadStatus(tabId, {
    active: true,
    mode: "zip",
    phase: "zip_part_download",
    partIndex: partIndex + 1
  });

  try {
    await downloadBlobAsFile(zipBlob, partFilename, "application/zip", {
      overrideFilenameByUrl: true,
      awaitCompletion: true,
      downloadTimeoutMs: 30 * 60 * 1000,
      requireNonZeroSize: true
    });
    return { success: true, partFilename };
  } catch (error) {
    return {
      success: false,
      error: `ZIP第 ${partLabel} 卷下载失败: ${error?.message || "未知错误"}`,
      partFilename
    };
  }
};

const downloadBatchAsZip = async (tabId, selectedImages, options = {}) => {
  const { convertToJpg = false, preferHD = true } = options;
  const zipPartOptions = normalizeZipPartOptions(options);
  const results = [];
  const usedNames = new Set();
  const totalSelected = Number(selectedImages.length) || 0;
  const baseZipFilename = await buildBatchZipFilename(tabId);
  const zipFileNames = [];
  const currentPartEntries = [];
  let currentPartBytes = 0;
  let downloadedParts = 0;
  let packedCount = 0;

  const flushCurrentPart = async (expectMoreParts = false) => {
    if (currentPartEntries.length === 0) {
      return { success: true };
    }

    const entriesToFlush = currentPartEntries.splice(0, currentPartEntries.length);
    currentPartBytes = 0;
    const result = await finalizeZipPartDownload(tabId, entriesToFlush, {
      baseZipFilename,
      partIndex: downloadedParts,
      partCount: expectMoreParts ? downloadedParts + 2 : downloadedParts + 1
    });
    if (!result.success) {
      emitDownloadStatus(tabId, {
        active: false,
        mode: "zip",
        phase: "failed",
        current: packedCount,
        total: selectedImages.length,
        partIndex: downloadedParts + 1,
        partCount: zipFileNames.length + 1,
        error: result.error
      });
      return {
        success: false,
        error: result.error,
        zipped: true,
        zipPartCount: zipFileNames.length + 1,
        downloadedPartCount: downloadedParts,
        zipFileNames,
        packed: packedCount,
        failed: selectedImages.length - packedCount,
        results
      };
    }

    zipFileNames.push(result.partFilename);
    downloadedParts += 1;
    await timeout(0);
    return { success: true };
  };

  for (let i = 0; i < selectedImages.length; i += 1) {
    const image = selectedImages[i];
    const entryResult = await buildZipEntryFromImage(image, {
      convertToJpg,
      preferHD,
      index: i + 1
    });

    if (image.id && image.hdSrc && image.hdSrc !== image.src) {
      stateManager.markHdRejected(tabId, image.id, entryResult.fallbackUsed === true, image.collectionId);
    }

    if (entryResult.success) {
      const uniqueName = ensureUniqueArchiveFilename(entryResult.filename, usedNames);
      const entryBytes = Number(entryResult.bytes?.length) || 0;
      const willOverflowByFiles = currentPartEntries.length >= zipPartOptions.zipPartMaxFiles;
      const willOverflowByBytes =
        currentPartEntries.length > 0 &&
        currentPartBytes + entryBytes > zipPartOptions.zipPartMaxBytes;

      if (willOverflowByFiles || willOverflowByBytes) {
        const flushResult = await flushCurrentPart(true);
        if (!flushResult.success) {
          return flushResult;
        }
      }

      currentPartEntries.push({
        filename: uniqueName,
        bytes: entryResult.bytes,
        date: new Date()
      });
      currentPartBytes += entryBytes;
      packedCount += 1;
      results.push({
        imageId: image.id,
        collectionId: image.collectionId,
        success: true,
        converted: entryResult.converted,
        fallbackUsed: entryResult.fallbackUsed
      });
    } else {
      results.push({
        imageId: image.id,
        collectionId: image.collectionId,
        success: false,
        error: entryResult.error || "Download failed",
        fallbackUsed: entryResult.fallbackUsed === true
      });
    }

    emitDownloadStatus(tabId, {
      active: true,
      mode: "zip",
      current: i + 1,
      total: selectedImages.length,
      phase: "zip",
      partIndex: downloadedParts + 1,
      result: {
        success: entryResult.success === true,
        converted: entryResult.converted === true,
        fallbackUsed: entryResult.fallbackUsed === true,
        filename: entryResult.filename || "",
        error: entryResult.error ? String(entryResult.error).slice(0, 200) : ""
      }
    });
  }

  if (packedCount === 0) {
    emitDownloadStatus(tabId, {
      active: false,
      mode: "zip",
      phase: "failed",
      current: 0,
      total: selectedImages.length,
      error: "未能获取可打包的图片"
    });
    return { success: false, error: "未能获取可打包的图片", results, zipped: true };
  }

  const finalFlushResult = await flushCurrentPart(false);
  if (!finalFlushResult.success) {
    return finalFlushResult;
  }

  emitDownloadStatus(tabId, {
    active: false,
    mode: "zip",
    phase: packedCount < selectedImages.length ? "completed_with_errors" : "completed",
    current: packedCount,
    total: selectedImages.length,
    succeeded: packedCount,
    failed: selectedImages.length - packedCount,
    partIndex: zipFileNames.length,
    partCount: zipFileNames.length,
    error: ""
  });

  return {
    success: true,
    zipped: true,
    zipFileName: zipFileNames[0] || baseZipFilename,
    zipFileNames,
    zipPartCount: zipFileNames.length,
    splitZip: zipFileNames.length > 1,
    packed: packedCount,
    failed: selectedImages.length - packedCount,
    results
  };
};

const startOffscreenZipPartDownload = async (payload = {}) => {
  const tabId = Number(payload.tabId);
  const taskId = String(payload.taskId || "");
  const partId = String(payload.partId || "");
  const objectUrl = String(payload.objectUrl || "");
  const filename = String(payload.filename || "images.zip");
  const partIndex = Number(payload.partIndex) || 1;
  const partCount = Number(payload.partCount) || 1;

  if (!Number.isInteger(tabId) || !taskId || !partId || !objectUrl) {
    return { success: false, error: "Invalid ZIP part download payload" };
  }
  const activeStatus = batchDownloadStatusByTab.get(tabId);
  if (activeStatus && activeStatus.taskId !== taskId) {
    return { success: false, error: "Stale ZIP task" };
  }

  emitDownloadStatus(tabId, {
    active: true,
    mode: "zip",
    phase: "zip_part_download",
    partIndex,
    partCount,
    taskId,
    error: ""
  });

  try {
    const result = await downloadByUrl(objectUrl, filename, {
      overrideFilenameByUrl: true,
      awaitCompletion: false
    });
    const record = {
      downloadId: result.downloadId,
      tabId,
      taskId,
      partId,
      partIndex,
      partCount,
      objectUrl,
      filename,
      createdAt: Date.now()
    };
    await savePendingZipPartDownload(record);

    const terminal = await getDownloadStats(result.downloadId);
    if (terminal.state === "complete") {
      let fileSize = Number(terminal.fileSize) || 0;
      if (fileSize <= 0) {
        fileSize = await waitForDownloadNonZeroSize(result.downloadId);
      }
      await notifyOffscreenZipPartDone(record, {
        success: fileSize > 0,
        downloadId: result.downloadId,
        fileSize,
        error: fileSize > 0 ? "" : "Download complete but file is empty"
      });
      await removePendingZipPartDownload(result.downloadId);
      return { success: true, downloadId: result.downloadId };
    }
    if (terminal.state === "interrupted") {
      await notifyOffscreenZipPartDone(record, {
        success: false,
        downloadId: result.downloadId,
        fileSize: 0,
        error: terminal.error || "download_interrupted"
      });
      await removePendingZipPartDownload(result.downloadId);
      return { success: true, downloadId: result.downloadId };
    }

    return { success: true, downloadId: result.downloadId };
  } catch (error) {
    return {
      success: false,
      error: error?.message || "ZIP part download failed"
    };
  }
};

const startOffscreenZipTask = async (tabId, selectedImages, options = {}) => {
  const taskId = createZipTaskId(tabId);
  const baseZipFilename = await buildBatchZipFilename(tabId);
  const zipPartOptions = normalizeZipPartOptions(options);
  emitDownloadStatus(tabId, {
    active: true,
    mode: "zip",
    phase: "zip_prepare",
    current: 0,
    total: selectedImages.length,
    taskId,
    error: ""
  });
  startingOffscreenZipTasks.add(taskId);
  let response;
  try {
    response = await sendOffscreenMessage(MSG.OFFSCREEN_ZIP_START, {
      taskId,
      tabId,
      images: await Promise.all(selectedImages.map(async image => ({ ...image, sourceUrl: await resolveImageRequestSource(tabId, image.src, image) }))),
      options: {
        convertToJpg: options.convertToJpg === true,
        preferHD: options.preferHD !== false,
        baseZipFilename,
        zipPartPreset: zipPartOptions.zipPartPreset,
        zipPartMaxBytes: zipPartOptions.zipPartMaxBytes,
        zipPartMaxFiles: zipPartOptions.zipPartMaxFiles
      }
    });
  } finally {
    startingOffscreenZipTasks.delete(taskId);
  }

  if (!response?.success) {
    throw new Error(response?.error || "启动 ZIP 任务失败");
  }

  return {
    success: true,
    zipped: true,
    accepted: true,
    active: true,
    taskId,
    zipFileName: baseZipFilename,
    zipFileNames: [],
    zipPartCount: 0,
    packed: 0,
    failed: 0,
    results: []
  };
};

const finishOffscreenZipTask = (payload = {}) => {
  const tabId = Number(payload.tabId);
  const taskId = String(payload.taskId || "");
  const result = payload.result || {};
  if (!Number.isInteger(tabId)) return { success: false, error: "Invalid tab id" };
  const activeStatus = batchDownloadStatusByTab.get(tabId);
  if (activeStatus && taskId && activeStatus.taskId !== taskId) {
    return { success: true, ignored: true };
  }

  activeBatchDownloads.delete(tabId);

  const results = Array.isArray(result.results) ? result.results : [];
  for (const item of results) {
    if (item?.imageId && item.fallbackUsed === true) {
      stateManager.markHdRejected(tabId, item.imageId, true, item.collectionId);
    }
  }

  if (result.success === true) {
    const packed = Number(result.packed) || results.filter((item) => item?.success === true).length;
    const total = Number(result.total) || results.length || packed;
    const failed = Number.isFinite(Number(result.failed))
      ? Math.max(0, Number(result.failed))
      : Math.max(0, total - packed);
    emitDownloadStatus(tabId, {
      active: false,
      mode: "zip",
      phase: failed > 0 ? "completed_with_errors" : "completed",
      current: packed,
      total,
      succeeded: packed,
      failed,
      partIndex: Number(result.zipPartCount) || 1,
      partCount: Number(result.zipPartCount) || 1,
      taskId,
      error: ""
    });
    return { success: true };
  }

  emitDownloadStatus(tabId, {
    active: false,
    mode: "zip",
    phase: "failed",
    current: Number(result.packed) || 0,
    total: Number(result.total) || 0,
    partIndex: Number(result.downloadedPartCount) || 0,
    partCount: Number(result.zipPartCount) || 0,
    taskId,
    error: result.error || "ZIP 任务失败"
  });
  return { success: true };
};

// A native download keeps the browser's own request (cookies, single-use
// links), so it is not fetched beforehand. Only a response the server itself
// labelled as text is fetched again afterwards; when that body proves to be an
// error page or JSON, the file saved under an image name is removed.
const TEXT_RESPONSE_MIME = /^(?:text\/[^;]+|application\/(?:json|xml|xhtml\+xml|[^;]+\+json))$/;
const removeTextDownload = async (downloadId, url, sourceUrl) => {
  try {
    const [item] = await chrome.downloads.search({ id: downloadId });
    const mime = String(item?.mime || "").split(";")[0].trim().toLowerCase();
    if (item?.state !== "complete" || !TEXT_RESPONSE_MIME.test(mime)) return false;
    const blob = await fetchBlob(url, 25000, sourceUrl);
    if (!isTextErrorPayload(new Uint8Array(await blob.arrayBuffer()))) return false;
  } catch (_error) {
    return false;
  }
  await chrome.downloads.removeFile(downloadId).catch(() => {});
  return true;
};
// A single download is reported once queued; its check runs when it lands.
const removeTextDownloadWhenDone = async (downloadId, url, sourceUrl) => {
  const terminal = await waitForDownloadTerminal(downloadId);
  return terminal.state === "complete" && await removeTextDownload(downloadId, url, sourceUrl);
};

const downloadImage = async (image, options = {}) => {
  const { convertToJpg = false, index = 0, preferHD = true } = options;
  const candidates = Array.isArray(options.remainingCandidateUrls)
    ? options.remainingCandidateUrls : getDownloadCandidates(image, preferHD);
  if (candidates.length === 0) {
    return { success: false, error: "No image URL available", fallbackUsed: false };
  }

  let lastError = null;
  const jpgBaseName = `${baseFilename(image, index)}.jpg`;
  const sourceUrl = options.sourceUrl || image.sourceUrl;
  const startCandidateIndex = !Array.isArray(options.remainingCandidateUrls) && options.resumeAfterUrl !== undefined
    ? Math.max(0, candidates.indexOf(options.resumeAfterUrl) + 1)
    : Math.max(0, Number(options.startCandidateIndex) || 0);
  const usedFallback = candidateIndex => options.recoveryFallback === true || candidateIndex > 0;
  const candidateOptions = (candidateIndex) => ({
    ...options, sourceUrl, candidateIndex, candidateUrl: candidates[candidateIndex],
    remainingCandidateUrls: candidates.slice(candidateIndex + 1).filter(url => /^https?:/i.test(url) && !nonImageUrls.has(url)),
    fallbackUsed: usedFallback(candidateIndex)
  });
  const stoppedResult = (error) => error?.cancelled || error?.code === "USER_CANCELED" || error?.retryable === false
    ? { success: false, cancelled: Boolean(error.cancelled || error.code === "USER_CANCELED"), error: error.message || "Download stopped", fallbackUsed: false, retryable: false }
    : null;

  // Addresses whose response was shown to be an error page or other text; the
  // browser would save that same response as an image file, so they are not
  // handed to a direct download afterwards.
  // Judged from the body, not the header: a real image labelled text/html keeps
  // its direct-download fallback.
  const nonImageUrls = new Set();
  const rejectPayload = (url, inspection, bytes) => {
    if (isTextErrorPayload(bytes)) nonImageUrls.add(url);
    return new Error(inspection.reason || "Non-image response");
  };

  const downloadVerifiedOriginal = async (url, candidateIndex) => {
    const blob = await fetchBlob(url, 25000, sourceUrl);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const inspection = inspectImagePayload({
      bytes,
      mimeType: String(blob.type || "").toLowerCase() || mimeFromFormat(formatFromUrl(url)).toLowerCase(),
      url
    });
    if (!inspection.ok) {
      throw rejectPayload(url, inspection, bytes);
    }
    const ext = resolveImagePayloadExtension({
      inspection,
      mimeType: blob.type,
      url
    });
    const filename = `${baseFilename(image, index)}.${ext}`;
    return {
      ...(await downloadBlobAsFile(
        blob,
        filename,
        inspection.mimeType || blob.type || mimeFromFormat(ext) || "application/octet-stream",
        candidateOptions(candidateIndex)
      )),
      converted: false,
      fallbackUsed: usedFallback(candidateIndex)
    };
  };

  if (convertToJpg) {
    for (let i = startCandidateIndex; i < candidates.length; i += 1) {
      const url = candidates[i];
      try {
        const blob = await fetchBlob(url, 25000, sourceUrl);
        const type = String(blob.type || "").toLowerCase() || mimeFromFormat(formatFromUrl(url)).toLowerCase();
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const inspection = inspectImagePayload({ bytes, mimeType: type, url });
        if (!inspection.ok) {
          throw rejectPayload(url, inspection, bytes);
        }
        if (shouldConvertImageToJpg({ inspection, mimeType: type, url })) {
          const jpgBlob = await convertBlobToJpg(blob);
          try {
            return {
              ...(await downloadByBlob(jpgBlob, jpgBaseName, { ...candidateOptions(i), converted: true })),
              converted: true,
              fallbackUsed: usedFallback(i)
            };
          } catch (downloadError) {
            if (stoppedResult(downloadError)) return stoppedResult(downloadError);
            // Conversion result download failed, continue and fallback to direct URL.
            lastError = downloadError;
          }
        } else {
          const ext = resolveImagePayloadExtension({
            inspection,
            mimeType: blob.type,
            url
          });
          return {
            ...(await downloadBlobAsFile(
              blob,
              `${baseFilename(image, index)}.${ext}`,
              inspection.mimeType || blob.type || mimeFromFormat(ext) || "application/octet-stream",
              candidateOptions(i)
            )),
            converted: false,
            fallbackUsed: usedFallback(i)
          };
        }
      } catch (error) {
        if (stoppedResult(error)) return stoppedResult(error);
        lastError = error;
      }
    }
  }

  for (let i = startCandidateIndex; i < candidates.length; i += 1) {
    const url = candidates[i];
    if (nonImageUrls.has(url)) continue;
    const extFromUrl = extensionFromUrl(url, "");
    if (!extFromUrl) {
      try {
        return await downloadVerifiedOriginal(url, i);
      } catch (error) {
        if (stoppedResult(error)) return stoppedResult(error);
        lastError = error;
        if (nonImageUrls.has(url)) continue;
      }
    }
    const filename = `${baseFilename(image, index)}.${extFromUrl || "jpg"}`;
    try {
      const result = await downloadByUrl(url, filename, candidateOptions(i));
      if (result.state === "complete") {
        if (await removeTextDownload(result.downloadId, url, sourceUrl)) {
          nonImageUrls.add(url);
          lastError = new Error("text response is not an image");
          continue;
        }
      } else {
        removeTextDownloadWhenDone(result.downloadId, url, sourceUrl).catch(() => {});
      }
      return {
        ...result,
        converted: false,
        fallbackUsed: usedFallback(i)
      };
    } catch (error) {
      if (stoppedResult(error)) return stoppedResult(error);
      lastError = error;
      if (extFromUrl) {
        try {
          return await downloadVerifiedOriginal(url, i);
        } catch (verifiedError) {
          if (stoppedResult(verifiedError)) return stoppedResult(verifiedError);
          lastError = verifiedError;
        }
      }
    }
  }

  return {
    success: false,
    error: lastError?.message || "Download failed",
    fallbackUsed: false
  };
};

const prepareClipboardPayload = async (image, options = {}) => {
  const preferredUrl = options?.preferredUrl || null;
  const preferHD = options?.preferHD === true;
  const candidates = getDownloadCandidates(image, preferHD, preferredUrl);
  if (candidates.length === 0) {
    return { success: false, error: "COPY_URL_ONLY", url: "" };
  }

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    try {
      let blob = await fetchBlob(candidate, 10000, image.sourceUrl);
      let mime =
        String(blob.type || "").toLowerCase() ||
        mimeFromFormat(formatFromUrl(candidate)).toLowerCase();

      if (!mime.startsWith("image/")) {
        const fromUrl = mimeFromFormat(formatFromUrl(candidate));
        mime = fromUrl || "image/png";
      }

      // Clipboard 写入在 Chrome 里对 PNG 兼容性最好，统一转成 PNG。
      const pngBlob = await convertBlobToPng(blob);
      const dataUrl = await blobToDataUrl(pngBlob, "image/png");
      return {
        success: true,
        dataUrl,
        mime: "image/png",
        sourceUrl: candidate,
        fallbackUsed: i > 0
      };
    } catch (_error) {
      // Continue fallback candidates.
    }
  }

  const fallbackUrl = candidates[0];
  return { success: false, error: "COPY_URL_ONLY", url: fallbackUrl };
};

const getTabIdFromMessage = (message, sender) => {
  if (Number.isInteger(message?.tabId)) return message.tabId;
  if (Number.isInteger(sender?.tab?.id)) return sender.tab.id;
  return null;
};

const withDisplaySource = (image, enableHD) => {
  const useHd = enableHD && image.hdSrc && image.hdSrc !== image.src && !image.hdRejected;
  const area = Number(image.area) || ((Number(image.width) || 0) * (Number(image.height) || 0));
  const maxArea = Math.max(
    area,
    Number(image.maxArea) || 0,
    (Number(image.maxWidth) || 0) * (Number(image.maxHeight) || 0)
  );
  const isHighResolution = maxArea >= 1280 * 720;
  const hasLargerCandidate = Boolean(image.hdSrc && image.hdSrc !== image.src && !image.hdRejected);
  return {
    ...image,
    displaySrc: useHd ? image.hdSrc : image.src,
    isHD: hasLargerCandidate || isHighResolution
  };
};

const runScanForTab = async (tabId) => {
  if (removedTabIds.has(tabId) || isRuntimeCacheClearActive(tabId) || tabsNavigating.has(tabId)) {
    return {
      success: false,
      stale: true,
      error: "页面正在加载或清理采集结果"
    };
  }
  const collectionEpoch = getCollectionEpoch(tabId);
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.url) {
      stateManager.setPageUrl(tabId, tab.url);
    }
  } catch { /* scan can continue without navigation metadata */ }
  stateManager.setScanning(tabId, true);
  try {
    const response = await sendMessageToTab(tabId, { type: MSG.SCAN_IMAGES });
    if (!response?.success) {
      const error = response?.error || "Content script unavailable";
      return { success: false, error };
    }
    if (getCollectionEpoch(tabId) !== collectionEpoch) {
      return {
        success: false,
        stale: true,
        error: "原网页已切换或采集结果已清空"
      };
    }

    const merge = stateManager.mergeImages(tabId, response.images || []);
    await updateImageRefererRulesForTab(tabId).catch(() => {});
    if (
      removedTabIds.has(tabId) ||
      tabsNavigating.has(tabId) ||
      isRuntimeCacheClearActive(tabId) ||
      getCollectionEpoch(tabId) !== collectionEpoch
    ) {
      return {
        success: false,
        stale: true,
        error: "原网页已切换或采集结果已清空"
      };
    }
    notifyImagesUpdated(tabId);
    return {
      success: true,
      ...merge
    };
  } finally {
    stateManager.setScanning(tabId, false);
  }
};

const syncRightClickForTab = async (tabId, enabled, options = {}) => {
  const result = await sendMessageToTab(tabId, {
    type: MSG.TOGGLE_RIGHT_CLICK,
    enabled: enabled === true
  }, options);
  return {
    success: result?.success === true,
    error: result?.error || "同步右键解锁状态失败"
  };
};

const syncAutoScrollForTab = async (tabId, enabled, options = {}) => {
  const result = await sendMessageToTab(tabId, {
    type: enabled === true ? MSG.START_AUTO_SCROLL : MSG.STOP_AUTO_SCROLL,
    payload: enabled === true && options.profile ? { profile: options.profile } : {}
  }, options);
  return {
    success: result?.success === true,
    error: result?.error || "同步自动滚动状态失败"
  };
};

const focusSourceTabAndStartAutoScroll = async (tabId) => {
  if (!Number.isInteger(tabId)) {
    return { success: false, error: "No active tab id" };
  }

  try {
    await chrome.tabs.update(tabId, { active: true });
  } catch (error) {
    return { success: false, error: error?.message || "切换原网页失败" };
  }

  const autoScanResult = await sendMessageToTab(tabId, {
    type: MSG.START_AUTO_SCAN
  }, { retryOnNoReceiver: false });

  const autoScrollResult = await sendMessageToTab(tabId, {
    type: MSG.START_AUTO_SCROLL,
    payload: { profile: "comic" }
  }, { retryOnNoReceiver: false });

  if (autoScrollResult?.success !== false) {
    notifyAutoScrollStateChanged(tabId, {
      enabled: true,
      reason: "workspace_jump",
      finished: false
    });
  }

  return {
    success: autoScrollResult?.success !== false,
    autoScanSuccess: autoScanResult?.success !== false,
    error: autoScrollResult?.error || ""
  };
};

const offscreenRefererLeases = new Map();
// Messages only the extension's own offscreen ZIP document may send: they
// start downloads with caller-supplied URLs and file names.
const OFFSCREEN_ONLY_MESSAGES = new Set([
  MSG.OFFSCREEN_ZIP_PROGRESS, MSG.OFFSCREEN_ZIP_PART_READY, MSG.OFFSCREEN_ZIP_DONE, MSG.OFFSCREEN_ZIP_PART_DONE
]);
const isOffscreenSender = (sender) => sender?.id === chrome.runtime.id && sender?.url === OFFSCREEN_DOCUMENT_URL;
const handleMessage = async (message, sender) => {
  if (OFFSCREEN_ONLY_MESSAGES.has(message?.type) && !isOffscreenSender(sender)) {
    return { success: false, error: 'Invalid ZIP message context' };
  }
  if (message?.type === 'ACQUIRE_IMAGE_REFERER' || message?.type === 'RELEASE_IMAGE_REFERER') {
    if (!isOffscreenSender(sender)) return { success: false, error: 'Invalid image request context' };
    await loadImageRefererMetadata();
    if (message.type === 'RELEASE_IMAGE_REFERER') {
      const token = String(message.payload?.token || '');
      const timer = offscreenRefererLeases.get(token);
      await imageRefererBroker.release(token);
      clearTimeout(timer);
      offscreenRefererLeases.delete(token);
      return { success: true };
    }
    const token = await imageRefererBroker.acquire(message.payload?.url, message.payload?.sourceUrl);
    if (token) offscreenRefererLeases.set(token, setTimeout(() => {
      imageRefererBroker.release(token).catch(error => console.warn('[图片采集查看器] Referer cleanup failed', error));
      offscreenRefererLeases.delete(token);
    }, 60_000));
    return { success: true, token };
  }
  await stateManager.ensureReady();
  const tabId = getTabIdFromMessage(message, sender);
  const payload = message?.payload || {};
  if (
    Number.isInteger(sender?.tab?.id) &&
    /^https?:/.test(sender.tab.url || '') &&
    !tabsNavigating.has(sender.tab.id) &&
    !isRuntimeCacheClearActive(sender.tab.id)
  ) {
    stateManager.setPageUrl(sender.tab.id, sender.tab.url);
  }

  switch (message?.type) {
    case MSG.OFFSCREEN_ZIP_PROGRESS: {
      await ensureDownloadStatusesLoaded();
      const progressTabId = Number(payload.tabId);
      const taskId = String(payload.taskId || "");
      const patch = payload.patch || {};
      if (!Number.isInteger(progressTabId) || !taskId) {
        return { success: false, error: "Invalid ZIP progress payload" };
      }
      const activeStatus = batchDownloadStatusByTab.get(progressTabId);
      if (activeStatus && activeStatus.taskId !== taskId) {
        return { success: true, ignored: true };
      }
      emitDownloadStatus(progressTabId, { ...patch, taskId });
      return { success: true };
    }

    case MSG.OFFSCREEN_ZIP_PART_READY: {
      await ensureDownloadStatusesLoaded();
      return await startOffscreenZipPartDownload(payload);
    }

    case MSG.OFFSCREEN_ZIP_DONE: {
      await ensureDownloadStatusesLoaded();
      return finishOffscreenZipTask(payload);
    }

    case MSG.OFFSCREEN_ZIP_PART_DONE: {
      if (payload?.success === false && payload?.objectUrl) {
        await removePendingZipPartDownloadByObjectUrl(payload.objectUrl);
      }
      return { success: true };
    }

    case MSG.OPEN_DOWNLOAD_DIRECTORY: {
      try {
        if (typeof chrome.downloads.showDefaultFolder === "function") {
          chrome.downloads.showDefaultFolder();
          return { success: true };
        }
        await chrome.tabs.create({ url: "chrome://downloads/" });
        return { success: true };
      } catch (error) {
        return { success: false, error: error?.message || "打开下载目录失败" };
      }
    }

    case MSG.OPEN_SOURCE_URL: {
      const sourceUrl = payload.url || message.url || "";
      return await openSourceUrlInTab(tabId, sourceUrl);
    }

    case MSG.FOCUS_SOURCE_TAB_AND_START_AUTO_SCROLL: {
      return await focusSourceTabAndStartAutoScroll(tabId);
    }

    case MSG.SCAN: {
      if (!tabId) return { success: false, error: "No active tab id" };
      return await runScanForTab(tabId);
    }

    case MSG.INCREMENTAL_SCAN: {
      if (!tabId) return { success: false, error: "No active tab id" };
      if (removedTabIds.has(tabId)) {
        return { success: false, stale: true, error: "Source tab was closed" };
      }
      if (isRuntimeCacheClearActive(tabId) || tabsNavigating.has(tabId)) {
        return { success: false, stale: true, error: "Runtime cache is being cleared" };
      }
      const runtimeGeneration = Number(payload.runtimeGeneration);
      const expectedGeneration = incrementalGenerationByTab.get(tabId);
      if (
        Number.isInteger(expectedGeneration) &&
        (!Number.isInteger(runtimeGeneration) || runtimeGeneration !== expectedGeneration)
      ) {
        return { success: false, stale: true, error: "Stale incremental scan" };
      }
      const collectionEpoch = getCollectionEpoch(tabId);
      const images = payload.images || message.images || [];
      if (!Array.isArray(images)) {
        return { success: false, error: "Invalid incremental payload" };
      }
      const merged = stateManager.mergeImages(tabId, images);
      if ((merged.added || 0) > 0 || (merged.updated || 0) > 0) {
        await updateImageRefererRulesForTab(tabId).catch(() => {});
        if (
          removedTabIds.has(tabId) ||
          tabsNavigating.has(tabId) ||
          isRuntimeCacheClearActive(tabId) ||
          getCollectionEpoch(tabId) !== collectionEpoch
        ) {
          return {
            success: false,
            stale: true,
            error: "原网页已切换或采集结果已清空"
          };
        }
        notifyImagesUpdated(tabId);
      }
      return { success: true, ...merged };
    }

    case MSG.AUTO_SCROLL_STOPPED: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const config = stateManager.getConfig(tabId);
      if (config.enableAutoScroll === true) {
        stateManager.setConfig(tabId, { enableAutoScroll: false });
      }
      notifyAutoScrollStateChanged(tabId, {
        enabled: false,
        reason: String(payload.reason || "complete"),
        finished: true
      });
      return { success: true };
    }

    case MSG.GET_IMAGES: {
      return await getImagesForTab(tabId, sender);
    }

    case MSG.TOGGLE_SELECT: {
      if (!tabId) return { success: false, error: "No active tab id" };
      return {
        success: true,
        selectedIds: stateManager.toggleSelectImage(tabId, payload.imageId)
      };
    }

    case MSG.SET_SELECTION: {
      if (!tabId) return { success: false, error: "No active tab id" };
      return {
        success: true,
        selectedIds: stateManager.setSelectionByIds(
          tabId,
          Array.isArray(payload.imageIds) ? payload.imageIds : [],
          payload.selected !== false
        )
      };
    }

    case MSG.SET_HIDDEN_IMAGES: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const requestedIds = Array.isArray(payload.imageIds) ? payload.imageIds : [];
      // selectedOnly: act on the given ids that are selected right now.
      const targetIds = payload.selectedOnly === true
        ? stateManager.getSelectedImages(tabId, [], requestedIds).map((image) => image.id)
        : requestedIds;
      const hiddenIds = stateManager.setHiddenByIds(tabId, targetIds, payload.hidden !== false);
      notifyImagesUpdated(tabId);
      return { success: true, hiddenIds };
    }

    case MSG.GET_SELECTED: {
      if (!tabId) return { success: false, error: "No active tab id" };
      return {
        success: true,
        images: stateManager.getSelectedImages(tabId, payload.orderedImageIds, payload.imageIds)
      };
    }

    case MSG.GET_STATS: {
      if (!tabId) return { success: false, error: "No active tab id" };
      return { success: true, stats: stateManager.getStats(tabId) };
    }

    case MSG.CLEAR_IMAGES: {
      if (!tabId) return { success: false, error: "No active tab id" };
      rotateImageRefererOwnerToken(tabId);
      invalidateCollectionEpoch(tabId);
      await comicPaginationJobs.cancel(tabId);
      beginRuntimeCacheClear(tabId);
      try {
        const resetResult = await sendMessageToTab(tabId, {
          type: MSG.CLEAR_RUNTIME_CACHE
        }, { retryOnNoReceiver: false });
        const runtimeGeneration = Number(resetResult?.runtimeGeneration);
        if (Number.isInteger(runtimeGeneration)) {
          incrementalGenerationByTab.set(tabId, runtimeGeneration);
        } else {
          incrementalGenerationByTab.delete(tabId);
        }
        stateManager.clearTabImages(tabId);
        await clearImageRefererRulesForTab(tabId, {
          preserveCurrentOwner: true
        }).catch(() => {});
        notifyImagesUpdated(tabId);
        return { success: true };
      } finally {
        endRuntimeCacheClear(tabId);
      }
    }

    case MSG.DOWNLOAD: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const image = payload.image;
      if (!image) return { success: false, error: "No image data provided" };

      const config = stateManager.getConfig(tabId);
      const result = await downloadImage(image, {
        convertToJpg: config.enableWebPConvert,
        preferHD: config.enableHD
      });
      if (image.id && image.hdSrc && image.hdSrc !== image.src) {
        stateManager.markHdRejected(tabId, image.id, result.fallbackUsed === true, image.collectionId);
      }
      return result;
    }

    case MSG.DOWNLOAD_BATCH: {
      if (!tabId) return { success: false, error: "No active tab id" };
      if (batchDownloadAdmissions.has(tabId) || activeBatchDownloads.has(tabId)) {
        return { success: false, error: "当前已有批量下载任务进行中，请稍后再试" };
      }

      batchDownloadAdmissions.add(tabId);
      let keepActiveAfterReturn = false;
      let ownsActiveDownload = false;
      let useZip = false;
      try {
        const activeStatus = await getDownloadStatus(tabId);
        if (activeStatus?.active === true) {
          return { success: false, error: "当前已有批量下载任务进行中，请稍后再试" };
        }

        activeBatchDownloads.add(tabId);
        ownsActiveDownload = true;
        const selected = stateManager.getSelectedImages(tabId, payload.orderedImageIds, payload.imageIds);
        if (selected.length === 0) {
          return { success: false, error: "No selected images" };
        }

        const config = stateManager.getConfig(tabId);
        const convertToJpg = typeof payload.enableConvertToJpg === "boolean"
          ? payload.enableConvertToJpg
          : config.enableWebPConvert === true;
        useZip =
          isTruthyFlag(payload.enableBatchZipDownload) ||
          isTruthyFlag(payload.enableBatchZip) ||
          isTruthyFlag(payload.zip) ||
          String(payload.downloadMode || payload.mode || "").toLowerCase() === "zip";
        const storedZipPartPreset = await getZipPartPresetPreference();
        const zipPartOptions = normalizeZipPartOptions({
          zipPartPreset: payload.zipPartPreset || storedZipPartPreset,
          zipPartMaxBytes: payload.zipPartMaxBytes,
          zipPartMaxMb: payload.zipPartMaxMb,
          zipPartMaxFiles: payload.zipPartMaxFiles
        });

        if (useZip) {
          emitDownloadStatus(tabId, {
            active: true,
            mode: "zip",
            phase: "zip_prepare",
            current: 0,
            total: selected.length,
            partIndex: 0,
            partCount: 0,
            taskId: "",
            error: ""
          });
          if (chrome.offscreen?.createDocument) {
            const result = await startOffscreenZipTask(tabId, selected, {
              convertToJpg,
              preferHD: config.enableHD,
              ...zipPartOptions
            });
            keepActiveAfterReturn = true;
            return result;
          }
          return await downloadBatchAsZip(tabId, selected, {
            convertToJpg,
            preferHD: config.enableHD,
            ...zipPartOptions
          });
        }

        return await directDownloadJobs.start(tabId, selected, {
          convertToJpg,
          preferHD: config.enableHD
        });
      } catch (error) {
        emitDownloadStatus(tabId, {
          active: false,
          mode: useZip ? "zip" : "direct",
          phase: "failed",
          error: error?.message || "批量下载失败"
        });
        throw error;
      } finally {
        batchDownloadAdmissions.delete(tabId);
        if (ownsActiveDownload && !keepActiveAfterReturn) {
          activeBatchDownloads.delete(tabId);
        }
      }
    }

    case MSG.COPY_TO_CLIPBOARD: {
      const image = payload.image;
      if (!image) return { success: false, error: "No image URL available" };
      return await prepareClipboardPayload(image, {
        preferredUrl: payload.preferredUrl,
        preferHD: payload.preferHD === true
      });
    }

    case MSG.GET_IMAGE_PREVIEW: {
      return await getImagePreview(tabId, payload);
    }

    case MSG.PROBE_IMAGE_DIMENSIONS: {
      const url = String(payload.url || message.url || "");
      const scope = { tabId, collectionId: String(payload.collectionId || stateManager.getCollectionId(tabId)) };
      if (!isImageCollectionCurrent(scope)) return { success: false, stale: true, collectionId: scope.collectionId };
      const result = await probeImageDimensions(url, await resolveImageRequestSource(tabId, url), scope);
      return { ...result, collectionId: scope.collectionId };
    }

    case MSG.UPDATE_IMAGE_METADATA: {
      if (tabsNavigating.has(tabId) || isRuntimeCacheClearActive(tabId)) return { success: false, updated: false, stale: true };
      if (!tabId) return { success: false, error: "No active tab id" };
      const result = stateManager.updateImageMetadata(tabId, {
        collectionId: payload.collectionId,
        imageId: payload.imageId,
        id: payload.id,
        url: payload.url,
        src: payload.src,
        displaySrc: payload.displaySrc,
        comparedHdSrc: payload.comparedHdSrc,
        width: payload.width,
        height: payload.height,
        area: payload.area,
        maxWidth: payload.maxWidth,
        maxHeight: payload.maxHeight,
        maxArea: payload.maxArea,
        format: payload.format,
        formatTrusted: payload.formatTrusted === true
      });
      return { success: true, ...result };
    }

    case MSG.SET_CONFIG: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const hasZipPartPreset = Object.prototype.hasOwnProperty.call(payload, "zipPartPreset");
      const tabConfigPayload = { ...payload };
      delete tabConfigPayload.zipPartPreset;
      const previousConfig = stateManager.getConfig(tabId);
      const config = stateManager.setConfig(tabId, tabConfigPayload);
      if (hasZipPartPreset) {
        config.zipPartPreset = await setZipPartPresetPreference(payload.zipPartPreset);
      } else {
        config.zipPartPreset = await getZipPartPresetPreference();
      }

      if (Object.prototype.hasOwnProperty.call(payload, "enableRightClick")) {
        const rightClickResult = await syncRightClickForTab(tabId, config.enableRightClick);
        if (!rightClickResult.success) {
          const restoredConfig = stateManager.setConfig(tabId, {
            enableRightClick: previousConfig.enableRightClick === true
          });
          // A refresh during the attempt may have shown the value now rolled back.
          refreshRightClickMenuTick().catch(() => {});
          return {
            success: false,
            error: rightClickResult.error,
            config: await withZipPreferences(restoredConfig)
          };
        }
        refreshRightClickMenuTick().catch(() => {});
      }

      if (Object.prototype.hasOwnProperty.call(payload, "enableAutoScan")) {
        const autoScanResult = await sendMessageToTab(tabId, {
          type: config.enableAutoScan ? MSG.START_AUTO_SCAN : MSG.STOP_AUTO_SCAN
        });
        if (autoScanResult?.success !== true) {
          const restoredConfig = stateManager.setConfig(tabId, {
            enableAutoScan: previousConfig.enableAutoScan === true
          });
          return {
            success: false,
            error: autoScanResult?.error || "同步自动采集运行状态失败",
            config: await withZipPreferences(restoredConfig)
          };
        }
      }

      if (Object.prototype.hasOwnProperty.call(payload, "enableAutoScroll")) {
        const autoScrollResult = await syncAutoScrollForTab(tabId, config.enableAutoScroll);
        if (!autoScrollResult.success) {
          const restoredConfig = stateManager.setConfig(tabId, {
            enableAutoScroll: previousConfig.enableAutoScroll === true
          });
          return {
            success: false,
            error: autoScrollResult.error,
            config: await withZipPreferences(restoredConfig)
          };
        }
        notifyAutoScrollStateChanged(tabId, {
          enabled: config.enableAutoScroll === true,
          reason: config.enableAutoScroll === true ? "manual_start" : "manual_stop",
          finished: false
        });
      }

      return { success: true, config };
    }

    case MSG.GET_CONFIG: {
      if (!tabId) return { success: false, error: "No active tab id" };
      return { success: true, config: await withZipPreferences(stateManager.getConfig(tabId)) };
    }

    case MSG.GET_COMIC_SEQUENCE: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const scope = { tabId, collectionId: payload.collectionId };
      if (!isImageCollectionCurrent(scope)) return { success: false, stale: true };
      const result = await sendMessageToTab(tabId, { type: MSG.GET_COMIC_SEQUENCE });
      if (!isImageCollectionCurrent(scope)) return { success: false, stale: true };
      if (!result?.success) {
        return { success: false, error: result?.error || "获取漫画顺序失败" };
      }
      return {
        success: true,
        collectionId: scope.collectionId,
        sequence: Array.isArray(result.sequence) ? result.sequence : []
      };
    }

    case MSG.GET_COMIC_PAGINATION: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const scope = { tabId, collectionId: payload.collectionId };
      if (!isImageCollectionCurrent(scope)) return { success: false, stale: true };
      const result = await sendMessageToTab(tabId, { type: MSG.GET_COMIC_PAGINATION });
      if (!isImageCollectionCurrent(scope)) return { success: false, stale: true };
      if (!result?.success) {
        return { success: false, error: result?.error || "获取分页信息失败" };
      }
      return { success: true, collectionId: scope.collectionId, pagination: result.pagination || { supported: false } };
    }

    case MSG.LOAD_COMIC_PAGINATION_PAGES: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const scope = { tabId, collectionId: payload.collectionId };
      if (!isImageCollectionCurrent(scope)) return { success: false, stale: true };
      const startUrl = payload.nextUrl;
      if (!startUrl) return { success: false, error: "No next URL provided" };
      const paginationJob = comicPaginationJobs.start(
        tabId,
        payload.clientId,
        sender?.tab?.id
      );
      try {
        await paginationJob.ready;
        if (!isImageCollectionCurrent(scope)) return { success: false, stale: true };
        const result = await loadComicPaginationPages(tabId, startUrl, {
          limit: payload.limit,
          waitSeconds: payload.waitSeconds,
          collectionId: scope.collectionId,
          job: paginationJob
        });
        if (!isImageCollectionCurrent(scope)) return { success: false, stale: true };
        return { ...result, collectionId: scope.collectionId };
      } finally {
        comicPaginationJobs.finish(tabId, paginationJob);
      }
    }

    case MSG.CANCEL_COMIC_PAGINATION: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const cancelled = await comicPaginationJobs.cancel(tabId, payload.clientId);
      return { success: true, cancelled };
    }

    case MSG.GET_DOWNLOAD_STATUS: {
      if (!tabId) return { success: false, error: "No active tab id" };
      return { success: true, status: await getDownloadStatus(tabId) };
    }

    case MSG.TOGGLE_RIGHT_CLICK: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const previousConfig = stateManager.getConfig(tabId);
      const enabled = payload.enabled === true || payload === true;
      const config = stateManager.setConfig(tabId, { enableRightClick: enabled });
      const result = await syncRightClickForTab(tabId, config.enableRightClick);
      if (!result.success) {
        const restoredConfig = stateManager.setConfig(tabId, {
          enableRightClick: previousConfig.enableRightClick === true
        });
        // A refresh during the attempt may have shown the value now rolled back.
        refreshRightClickMenuTick().catch(() => {});
        return {
          success: false,
          error: result.error,
          enabled: restoredConfig.enableRightClick
        };
      }

      refreshRightClickMenuTick().catch(() => {});
      return { success: true, enabled: config.enableRightClick };
    }

    case MSG.START_AUTO_SCAN: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const result = await sendMessageToTab(tabId, { type: MSG.START_AUTO_SCAN });
      return { success: result?.success !== false };
    }

    case MSG.STOP_AUTO_SCAN: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const result = await sendMessageToTab(tabId, { type: MSG.STOP_AUTO_SCAN });
      return { success: result?.success !== false };
    }

    case MSG.START_AUTO_SCROLL: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const result = await sendMessageToTab(tabId, {
        type: MSG.START_AUTO_SCROLL,
        payload: payload.profile ? { profile: payload.profile } : {}
      });
      return { success: result?.success !== false };
    }

    case MSG.STOP_AUTO_SCROLL: {
      if (!tabId) return { success: false, error: "No active tab id" };
      const result = await sendMessageToTab(tabId, { type: MSG.STOP_AUTO_SCROLL });
      return { success: result?.success !== false };
    }

    default:
      return { success: false, error: `Unknown message type: ${message?.type}` };
  }
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(async (response) => {
      try { await stateManager.flushPersistence(); } catch { /* Report the retained error alongside the in-memory result. */ }
      sendResponse({ ...response, persistence: stateManager.getPersistenceStatus() });
    })
    .catch((error) => {
      sendResponse({
        success: false,
        error: error?.message || String(error)
      });
    });
  return true;
});

const handleTabRemoved = async (tabId) => {
  removedTabIds.add(tabId);
  const removedRefererOwnerToken = rotateImageRefererOwnerToken(tabId);
  invalidateCollectionEpoch(tabId);
  await comicPaginationJobs.cancel(tabId);
  await comicPaginationJobs.cancelByRequesterTab(tabId);
  await Promise.all([
    stateManager.ensureReady(),
    ensureDownloadStatusesLoaded()
  ]);
  stateManager.removeTabState(tabId);
  incrementalGenerationByTab.delete(tabId);
  runtimeCacheClearDepthByTab.delete(tabId);
  tabsNavigating.delete(tabId);
  batchDownloadStatusByTab.delete(tabId);
  await schedulePersistDownloadStatuses(true).catch(() => {});
  batchDownloadAdmissions.delete(tabId);
  activeBatchDownloads.delete(tabId);
  await clearImageRefererRulesForTab(tabId, {
    preserveCurrentOwner: true
  }).catch(() => {});
  if (
    removedTabIds.has(tabId) &&
    imageRefererOwnerByTab.get(tabId) === removedRefererOwnerToken
  ) {
    imageRefererOwnerByTab.delete(tabId);
  }
};

chrome.tabs.onRemoved.addListener((tabId) => {
  handleTabRemoved(tabId).catch(() => {});
});

// Drop stored results of tabs that no longer exist (closed while the browser
// was quitting, crashing, or the extension was off).
(async () => {
  await stateManager.ensureReady();
  const tabs = await chrome.tabs.query({});
  stateManager.pruneStoredTabStates(new Set(tabs.map((tab) => tab.id)));
})().catch((error) => {
  console.warn("[图片采集查看器] Failed to drop states of closed tabs:", error);
});

const resetTabCollectionForUrlNavigation = async (tabId) => {
  rotateImageRefererOwnerToken(tabId);
  invalidateCollectionEpoch(tabId);
  await comicPaginationJobs.cancel(tabId);
  beginRuntimeCacheClear(tabId);
  try {
    const resetResult = await sendMessageToTab(tabId, {
      type: MSG.CLEAR_RUNTIME_CACHE
    }, { retryOnNoReceiver: false });
    const runtimeGeneration = Number(resetResult?.runtimeGeneration);
    if (Number.isInteger(runtimeGeneration)) {
      incrementalGenerationByTab.set(tabId, runtimeGeneration);
    } else {
      incrementalGenerationByTab.delete(tabId);
    }
    stateManager.clearTabImages(tabId);
    await clearImageRefererRulesForTab(tabId, {
      preserveCurrentOwner: true
    }).catch(() => {});
    notifyImagesUpdated(tabId);
  } finally {
    endRuntimeCacheClear(tabId);
  }
};

const handleTabUpdated = async (tabId, changeInfo, tab) => {
  if (!Number.isInteger(tabId) || !changeInfo) return;
  removedTabIds.delete(tabId);

  if (changeInfo.status === "loading") {
    rotateImageRefererOwnerToken(tabId);
    invalidateCollectionEpoch(tabId);
    tabsNavigating.add(tabId);
    await comicPaginationJobs.cancel(tabId);
  }
  await stateManager.ensureReady();
  const hasTrackedState = stateManager.hasTabState(tabId);
  const previousUrl = stateManager.getPageUrl(tabId);
  const nextUrl = String(changeInfo.url || tab?.url || "");
  if (nextUrl && hasTrackedState) {
    stateManager.setPageUrl(tabId, nextUrl);
  }

  if (changeInfo.status === "loading") {
    incrementalGenerationByTab.delete(tabId);
    stateManager.clearTabImages(tabId);
    await clearImageRefererRulesForTab(tabId, {
      preserveCurrentOwner: true
    }).catch(() => {});
    notifyImagesUpdated(tabId);
    return;
  }

  if (
    !changeInfo.status &&
    changeInfo.url &&
    shouldResetForUrlOnlyNavigation(previousUrl, changeInfo.url)
  ) {
    await resetTabCollectionForUrlNavigation(tabId);
    return;
  }

  if (changeInfo.status !== "complete") return;

  tabsNavigating.delete(tabId);
  const config = stateManager.getConfig(tabId);
  if (hasTrackedState && !config.enableAutoScan) notifyImagesUpdated(tabId);
  if (config.enableRightClick) {
    await syncRightClickForTab(tabId, true);
  }
  refreshRightClickMenuTick().catch(() => {});

  if (config.enableAutoScan) {
    await runScanForTab(tabId).catch(() => ({ success: false }));
    await sendMessageToTab(tabId, { type: MSG.START_AUTO_SCAN }, { retryOnNoReceiver: false });
  }

  if (config.enableAutoScroll) {
    await sendMessageToTab(tabId, { type: MSG.START_AUTO_SCROLL }, { retryOnNoReceiver: false });
  }
};

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  handleTabUpdated(tabId, changeInfo, tab).catch(() => {});
});

let contextMenuBuildTask = null;
let contextMenuRebuildQueued = false;
const CONTEXT_MENU_TITLES = {
  zh: {
    scan: "扫描当前页面图片",
    scanComic: "扫描当前页面图片（漫画模式）",
    unlockRightClick: "解锁右键",
    imageActions: "图片操作",
    viewOriginal: "查看原图",
    copyOriginal: "复制原图",
    downloadOriginal: "下载原图"
  },
  en: {
    scan: "Scan images on this page",
    scanComic: "Scan images in comic mode",
    unlockRightClick: "Unlock right-click",
    imageActions: "Image actions",
    viewOriginal: "View original",
    copyOriginal: "Copy original",
    downloadOriginal: "Download original"
  }
};

const getBackgroundUiLanguage = async () => {
  try {
    const stored = await chrome.storage.local.get(UI_LANGUAGE_STORAGE_KEY);
    const value = String(stored?.[UI_LANGUAGE_STORAGE_KEY] || "").trim().toLowerCase();
    if (value === "zh" || value.startsWith("zh-")) return "zh";
    if (value === "en" || value.startsWith("en-")) return "en";
  } catch (_error) {
    // Fall through to the browser UI language.
  }
  const browserLanguage = String(chrome.i18n?.getUILanguage?.() || "").toLowerCase();
  return browserLanguage === "zh" || browserLanguage.startsWith("zh-") ? "zh" : "en";
};

const isContextMenuNotFoundError = (message) =>
  /Cannot find menu item with id|No item with id|not found/i.test(String(message || ""));

const createContextMenuItem = (options) =>
  new Promise((resolve) => {
    chrome.contextMenus.create(options, () => {
      const error = chrome.runtime.lastError;
      if (error && !/duplicate id/i.test(String(error.message || ""))) {
        console.warn("[图片采集查看器] context menu create failed:", error.message);
      }
      resolve();
    });
  });

const updateContextMenuItem = (id, updateProperties) =>
  new Promise((resolve) => {
    chrome.contextMenus.update(id, updateProperties, () => {
      const error = chrome.runtime.lastError;
      if (!error) {
        resolve(true);
        return;
      }

      const message = String(error.message || "");
      if (isContextMenuNotFoundError(message)) {
        resolve(false);
        return;
      }

      console.warn("[图片采集查看器] context menu update failed:", message);
      resolve(false);
    });
  });

// Chrome has no contextMenus.onShown, and the "unlock right-click" tick is one
// global item, so it always shows the setting of the focused window's active
// tab. Every change goes through here; a newer refresh supersedes older ones.
let rightClickMenuTickSequence = 0;
const refreshRightClickMenuTick = async () => {
  const sequence = ++rightClickMenuTickSequence;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  await stateManager.ensureReady();
  if (sequence !== rightClickMenuTickSequence || !Number.isInteger(tab?.id)) return;
  await updateContextMenuItem(CONTEXT_MENU_IDS.TOGGLE_UNLOCK_RIGHT_CLICK, {
    checked: stateManager.getConfig(tab.id).enableRightClick === true
  });
};

const upsertContextMenuItem = async (options) => {
  const { id, ...updateProperties } = options;
  const updated = await updateContextMenuItem(id, updateProperties);
  if (updated) return;
  await createContextMenuItem(options);
};

const createContextMenu = async () => {
  if (contextMenuBuildTask) {
    contextMenuRebuildQueued = true;
    return contextMenuBuildTask;
  }

  contextMenuBuildTask = (async () => {
    const language = await getBackgroundUiLanguage();
    const titles = CONTEXT_MENU_TITLES[language] || CONTEXT_MENU_TITLES.en;
    await upsertContextMenuItem({
      id: CONTEXT_MENU_IDS.SCAN_OPEN_WORKSPACE,
      title: titles.scan,
      contexts: ["page"]
    });

    await upsertContextMenuItem({
      id: CONTEXT_MENU_IDS.SCAN_OPEN_WORKSPACE_COMIC,
      title: titles.scanComic,
      contexts: ["page"]
    });

    await upsertContextMenuItem({
      id: CONTEXT_MENU_IDS.TOGGLE_UNLOCK_RIGHT_CLICK,
      title: titles.unlockRightClick,
      contexts: ["page"],
      type: "checkbox"
    });

    await upsertContextMenuItem({
      id: CONTEXT_MENU_IDS.IMAGE_ACTIONS_PARENT,
      title: titles.imageActions,
      contexts: ["image"]
    });

    await upsertContextMenuItem({
      id: CONTEXT_MENU_IDS.VIEW_ORIGINAL_IMAGE,
      title: titles.viewOriginal,
      contexts: ["image"],
      parentId: CONTEXT_MENU_IDS.IMAGE_ACTIONS_PARENT
    });

    await upsertContextMenuItem({
      id: CONTEXT_MENU_IDS.COPY_ORIGINAL_IMAGE,
      title: titles.copyOriginal,
      contexts: ["image"],
      parentId: CONTEXT_MENU_IDS.IMAGE_ACTIONS_PARENT
    });

    await upsertContextMenuItem({
      id: CONTEXT_MENU_IDS.DOWNLOAD_ORIGINAL_IMAGE,
      title: titles.downloadOriginal,
      contexts: ["image"],
      parentId: CONTEXT_MENU_IDS.IMAGE_ACTIONS_PARENT
    });
  })()
    .catch((error) => {
      console.warn("[图片采集查看器] createContextMenu failed:", error);
    })
    .finally(() => {
      contextMenuBuildTask = null;
      if (contextMenuRebuildQueued) {
        contextMenuRebuildQueued = false;
        createContextMenu().catch(() => {});
      }
    });

  return contextMenuBuildTask;
};

chrome.runtime.onInstalled.addListener(() => {
  ensureSinaimgRefererRule().catch(() => {});
  cleanupStaleImageRefererRules().catch(() => {});
  createContextMenu().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensureSinaimgRefererRule().catch(() => {});
  cleanupStaleImageRefererRules().catch(() => {});
  createContextMenu().catch(() => {});
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes?.[UI_LANGUAGE_STORAGE_KEY]) return;
  createContextMenu().catch(() => {});
});

if (chrome.contextMenus.onShown) {
  chrome.contextMenus.onShown.addListener((_info, tab) => {
    if (!Number.isInteger(tab?.id)) return;
    stateManager.ensureReady()
      .then(async () => {
        const config = stateManager.getConfig(tab.id);
        await updateContextMenuItem(CONTEXT_MENU_IDS.TOGGLE_UNLOCK_RIGHT_CLICK, {
          checked: config.enableRightClick === true
        });
        if (typeof chrome.contextMenus.refresh === "function") {
          await chrome.contextMenus.refresh();
        }
      })
      .catch(() => {});
  });
}

chrome.tabs.onActivated?.addListener(() => {
  refreshRightClickMenuTick().catch(() => {});
});

chrome.windows?.onFocusChanged?.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  refreshRightClickMenuTick().catch(() => {});
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  await stateManager.ensureReady();

  if (info.menuItemId === CONTEXT_MENU_IDS.SCAN_OPEN_WORKSPACE) {
    await openWorkspaceAndScan(tab.id);
    return;
  }

  if (info.menuItemId === CONTEXT_MENU_IDS.SCAN_OPEN_WORKSPACE_COMIC) {
    await openWorkspaceAndScan(tab.id, { comicMode: true });
    return;
  }

  if (info.menuItemId === CONTEXT_MENU_IDS.VIEW_ORIGINAL_IMAGE) {
    const contextUrl = pickContextImageUrl(info);
    await openOriginalImageInTab(contextUrl, tab.url || info.pageUrl || '');
    return;
  }

  if (info.menuItemId === CONTEXT_MENU_IDS.COPY_ORIGINAL_IMAGE) {
    const contextUrl = pickContextImageUrl(info);
    await copyOriginalImageByUrl(tab.id, contextUrl);
    return;
  }

  if (info.menuItemId === CONTEXT_MENU_IDS.DOWNLOAD_ORIGINAL_IMAGE) {
    const contextUrl = pickContextImageUrl(info);
    await downloadOriginalImageByUrl(tab.id, contextUrl);
    return;
  }

  if (info.menuItemId === CONTEXT_MENU_IDS.TOGGLE_UNLOCK_RIGHT_CLICK) {
    // Toggle this tab's own setting; the shared tick may have shown another tab's.
    const previousConfig = stateManager.getConfig(tab.id);
    const enabled = previousConfig.enableRightClick !== true;
    const config = stateManager.setConfig(tab.id, { enableRightClick: enabled });
    const result = await syncRightClickForTab(tab.id, config.enableRightClick);
    if (!result.success) {
      stateManager.setConfig(tab.id, { enableRightClick: previousConfig.enableRightClick === true });
    }
    refreshRightClickMenuTick().catch(() => {});
  }
});

ensureSinaimgRefererRule().catch(() => {});
