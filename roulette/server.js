// Сервер магазина HonestiStore и архива покупок.
// Без зависимостей, нужен Node.js 18+.
//
// Переменные окружения:
//   BOT_TOKEN       токен бота из @BotFather (обязательно)
//   PUBLIC_URL      публичный https-адрес сервера, например https://roulette.onrender.com (обязательно)
//   WEBHOOK_SECRET  любая случайная строка из букв/цифр (обязательно)
//   PORT            порт (хостинг обычно задаёт сам)
//   DATA_DIR        папка для всех данных (data.json, shop-data.json, sound-data.json, product-images).
//                   Если на хостинге есть постоянный диск — укажите путь к нему (например /var/data).
//   DATA_FILE       путь к файлу с данными (по умолчанию DATA_DIR/data.json)
//   ADMIN_ID        Telegram ID админа (рулетка-админка, /admin в боте, куда уходят бэкапы)
//   BACKUP_CHAT_ID  куда слать бэкап данных (по умолчанию ADMIN_ID)
//   BACKUP_MINUTES  как часто делать бэкап в Telegram, если данные менялись (по умолчанию 10)
//   SHOP_EDITOR_IDS Telegram ID людей, которым можно управлять товарами магазина (через запятую)
//   STATS_TZ        сдвиг часового пояса для статистики по дням, часы (по умолчанию 3 = МСК)
//   SUPPLIER_CATALOG_URL   HTTPS-адрес согласованной с поставщиком JSON-выгрузки
//   SUPPLIER_CATALOG_TOKEN   необязательный Bearer-токен выгрузки
//   SUPPLIER_CATALOG_FILE   путь к полной JSON-выгрузке на сервере (если API нет)
//   Формат выгрузки: { "products": [{ "available": true, "priceKopecks": 10000,
//     "skinCount": 12, "lastActive": "2025-03-01", "lockerItemIds": [] }] }

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { createSkinQuiz } = require("./skin-quiz");
const { createDailyGames } = require("./daily-games");
const { createRoboGamesCache } = require("./robogames-cache");
const {
  DEFAULT_MULTIPLIER, supplierPriceKopecks, applyCatalogPrice,
  updateCatalogPrices, catalogPriceGroups, readCatalogSnapshotItems
} = require("./catalog-pricing");

const BOT_TOKEN = process.env.BOT_TOKEN;
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
const DATA_FILE = process.env.DATA_FILE || path.join(DATA_DIR, "data.json");
const ADMIN_ID = String(process.env.ADMIN_ID || "");
const SHOP_DATA_FILE = process.env.SHOP_DATA_FILE || path.join(DATA_DIR, "shop-data.json");
// Склад аккаунтов для авто-выдачи (рандом-товары). Отдельный файл: логины/пароли сюда
// не попадают ни в один публичный ответ API, видны только через admin-эндпоинты.
const SHOP_STOCK_FILE = process.env.SHOP_STOCK_FILE || path.join(DATA_DIR, "shop-stock-data.json");
const SHOP_IMAGES_DIR = process.env.SHOP_IMAGES_DIR || path.join(DATA_DIR, "product-images");
const SOUND_DATA_FILE = path.join(DATA_DIR, "sound-data.json");
const SOUND_SLOTS = ["spin", "result", "cart", "music"];
const MAX_SOUND_BYTES = 2 * 1024 * 1024;
const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || "";
const CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || "";
const CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || "";
const BACKUP_CHAT_ID = String(process.env.BACKUP_CHAT_ID || ADMIN_ID || "");
const SHOP_CHANNEL_ID = String(process.env.SHOP_CHANNEL_ID || "@honestistore");
const BACKUP_MS = Math.max(1, Number(process.env.BACKUP_MINUTES || 10)) * 60 * 1000;
const STATS_TZ = Number(process.env.STATS_TZ === undefined ? 3 : process.env.STATS_TZ);
const FREE_SPIN_COOLDOWN = 24 * 60 * 60 * 1000;
const BONUS_MAX_PERCENT = 10;
const BONUS_INVOICE_TTL = 15 * 60 * 1000;
const MAX_PLATEGA_KOPECKS = 1000000;
const SUPPLIER_CATALOG_URL = String(process.env.SUPPLIER_CATALOG_URL || "").trim();
const SUPPLIER_CATALOG_TOKEN = String(process.env.SUPPLIER_CATALOG_TOKEN || "").trim();
const SUPPLIER_CATALOG_FILE = String(process.env.SUPPLIER_CATALOG_FILE || "").trim();
const SUPABASE_URL = String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_SERVICE_ROLE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const SUPABASE_CATALOG_TABLE = "supplier_catalog_items";
const supplierSource = SUPPLIER_CATALOG_FILE || SUPPLIER_CATALOG_URL || "robogames";
const SUPPLIER_SOURCE_ID = crypto.createHash("sha256").update(supplierSource).digest("hex").slice(0, 16);
const SUPPLIER_CACHE_FILE = path.join(DATA_DIR, "supplier-catalog-" + SUPPLIER_SOURCE_ID + ".json");
const SUPPLIER_SNAPSHOT_DIR = path.join(DATA_DIR, "supplier-snapshots");
const SUPPLIER_SNAPSHOT_MANIFEST = path.join(SUPPLIER_SNAPSHOT_DIR, SUPPLIER_SOURCE_ID + ".json");
let completeCatalogSnapshot;
let completeCatalogRequest;
let persistedFeedRevision;
let catalogRetryAt = 0;
const COMPLETE_CATALOG_CACHE_MS = 60_000;
const ROBOGAMES_CATALOG = "https://robogames.store/fortnite/account/unique";
const ROBOGAMES_PRODUCT_API = "https://robogames.store/api/product/epic_games/";
const ROBOGAMES_PRODUCT_ENDPOINTS = {
  account: "get_fortnite_main_info",
  locker: "get_fortnite_cosmetics",
  seasons: "get_fortnite_seasons"
};
const DETAIL_TTL = 6 * 60 * 60 * 1000;
const ICON_TTL = 30 * 24 * 60 * 60 * 1000;
const productCacheRemote = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY ? {
  async read(kind, id) {
    const url = new URL("/rest/v1/robogames_product_cache", SUPABASE_URL);
    url.search = new URLSearchParams({ select: "payload,updated_at,gone", kind: "eq." + kind, item_key: "eq." + id });
    const [row] = await (await supabaseCatalogRequest(url)).json();
    return row;
  },
  async save(kind, id, record) {
    await supabaseCatalogRequest(new URL("/rest/v1/rpc/save_robogames_product_cache", SUPABASE_URL), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ p_kind: kind, p_item_key: id, p_updated_at: record.updated_at, p_payload: record.payload, p_gone: record.gone === true })
    });
  }
} : null;
const productCache = createRoboGamesCache({ directory: path.join(DATA_DIR, "robogames-details"), remote: productCacheRemote });
const publicCatalogPages = new Map();
const publicCatalogRequests = new Map();
const emailStatusFile = path.join(DATA_DIR, "robogames-email-status.json");
const emailStatuses = loadJsonWithBackup(emailStatusFile, value => value && typeof value === "object" && !Array.isArray(value))?.value ??
  Object.fromEntries((loadJsonWithBackup(path.join(DATA_DIR, "robogames-unverified-emails.json"), Array.isArray)?.value || [])
    .map(id => [id, false]));
let emailStatusRevision = crypto.randomUUID();
let emailSaveTimer;
const pendingEmailChecks = new Map();
const nextEmailCheck = new Map();
let emailWorkerRunning = false;

function rememberEmailStatus(id, value) {
  if (typeof value !== "boolean") return;
  nextEmailCheck.set(id, Date.now() + 60 * 60 * 1000);
  if (emailStatuses[id] === value) return;
  emailStatuses[id] = value;
  emailStatusRevision = crypto.randomUUID();
  if (!emailSaveTimer) emailSaveTimer = setTimeout(() => {
    emailSaveTimer = null;
    try { writeAtomic(emailStatusFile, JSON.stringify(emailStatuses)); }
    catch (error) { console.warn("Не удалось сохранить статусы почты RoboGames:", error.message); }
  }, 1500);
}

let roboGamesIndexTask;
let roboGamesRefreshFailed = false;
let roboGamesCatalogState;
let roboGamesSyncProgress;
const roboGamesRequestQueue = [];
let roboGamesRequestActive = false;
let roboGamesRetryAt = 0;
let roboGamesUnavailableStatus;
let preparedSupplierCatalog;
let prepareSupplierCatalogTask;
let partialSupplierCatalogSavedAt = 0;

function supplierConnectionError(error) {
  const codes = new Set();
  const pending = [error];
  const visited = new Set();
  while (pending.length && visited.size < 32) {
    const current = pending.shift();
    if (!current || typeof current !== "object" || visited.has(current)) continue;
    visited.add(current);
    if (typeof current.code === "string" && /^[A-Z0-9_]+$/.test(current.code)) codes.add(current.code);
    if (current.cause) pending.push(current.cause);
    if (Array.isArray(current.errors)) pending.push(...current.errors);
  }
  return error.message + (codes.size ? " (" + [...codes].join(", ") + ")" : "");
}

async function readSupplierPage(url, page, options) {
  await new Promise(resolve => {
    const entry = { resolve, priority: options?.priority === "interactive" ? 2 : options?.priority === true ? 1 : 0 };
    if (entry.priority) {
      const index = roboGamesRequestQueue.findIndex(queued => queued.priority < entry.priority);
      if (index < 0) roboGamesRequestQueue.push(entry);
      else roboGamesRequestQueue.splice(index, 0, entry);
    } else roboGamesRequestQueue.push(entry);
    if (!roboGamesRequestActive) {
      roboGamesRequestActive = true;
      roboGamesRequestQueue.shift().resolve();
    }
  });
  try {
    // Запрос пользователя (открытие шкафчика) не блокируется фоновой паузой: иначе после 429 от фоновой загрузки
    // шкафчики не открываются целую минуту.
    if (Date.now() < roboGamesRetryAt && options?.priority !== "interactive") {
      throw new Error("RoboGames вернул HTTP " + roboGamesUnavailableStatus + ". Повторная проверка после паузы.");
    }
    return await requestSupplierPage(url, page, options);
  } finally {
    const next = roboGamesRequestQueue.shift();
    if (next) next.resolve();
    else roboGamesRequestActive = false;
  }
}

async function requestSupplierPage(url, page, { accept = "text/html", attempts = 3, timeout = 30000, priority } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Accept: accept, "Accept-Language": "ru" },
        redirect: "error",
        signal: AbortSignal.timeout(timeout)
      });
      if ((([500, 502, 504].includes(response.status)) || (response.status === 429 && priority === "interactive")) && attempt < attempts) {
        await response.body?.cancel();
      } else {
        if ([429, 503].includes(response.status)) {
          const retryAfter = response.headers.get("retry-after");
          const retryMs = /^\d+$/.test(retryAfter || "")
            ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
          roboGamesUnavailableStatus = response.status;
          roboGamesRetryAt = Date.now() + Math.min(3600000, Math.max(60000, Number.isFinite(retryMs) ? retryMs : 60000));
        }
        return { status: response.status, ok: response.ok, html: await response.text() };
      }
    } catch (error) {
      if (attempt === attempts) throw new Error("RoboGames, страница " + page + ": " + supplierConnectionError(error));
    }
    await new Promise(resolve => setTimeout(resolve, attempt * 2000));
  }
}

function saveSupplierCatalog(snapshot) {
  try {
    writeAtomic(SUPPLIER_CACHE_FILE, JSON.stringify(snapshot));
  } catch (error) {
    console.warn("Не удалось сохранить каталог поставщика:", error.message);
  }
}

async function supabaseCatalogRequest(url, options = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: "Bearer " + SUPABASE_SERVICE_ROLE_KEY,
        ...(options.headers || {})
      },
      signal: AbortSignal.timeout(20000)
    });
  } catch (error) {
    throw new Error("Supabase, " + (options.method || "GET") + " " + new URL(url).pathname + ": " + supplierConnectionError(error));
  }
  if (!response.ok) throw new Error("Supabase вернул HTTP " + response.status);
  return response;
}

function supplierItemId(item) {
  return typeof item.id === "string" && item.id
    ? item.id
    : crypto.createHash("sha256").update(JSON.stringify(item)).digest("hex");
}

async function restoreSupplierCatalogFromSupabase() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null;
  const stateUrl = new URL("/rest/v1/supplier_catalog_state", SUPABASE_URL);
  stateUrl.searchParams.set("select", "sync_id,updated_at,pages");
  stateUrl.searchParams.set("source_id", "eq." + SUPPLIER_SOURCE_ID);
  const stateResponse = await supabaseCatalogRequest(stateUrl);
  const [state] = await stateResponse.json();
  return state?.sync_id ? state : null;
}

async function persistSupplierCatalogPageToSupabase(items, page, syncId, updatedAt) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !items.length) return;
  const url = new URL("/rest/v1/" + SUPABASE_CATALOG_TABLE, SUPABASE_URL);
  url.searchParams.set("on_conflict", "source_id,sync_id,item_id");
  for (let offset = 0; offset < items.length; offset += 250) {
    const rows = items.slice(offset, offset + 250).map(item => ({
      source_id: SUPPLIER_SOURCE_ID,
      item_id: supplierItemId(item),
      page_no: page,
      item_data: item,
      sync_id: syncId,
      updated_at: updatedAt
    }));
    await supabaseCatalogRequest(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(rows)
    });
  }
}

async function persistSupplierCatalogToSupabase(items, updatedAt) {
  if (!items.length || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
  const syncId = crypto.randomUUID();
  await persistSupplierCatalogPageToSupabase(items, 1, syncId, updatedAt);
  await commitSupplierCatalogToSupabase(syncId, 1, updatedAt);
}

function supplierSnapshotFile(syncId, includeSupplierLinks) {
  const audience = includeSupplierLinks ? "staff" : "public";
  return path.join(SUPPLIER_SNAPSHOT_DIR, SUPPLIER_SOURCE_ID + "-" + syncId + "-" + audience + ".json");
}

function restorePreparedSupplierCatalog() {
  const saved = readJsonSafe(SUPPLIER_SNAPSHOT_MANIFEST);
  const snapshot = saved.value;
  if (!saved.ok || !snapshot || !/^[a-f0-9-]{36}$/i.test(snapshot.syncId) ||
      !Number.isSafeInteger(snapshot.itemCount) || snapshot.itemCount < 0 ||
      !Number.isFinite(Date.parse(snapshot.updatedAt))) return;
  const fileId = snapshot.fileId || snapshot.syncId;
  if (!/^[a-f0-9-]{36}$/i.test(fileId) ||
      ![false, true].every(includeLinks => fs.existsSync(supplierSnapshotFile(fileId, includeLinks)))) return;
  preparedSupplierCatalog = snapshot;
}

async function buildPreparedSupplierCatalog(state) {
  await fs.promises.mkdir(SUPPLIER_SNAPSHOT_DIR, { recursive: true });
  const fileId = crypto.randomUUID();
  const staffFile = supplierSnapshotFile(fileId, true);
  const publicFile = supplierSnapshotFile(fileId, false);
  const temporaryId = "." + crypto.randomUUID() + ".tmp";
  const staffTemporaryFile = staffFile + temporaryId;
  const publicTemporaryFile = publicFile + temporaryId;
  let staffHandle;
  let publicHandle;
  let itemCount = 0;
  const contentHash = crypto.createHash("sha256");
  let offset = 0;
  try {
    staffHandle = await fs.promises.open(staffTemporaryFile, "wx");
    publicHandle = await fs.promises.open(publicTemporaryFile, "wx");
    await staffHandle.writeFile('{"items":[');
    await publicHandle.writeFile('{"items":[');
    while (true) {
      const url = new URL("/rest/v1/" + SUPABASE_CATALOG_TABLE, SUPABASE_URL);
      url.searchParams.set("select", "item_data");
      url.searchParams.set("source_id", "eq." + SUPPLIER_SOURCE_ID);
      url.searchParams.set("sync_id", "eq." + state.sync_id);
      url.searchParams.set("order", "page_no.asc,item_id.asc");
      url.searchParams.set("offset", String(offset));
      url.searchParams.set("limit", "250");
      const response = await supabaseCatalogRequest(url);
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error("Supabase вернул неверный формат каталога.");
      if (!rows.length) break;
      const items = rows.map(row => row.item_data);
      if (items.some(item => !item || !Number.isFinite(item.price) || !Number.isFinite(item.skins) ||
          !(item.days === null || Number.isFinite(item.days)) || !Array.isArray(item.lockerItemIds))) {
        throw new Error("Сохранённый каталог содержит некорректный товар.");
      }
      const publicItems = items.map(({ supplierUrl, ...item }) => item);
      const prefix = itemCount ? "," : "";
      const staffChunk = prefix + JSON.stringify(items).slice(1, -1).replace(/</g, "\\u003c");
      contentHash.update(staffChunk);
      await staffHandle.writeFile(staffChunk);
      await publicHandle.writeFile(prefix + JSON.stringify(publicItems).slice(1, -1).replace(/</g, "\\u003c"));
      itemCount += items.length;
      offset += rows.length;
    }
    const metadata = {
      complete: !state.partial, partial: Boolean(state.partial), roboGames: true,
      updatedAt: state.updated_at, totalItems: itemCount, page: 1, pages: 1
    };
    await staffHandle.writeFile('],' + JSON.stringify({ ...metadata, revision: fileId + ":staff", supplierLinks: true }).slice(1));
    await publicHandle.writeFile('],' + JSON.stringify({ ...metadata, revision: fileId + ":public" }).slice(1));
    await staffHandle.close();
    await publicHandle.close();
    await fs.promises.rename(staffTemporaryFile, staffFile);
    await fs.promises.rename(publicTemporaryFile, publicFile);
    return {
      syncId: state.sync_id, fileId, contentRevision: contentHash.digest("hex"), updatedAt: state.updated_at, itemCount,
      partial: Boolean(state.partial), scanned: state.scanned || 0
    };
  } finally {
    await staffHandle?.close().catch(() => {});
    await publicHandle?.close().catch(() => {});
    await fs.promises.unlink(staffTemporaryFile).catch(() => {});
    await fs.promises.unlink(publicTemporaryFile).catch(() => {});
  }
}

async function prepareSupplierCatalog(state = roboGamesCatalogState) {
  if (!state) return;
  const current = preparedSupplierCatalog;
  if (state.partial && current && !current.partial && current.itemCount > 0) return;
  if (state.partial && current && !current.partial && Date.parse(state.updated_at) <= Date.parse(current.updatedAt)) return;
  if (current?.syncId === state.sync_id && Boolean(current.partial) === Boolean(state.partial) &&
      (!state.partial || current.scanned >= state.scanned)) return;
  if (prepareSupplierCatalogTask) {
    await prepareSupplierCatalogTask;
    return prepareSupplierCatalog(state);
  }
  prepareSupplierCatalogTask = (async () => {
    const snapshot = await buildPreparedSupplierCatalog(state);
    if (snapshot.partial && snapshot.itemCount === 0) {
      await fs.promises.unlink(supplierSnapshotFile(snapshot.fileId, false)).catch(() => {});
      await fs.promises.unlink(supplierSnapshotFile(snapshot.fileId, true)).catch(() => {});
      return;
    }
    writeAtomic(SUPPLIER_SNAPSHOT_MANIFEST, JSON.stringify(snapshot));
    const previous = preparedSupplierCatalog;
    preparedSupplierCatalog = snapshot;
    if (snapshot.partial) partialSupplierCatalogSavedAt = Date.now();
    console.log(snapshot.partial ? "Промежуточный каталог готов:" : "Общий каталог готов:", snapshot.itemCount, "товаров.");
    if (previous) {
      await fs.promises.unlink(supplierSnapshotFile(previous.fileId || previous.syncId, false)).catch(() => {});
      await fs.promises.unlink(supplierSnapshotFile(previous.fileId || previous.syncId, true)).catch(() => {});
    }
  })().finally(() => { prepareSupplierCatalogTask = null; });
  return prepareSupplierCatalogTask;
}

async function recoverPartialSupplierCatalog() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY ||
      (preparedSupplierCatalog && !preparedSupplierCatalog.partial && preparedSupplierCatalog.itemCount > 0)) return;
  const url = new URL("/rest/v1/" + SUPABASE_CATALOG_TABLE, SUPABASE_URL);
  url.searchParams.set("select", "sync_id,updated_at,page_no");
  url.searchParams.set("source_id", "eq." + SUPPLIER_SOURCE_ID);
  url.searchParams.set("order", "updated_at.desc");
  url.searchParams.set("limit", "1");
  if (preparedSupplierCatalog && !preparedSupplierCatalog.partial) {
    url.searchParams.set("updated_at", "gt." + preparedSupplierCatalog.updatedAt);
  }
  const response = await supabaseCatalogRequest(url);
  const [latest] = await response.json();
  if (latest) await prepareSupplierCatalog({
    sync_id: latest.sync_id, updated_at: latest.updated_at, partial: true, scanned: latest.page_no || 1
  });
}

async function sendPreparedSupplierCatalog(res, user, mode) {
  const snapshot = preparedSupplierCatalog;
  if (!snapshot) return false;
  const includeLinks = hasPermission(user, SUPPLIER_LINKS_PERMISSION);
  const fileId = snapshot.fileId || snapshot.syncId;
  const prices = currentCatalogPrices();
  const priceRevision = catalogDigest(prices);
  const revision = (snapshot.contentRevision || fileId) + ":status:" + emailStatusRevision + (snapshot.partial ? ":partial" : ":complete") +
    (roboGamesRefreshFailed ? ":stale" : "") + (includeLinks ? ":staff:" : ":public:") + priceRevision;
  const metadata = {
    revision, complete: !snapshot.partial, partial: Boolean(snapshot.partial), roboGames: true,
    stale: roboGamesRefreshFailed, updatedAt: snapshot.updatedAt, totalItems: snapshot.itemCount,
    page: 1, pages: 1, ...(includeLinks ? { supplierLinks: true } : {})
  };
  if (mode.get("format") === "json" && mode.get("revision") === revision) {
    send(res, 200, { ...metadata, unchanged: true });
    return true;
  }
  const file = await fs.promises.open(supplierSnapshotFile(fileId, includeLinks), "r");
  try {
    let before = "";
    let after = "";
    const json = mode.get("format") === "json";
    if (!json) {
      const html = await fs.promises.readFile(path.join(__dirname, "catalog-preview.html"), "utf8");
      const marker = '<script type="application/json" id="catalog-data">null</script>';
      const position = html.indexOf(marker);
      if (position < 0) throw new Error("Не найден шаблон каталога.");
      before = html.slice(0, position) + '<script type="application/json" id="catalog-data">';
      after = '</script>' + html.slice(position + marker.length);
    }
    res.writeHead(200, {
      "Content-Type": json ? "application/json; charset=utf-8" : "text/html; charset=utf-8",
      "Cache-Control": "private, no-store", "Vary": "X-Telegram-Init-Data",
      "X-Content-Type-Options": "nosniff"
    });
    async function* contents() {
      if (before) yield before;
      yield '{"items":[';
      let first = true, buffer = "";
      const stream = file.createReadStream({ encoding: "utf8", autoClose: false });
      for await (const item of readCatalogSnapshotItems(stream)) {
        item.emailVerified = emailStatuses[item.id] ?? item.emailVerified ?? null;
        buffer += (first ? "" : ",") + JSON.stringify(applyCatalogPrice(item, prices)).replace(/</g, "\\u003c");
        first = false;
        if (buffer.length >= 65536) { yield buffer; buffer = ""; }
      }
      if (buffer) yield buffer;
      yield '],' + JSON.stringify(metadata).slice(1);
      if (after) yield after;
    }
    await pipeline(Readable.from(contents()), res);
    return true;
  } finally {
    await file.close().catch(() => {});
  }
}

async function commitSupplierCatalogToSupabase(syncId, pages, updatedAt) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
  const previousSyncId = roboGamesCatalogState?.sync_id;
  const stateUrl = new URL("/rest/v1/supplier_catalog_state", SUPABASE_URL);
  stateUrl.searchParams.set("on_conflict", "source_id");
  await supabaseCatalogRequest(stateUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ source_id: SUPPLIER_SOURCE_ID, sync_id: syncId, pages, updated_at: updatedAt })
  });
  const state = { sync_id: syncId, pages, updated_at: updatedAt };
  roboGamesCatalogState = state;
  if (!SUPPLIER_CATALOG_URL && !SUPPLIER_CATALOG_FILE) await prepareSupplierCatalog(state);
  if (!previousSyncId || previousSyncId === syncId) return;
  const removeOld = new URL("/rest/v1/" + SUPABASE_CATALOG_TABLE, SUPABASE_URL);
  removeOld.searchParams.set("source_id", "eq." + SUPPLIER_SOURCE_ID);
  removeOld.searchParams.set("sync_id", "eq." + previousSyncId);
  await supabaseCatalogRequest(removeOld, { method: "DELETE", headers: { Prefer: "return=minimal" } })
    .catch(error => console.warn("Не удалось удалить предыдущий снимок каталога:", error.message));
}

async function restoreSupplierCatalog() {
  restorePreparedSupplierCatalog();
  if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
    try {
      roboGamesCatalogState = await restoreSupplierCatalogFromSupabase();
      if (roboGamesCatalogState && !SUPPLIER_CATALOG_URL && !SUPPLIER_CATALOG_FILE) {
        console.log("Состояние каталога поставщика восстановлено из Supabase.");
        return;
      }
    } catch (error) {
      console.warn("Не удалось восстановить каталог из Supabase:", error.message);
    }
  }
  if (!SUPPLIER_CATALOG_URL && !SUPPLIER_CATALOG_FILE) return;

  const saved = loadJsonWithBackup(SUPPLIER_CACHE_FILE, value => value &&
    Array.isArray(value.items) && Number.isFinite(Date.parse(value.updatedAt)) &&
    typeof value.complete === "boolean" && value.items.every(item => item &&
      Number.isFinite(item.price) && Number.isFinite(item.skins) && (item.days === null || Number.isFinite(item.days)) &&
      Array.isArray(item.lockerItemIds)));
  if (!saved) return;
  const cached = saved.value;
  if (SUPPLIER_CATALOG_URL || SUPPLIER_CATALOG_FILE) {
    if (cached.complete) completeCatalogSnapshot = cached;
  }
}
const CATALOG_PREVIEW_EXAMPLES = [
  {
    available: true, priceKopecks: 1000, skinCount: 5, lastActive: "2025-01-05",
    lockerItemIds: [
      "Character_AlmondSplash", "Character_Blowwire",
      "Character_CardboardCrew_Holiday", "Character_WeepingWoodsFestive"
    ]
  },
  {
    available: true, priceKopecks: 1000, skinCount: 12, lastActive: "2025-03-01",
    lockerItemIds: [
      "CID_777_Athena_Commando_M_RacerZero", "CID_845_Athena_Commando_M_HightowerTapas",
      "CID_772_Athena_Commando_M_Sandcastle", "CID_770_Athena_Commando_F_MechanicalEngineer",
      "CID_776_Athena_Commando_M_ProfessorPup", "CID_774_Athena_Commando_M_TacticalScuba"
    ]
  }
];

function catalogPreviewItems(products, now = Date.now()) {
  const dayMs = 86400000;
  const today = Math.floor(now / dayMs);
  const result = [];
  for (const product of products) {
    if (!product || product.available !== true || !Number.isSafeInteger(product.priceKopecks) ||
        product.priceKopecks <= 0 || !Number.isSafeInteger(product.skinCount) || product.skinCount < 0) continue;
    let days = null;
    if (typeof product.lastActive === "string" && /^\d{4}-\d{2}-\d{2}$/.test(product.lastActive)) {
      const lastActive = Date.parse(product.lastActive + "T00:00:00Z");
      if (Number.isFinite(lastActive) && new Date(lastActive).toISOString().slice(0, 10) === product.lastActive)
        days = today - Math.floor(lastActive / dayMs);
    }
    const retailKopecks = Math.round(product.priceKopecks * DEFAULT_MULTIPLIER);
    if (!Number.isSafeInteger(retailKopecks)) continue;
    result.push({
      ...(typeof product.id === "string" && /^\d+$/.test(product.id) ? { id: product.id } : {}),
      ...(typeof product.supplierUrl === "string" && /^https:\/\/robogames\.store\/fortnite\/account\/unique\/\d+-[^/?#]+$/.test(product.supplierUrl)
        ? { supplierUrl: product.supplierUrl } : {}),
      ...(typeof product.name === "string" ? { name: product.name } : {}),
      ...(product.partialLocker ? { partialLocker: true } : {}),
      skins: product.skinCount,
      days,
      emailVerified: emailVerificationFlag(product.emailVerified),
      supplierPriceKopecks: product.priceKopecks,
      price: retailKopecks / 100,
      lockerItemIds: Array.isArray(product.lockerItemIds)
        ? [...new Set(product.lockerItemIds.filter(id => typeof id === "string" && /^[\w-]{1,150}$/.test(id)))]
        : []
    });
  }
  return result;
}

function catalogDigest(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

function currentCatalogPrices() {
  const prices = shopDb.catalogPreviewPrices;
  return prices && typeof prices === "object" && !Array.isArray(prices) ? prices : {};
}

async function catalogPreviewPriceData(mode) {
  const counts = new Map();
  const add = item => {
    const cost = supplierPriceKopecks(item);
    if (cost !== null) counts.set(cost, (counts.get(cost) || 0) + 1);
  };
  let partial = false;
  if (mode.get("examples") === "1") {
    catalogPreviewItems(CATALOG_PREVIEW_EXAMPLES).forEach(item => add(item));
  } else if (mode.get("imported") === "1") {
    catalogPreviewItems(shopDb.catalogPreviewImport?.products || []).forEach(item => add(item));
  } else if (preparedSupplierCatalog && !SUPPLIER_CATALOG_URL && !SUPPLIER_CATALOG_FILE) {
    const snapshot = preparedSupplierCatalog;
    const stream = fs.createReadStream(supplierSnapshotFile(snapshot.fileId || snapshot.syncId, true), { encoding: "utf8" });
    for await (const item of readCatalogSnapshotItems(stream)) add(item);
    partial = Boolean(snapshot.partial);
  } else {
    const data = await supplierPreviewData(1);
    data.items.forEach(add);
    if (data.roboGames && !data.complete) {
      const pages = new Set([data.page || 1]);
      const seen = new Set(data.items.map(supplierItemId));
      for (const cached of publicCatalogPages.values()) {
        if (pages.has(cached.page)) continue;
        pages.add(cached.page);
        for (const item of cached.items) {
          const id = supplierItemId(item);
          if (!seen.has(id)) { add(item); seen.add(id); }
        }
      }
      partial = Boolean(data.preparing) || pages.size < data.pages;
    }
  }
  return { groups: catalogPriceGroups(counts, currentCatalogPrices()), partial, defaultMultiplier: DEFAULT_MULTIPLIER };
}

async function refreshCompleteCatalog() {
  let data;
  let fileVersion;
  if (SUPPLIER_CATALOG_FILE) {
    const stat = await fs.promises.stat(SUPPLIER_CATALOG_FILE, { bigint: true });
    // Recalculate inactivity days at the UTC day boundary even for an unchanged file.
    fileVersion = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, Math.floor(Date.now() / 86400000)].join(":");
    if (completeCatalogSnapshot?.fileVersion === fileVersion) return completeCatalogSnapshot;
    data = JSON.parse(await fs.promises.readFile(SUPPLIER_CATALOG_FILE, "utf8"));
  } else {
    const url = new URL(SUPPLIER_CATALOG_URL);
    if (url.protocol !== "https:") throw new Error("Для выгрузки нужен HTTPS.");
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        ...(SUPPLIER_CATALOG_TOKEN ? { Authorization: "Bearer " + SUPPLIER_CATALOG_TOKEN } : {})
      },
      redirect: "error",
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error("Поставщик не вернул каталог.");
    data = await response.json();
  }
  if (!Array.isArray(data.products)) throw new Error("Неизвестный формат выгрузки поставщика.");
  const items = catalogPreviewItems(data.products);
  return { items, fileVersion, sourceRevision: catalogDigest(items), complete: true, updatedAt: new Date().toISOString() };
}

async function supplierPreviewData(page = 1) {
  if (!SUPPLIER_CATALOG_URL && !SUPPLIER_CATALOG_FILE) {
    if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
      return {
        items: [], complete: false, roboGames: true, preparing: true,
        stale: roboGamesRefreshFailed, page: 1, pages: 1
      };
    }
    const snapshot = await publicCatalogPreview(page);
    return { ...snapshot, complete: false, roboGames: true, stale: Boolean(snapshot.stale || roboGamesRefreshFailed) };
  }
  if (!SUPPLIER_CATALOG_FILE && completeCatalogSnapshot && Date.now() - Date.parse(completeCatalogSnapshot.updatedAt) < COMPLETE_CATALOG_CACHE_MS) {
    return completeCatalogSnapshot;
  }
  if (completeCatalogSnapshot && Date.now() < catalogRetryAt) return { ...completeCatalogSnapshot, stale: true };
  if (!completeCatalogRequest) {
    completeCatalogRequest = refreshCompleteCatalog()
      .then(async snapshot => {
        if (!snapshot.items.length && completeCatalogSnapshot?.items.length) throw new Error("Получена пустая выгрузка каталога.");
        catalogRetryAt = 0;
        if (snapshot !== completeCatalogSnapshot) {
          completeCatalogSnapshot = snapshot;
          saveSupplierCatalog(snapshot);
        }
        if (snapshot.sourceRevision !== persistedFeedRevision) {
          try {
            await persistSupplierCatalogToSupabase(snapshot.items, snapshot.updatedAt);
            persistedFeedRevision = snapshot.sourceRevision;
          } catch (error) {
            console.warn("Не удалось сохранить каталог в Supabase:", error.message);
          }
        }
        return snapshot;
      })
      .catch(error => {
        console.warn("Не удалось обновить полную выгрузку каталога:", error.message);
        catalogRetryAt = Date.now() + 60000;
        if (completeCatalogSnapshot) return { ...completeCatalogSnapshot, stale: true };
        throw error;
      })
      .finally(() => { completeCatalogRequest = null; });
  }
  return completeCatalogRequest;
}

function warmCompleteCatalog() {
  if (!SUPPLIER_CATALOG_URL && !SUPPLIER_CATALOG_FILE) return;
  void supplierPreviewData().catch(() => {
    console.warn("Не удалось обновить полную выгрузку каталога.");
  });
}

function emailVerificationFlag(value) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (/^(?:true|1|yes|verified|confirmed|да)$/i.test(String(value).trim())) return true;
  if (/^(?:false|0|no|unverified|unconfirmed|нет)$/i.test(String(value).trim())) return false;
  return null;
}

function accountEmailVerification(data) {
  for (const account of [data, data?.account, data?.user_stat, data?.data]) {
    for (const key of ["email_verified", "emailVerified", "is_email_verified", "isEmailVerified", "email_confirmed", "emailConfirmed"]) {
      const flag = emailVerificationFlag(account?.[key]);
      if (flag !== null) return flag;
    }
  }
  return null;
}

function cardEmailVerification(card) {
  const flag = /\bdata-email-(?:verified|confirmed)\s*=\s*["']([^"']+)["']/i.exec(card);
  const explicit = emailVerificationFlag(flag?.[1]);
  if (explicit !== null) return explicit;
  const text = card.replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;|&#x0*a0;/gi, " ")
    .replace(/\s+/g, " ").toLowerCase().replace(/ё/g, "е");
  const labels = Array.from(card.matchAll(/\b(?:title|alt|aria-label)=["']([^"']+)["']/gi), match => match[1]);
  for (const value of [text, ...labels.map(s => s.toLowerCase().replace(/ё/g, "е"))]) {
    const flagLabel = /(?:почта\s+(?:подтверждена|верифицирована)|(?:подтверждена|верифицирована)\s+(?:ли\s+)?почта|(?:подтверждение|верификация)\s+почты|подтвержденная\s+почта|e-?mail\s+(?:verified|confirmed|verification))(?:\s*[:?—–-]\s*|\s+)(да|нет|yes|no|true|false|0|1|неизвестно)(?![\p{L}\d])/u.exec(value);
    if (flagLabel) return emailVerificationFlag(flagLabel[1]);
    const status = /(?:почт[аы]|e-?mail)\s*[:—–-]?\s*(не\s*|not\s+|un)?(?:подтвержден[а-я]*|верифицирован[а-я]*|verified|confirmed)|(?:^|[^\p{L}])(не\s*|un)?(?:подтверждена|подтвержденная|верифицирована|верифицированная|verified|confirmed)\s+(?:почта|e-?mail)/u.exec(value);
    if (status) return !(status[1] || status[2]);
  }
  return null;
}

// Вкладка «Epic Games» на RoboGames: accountInfoItems.verify_email.
async function readEpicEmailStatus(id) {
  const url = ROBOGAMES_PRODUCT_API + "get_epicgames_main_info?productId=" + id;
  const response = await readSupplierPage(url, id, { accept: "application/json", attempts: 1, timeout: 10000, priority: true }).catch(() => null);
  if (!response?.ok) return null;
  try { return emailVerificationFlag(JSON.parse(response.html)?.accountInfoItems?.verify_email); }
  catch { return null; }
}

async function readProductEmailStatus(id, url) {
  const epic = await readEpicEmailStatus(id);
  if (epic !== null) return epic;
  if (!url) return null;
  const options = { attempts: 1, timeout: 10000 };
  const page = await readSupplierPage(url, id, options).catch(() => null);
  if (page?.ok) {
    // Recommended products have their own badges and must not supply this product's status.
    const body = page.html.replace(/<(script|style|template|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
    const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(body)?.[1] ?? body;
    const product = main.replace(/<a\b(?=[^>]*\bhref=["'][^"']*\/fortnite\/account\/unique\/\d+-)[^>]*>[\s\S]*?<\/a>/gi, "");
    const status = cardEmailVerification(product);
    if (status !== null) return status;
  }
  if (Date.now() < roboGamesRetryAt) return null;
  const record = await cachedProductSection("account", id);
  return record.gone ? null : accountEmailVerification(record.payload);
}

async function checkPendingEmailStatuses() {
  if (emailWorkerRunning) return;
  emailWorkerRunning = true;
  try {
    while (pendingEmailChecks.size) {
      const pause = roboGamesRetryAt - Date.now();
      if (pause > 0) await new Promise(resolve => setTimeout(resolve, pause));
      const [id, url] = pendingEmailChecks.entries().next().value || [];
      if (!id) break;
      pendingEmailChecks.delete(id);
      if (nextEmailCheck.get(id) > Date.now()) continue;
      const retryAt = Date.now() + 60000;
      nextEmailCheck.set(id, retryAt);
      try {
        const status = await readProductEmailStatus(id, url);
        if (nextEmailCheck.get(id) === retryAt) rememberEmailStatus(id, status);
      } catch (error) {
        console.warn("Не удалось проверить почту товара RoboGames", id, error.message);
      }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  } finally {
    emailWorkerRunning = false;
  }
}

function parseRoboGamesCatalog(html) {
  const rows = new Map();
  let recognizedCards = 0;
  const cards = html.matchAll(/<a\b(?=[^>]*\bhref="\/fortnite\/account\/unique\/(\d+)-([^"]+)")(?=[^>]*\baria-label="Fortnite account:\s*([^"]+)")[^>]*>([\s\S]*?)<\/a>/gi);
  for (const [markup, id, slug, label, card] of cards) {
    const title = /^(\d+) skins?\s*\|\s*(.*?)\s*\|\s*\d+ exclusives?\s*\|\s*([\d\s\u00a0\u202f]+(?:[.,]\d{1,2})?)\s*₽$/i.exec(label);
    const cardText = card.replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ");
    const activity = /(?:Последний актив|Последняя активность)\s*[:–—-]?\s*(\d{2})\.(\d{2})\.(\d{4})/i.exec(cardText);
    if (!title) continue;
    recognizedCards++;
    if (!/<button\b(?![^>]*\bdisabled\b)[^>]*>(?:(?!<\/button>)[\s\S])*?Купить сейчас/i.test(card)) continue;
    rows.set(id, {
      id,
      supplierUrl: "https://robogames.store/fortnite/account/unique/" + id + "-" + slug,
      name: title[2].replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"'),
      available: true,
      priceKopecks: Math.round(Number(title[3].replace(/\s/g, "").replace(",", ".")) * 100),
      skinCount: Number(title[1]),
      lastActive: activity ? activity[3] + "-" + activity[2] + "-" + activity[1] : null,
      emailVerified: cardEmailVerification(markup),
      lockerItemIds: [...new Set(Array.from(card.matchAll(/\/fortnite_skins\/([\w-]+)\/icon\.(?:png|webp)/gi), match => match[1]))],
      partialLocker: true
    });
  }
  if (!html.includes("pagination-top") || !recognizedCards) {
    throw new Error("Разметка каталога RoboGames изменилась.");
  }
  return rows;
}

async function refreshRoboGamesCatalog(page) {
  const url = page === 1 ? ROBOGAMES_CATALOG : ROBOGAMES_CATALOG + "/page/" + page;
  const response = await readSupplierPage(url, page, { priority: true });
  if (page > 1 && [404, 410].includes(response.status)) {
    publicCatalogPages.delete(1);
    const first = await publicCatalogPreview(1);
    if (page > first.pages) return first.pages === 1 ? first : publicCatalogPreview(first.pages);
  }
  if (!response.ok) throw new Error("RoboGames вернул HTTP " + response.status);
  const html = response.html;
  const actualPage = Number(/data-current-page="(\d+)"/.exec(html)?.[1]);
  if (actualPage !== page) throw new Error("RoboGames вернул страницу " + (actualPage || "без номера") + " вместо " + page + ".");
  const products = parseRoboGamesCatalog(html);
  for (const product of products.values()) {
    enqueueProductDetails(product.id);
    if (typeof product.emailVerified === "boolean") {
      rememberEmailStatus(product.id, product.emailVerified);
      pendingEmailChecks.delete(product.id);
    } else {
      if (!(nextEmailCheck.get(product.id) > Date.now())) pendingEmailChecks.set(product.id, product.supplierUrl);
      product.emailVerified = emailStatuses[product.id] ?? null;
    }
  }
  void checkPendingEmailStatuses();
  const pageNumbers = [];
  for (const match of html.matchAll(/\bhref=["']([^"']+)["']/gi)) {
    const href = match[1].replace(/&amp;/g, "&");
    const pathPage = /\/fortnite\/account\/unique\/page\/(\d{1,6})\/?(?:[?#]|$)/i.exec(href);
    const queryPage = /[?&](?:page|p)=(\d{1,6})(?:[&#]|$)/i.exec(href);
    if (pathPage) pageNumbers.push(Number(pathPage[1]));
    if (queryPage) pageNumbers.push(Number(queryPage[1]));
  }
  for (const match of html.matchAll(/\bdata-(?:last-page|total-pages|pages)=["'](\d{1,6})["']/gi)) {
    pageNumbers.push(Number(match[1]));
  }
  const pages = Math.max(page, ...pageNumbers);
  return {
    items: catalogPreviewItems(products.values()),
    updatedAt: new Date().toISOString(),
    page, pages
  };
}

async function publicCatalogPreview(page) {
  const cached = publicCatalogPages.get(page);
  if (cached && Date.now() - Date.parse(cached.updatedAt) < 20_000) return cached;
  if (!publicCatalogRequests.has(page)) {
    const refresh = refreshRoboGamesCatalog(page)
      .then(snapshot => {
        snapshot = structuredClone(snapshot);
        publicCatalogPages.delete(snapshot.page);
        publicCatalogPages.set(snapshot.page, snapshot);
        if (publicCatalogPages.size > 48) publicCatalogPages.delete(publicCatalogPages.keys().next().value);
        return snapshot;
      })
      .catch(error => {
        if (cached) return { ...cached, stale: true };
        throw error;
      })
      .finally(() => publicCatalogRequests.delete(page));
    publicCatalogRequests.set(page, refresh);
  }
  return publicCatalogRequests.get(page);
}

async function indexRoboGames(readPage = publicCatalogPreview, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
  const progress = roboGamesSyncProgress ||= { syncId: crypto.randomUUID(), nextPage: 1, pages: 0, updatedAt: new Date().toISOString() };
  const syncId = progress.syncId;
  let pages = progress.pages;
  let updatedAt = progress.updatedAt;
  for (let page = progress.nextPage; !pages || page <= pages; page++) {
    if (page > 1) await wait(750);
    const batch = await readPage(page);
    if (batch.stale) throw new Error("RoboGames, страница " + page + ": показана сохранённая копия, синхронизация будет повторена.");
    if (batch.page !== page) {
      if (batch.pages >= page || batch.page !== batch.pages) throw new Error("RoboGames вернул другую страницу каталога.");
      pages = batch.pages;
      updatedAt = batch.updatedAt;
      break;
    }
    if (batch.items.length) await persistSupplierCatalogPageToSupabase(batch.items, page, syncId, batch.updatedAt);
    pages = batch.pages;
    updatedAt = batch.updatedAt;
    progress.nextPage = page + 1;
    progress.pages = pages;
    progress.updatedAt = updatedAt;
    if (page < pages && batch.items.length &&
        (!preparedSupplierCatalog || preparedSupplierCatalog.partial || preparedSupplierCatalog.itemCount === 0) &&
        Date.now() - partialSupplierCatalogSavedAt >= 60000) {
      await prepareSupplierCatalog({ sync_id: syncId, updated_at: updatedAt, partial: true, scanned: page })
        .catch(error => console.warn("Не удалось показать промежуточный каталог:", error.message));
    }
    if (page >= pages) break;
  }
  if (!pages) throw new Error("Не удалось получить страницы каталога поставщика.");
  await commitSupplierCatalogToSupabase(syncId, pages, updatedAt);
  roboGamesCatalogState = { sync_id: syncId, pages, updated_at: updatedAt };
  roboGamesSyncProgress = null;
  roboGamesRefreshFailed = false;
}

function refreshRoboGamesIndex() {
  if (roboGamesIndexTask || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
  let next = 60_000;
  roboGamesIndexTask = indexRoboGames()
    .catch(async error => {
      console.warn("Фоновая синхронизация страниц каталога приостановлена:", error.message);
      roboGamesRefreshFailed = true;
      next = Math.max(30 * 1000, roboGamesRetryAt - Date.now());
      const progress = roboGamesSyncProgress;
      if (progress?.nextPage > 1 &&
          (!preparedSupplierCatalog || preparedSupplierCatalog.partial || preparedSupplierCatalog.itemCount === 0)) {
        await prepareSupplierCatalog({
          sync_id: progress.syncId, updated_at: progress.updatedAt, partial: true, scanned: progress.nextPage - 1
        }).catch(prepareError => console.warn("Не удалось сохранить прогресс каталога:", prepareError.message));
      }
    })
    .finally(() => {
      roboGamesIndexTask = null;
      setTimeout(refreshRoboGamesIndex, next).unref();
    });
}

const lockerIconUrl = /^https:\/\/cdn\.robogames\.sale\/fortnite_skins\/[\w-]+\/[\w.-]+\.(?:png|webp|jpe?g)$/i;
function iconKey(url) {
  return crypto.createHash("sha256").update(url).digest("hex");
}

function roboGamesLockerSections(data) {
  const categories = {
    skins: "Скины", backpacks: "Рюкзаки", pickaxes: "Кирки",
    gliders: "Дельтапланы", emotes: "Эмоции", exclusives: "Эксклюзивы",
    wraps: "Обёртки", contrails: "Следы", music: "Музыка", sprays: "Спреи", toys: "Игрушки", loading_screens: "Экраны загрузки"
  };
  const sections = [];
  for (const [key, category] of Object.entries(data || {})) {
    if (!Array.isArray(category?.content) || !category.content.length) continue;
    const title = Object.hasOwn(categories, key) ? categories[key] :
      (typeof category.name?.ru === "string" ? category.name.ru : key);
    const items = category.content.filter(item => typeof item?.id === "string").map(item => {
      const searchNames = [...new Set([item.name?.ru, item.name?.en, item.id]
        .filter(name => typeof name === "string" && name.trim()).map(name => name.trim()))];
      return {
        id: item.id,
        name: searchNames[0] || item.id,
        searchNames,
        ...(typeof item.url === "string" && lockerIconUrl.test(item.url)
          ? { image: item.url, cachedImage: "/robogames-icons/" + iconKey(item.url) } : { image: "" })
      };
    });
    if (items.length) sections.push({ title, items });
  }
  return sections;
}

function roboGamesAccountRows(data) {
  const stats = data?.user_stat;
  return [
    ["Уровень аккаунта", data?.account_level], ["Победы", stats?.winns], ["Матчи", stats?.matches],
    ["V-Bucks", stats?.vbucks], ["Скины", stats?.skins], ["Рюкзаки", stats?.backpacks],
    ["Кирки", stats?.pickaxes], ["Дельтапланы", stats?.gliders], ["Эмоции", stats?.emotions],
    ["Эксклюзивы", stats?.exclusives]
  ].filter(([, value]) => Number.isFinite(value));
}

function roboGamesSeasons(data) {
  const history = Array.isArray(data?.past_seasons)
    ? data.past_seasons.flatMap(chapter => Array.isArray(chapter?.list) ? chapter.list : [])
    : [];
  return history.filter(season => Number.isInteger(season?.chapter_number) && Number.isInteger(season?.season_number))
    .map(season => ({
      chapter: season.chapter_number, season: season.season_number,
      level: Number.isFinite(season.level) ? season.level : null,
      wins: Number.isFinite(season.wins) ? season.wins : null,
      battlePass: season.battlepass_purchased === true
    }));
}

function roboGamesCurrentSeason(data) {
  const season = data?.current;
  if (!season || !Number.isInteger(data.current_chapter_number) || !Number.isInteger(data.current_season_number)) return null;
  return {
    chapter: data.current_chapter_number,
    season: data.current_season_number,
    level: Number.isFinite(season.level) ? season.level : null,
    wins: Number.isFinite(season.wins) ? season.wins : null,
    battlePass: season.battlepass_purchased === true,
    battleRoyaleRank: typeof season.battle_royale === "string" ? season.battle_royale : "",
    zeroBuildRank: typeof season.zero_build === "string" ? season.zero_build : ""
  };
}

async function downloadProductSection(section, id, interactive = false) {
  const url = ROBOGAMES_PRODUCT_API + ROBOGAMES_PRODUCT_ENDPOINTS[section] + "?productId=" + id;
  const response = await readSupplierPage(url, id, { accept: "application/json", attempts: 2, timeout: 10000, priority: interactive ? "interactive" : false });
  if ([404, 410].includes(response.status)) return null;
  if (!response.ok) throw Error("RoboGames HTTP " + response.status);
  const data = JSON.parse(response.html);
  if (!data || data.error || Array.isArray(data) || typeof data !== "object" ||
      (section === "locker" && !Array.isArray(data.skins?.content)) ||
      (section === "seasons" && !Array.isArray(data.past_seasons) && !roboGamesCurrentSeason(data)) ||
      (section === "account" && !roboGamesAccountRows(data).length && accountEmailVerification(data) === null)) {
    throw Error("Неизвестный формат раздела " + section);
  }
  if (section === "account") rememberEmailStatus(id, accountEmailVerification(data));
  return data;
}

// Only IDs/URLs are queued. Full lockers are read and released one at a time.
function backgroundQueue(processItem, pauseUntil, spacing = 300) {
  const pending = new Map(), due = new Map();
  let running = false;
  async function run() {
    running = true;
    try {
      while (pending.size) {
        const pause = pauseUntil() - Date.now();
        if (pause > 0) await new Promise(resolve => setTimeout(resolve, pause));
        const [key, { value, retryDelay }] = pending.entries().next().value;
        pending.delete(key);
        due.set(key, Infinity);
        let next;
        try { next = await processItem(key, value); }
        catch (error) {
          console.warn("Фоновое обновление RoboGames", key, error.message);
        }
        if (next) due.set(key, next);
        else {
          const retryAt = Date.now() + retryDelay;
          due.set(key, retryAt);
          setTimeout(() => {
            if (due.get(key) !== retryAt) return;
            due.delete(key);
            enqueue(key, value, Math.min(1800000, 2 * retryDelay));
          }, retryDelay).unref?.();
        }
        await new Promise(resolve => setTimeout(resolve, spacing));
      }
    } finally { running = false; }
  }
  function enqueue(key, value, retryDelay = 61000) {
    if (due.get(key) > Date.now()) return;
    if (!pending.has(key)) pending.set(key, { value, retryDelay });
    if (!running) void run();
  }
  return enqueue;
}

function nextDetailUpdate(record, ttl) {
  if (productCacheRemote && !record.synced) return null;
  const expires = Date.parse(record.updated_at) + (record.gone ? 60000 : ttl);
  return expires > Date.now() ? expires : null;
}

let iconRetryAt = 0;
async function downloadLockerIcon(url) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10000) });
  if (!response.ok) {
    await response.body?.cancel();
    if ([404, 410].includes(response.status)) return null;
    if ([429, 503].includes(response.status)) {
      const retry = response.headers.get("retry-after");
      const ms = /^\d+$/.test(retry || "") ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      iconRetryAt = Date.now() + Math.min(3600000, Math.max(60000, Number.isFinite(ms) ? ms : 60000));
    }
    throw Error("CDN RoboGames HTTP " + response.status);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw Error("Слишком большой файл иконки.");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  let mime;
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) mime = "image/png";
  else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mime = "image/jpeg";
  else if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") mime = "image/webp";
  else throw Error("Неизвестный формат иконки.");
  return { mime, base64: bytes.toString("base64") };
}

const queueLockerIcon = backgroundQueue(async (key, url) => {
  const record = await productCache.refresh("icon", key, ICON_TTL, () => downloadLockerIcon(url));
  return nextDetailUpdate(record, ICON_TTL);
}, () => iconRetryAt);

async function cachedProductSection(section, id, background = false) {
  const load = background ? productCache.refresh : productCache.get;
  const record = await load(section, id, DETAIL_TTL, () => downloadProductSection(section, id, !background));
  if (section === "locker" && !record.gone && record.payload) {
    for (const category of Object.values(record.payload)) {
      if (!Array.isArray(category?.content)) continue;
      for (const item of category.content) {
        if (typeof item?.url === "string" && lockerIconUrl.test(item.url)) queueLockerIcon(iconKey(item.url), item.url);
      }
    }
  }
  return record;
}

const queueDetailSection = backgroundQueue(async (key, id) => {
  const section = key.split("/")[0];
  return nextDetailUpdate(await cachedProductSection(section, id, true), DETAIL_TTL);
}, () => roboGamesRetryAt, 1500);

// В фоне греем только шкафчик (1 запрос на аккаунт, не чаще раза в 1,5 с), чтобы не упираться в лимит RoboGames (429).
// Аккаунт и сезоны загружаются при открытии вкладки.
function enqueueProductDetails(id) {
  if (!/^\d{1,12}$/.test(id)) return;
  queueDetailSection("locker/" + id, id);
}

async function warmPreparedProductDetails() {
  const snapshot = preparedSupplierCatalog;
  if (!snapshot) return;
  const stream = fs.createReadStream(supplierSnapshotFile(snapshot.fileId || snapshot.syncId, true), { encoding: "utf8" });
  for await (const item of readCatalogSnapshotItems(stream)) {
    enqueueProductDetails(item.id);
    if (typeof emailStatuses[item.id] !== "boolean" && !(nextEmailCheck.get(item.id) > Date.now())) {
      pendingEmailChecks.set(item.id, item.supplierUrl);
    }
  }
  void checkPendingEmailStatuses();
}

async function findCatalogItem(id) {
  for (const cached of publicCatalogPages.values()) {
    const item = cached.items.find(item => item.id === id);
    if (item) return item;
  }
  const snapshot = preparedSupplierCatalog;
  if (!snapshot) return null;
  const stream = fs.createReadStream(supplierSnapshotFile(snapshot.fileId || snapshot.syncId, true), { encoding: "utf8" });
  try {
    for await (const item of readCatalogSnapshotItems(stream)) if (item.id === id) return item;
  } finally { stream.destroy(); }
  return null;
}

function normalizeCatalogImport(data) {
  const products = Array.isArray(data) ? data : data?.products;
  if (!Array.isArray(products)) throw new Error("В полученном JSON нет списка товаров products. Выберите файл каталога или вставьте JSON из шаблона.");
  if (products.length > 50000) throw new Error("В одном файле допускается до 50000 товаров.");
  return products.map((product, index) => {
    if (!product || typeof product.available !== "boolean" ||
        !Number.isSafeInteger(product.priceKopecks) || product.priceKopecks <= 0 ||
        !Number.isSafeInteger(product.skinCount) || product.skinCount < 0 ||
        (product.lastActive != null && (typeof product.lastActive !== "string" ||
          !/^\d{4}-\d{2}-\d{2}$/.test(product.lastActive) ||
          !Number.isFinite(Date.parse(product.lastActive + "T00:00:00Z")) ||
          new Date(product.lastActive + "T00:00:00Z").toISOString().slice(0, 10) !== product.lastActive)) ||
        (product.lockerItemIds !== undefined && (!Array.isArray(product.lockerItemIds) ||
          product.lockerItemIds.some(id => typeof id !== "string" || !/^[\w-]{1,150}$/.test(id))))) {
      throw new Error("Проверьте поля товара №" + (index + 1) + ".");
    }
    return {
      available: product.available,
      priceKopecks: product.priceKopecks,
      skinCount: product.skinCount,
      lastActive: product.lastActive ?? null,
      emailVerified: emailVerificationFlag(product.emailVerified),
      lockerItemIds: [...new Set(product.lockerItemIds || [])]
    };
  });
}

if (!BOT_TOKEN || !WEBHOOK_SECRET) {
  console.error("Задайте переменные BOT_TOKEN и WEBHOOK_SECRET");
  process.exit(1);
}

// Секрет для /internal/* (бот на Termux). По умолчанию тот же WEBHOOK_SECRET,
// но лучше задать отдельный INTERNAL_SECRET (на Termux он должен совпадать с ROULETTE_SECRET).
const INTERNAL_SECRET = process.env.INTERNAL_SECRET || WEBHOOK_SECRET;

function safeEqual(a, b) {
  const x = crypto.createHash("sha256").update(String(a || "")).digest();
  const y = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(x, y);
}

function internalOk(req) {
  return safeEqual(req.headers["x-secret"], INTERNAL_SECRET);
}

// Простейший ограничитель частоты (в памяти): не более max событий за windowMs на ключ.
const rlMap = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (rlMap.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { rlMap.set(key, arr); return true; }
  arr.push(now);
  rlMap.set(key, arr);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, a] of rlMap) if (!a.length || now - a[a.length - 1] > 120000) rlMap.delete(k);
}, 60000).unref();

// ---------- Призы ----------

const FREE_PRIZES = [
  {
    name: "Пусто",
    desc: "В этот раз ничего не выпало",
    chance: 95.37,
    imageIndex: 0
  },
  {
    name: "1–5 скинов",
    desc: "+ доступ к почте",
    chance: 0,
    imageIndex: 1
  },
  {
    name: "10–20 скинов",
    desc: "без доступа к почте",
    chance: 4.05,
    imageIndex: 2
  },
  {
    name: "20–50 скинов",
    desc: "без доступа к почте",
    chance: 0.38,
    imageIndex: 3
  },
  {
    name: "100–150 скинов",
    desc: "без доступа к почте",
    chance: 0.2,
    imageIndex: 4
  },
  {
    name: "30 скинов",
    desc: "+ доступ к почте",
    chance: 0,
    imageIndex: 5
  },
  {
    name: "100 скинов",
    desc: "+ доступ к почте",
    chance: 0,
    imageIndex: 6
  },
  {
    name: "1–5 бонусных монет", desc: "Копите на скидку в магазине",
    chance: 94.37, imageIndex: 7, rewardKind: "coins"
  },
  {
    name: "25 бонусных монет", desc: "Крупный бонус на покупки",
    chance: 1, imageIndex: 8, rewardKind: "coins", coins: 25
  }
];

const PAID_SPIN_PRICE_DEFAULT = 100;
const PAID_SPIN_CHANCES = [87.38, 0, 10, 2.22, 0.4, 0, 0];

function validPaidSpinChances(values) {
  return Array.isArray(values) && values.length === PAID_SPIN_CHANCES.length &&
    values.every(value => Number.isFinite(value) && value >= 0 && value <= 100 &&
      Math.abs(value * 100 - Math.round(value * 100)) < 1e-7) &&
    values.reduce((sum, value) => sum + Math.round(value * 100), 0) === 10000;
}

function accountPrizeImage(prize, settings) {
  if (settings?.image !== undefined) return settings.image;
  if (!prize.imageIndex || prize.imageIndex === 6 ||
      (settings?.name && settings.name !== prize.name) ||
      (settings?.desc !== undefined && settings.desc !== prize.desc)) return null;
  return "/assets/fortnite-" + (prize.imageIndex + 1) + ".jpg";
}

function paidPrizeOptions() {
  return FREE_PRIZES.slice(0, 7).map((prize, index) => {
    const settings = db.prizeConfig?.[index];
    const emailAccess = settings?.emailAccess === true || settings?.emailAccess === false
      ? settings.emailAccess : /\+\s*доступ к почте/i.test(prize.desc);
    return {
      ...prize,
      name: settings?.name && settings.name !== "Пусто" ? settings.name : prize.name,
      customName: Boolean(settings?.name && settings.name !== "Пусто" && settings.name !== prize.name),
      desc: settings?.desc ?? prize.desc,
      emailAccess,
      image: accountPrizeImage(prize, settings),
      weight: db.chances?.paid?.[index] ?? PAID_SPIN_CHANCES[index]
    };
  });
}

function paidSpinPayload(payload) {
  const match = /^spin:(\d+):(\d+):([0-9a-f]{12})$/.exec(String(payload || ""));
  const price = Number(match?.[2]);
  return match && Number.isSafeInteger(price) && price >= 1 && price <= 100000
    ? { userId: match[1], price }
    : null;
}

function validPaidSpinInvoice(userId, currency, amount, payload) {
  const invoice = paidSpinPayload(payload);
  return Boolean(invoice && invoice.userId === String(userId) && currency === "XTR" &&
    Number(amount) === invoice.price);
}

function creditPaidSpin(id, chargeId) {
  if (backupBlocked) throw Error("Paid spin storage not ready");
  if (typeof chargeId !== "string" || !chargeId || chargeId.length > 512) throw Error("Invalid payment charge");
  const previous = db.users[id] && structuredClone(db.users[id]);
  const player = user(id);
  if (player.payments.includes(chargeId)) return;
  player.payments.push(chargeId);
  player.paidCredits++;
  if (!flushSave()) {
    if (previous) db.users[id] = previous;
    else delete db.users[id];
    throw Error("Could not save paid spin credit");
  }
  dirty = true;
  backupSoon();
}

function validPrizeWeights(values) {
  return Array.isArray(values) && values.length === FREE_PRIZES.length &&
    values.every(value => Number.isFinite(value) && value >= 0 && value <= 100) &&
    values.some((value, index) => index >= 7 && Math.round(value * 100) > 0);
}

function freePrizeOptions() {
  return FREE_PRIZES.slice(1).map(prize => {
    const index = prize.imageIndex;
    const settings = db.prizeConfig?.[index];
    if (prize.rewardKind === "coins") return {
      ...prize,
      name: settings?.name || prize.name,
      customName: Boolean(settings?.name && settings.name !== prize.name),
      desc: settings?.desc ?? prize.desc,
      image: null,
      weight: db.chances.free?.[index] ?? prize.chance
    };
    const emailAccess = settings?.emailAccess === true || settings?.emailAccess === false
      ? settings.emailAccess : /\+\s*доступ к почте/i.test(prize.desc);
    return {
      name: settings?.name && settings.name !== "Пусто" ? settings.name : prize.name,
      customName: Boolean(settings?.name && settings.name !== "Пусто" && settings.name !== prize.name),
      desc: settings?.desc ?? prize.desc,
      emailAccess,
      image: accountPrizeImage(prize, settings),
      imageIndex: index,
      weight: db.chances.free?.[index] ?? prize.chance
    };
  });
}

function availableFreeAccount(index) {
  return db.rouletteStock[String(index)]?.find(item =>
    item.status === "available" && typeof item.credential === "string" && item.credential.trim()
  );
}

function priceKopecks(value) {
  const match = /^([0-9]+)(?:[.,]([0-9]{1,2}))?(?:₽|руб\.?|р\.?)?$/i.exec(String(value ?? "").replace(/\s/g, ""));
  if (!match) return null;
  const amount = Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
  return Number.isSafeInteger(amount) && amount > 0 && amount <= MAX_PLATEGA_KOPECKS ? amount : null;
}

function checkoutContact(user, emailInput) {
  const email = typeof emailInput === "string" ? emailInput.trim() : "";
  if (email) {
    if (email.length > 254 || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email)) return null;
    return { type: "email", value: email };
  }
  return user?.username ? { type: "telegram", value: "@" + user.username } : null;
}

function saveCheckoutContact(product, user, contact, method, amount) {
  const userId = user ? String(user.id) : null;
  const productId = String(product.id);
  const key = JSON.stringify([userId || contact.value.toLowerCase(), productId, method]);
  const previous = db.checkoutContacts[key];
  db.checkoutContacts[key] = { productId, productName: product.name, userId, ...contact, method, amount, at: Date.now() };
  if (!flushSave()) {
    if (previous) db.checkoutContacts[key] = previous;
    else delete db.checkoutContacts[key];
    return false;
  }
  dirty = true;
  backupSoon();
  return true;
}

// ---------- Хранилище ----------
// Файлы пишутся атомарно (tmp -> rename) и дублируются в .bak.
// Если основной файл повреждён, читаем .bak; битый файл не затирается, а переименовывается.

let db = {
  users: {}
};

// Отдельное постоянное хранилище каталога магазина.
let shopDb = { products: [] };
let soundDb = {};
const SHOP_CATEGORIES = [
  { id: "stock", name: "Без отдельного раздела", icon: "", description: "Конкретные товары с фотографиями и описанием. Откройте карточку, чтобы узнать подробности." },
  { id: "random", name: "Без отдельного раздела (автовыдача)", icon: "", description: "Характеристики и условия указаны в карточке товара." },
  { id: "full", name: "Полный доступ", icon: "🔑", description: "Аккаунты с полным доступом. Подробности и условия указаны в карточке товара." },
  { id: "accounts", name: "Аккаунты", icon: "👤", subtitle: "без почты", description: "Аккаунты без доступа к почте. Подробности и условия указаны в карточке товара." }
];
function hiddenShopCategories() {
  return Array.isArray(shopDb.hiddenCategoryIds) ? shopDb.hiddenCategoryIds : [];
}

function shopCategories() {
  const hidden = hiddenShopCategories();
  const builtIn = SHOP_CATEGORIES.map(c => hidden.includes(c.id) ? { ...c, hidden: true } : c);
  return [...builtIn, ...(Array.isArray(shopDb.categories) ? shopDb.categories : [])];
}
let shopStock = {}; // { [productId]: { auto, priceStars, items:[{id,cred,status,soldTo,soldToName,soldAt,chargeId}], processedCharges:[] } }

function stockOf(productId) {
  const key = String(productId);
  if (!shopStock[key] || typeof shopStock[key] !== "object") {
    shopStock[key] = { auto: false, priceStars: 0, items: [], processedCharges: [] };
  }
  const s = shopStock[key];
  if (!Array.isArray(s.items)) s.items = [];
  if (!Array.isArray(s.processedCharges)) s.processedCharges = [];
  return s;
}

function stockAvailable(productId) {
  return stockOf(productId).items.filter(it => it.status === "available").length;
}

let dirty = false;          // данные менялись после последнего бэкапа в Telegram
let loadedFrom = "none";    // откуда загрузились: file | bak | none

function readJsonSafe(file) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (e) {
    return { ok: false, missing: e.code === "ENOENT", error: e.message };
  }
}

function loadJsonWithBackup(file, validate) {
  const main = readJsonSafe(file);

  if (main.ok && validate(main.value)) return { value: main.value, from: "file" };

  if (!main.ok && !main.missing) {
    // файл есть, но не читается: сохраняем его копию, чтобы не потерять
    try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
    console.error(`Файл ${file} повреждён (${main.error}), пробуем .bak`);
  }

  const bak = readJsonSafe(file + ".bak");

  if (bak.ok && validate(bak.value)) {
    console.warn(`Данные восстановлены из ${file}.bak`);
    return { value: bak.value, from: "bak" };
  }

  return null;
}


// В старой копии может остаться согласие, которое пользователь уже отозвал.
function clearRestoredHistoryConsents(data) {
  for (const d of Object.values(data.users)) delete d.publicHistoryConsent;
}

function normalizeDb(x) {
  if (!x.users || typeof x.users !== "object") x.users = {};
  if (!x.checkoutContacts || typeof x.checkoutContacts !== "object" || Array.isArray(x.checkoutContacts)) x.checkoutContacts = {};
  if (!x.managers || typeof x.managers !== "object" || Array.isArray(x.managers)) x.managers = {};
  if (!x.reviewInvites || typeof x.reviewInvites !== "object" || Array.isArray(x.reviewInvites)) x.reviewInvites = {};
  if (!Array.isArray(x.reviews)) x.reviews = [];
  if (!x.productActivity || typeof x.productActivity !== "object" || Array.isArray(x.productActivity)) x.productActivity = {};
  if (!x.rouletteStock || typeof x.rouletteStock !== "object" || Array.isArray(x.rouletteStock)) x.rouletteStock = {};
  if (!x.promos || typeof x.promos !== "object") x.promos = {};
  if (!x.promoInvoices || typeof x.promoInvoices !== "object") x.promoInvoices = {};
  if (!x.bonusInvoices || typeof x.bonusInvoices !== "object" || Array.isArray(x.bonusInvoices)) x.bonusInvoices = {};
  if (!x.promoUses || typeof x.promoUses !== "object") x.promoUses = {};
  if (!Array.isArray(x.promoHistory)) {
    x.promoHistory = Object.entries(x.promoUses).map(([key, use]) => {
      const [userId, productId] = key.split(":");
      return { ...use, userId, productId, status: "unknown" };
    });
  }
  if (!x.chances || typeof x.chances !== "object") x.chances = {};
  // Переносим соотношение старых призов, ограничивая их суммарный вес 4,63:
  // в старой гарантированной рулетке аккаунты могли занимать все 100%.
  if (Array.isArray(x.chances.free) && x.chances.free.length === 7) {
    const total = x.chances.free.slice(1).reduce((sum, weight) => sum + weight, 0);
    if (total > 4.63) for (let index = 1; index <= 6; index++) {
      x.chances.free[index] = Math.floor(x.chances.free[index] / total * 463) / 100;
    }
    x.chances.free.push(94.37, 1);
  }
  if (!validPrizeWeights(x.chances.free)) delete x.chances.free;
  if (!validPaidSpinChances(x.chances.paid)) delete x.chances.paid;
  x.spinPrice = Number.isSafeInteger(x.spinPrice) && x.spinPrice >= 1 && x.spinPrice <= 100000
    ? x.spinPrice
    : PAID_SPIN_PRICE_DEFAULT;
  if (!x.bot || typeof x.bot !== "object") x.bot = {};
  if (!x.bot.users || typeof x.bot.users !== "object") x.bot.users = {};
  if (!x.bot.daily || typeof x.bot.daily !== "object") x.bot.daily = {};
  if (!Array.isArray(x.bot.eids)) x.bot.eids = [];
  return x;
}

{
  const r = loadJsonWithBackup(DATA_FILE, v => v && typeof v === "object" && v.users);
  if (r) { db = r.value; loadedFrom = r.from; }
  normalizeDb(db);
  if (loadedFrom === "bak") clearRestoredHistoryConsents(db);

  const rs = loadJsonWithBackup(SHOP_DATA_FILE, v => v && Array.isArray(v.products));
  if (rs) shopDb = rs.value;

  const rk = loadJsonWithBackup(SHOP_STOCK_FILE, v => v && typeof v === "object");
  if (rk) shopStock = rk.value;

  const sounds = loadJsonWithBackup(SOUND_DATA_FILE, v => v && typeof v === "object" && !Array.isArray(v));
  if (sounds) soundDb = normalizeSounds(sounds.value);
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });

  // предыдущую рабочую версию оставляем как .bak
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, file + ".bak");
  } catch {}

  fs.writeFileSync(file + ".tmp", text);
  fs.renameSync(file + ".tmp", file);
}

function saveShop() {
  try {
    writeAtomic(SHOP_DATA_FILE, JSON.stringify(shopDb, null, 2));
    dirty = true;
    backupSoon(30000);
  } catch (e) {
    console.error("shop save error", e.message);
    throw e;
  }
}

function saveShopStock() {
  try {
    writeAtomic(SHOP_STOCK_FILE, JSON.stringify(shopStock, null, 2));
    dirty = true;
    backupSoon(30000);
  } catch (e) {
    console.error("shop stock save error", e.message);
    throw e;
  }
}

// Частые события (старты, статистика бота) пишутся с задержкой 1.5 с одной записью,
// деньги и крутки — сразу (save(true)).
let saveTimer = null;

function flushSave() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  try {
    writeAtomic(DATA_FILE, JSON.stringify(db));
    return true;
  } catch (e) {
    console.error("save error", e.message);
    return false;
  }
}

function save(immediate) {
  dirty = true;
  if (immediate) return flushSave();
  if (!saveTimer) saveTimer = setTimeout(flushSave, 1500);
}

function user(id) {
  if (!db.users[id]) {
    db.users[id] = {
      firstSeen: Date.now(),
      lastFree: 0,
      paidCredits: 0,
      payments: [],
      history: []
    };
  }

  const u = db.users[id];
  if (!Array.isArray(u.history)) u.history = [];
  if (!Number.isSafeInteger(u.paidCredits) || u.paidCredits < 0) u.paidCredits = 0;
  if (!Array.isArray(u.payments)) u.payments = [];
  return u;
}

// Одна монета даёт скидку в одну Star. Резерв создаётся только при подтверждении
// оплаты Telegram; неоткрытые счета не блокируют баланс. Подтверждённый резерв
// не истекает по таймеру: уведомление об успешной оплате может прийти с задержкой.
function bonusWallet(id) {
  const balance = Number.isSafeInteger(db.users[String(id)]?.bonusCoins) ? Math.max(0, db.users[String(id)].bonusCoins) : 0;
  const reserved = Object.values(db.bonusInvoices).reduce((sum, invoice) =>
    sum + (invoice.userId === String(id) && invoice.status === "reserved" ? invoice.coins : 0), 0);
  return { balance, available: Math.max(0, balance - reserved), reserved, maxPercent: BONUS_MAX_PERCENT, unit: "XTR" };
}

function bonusDiscount(id, stars) {
  return Math.min(bonusWallet(id).available, Math.floor(stars * BONUS_MAX_PERCENT / 100));
}

function reserveBonusInvoice(payload, acc, queryId, stars) {
  const invoice = db.bonusInvoices[payload];
  if (!invoice) return { ok: Number(stars) === acc.price, acc };
  if (!queryId || invoice.userId !== acc.userId || invoice.productId !== acc.productId || invoice.price !== acc.price ||
      invoice.basePrice !== Number(stars) || acc.promo) return { ok: false, acc };
  if (invoice.status === "reserved") return { ok: invoice.queryId === String(queryId), acc };
  if (invoice.status !== "created" || invoice.expiresAt <= Date.now() ||
      invoice.coins <= 0 || invoice.coins > bonusDiscount(acc.userId, Number(stars)) ||
      invoice.price !== Number(stars) - invoice.coins) return { ok: false, acc };
  const previous = { ...invoice };
  Object.assign(invoice, { status: "reserved", queryId: String(queryId) });
  if (!flushSave()) { Object.assign(invoice, previous); delete invoice.queryId; return { ok: false, acc }; }
  dirty = true; backupSoon();
  return { ok: true, acc };
}

function settleBonusInvoice(acc, chargeId, refund = false) {
  const invoice = db.bonusInvoices[acc.payload];
  if (!invoice) return;
  if (invoice.userId !== acc.userId || invoice.productId !== acc.productId || invoice.price !== acc.price ||
      (invoice.chargeId && invoice.chargeId !== chargeId)) throw Error("Invalid bonus payment");
  if (invoice.status === "refunded" || (!refund && invoice.status === "paid")) return;
  if (!refund && invoice.status !== "reserved") throw Error("Bonus payment without reservation");
  if (refund && !["reserved", "paid"].includes(invoice.status)) throw Error("Invalid bonus refund");
  const d = user(acc.userId), previousBalance = d.bonusCoins, previous = { ...invoice };
  const balance = bonusWallet(acc.userId).balance;
  if (!refund && balance < invoice.coins) throw Error("Insufficient bonus balance");
  if (!refund) d.bonusCoins = balance - invoice.coins;
  else if (invoice.status === "paid") d.bonusCoins = balance + invoice.coins;
  Object.assign(invoice, { status: refund ? "refunded" : "paid", chargeId });
  if (!flushSave()) {
    d.bonusCoins = previousBalance;
    for (const key of Object.keys(invoice)) delete invoice[key];
    Object.assign(invoice, previous);
    throw Error("Bonus payment save failed");
  }
  dirty = true; backupSoon();
}

// Проверка счёта перед оплатой (общая для своего вебхука и для основного бота)
function promoAppliesTo(promo, productId) {
  return !!promo && (promo.allProducts === true || (Array.isArray(promo.productIds) ? promo.productIds.includes(String(productId)) : String(promo.productId) === String(productId)));
}

// Счёт на покупку рандом-аккаунта: "buyacc:<productId>:<userId>:<priceStars>:<rand>"
function parseAccPayload(payload) {
  const m = /^(buyacc|buypromo):(\d+):(\d+):(\d+):[0-9a-f]+$/.exec(String(payload || ""));
  if (!m) return null;
  return { productId: m[2], userId: m[3], price: Number(m[4]), promo: m[1] === "buypromo", payload: String(payload) };
}

function isValidAccInvoice(userId, currency, amount, payload, queryId) {
  const acc = parseAccPayload(payload);
  if (!acc) return { ok: false };
  const st = shopStock[acc.productId];
  const product = shopDb.products.find(p => String(p.id) === acc.productId);
  const ok =
    currency === "XTR" &&
    String(acc.userId) === String(userId) &&
    Number(amount) === acc.price &&
    Boolean(product && product.active !== false && priceKopecks(product.price) && st?.auto && acc.price > 0);
  if (!ok) return { ok: false, acc };
  if (stockAvailable(acc.productId) <= 0) {
    return { ok: false, acc, reason: "sold_out" };
  }
  if (!acc.promo) return reserveBonusInvoice(payload, acc, queryId, st.priceStars);
  if (acc.promo) {
    const invoice = db.promoInvoices[payload];
    const key = `${acc.userId}:${acc.productId}`;
    const promo = invoice && db.promos[invoice.code];
    if (!promoAppliesTo(promo, acc.productId) || Math.max(1, Math.ceil(Number(st.priceStars) * (100 - promo.percent) / 100)) !== acc.price) return { ok: false, acc };
    if (!invoice || invoice.userId !== acc.userId || invoice.productId !== acc.productId || invoice.price !== acc.price || !queryId) return { ok: false, acc };
    const used = db.promoUses[key];
    if (used && (used.payload !== payload || used.queryId !== String(queryId))) return { ok: false, acc, reason: "promo_used" };
    if (!used) {
      if (db.promoHistory.some(entry => entry.payload === payload)) return { ok: false, acc, reason: "promo_used" };
      const entry = { payload, queryId: String(queryId), code: invoice.code, at: Date.now(), userId: acc.userId, productId: acc.productId, price: acc.price, status: "pending" };
      db.promoUses[key] = { payload, queryId: entry.queryId, code: invoice.code, at: entry.at };
      db.promoHistory.push(entry);
      if (!flushSave()) { delete db.promoUses[key]; db.promoHistory.pop(); return { ok: false, acc }; }
      dirty = true; backupSoon();
    }
  }
  return { ok: true, acc };
}

// Экранирование для sendMessage с parse_mode HTML
function escTg(v) {
  return String(v ?? "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

// Выдаёт купленный аккаунт после оплаты, либо возвращает звёзды, если товар
// успели раскупить (двое одновременно оплачивали последний экземпляр).
const deliveryInFlight = new Map();
async function deliverAccPurchase(acc, from, chargeId) {
  if (deliveryInFlight.has(chargeId)) return deliveryInFlight.get(chargeId);
  const task = deliverAccPurchaseOnce(acc, from, chargeId);
  deliveryInFlight.set(chargeId, task);
  try { return await task; } finally { deliveryInFlight.delete(chargeId); }
}

async function deliverAccPurchaseOnce(acc, from, chargeId) {
  const st = stockOf(acc.productId);
  if (db.bonusInvoices[acc.payload]) settleBonusInvoice(acc, chargeId);

  if (acc.promo) {
    const entry = db.promoHistory.find(e => e.payload === acc.payload);
    if (!entry) throw new Error("promo payment without checkout history");
    const oldEntry = { ...entry };
    const key = `${acc.userId}:${acc.productId}`, previousUse = db.promoUses[key];
    entry.status = "paid"; entry.chargeId = chargeId; entry.paidAt = entry.paidAt || Date.now();
    if (!previousUse) db.promoUses[key] = { payload: acc.payload, queryId: entry.queryId, code: entry.code, at: entry.at };
    if (!flushSave()) { for (const k of Object.keys(entry)) delete entry[k]; Object.assign(entry, oldEntry); if (!previousUse) delete db.promoUses[key]; throw new Error("promo payment save failed"); }
    dirty = true; backupSoon();
  }

  // Тот же платёж уже обработан (Telegram иногда повторяет update) — не выдаём дважды.
  let item = st.items.find(it => it.chargeId === chargeId && it.deliveryPending);
  if (st.processedCharges.includes(chargeId) && !item) return;

  const product = shopDb.products.find(p => String(p.id) === acc.productId);
  if (!item) item = st.items.find(it => it.status === "available");

  if (!item) {
    // Аккаунт не будет выдан: монеты возвращаем независимо от результата
    // возврата Stars (денежный возврат при ошибке завершает поддержка).
    settleBonusInvoice(acc, chargeId, true);
    st.processedCharges.push(chargeId);
    saveShopStock();
    console.error(`Переплата за раскупленный товар ${acc.productId}, пытаемся вернуть Stars пользователю ${from.id}`);

    let refunded = false;
    try {
      await tgApi("refundStarPayment", { user_id: from.id, telegram_payment_charge_id: chargeId });
      refunded = true;
    } catch (e) {
      console.error("refundStarPayment error:", e.message);
    }

    try {
      await tgApi("sendMessage", {
        chat_id: from.id,
        text: refunded
          ? "😔 Этот аккаунт успели купить на долю секунды раньше вас. Stars уже возвращены — проверьте баланс. Попробуйте другой товар или напишите менеджеру @honestitg."
          : "😔 Этот аккаунт успели купить раньше вас, а автоматический возврат Stars не удался. Мы вернём оплату вручную — напишите менеджеру @honestitg и укажите, что покупали «" +
            (product?.name || "аккаунт") + "»."
      });
    } catch {}

    if (ADMIN_ID) {
      tgApi("sendMessage", {
        chat_id: ADMIN_ID,
        text: `⚠️ Переплата за раскупленный товар «${product?.name || acc.productId}» от пользователя ${from.id}. Возврат Stars: ${refunded ? "выполнен автоматически" : "НЕ удался, нужно вернуть вручную!"} charge_id: ${chargeId}`
      }).catch(() => {});
    }
    return;
  }

  item.status = "sold";
  item.soldTo = from.id;
  item.soldToName = from.username ? `@${from.username}` : (from.first_name || "");
  item.soldAt ??= Date.now();
  item.productName ??= product?.name;
  item.priceStars ??= acc.price;
  item.chargeId = chargeId;
  item.deliveryPending = true;
  if (!st.processedCharges.includes(chargeId)) st.processedCharges.push(chargeId);
  saveShopStock();

  const name = product?.name || "аккаунт";
  let deliveredToBuyer = true;
  // Сохраняем приглашение до отправки сообщения, чтобы кнопка не вела на отсутствующую ссылку.
  // При повторной обработке платежа используем то же приглашение.
  let reviewToken = Object.keys(db.reviewInvites).find(token => db.reviewInvites[token].chargeId === chargeId);
  if (!reviewToken && !backupBlocked) {
    const token = crypto.randomBytes(16).toString("hex");
    db.reviewInvites[token] = { userId: String(from.id), product: String(name).slice(0, 120), createdAt: Date.now(), createdBy: "purchase", chargeId, used: false };
    if (flushSave()) { reviewToken = token; dirty = true; backupSoon(); }
    else { delete db.reviewInvites[token]; console.error("Не удалось сохранить приглашение оставить отзыв"); }
  }

  try {
    await tgApi("sendMessage", {
      chat_id: from.id,
      text:
        `✅ Оплата получена! Ваш товар «${escTg(name)}»:\n\n<code>${escTg(item.cred)}</code>\n\n` +
        (product?.withEmail ? escTg(product.emailNotice || "📹 Перед входом на аккаунт начните видеозапись.\nЕсли пароль Epic Games не подходит, попробуйте сбросить его через почту аккаунта.") + "\n\n" : "") +
        "Сохраните данные сразу — это сообщение больше нигде не продублируется." +
        (reviewToken ? "\n\n⭐ Будем рады вашему отзыву о покупке!" : ""),
      parse_mode: "HTML",
      ...(reviewToken ? { reply_markup: { inline_keyboard: [[{ text: "⭐ Оставить отзыв", url: `https://t.me/HonestiStore_bot?start=review_${reviewToken}` }]] } } : {})
    });
  } catch (e) {
    deliveredToBuyer = false;
    console.error("deliverAccPurchase: не удалось отправить покупателю", from.id, e.message);
  }

  if (deliveredToBuyer) {
    item.deliveryPending = false;
    saveShopStock();
  }

  if (ADMIN_ID) {
    tgApi("sendMessage", {
      chat_id: ADMIN_ID,
      text:
        `🔑 Продан аккаунт «${escTg(name)}» пользователю ${from.id}${item.soldToName ? " (" + escTg(item.soldToName) + ")" : ""}.\n` +
        `Осталось на складе: ${stockAvailable(acc.productId)}.` +
        (deliveredToBuyer ? "" : `\n⚠️ Покупателю не удалось отправить данные в личку (заблокировал бота?). Данные: <code>${escTg(item.cred)}</code>`),
      parse_mode: "HTML"
    }).catch(() => {});
  }
  if (!deliveredToBuyer) throw new Error("delivery message failed");

  try {
    await tgApi("sendMessage", {
      chat_id: from.id,
      text: "💬 Поддержка по покупке — @honestitg"
    }, AbortSignal.timeout(5000));
  } catch (e) {
    console.error("Не удалось отправить контакт поддержки:", e.message);
  }
}

// ---------- История круток ----------

// Запоминает имя и username, чтобы админ мог найти пользователя.
// Возвращает true, если данные изменились.
function rememberProfile(u) {
  const d = user(u.id);
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ");
  const username = u.username || "";

  if (d.name === name && d.username === username) return false;

  d.name = name;
  d.username = username;
  return true;
}

// Редакторы магазина: ADMIN_ID + Telegram ID из SHOP_EDITOR_IDS (через запятую или пробел).
// Могут добавлять, менять и удалять товары, но не получают доступ к админке рулетки.
const SHOP_EDITOR_IDS = new Set(
  String(process.env.SHOP_EDITOR_IDS || "")
    .split(/[\s,;]+/)
    .filter(x => /^[1-9]\d{0,19}$/.test(x))
);

const CATALOG_PREVIEW_PERMISSION = "catalog_preview";
const SUPPLIER_LINKS_PERMISSION = "supplier_links";
const MANAGER_PERMISSIONS = ["products", "stock", "review_invites", "review_moderation", "purchase_archive", CATALOG_PREVIEW_PERMISSION, SUPPLIER_LINKS_PERMISSION];
function isAdmin(u) { return Boolean(ADMIN_ID && String(u.id) === ADMIN_ID); }
function permissionsFor(u) {
  if (isAdmin(u)) return MANAGER_PERMISSIONS.slice();
  const id = String(u.id);
  if (Object.prototype.hasOwnProperty.call(db.managers, id)) {
    return Array.isArray(db.managers[id]) ? db.managers[id].filter(p => MANAGER_PERMISSIONS.includes(p)) : [];
  }
  return SHOP_EDITOR_IDS.has(id) ? ["products", "stock"] : [];
}
function hasPermission(u, permission) { return permissionsFor(u).includes(permission); }
function canEditShop(u) { return hasPermission(u, "products"); }

function reviewUsername(value) {
  if (typeof value !== "string") return "";
  const username = value.trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9_]{1,32}$/.test(username) ? username : "";
}

function reviewInviteBuyer(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const buyer = String(value).trim();
  if (/^[1-9]\d{0,19}$/.test(buyer)) return { userId: buyer };
  const username = reviewUsername(buyer);
  return username && !/^\d+$/.test(buyer) ? { username } : null;
}

function reviewInviteMatches(invite, userId, username) {
  if (!invite) return false;
  if (invite.userId) return invite.userId === userId;
  const expected = reviewUsername(invite.username);
  return Boolean(expected && expected === reviewUsername(username));
}

function purchaseArchive(params) {
  const query = (params.get("q") || "").trim().replace(/^@/, "").toLowerCase();
  const offset = Math.max(0, Math.floor(Number(params.get("offset")) || 0));
  const limit = 50;
  const productNames = new Map(shopDb.products.filter(Boolean).map(p => [String(p.id), p.name]));
  const inviteNames = new Map(Object.values(db.reviewInvites).filter(i => i?.chargeId).map(i => [i.chargeId, i.product]));
  const promoPrices = new Map(db.promoHistory.filter(e => e?.status === "paid" && e.chargeId)
    .map(e => [e.chargeId, e.price ?? db.promoInvoices[e.payload]?.price]));
  const purchases = [];

  for (const [productId, stock] of Object.entries(shopStock)) {
    if (!Array.isArray(stock?.items)) continue;
    for (const item of stock.items) {
      if (item?.status !== "sold") continue;
      const productName = item.productName || inviteNames.get(item.chargeId) || productNames.get(productId) || "Товар " + productId;
      const buyerId = String(item.soldTo ?? "");
      const buyerName = String(item.soldToName || "");
      if (query && ![productName, productId, buyerId, buyerName].some(value => value.toLowerCase().includes(query))) continue;
      const price = item.priceStars ?? promoPrices.get(item.chargeId);
      purchases.push({
        productId, productName, buyerId, buyerName,
        soldAt: item.soldAt || null,
        priceStars: Number.isSafeInteger(price) && price > 0 ? price : null,
        deliveryPending: Boolean(item.deliveryPending)
      });
    }
  }

  purchases.sort((a, b) => b.soldAt - a.soldAt);
  return {
    items: purchases.slice(offset, offset + limit),
    total: purchases.length,
    previousOffset: offset > 0 ? Math.max(0, offset - limit) : null,
    nextOffset: offset + limit < purchases.length ? offset + limit : null
  };
}

// Все крутки всех пользователей, новые сверху.
function adminHistory(params) {
  const filter = params.get("filter") || "all";
  const query = (params.get("q") || "").trim().replace(/^@/, "").toLowerCase();
  const offset = Math.max(0, Math.floor(Number(params.get("offset")) || 0));
  const LIMIT = 50;

  const all = [];

  for (const [id, d] of Object.entries(db.users)) {
    for (const h of Array.isArray(d.history) ? d.history : []) {
      if (h?.type !== "free") continue;
      all.push({
        userId: id,
        name: d.name || "",
        username: d.username || "",
        t: h.t,
        type: h.type,
        prize: h.prize,
        desc: h.desc || ""
      });
    }
  }

  const isWin = s => Boolean(s.prize && s.prize !== "Пусто");

  const stats = {
    total: all.length,
    wins: all.filter(isWin).length
  };

  const found = all
    .filter(s => filter !== "wins" || isWin(s))
    .filter(s =>
      !query ||
      [s.userId, s.name, s.username].some(v => v.toLowerCase().includes(query))
    )
    .sort((a, b) => b.t - a.t);

  return {
    stats,
    found: found.length,
    items: found.slice(offset, offset + LIMIT)
  };
}

// История одного пользователя: поиск по @username или числовому ID.
// Точное совпадение username открывает пользователя сразу,
// иначе возвращается список похожих.
function adminUser(params) {
  const raw = (params.get("q") || "").trim();
  const filter = params.get("filter") || "all";
  const offset = Math.max(0, Math.floor(Number(params.get("offset")) || 0));
  const LIMIT = 30;
  const fail = (status, error) => ({ status, body: { error } });

  const query = raw.replace(/^@/, "").toLowerCase();
  if (!query) return fail(400, "Введите @username или ID.");

  const ids = Object.keys(db.users);
  let id = null;

  if (/^[1-9]\d{0,19}$/.test(query) && db.users[query]) {
    id = query;
  } else {
    const exact = ids.filter(k => String(db.users[k].username || "").toLowerCase() === query);

    if (exact.length === 1) {
      id = exact[0];
    } else {
      const list = exact.length
        ? exact
        : ids.filter(k => {
            const d = db.users[k];
            return [k, d.name || "", d.username || ""].some(v => String(v).toLowerCase().includes(query));
          });

      if (!list.length) return fail(404, "В архиве нет записей для этого пользователя.");

      return {
        status: 200,
        body: {
          candidates: list.slice(0, 10).map(k => ({
            userId: k,
            name: db.users[k].name || "",
            username: db.users[k].username || ""
          })),
          more: Math.max(0, list.length - 10)
        }
      };
    }
  }

  const d = db.users[id];
  const hist = (Array.isArray(d.history) ? d.history : []).filter(h => h?.type === "free");
  const isWin = h => Boolean(h.prize && h.prize !== "Пусто");

  const prizes = {};
  for (const h of hist) if (isWin(h)) prizes[h.prize] = (prizes[h.prize] || 0) + 1;

  const found = hist
    .filter(h =>
      filter === "wins" ? isWin(h) :
      filter === "empty" ? !isWin(h) :
      true
    )
    .sort((a, b) => b.t - a.t);

  return {
    status: 200,
    body: {
      user: {
        userId: id,
        name: d.name || "",
        username: d.username || "",
        firstSeen: d.firstSeen || 0,
        lastSpin: hist.length ? Math.max(...hist.map(h => h.t || 0)) : 0
      },
      stats: {
        total: hist.length,
        wins: hist.filter(isWin).length
      },
      prizes: Object.entries(prizes)
        .sort((a, b) => b[1] - a[1])
        .map(([name, count]) => ({ name, count })),
      found: found.length,
      items: found.slice(offset, offset + LIMIT).map(h => ({
        t: h.t, type: h.type, prize: h.prize, desc: h.desc || ""
      }))
    }
  };
}

// ---------- События основного бота (старты, проверки шкафчика и т.д.) ----------

const BOT_EVENTS = new Set([
  "start", "check", "check_ok", "check_fail", "shop", "roulette"
]);

function dayKey(t) {
  return new Date(t + STATS_TZ * 3600e3).toISOString().slice(0, 10);
}

function moscowDay(t) {
  return new Date(t + 3 * 3600e3).toISOString().slice(0, 10);
}

function recordProductActivity(product, event, visitor) {
  const now = Date.now();
  const day = moscowDay(now);
  const days = db.productActivity;
  if (!days[day]) {
    const cutoff = moscowDay(now - 30 * 86400e3);
    for (const key of Object.keys(days)) if (key < cutoff) delete days[key];
    days[day] = {};
  }
  const item = days[day][product.id] ||= { views: 0, visitors: {}, buy: 0, locker: 0 };
  item.name = String(product.name || "").slice(0, 100);
  if (event === "view") {
    item.views++;
    const key = crypto.createHash("sha256").update(day + ":" + visitor).digest("hex").slice(0, 24);
    item.visitors[key] = true;
  } else {
    item[event]++;
  }
  save();
}

function dailyShopStats(day) {
  const start = Date.parse(day + "T00:00:00+03:00");
  const end = start + 86400e3;
  const newUsers = Object.values(db.bot.users).filter(user => user.first >= start && user.first < end).length;
  const products = Object.entries(db.productActivity[day] || {}).map(([id, item]) => ({
    id, name: item.name, views: item.views, visitors: Object.keys(item.visitors).length,
    buy: item.buy, locker: item.locker
  })).sort((a, b) => b.views - a.views || b.visitors - a.visitors || b.buy - a.buy);
  return { day, newUsers, products: products.slice(0, 10) };
}

function trackBotEvent(b) {
  const kind = String(b.kind || "");
  if (!BOT_EVENTS.has(kind)) return { status: 400, body: { error: "bad kind" } };

  const bot = db.bot;
  const eid = b.eid ? String(b.eid).slice(0, 64) : "";

  if (eid) {
    if (bot.eids.includes(eid)) return { status: 200, body: { ok: true, duplicate: true } };
    bot.eids.push(eid);
    if (bot.eids.length > 3000) bot.eids.splice(0, bot.eids.length - 3000);
  }

  const t = Number(b.t) > 0 ? Number(b.t) : Date.now();
  const day = dayKey(t);
  const dd = bot.daily[day] || (bot.daily[day] = {});
  dd[kind] = (dd[kind] || 0) + 1;

  const uid = b.userId ? String(b.userId) : "";

  if (uid) {
    const u = bot.users[uid] || (bot.users[uid] = { first: t, last: t, starts: 0, checks: 0, ok: 0 });
    if (b.username !== undefined) u.username = String(b.username || "").slice(0, 64);
    if (b.name !== undefined) u.name = String(b.name || "").slice(0, 128);
    if (t > u.last) u.last = t;
    if (t < u.first) u.first = t;
    if (kind === "start") u.starts = (u.starts || 0) + 1;
    if (kind === "check") u.checks = (u.checks || 0) + 1;
    if (kind === "check_ok") u.ok = (u.ok || 0) + 1;
  }

  save();
  return { status: 200, body: { ok: true } };
}

// ---------- Статистика для /admin ----------

function computeStats() {
  const now = Date.now();
  const DAY = 24 * 3600e3;
  const today = dayKey(now);
  const startOfToday = Date.parse(today + "T00:00:00Z") - STATS_TZ * 3600e3;
  const since = days => startOfToday - (days - 1) * DAY; // days=1 -> сегодня, 7 -> 7 дней включая сегодня

  const isWin = h => Boolean(h.prize && h.prize !== "Пусто");

  const spins = [];
  const users = Object.entries(db.users);
  const perUser = [];
  const prizeMap = {};
  let withSpins = 0;

  for (const [id, d] of users) {
    const hist = (Array.isArray(d.history) ? d.history : []).filter(h => h?.type === "free");
    if (hist.length) withSpins++;

    let wins = 0;
    for (const h of hist) {
      spins.push({ id, t: h.t, prize: h.prize });
      if (isWin(h)) {
        wins++;
        prizeMap[h.prize] = (prizeMap[h.prize] || 0) + 1;
      }
    }

    const firstT = d.firstSeen || (hist.length ? Math.min(...hist.map(h => h.t || now)) : 0);
    const lastT = hist.length ? Math.max(...hist.map(h => h.t || 0)) : 0;

    perUser.push({
      id,
      name: d.name || "",
      username: d.username || "",
      spins: hist.length,
      wins,
      first: firstT,
      last: lastT
    });
  }

  const cnt = (arr, from) => arr.filter(x => x.t >= from).length;
  const period = from => ({
    spins: cnt(spins, from),
    wins: spins.filter(x => x.t >= from && x.prize && x.prize !== "Пусто").length,
    newUsers: perUser.filter(u => u.first && u.first >= from).length,
    active: new Set(spins.filter(x => x.t >= from).map(x => x.id)).size
  });

  const totalWins = spins.filter(x => x.prize && x.prize !== "Пусто").length;

  // последние 7 дней по дням
  const series = [];
  for (let i = 6; i >= 0; i--) {
    const from = startOfToday - i * DAY;
    const to = from + DAY;
    const day = spins.filter(x => x.t >= from && x.t < to);
    series.push({
      day: dayKey(from + 1),
      spins: day.length
    });
  }

  const prizes = Object.entries(prizeMap)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  const top = perUser
    .filter(u => u.spins)
    .sort((a, b) => b.spins - a.spins || b.wins - a.wins)
    .slice(0, 10);

  // ----- бот -----
  const bot = db.bot;
  const botUsers = Object.entries(bot.users).map(([id, u]) => ({ id, ...u }));
  const sumDaily = (from) => {
    const r = { start: 0, check: 0, check_ok: 0, check_fail: 0, shop: 0, roulette: 0 };
    for (const [k, v] of Object.entries(bot.daily)) {
      if (Date.parse(k + "T00:00:00Z") - STATS_TZ * 3600e3 + DAY <= from) continue;
      for (const key of Object.keys(r)) r[key] += v[key] || 0;
    }
    return r;
  };
  const botPeriod = from => ({
    ...sumDaily(from),
    newUsers: botUsers.filter(u => u.first >= from).length,
    active: botUsers.filter(u => u.last >= from).length
  });

  const lastBackup = backupState;

  return {
    generatedAt: now,
    tz: STATS_TZ,
    roulette: {
      users: users.length,
      withSpins,
      totalSpins: spins.length,
      wins: totalWins,
      winRate: spins.length ? totalWins / spins.length : 0,
      today: period(since(1)),
      week: period(since(7)),
      month: period(since(30)),
      series,
      prizes,
      top
    },
    bot: {
      users: botUsers.length,
      totals: botPeriod(0),
      today: botPeriod(since(1)),
      week: botPeriod(since(7)),
      month: botPeriod(since(30))
    },
    shop: { products: shopDb.products.length },
    storage: {
      dataDir: DATA_DIR,
      loadedFrom,
      customDir: Boolean(process.env.DATA_DIR || process.env.DATA_FILE),
      backupEnabled: Boolean(BACKUP_CHAT_ID),
      backupChat: BACKUP_CHAT_ID ? "задан" : "",
      backupEveryMin: BACKUP_MS / 60000,
      lastBackupAt: lastBackup.at,
      lastBackupError: lastBackup.error,
      lastBackupSize: lastBackup.size,
      restoredFromBackup: lastBackup.restored,
      dirty
    }
  };
}

// ---------- Бэкап и автовосстановление через Telegram ----------
// Каждые BACKUP_MINUTES (если данные менялись) бот отправляет файл-бэкап в чат админа
// и закрепляет его. Если после перезапуска хостинга диск пуст, при старте сервер сам
// находит закреплённый бэкап и восстанавливает данные.

const BACKUP_TAG = "#roulette-backup";
const BACKUP_FILE = "roulette-backup.json";
// getFile у Telegram отдаёт файлы только до 20 МБ, поэтому бэкап держим меньше
const MAX_BACKUP_IMAGES_BYTES = 12 * 1024 * 1024;
const MAX_BACKUP_BYTES = 19 * 1024 * 1024;

const backupState = { at: 0, error: "", size: 0, restored: false, msgId: 0 };
let backupBusy = false;
// Если при старте база пуста и восстановиться из Telegram не удалось (сетевой сбой),
// автобэкапы отключаются, чтобы пустая база не затёрла закреплённый хороший бэкап.
let backupBlocked = "";
let backupSoonTimer = null;

// Бэкап вскоре после платежа: окно потери данных — секунды, а не BACKUP_MINUTES.
let backupSoonAt = 0;
function backupSoon(ms = 5000) {
  if (!BACKUP_CHAT_ID) return;
  const at = Date.now() + ms;
  // более срочный запрос (платёж) заменяет уже запланированный поздний
  if (backupSoonTimer && backupSoonAt <= at) return;
  clearTimeout(backupSoonTimer);
  backupSoonAt = at;
  backupSoonTimer = setTimeout(async () => {
    backupSoonTimer = null;
    const r = await doBackup(false);
    if (!r.ok && !backupBlocked) backupSoon(15000); // занят или ошибка: повторить
  }, ms);
}

function collectImages() {
  const out = {};
  let total = 0;
  try {
    for (const f of fs.readdirSync(SHOP_IMAGES_DIR)) {
      const full = path.join(SHOP_IMAGES_DIR, f);
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      total += st.size;
      if (total > MAX_BACKUP_IMAGES_BYTES) return { images: out, skipped: true };
      out[f] = fs.readFileSync(full).toString("base64");
    }
  } catch {}
  return { images: out, skipped: false };
}

function buildBackup() {
  const { images, skipped } = collectImages();
  return {
    v: 1,
    at: Date.now(),
    db,
    shop: shopDb,
    stock: shopStock,
    sounds: soundDb,
    images,
    imagesSkipped: skipped
  };
}

async function tgUpload(method, fields, fileField, fileName, buffer, contentType = "application/json") {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  form.append(fileField, new Blob([buffer], { type: contentType }), fileName);

  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    body: form
  });
  const data = await r.json().catch(() => ({}));
  if (!data.ok) throw Object.assign(new Error(`${method}: ${data.description || r.status}`), { telegramCode: data.error_code });
  return data.result;
}

async function doBackup(force) {
  if (!BACKUP_CHAT_ID) return { ok: false, error: "BACKUP_CHAT_ID/ADMIN_ID не задан" };
  if (backupBlocked) { backupState.error = backupBlocked; return { ok: false, error: backupBlocked }; }
  if (backupBusy) return { ok: false, error: "бэкап уже выполняется" };
  if (!force && !dirty) return { ok: true, skipped: true };

  backupBusy = true;
  const wasDirty = dirty;
  dirty = false;

  try {
    const snap = buildBackup();
    const buf = Buffer.from(JSON.stringify(snap));

    let body = buf;

    if (buf.length > MAX_BACKUP_BYTES) {
      // слишком большой для автоматического восстановления: отправляем без картинок
      snap.images = {};
      snap.imagesSkipped = true;
      body = Buffer.from(JSON.stringify(snap));
    }
    if (body.length > MAX_BACKUP_BYTES && Object.keys(snap.sounds).length) {
      delete snap.sounds;
      body = Buffer.from(JSON.stringify(snap));
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");

    const msg = await tgUpload(
      "sendDocument",
      {
        chat_id: BACKUP_CHAT_ID,
        caption: `${BACKUP_TAG}\n${new Date().toISOString()}\nпользователей: ${Object.keys(db.users).length}`,
        disable_notification: "true"
      },
      "document",
      `roulette-backup-${stamp}.json`,
      body
    );

    const prev = backupState.msgId;

    try {
      await tgApi("pinChatMessage", {
        chat_id: BACKUP_CHAT_ID,
        message_id: msg.message_id,
        disable_notification: true
      });

      if (prev && prev !== msg.message_id) {
        tgApi("unpinChatMessage", { chat_id: BACKUP_CHAT_ID, message_id: prev }).catch(() => {});
        // старый бэкап удаляем, чтобы не копились в чате
        tgApi("deleteMessage", { chat_id: BACKUP_CHAT_ID, message_id: prev }).catch(() => {});
      }
    } catch (e) {
      console.error("pin backup error:", e.message);
      throw new Error("Не удалось закрепить резервную копию: " + e.message);
    }

    backupState.at = Date.now();
    backupState.size = body.length;
    backupState.error = "";
    backupState.msgId = msg.message_id;
    return { ok: true, size: body.length, at: backupState.at };
  } catch (e) {
    dirty = dirty || wasDirty; // попробуем в следующий раз
    backupState.error = e.message;
    console.error("backup error:", e.message);
    return { ok: false, error: e.message };
  } finally {
    backupBusy = false;
  }
}

function dbIsEmpty() {
  return Object.keys(db.users).length === 0 && shopDb.products.length === 0;
}

function applyBackup(snap) {
  if (!snap || !snap.db || !snap.db.users) throw new Error("неверный формат бэкапа");

  db = normalizeDb(snap.db);
  clearRestoredHistoryConsents(db);
  shopDb = snap.shop && Array.isArray(snap.shop.products) ? snap.shop : { products: [] };
  shopStock = snap.stock && typeof snap.stock === "object" ? snap.stock : {};

  save(true);
  try { writeAtomic(SHOP_DATA_FILE, JSON.stringify(shopDb, null, 2)); } catch (e) { console.error(e.message); }
  try { writeAtomic(SHOP_STOCK_FILE, JSON.stringify(shopStock, null, 2)); } catch (e) { console.error(e.message); }
  if (snap.sounds && typeof snap.sounds === "object" && !Array.isArray(snap.sounds)) {
    const sounds = normalizeSounds(snap.sounds);
    try { writeAtomic(SOUND_DATA_FILE, JSON.stringify(sounds)); soundDb = sounds; } catch (e) { console.error(e.message); }
  }

  if (snap.images && typeof snap.images === "object") {
    fs.mkdirSync(SHOP_IMAGES_DIR, { recursive: true });
    for (const [name, b64] of Object.entries(snap.images)) {
      if (!/^[\w.\-]+$/.test(name)) continue;
      try { fs.writeFileSync(path.join(SHOP_IMAGES_DIR, name), Buffer.from(b64, "base64")); } catch {}
    }
  }
}

// Возвращает "ok" (восстановлено), "none" (бэкапа нет — чистый старт) или "error" (сбой, можно повторить).
async function tryRestoreFromTelegram() {
  if (!BACKUP_CHAT_ID) return "none";

  try {
    const chat = await tgApi("getChat", { chat_id: BACKUP_CHAT_ID });
    const doc = chat.pinned_message && chat.pinned_message.document;

    if (!doc || !String(chat.pinned_message.caption || "").startsWith(BACKUP_TAG)) {
      console.warn("Закреплённого бэкапа рулетки в Telegram нет, стартуем с пустой базой.");
      return "none";
    }

    const file = await tgApi("getFile", { file_id: doc.file_id });
    const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`);
    if (!r.ok) throw new Error("скачивание бэкапа: " + r.status);

    const snap = JSON.parse(await r.text());
    applyBackup(snap);

    backupState.restored = true;
    backupState.msgId = chat.pinned_message.message_id;
    backupState.at = (snap.at || 0);
    dirty = false;

    console.warn(`Данные восстановлены из бэкапа Telegram: пользователей ${Object.keys(db.users).length}, товаров ${shopDb.products.length}`);
    return "ok";
  } catch (e) {
    console.error("restore error:", e.message);
    return "error";
  }
}

// ручное восстановление (админ присылает файл через бота: /restore)
function restoreFromObject(snap) {
  applyBackup(snap);
  backupBlocked = "";
  backupState.restored = true;
  dirty = true;
}

// ---------- Telegram ----------

async function tgApi(method, body, signal) {
  const r = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body),
      signal
    }
  );

  const data =
    await r.json().catch(() => ({}));

  if (!data.ok) {
    throw Object.assign(new Error(
      `${method}: ${data.description || r.status}`
    ), { telegramCode: data.error_code });
  }

  return data.result;
}

// Очередь хранится в каталоге магазина и входит в существующий бэкап Telegram.
let restockSending = false;
function enqueueRestock(product, added, available) {
  if (!Array.isArray(shopDb.restockNotifications)) shopDb.restockNotifications = [];
  const stock = shopStock[String(product.id)];
  shopDb.restockNotifications.push({
    id: crypto.randomUUID(), productId: String(product.id), name: String(product.name || "Аккаунт").slice(0, 120),
    priceKopecks: priceKopecks(product.price),
    priceStars: stock?.auto ? stock.priceStars : null,
    photo: product.images?.[0] || product.image || null,
    skinCount: Number.isSafeInteger(product.skinCount) && product.skinCount >= 0 ? product.skinCount : null,
    added, available
  });
  saveShop();
  void sendRestockNotifications();
}

async function sendRestockPost(photo, text, replyMarkup) {
  const fields = { chat_id: SHOP_CHANNEL_ID, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) };
  try {
    if (typeof photo === "string" && photo.startsWith("https://")) {
      const url = photo.replace(/^https:\/\/res\.cloudinary\.com\/([\w-]+)\/image\/upload\//,
        "https://res.cloudinary.com/$1/image/upload/f_jpg/");
      await tgApi("sendPhoto", { ...fields, photo: url, caption: text });
      return;
    }
    const local = typeof photo === "string" && /^\/product-images\/([\w.-]+\.(jpe?g|png|webp))$/i.exec(photo);
    if (local) {
      const [, name, ext] = local;
      const bytes = await fs.promises.readFile(path.join(SHOP_IMAGES_DIR, name));
      const mime = ext.toLowerCase().replace(/^jpg$/, "jpeg");
      await tgUpload("sendPhoto", {
        chat_id: SHOP_CHANNEL_ID,
        caption: text,
        ...(replyMarkup ? { reply_markup: JSON.stringify(replyMarkup) } : {})
      }, "photo", name, bytes, "image/" + mime);
      return;
    }
  } catch (e) {
    if (e.telegramCode !== 400 && e.code !== "ENOENT") throw e;
    console.warn("Не удалось прикрепить фото к пополнению:", e.message);
  }
  await tgApi("sendMessage", { ...fields, text });
}

const restockRubles = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB" });
async function sendRestockNotifications() {
  if (restockSending) return;
  restockSending = true;
  try {
    while (Array.isArray(shopDb.restockNotifications) && shopDb.restockNotifications.length) {
      const item = shopDb.restockNotifications[0];
      const product = shopDb.products.find(p => p && String(p.id) === item.productId);
      const amount = item.priceKopecks === undefined ? priceKopecks(product?.price) : item.priceKopecks;
      const photo = item.photo === undefined ? product?.images?.[0] || product?.image : item.photo;
      const stock = shopStock[item.productId];
      const stars = item.priceStars === undefined && stock?.auto ? stock.priceStars : item.priceStars;
      const prices = [amount > 0 && restockRubles.format(amount / 100).replace(/,00(?=\s)/, ""), stars > 0 && `${stars} ⭐`].filter(Boolean);
      const skinCount = item.skinCount === undefined ? product?.skinCount : item.skinCount;
      const skinLine = Number.isSafeInteger(skinCount) && skinCount >= 0 ? `Скинов: ${skinCount}\n` : "";
      const priceLine = prices.length ? `Цена: ${prices.join(" · ")}\n` : "";
      const text = `🛍 Пополнение магазина!\n\n${item.name}\n${skinLine}${priceLine}Добавлено: ${item.added}\nДоступно на момент пополнения: ${item.available}\n\nОткрывай раздел «Магазин» в нашем боте.`;
      const replyMarkup = /^\d+$/.test(String(item.productId || "")) ? {
        inline_keyboard: [[{ text: "🛒 Открыть товар", style: "primary", url: `https://t.me/HonestiStore_bot/shop?startapp=p_${item.productId}&mode=fullscreen` }]]
      } : undefined;
      await sendRestockPost(photo, text, replyMarkup);
      // Удаляем только отправленное событие, даже если каталог восстановили во время запроса.
      shopDb.restockNotifications = (shopDb.restockNotifications || []).filter(x => x.id !== item.id);
      saveShop();
    }
  } catch (e) {
    console.error("Не удалось отправить пополнение в канал:", e.message);
  } finally {
    restockSending = false;
  }
}

// ---------- Проверка initData ----------

function verifyInitData(initData) {
  if (!initData) return null;

  const params = new URLSearchParams(initData);

  const hash = params.get("hash");

  if (!hash) return null;

  params.delete("hash");

  const str = [...params.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join("\n");

  const secret = crypto
    .createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const calc = crypto
    .createHmac("sha256", secret)
    .update(str)
    .digest("hex");

  const a = Buffer.from(calc);
  const b = Buffer.from(hash);

  if (
    a.length !== b.length ||
    !crypto.timingSafeEqual(a, b)
  ) {
    return null;
  }

  const age =
    Date.now() / 1000 -
    Number(params.get("auth_date") || 0);

  if (age > 24 * 3600) {
    return null;
  }

  try {
    return JSON.parse(
      params.get("user")
    );
  } catch {
    return null;
  }
}

// ---------- HTTP ----------

const WEATHER_MODES = ["snow", "blizzard", "clear", "rain"];

function uploadedSound(data) {
  if (typeof data !== "string" || !data || data.length > Math.ceil(MAX_SOUND_BYTES / 3) * 4) return null;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length < 16 || bytes.length > MAX_SOUND_BYTES || bytes.toString("base64") !== data) return null;
  const header = bytes.toString("latin1", 0, 12);
  if (header.startsWith("RIFF") && header.endsWith("WAVE")) return { mime: "audio/wav", data };
  if (header.startsWith("OggS") && /OpusHead|vorbis/.test(bytes.toString("latin1", 0, 96))) return { mime: "audio/ogg", data };
  if (header.startsWith("ID3") || (bytes[0] === 0xff && (bytes[1] & 0xe6) >= 0xe2)) return { mime: "audio/mpeg", data };
  if (header.slice(4, 8) === "ftyp" && /^(M4A |M4B |mp42|mp41|isom)$/.test(header.slice(8))) return { mime: "audio/mp4", data };
  return null;
}

function normalizeSounds(saved) {
  const sounds = {};
  for (const slot of SOUND_SLOTS) {
    const sound = uploadedSound(saved[slot]?.data);
    if (sound) sounds[slot] = sound;
  }
  return sounds;
}

const soundVersions = new WeakMap();
function soundSettings() {
  const track = soundDb.music || soundDb.cart;
  if (track && !soundVersions.has(track)) {
    soundVersions.set(track, crypto.createHash("sha256").update(track.data).digest("hex").slice(0, 16));
  }
  return { custom: Object.keys(soundDb), trackVersion: track ? soundVersions.get(track) : null };
}

function sendSound(req, res, sound) {
  const bytes = Buffer.from(sound.data, "base64");
  const headers = {
    "Content-Type": sound.mime,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes"
  };

  // Safari can request a small byte range before opening the audio.
  const range = req.method === "GET" && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(bytes.length - 1, Number(range[2])) : bytes.length - 1;
    if (start >= bytes.length || end < start) {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${bytes.length}` });
      return res.end();
    }
    res.writeHead(206, {
      ...headers,
      "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
      "Content-Length": end - start + 1
    });
    return res.end(bytes.subarray(start, end + 1));
  }
  res.writeHead(200, { ...headers, "Content-Length": bytes.length });
  return res.end(req.method === "HEAD" ? undefined : bytes);
}

function currentWeather() {
  const mode = WEATHER_MODES.includes(db.weatherMode) ? db.weatherMode : "auto";
  const serverTime = Date.now();
  const period = 2 * 60 * 60 * 1000;
  const slot = Math.floor(serverTime / period);
  return {
    mode,
    weather: mode === "auto" ? WEATHER_MODES[slot % WEATHER_MODES.length] : mode,
    nextChange: mode === "auto" ? (slot + 1) * period : null,
    serverTime
  };
}

function send(res, status, obj) {
  res.writeHead(status, {
    "Content-Type":
      "application/json; charset=utf-8",

    "Cache-Control":
      "no-store"
  });

  res.end(
    JSON.stringify(obj)
  );
}

function readBody(req) {
  return new Promise(resolve => {

    let s = "";

    req.on("data", c => {

      s += c;

      if (s.length > 35e6) {
        req.destroy();
      }

    });

    req.on("end", () => {

      try {
        resolve(
          JSON.parse(s || "{}")
        );
      } catch {
        resolve({});
      }

    });

  });
}

const BROWSER_LOGIN_TTL = 5 * 60 * 1000;
const BROWSER_SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const browserLogins = new Map();
const browserSessionKey = crypto.createHmac("sha256", BOT_TOKEN).update("honesti-roulette-browser-session").digest();
const BROWSER_LOGIN_COOKIE = "__Host-roulette_login";
const BROWSER_SESSION_COOKIE = "__Host-roulette_session";
const BROWSER_SESSION_ROUTES = new Set([
  "/api/bonus-wallet",
  "/api/create-invoice", "/api/spin",
  "/api/free-status", "/api/free-spin", "/api/inventory", "/api/reviews", "/api/announcement",
  "/api/quiz/status", "/api/quiz/start", "/api/quiz/answer",
  "/api/games/status", "/api/games/duel/start", "/api/games/duel/answer", "/api/games/hunt/guess"
]);
let loginBotUsername;

setInterval(() => {
  const now = Date.now();
  for (const [id, login] of browserLogins) {
    if (login.expiresAt <= now) browserLogins.delete(id);
  }
}, 60000).unref();

function cookieValue(req, name) {
  return (req.headers.cookie || "").split(/;\s*/).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1) || "";
}

function browserCookie(name, value, lifetime) {
  return `${name}=${value}; Max-Age=${Math.floor(lifetime / 1000)}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}

function sameBrowserOrigin(req) {
  try {
    const origin = new URL(req.headers.origin);
    return ["https:", "http:"].includes(origin.protocol) &&
      (origin.host === req.headers.host || Boolean(PUBLIC_URL && origin.origin === new URL(PUBLIC_URL).origin));
  } catch {
    return false;
  }
}

function sessionSignature(payload) {
  return crypto.createHmac("sha256", browserSessionKey).update(payload).digest("base64url");
}

function browserUser(req) {
  const match = /^(\d{1,20}\.\d{13})\.([\w-]{43})$/.exec(cookieValue(req, BROWSER_SESSION_COOKIE));
  if (!match || !safeEqual(match[2], sessionSignature(match[1]))) return null;
  const [id, expiresAt] = match[1].split(".");
  if (Number(expiresAt) <= Date.now()) return null;
  const profile = db.users[id];
  return { id, first_name: profile?.name, username: profile?.username, browserLogin: true };
}

async function sendBrowserLoginCode(id, profile) {
  const login = browserLogins.get(id);
  if (!login || login.expiresAt <= Date.now()) return false;
  if (!/^[1-9]\d{0,19}$/.test(String(profile?.id)) || (login.profile && String(login.profile.id) !== String(profile.id))) return false;
  if (Date.now() - (login.sentAt || 0) < 15000) return true;
  if (rateLimited(`browser-login-code:${profile.id}`, 6, 60000)) return false;
  login.profile = profile;
  login.code ||= String(crypto.randomInt(10000000, 100000000));
  login.sentAt = Date.now();
  try {
    await tgApi("sendMessage", {
      chat_id: profile.id,
      text: `Код входа в HonestiStore: ${login.code}\n\nВведите его на странице входа в том браузере, где начали вход. Никому не пересылайте код.`
    }, AbortSignal.timeout(10000));
    return true;
  } catch {
    login.sentAt = 0;
    throw new Error("Не удалось отправить код входа через Telegram.");
  }
}

async function handleBrowserLogin(req, res, url) {
  if (!sameBrowserOrigin(req)) return send(res, 403, { error: "Откройте страницу входа и повторите попытку." });
  if (url === "/api/browser-login/logout") {
    res.setHeader("Set-Cookie", [browserCookie(BROWSER_SESSION_COOKIE, "", 0), browserCookie(BROWSER_LOGIN_COOKIE, "", 0)]);
    return send(res, 200, { ok: true });
  }
  if (url === "/api/browser-login/start") {
    if (browserLogins.size >= 5000 || rateLimited(`browser-login-start:${req.socket.remoteAddress}`, 120, 60000)) {
      return send(res, 429, { error: "Слишком много запросов. Попробуйте через минуту." });
    }
    if (!loginBotUsername) {
      loginBotUsername = tgApi("getMe", {}, AbortSignal.timeout(10000)).then(bot => {
        if (!/^[A-Za-z0-9_]{5,32}$/.test(bot?.username)) throw new Error("Bot username unavailable");
        return bot.username;
      }).catch(error => { loginBotUsername = undefined; throw error; });
    }
    let username;
    try { username = await loginBotUsername; }
    catch { return send(res, 503, { error: "Вход через Telegram временно недоступен." }); }
    const id = crypto.randomBytes(16).toString("hex");
    const secret = crypto.randomBytes(24).toString("base64url");
    browserLogins.set(id, { secret, expiresAt: Date.now() + BROWSER_LOGIN_TTL, attempts: 0 });
    res.setHeader("Set-Cookie", browserCookie(BROWSER_LOGIN_COOKIE, `${id}.${secret}`, BROWSER_LOGIN_TTL));
    return send(res, 200, { botUrl: `https://t.me/${username}?start=roulette_login_${id}` });
  }

  const body = await readBody(req);
  const [id, secret] = cookieValue(req, BROWSER_LOGIN_COOKIE).split(".");
  const login = browserLogins.get(id);
  if (!login || login.expiresAt <= Date.now() || !safeEqual(login.secret, secret)) {
    return send(res, 410, { error: "Время входа истекло. Запросите новый код." });
  }
  if (!login.sentAt) return send(res, 409, { error: "Откройте бота и нажмите «Запустить», чтобы получить код." });
  if (typeof body?.code !== "string" || !/^\d{8}$/.test(body.code) || !safeEqual(login.code, body.code)) {
    if (++login.attempts >= 5) {
      browserLogins.delete(id);
      return send(res, 410, { error: "Попытки закончились. Запросите новый код." });
    }
    return send(res, 400, { error: "Неверный код входа." });
  }

  browserLogins.delete(id);
  if (rememberProfile(login.profile)) save();
  const session = `${login.profile.id}.${Date.now() + BROWSER_SESSION_TTL}`;
  res.setHeader("Set-Cookie", [
    browserCookie(BROWSER_SESSION_COOKIE, `${session}.${sessionSignature(session)}`, BROWSER_SESSION_TTL),
    browserCookie(BROWSER_LOGIN_COOKIE, "", 0)
  ]);
  return send(res, 200, { ok: true });
}

function requestUser(req) {

  let u = verifyInitData(
    req.headers["x-telegram-init-data"]
  );
  if (!u && BROWSER_SESSION_ROUTES.has(req.url.split("?")[0]) &&
      (req.method === "GET" || sameBrowserOrigin(req))) u = browserUser(req);

  return u;
}

function authUser(req, res) {
  const u = requestUser(req);
  if (!u) {

    send(
      res,
      401,
      {
        error:
          "Войдите через Telegram или откройте магазин внутри Telegram."
      }
    );

    return null;
  }

  return u;
}

function quizMode() {
  const selected = ["quiz", "roulette", "games"].includes(process.env.DAILY_GAME_MODE)
    ? process.env.DAILY_GAME_MODE
    : ["quiz", "roulette", "games"].includes(db.quizMode) ? db.quizMode : "games";
  const availability = gameAvailability();
  if (selected === "games" && !availability.dailyGames) return "roulette";
  if (selected === "quiz" && !availability.skinQuiz) return "roulette";
  return selected;
}

const skinQuiz = createSkinQuiz({
  getState: () => db.skinQuiz,
  timezoneHours: STATS_TZ,
  rewardPolicy: () => ({ enabled: true, trigger: "perfect", amountKopecks: 15000, minOrderKopecks: 65000 }),
  commitState: next => {
    const previous = db.skinQuiz;
    db.skinQuiz = next;
    if (!flushSave()) {
      if (previous === undefined) delete db.skinQuiz;
      else db.skinQuiz = previous;
      throw Object.assign(new Error("Не удалось сохранить игру. Повторите запрос."), { status: 503 });
    }
    dirty = true; backupSoon();
  }
});

function gameAvailability() {
  const saved = db.gameAvailability || {};
  return { dailyGames: saved.dailyGames !== false, skinQuiz: saved.skinQuiz !== false };
}

function awardGameSpin(userId, source) {
  if (backupBlocked) return false;
  const id = String(userId);
  const sourceKey = String(source).slice(0, 100);
  const previousAwards = db.gameSpinAwards && typeof db.gameSpinAwards === "object"
    ? structuredClone(db.gameSpinAwards) : undefined;
  const previousUser = db.users[id] && structuredClone(db.users[id]);
  db.gameSpinAwards = previousAwards || {};
  if (db.gameSpinAwards[sourceKey]) return false;
  const player = user(id);
  const previousCredits = Number.isSafeInteger(player.bonusFreeSpins) ? player.bonusFreeSpins : 0;
  player.bonusFreeSpins = previousCredits + 1;
  db.gameSpinAwards[sourceKey] = { userId: id, at: Date.now() };
  if (!flushSave()) {
    if (previousAwards === undefined) delete db.gameSpinAwards;
    else db.gameSpinAwards = previousAwards;
    if (previousUser) db.users[id] = previousUser;
    else delete db.users[id];
    return false;
  }
  dirty = true;
  backupSoon();
  return true;
}

const dailyGames = createDailyGames({
  getState: () => db.dailyGames, questionsFor: skinQuiz.questionsFor, timezoneHours: STATS_TZ,
  onDuelWin: (userId, matchId) => awardGameSpin(userId, "duel:" + matchId),
  commitState: next => {
    if (backupBlocked) throw Object.assign(Error("Хранилище временно недоступно."), { status: 503 });
    const previous = db.dailyGames;
    db.dailyGames = next;
    if (!flushSave()) {
      if (previous === undefined) delete db.dailyGames;
      else db.dailyGames = previous;
      throw Object.assign(Error("Не удалось сохранить игру. Повторите запрос."), { status: 503 });
    }
    dirty = true; backupSoon();
  }
});

const LEGAL_TITLES = {
  terms: "Пользовательское соглашение",
  privacy: "Политика конфиденциальности"
};

function legalUrl(value) {
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {}
  return "";
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

const LEGAL_TEMPLATE_REVISION = "2026-12-16-platega";
const LEGAL_TEMPLATES = Object.fromEntries(Object.keys(LEGAL_TITLES).map(kind => [
  kind, { text: fs.readFileSync(path.join(__dirname, "legal", kind + ".txt"), "utf8").trim(), url: "" }
]));

function currentLegalDocument(kind) {
  const saved = db.legalDocuments?.[kind];
  return saved?.revision === LEGAL_TEMPLATE_REVISION ? saved : LEGAL_TEMPLATES[kind];
}

function serveLegalDocument(res, kind) {
  const document = currentLegalDocument(kind);
  const destination = legalUrl(document?.url);
  res.setHeader("Cache-Control", "no-store");
  if (!document?.text && destination) {
    res.writeHead(302, { Location: destination });
    return res.end();
  }

  const title = LEGAL_TITLES[kind];
  const body = (document?.text || "Документ пока не опубликован.")
    .split(/(https?:\/\/[^\s<>"']+)/gi)
    .map(part => {
      const text = escapeHtml(part);
      const url = /^https?:\/\//i.test(part) ? legalUrl(part) : "";
      return url ? `<a href="${escapeHtml(url)}">${text}</a>` : text;
    }).join("");
  const source = destination ? `<p><a href="${escapeHtml(destination)}">Открыть по ссылке</a></p>` : "";
  res.writeHead(document?.text ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
  return res.end(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>html{color-scheme:dark;background:#0b1823;color:#eef8f6;font:16px/1.6 system-ui,sans-serif}main{max-width:720px;margin:0 auto;padding:24px 12px;overflow-wrap:anywhere}h1{font-size:clamp(24px,6vw,36px);line-height:1.2}.document-text{white-space:pre-wrap}a{color:#9ce5e6}</style>
<body data-store-music><main><h1>${title}</h1><div class="document-text">${body}</div>${source}</main>
<script src="/assets/miniapp-preferences.js?v=5"></script><script src="/assets/miniapp-sound.js?v=5"></script></body></html>`);
}

// ---------- Статика ----------

const MIME = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html":
    "text/html; charset=utf-8",

  ".jpg":
    "image/jpeg",

  ".jpeg":
    "image/jpeg",

  ".png":
    "image/png",

  ".webp":
    "image/webp",

  ".gif":
    "image/gif",

  ".svg":
    "image/svg+xml",
  ".webp":
    "image/webp"
};

async function uploadShopImage(bytes, mime) {
  if (!/^[a-zA-Z0-9_-]+$/.test(CLOUDINARY_CLOUD_NAME) || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
    throw new Error("Cloudinary не настроен: проверьте переменные окружения на сервере.");
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = "honesti-shop";
  const signature = crypto.createHash("sha1")
    .update(`folder=${folder}&timestamp=${timestamp}${CLOUDINARY_API_SECRET}`)
    .digest("hex");
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: mime }), "photo");
  form.append("api_key", CLOUDINARY_API_KEY);
  form.append("timestamp", String(timestamp));
  form.append("folder", folder);
  form.append("signature", signature);
  const response = await fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`, {
    method: "POST", body: form, signal: AbortSignal.timeout(30000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || typeof result.secure_url !== "string" || !result.secure_url.startsWith("https://res.cloudinary.com/")) {
    throw new Error("Не удалось загрузить фото в Cloudinary. Проверьте настройки и попробуйте снова.");
  }
  return result.secure_url;
}

function serveStatic(req, res) {
  let p;
  try {
    p = decodeURIComponent(req.url.split("?")[0]);
  } catch {
    res.writeHead(400);
    return res.end();
  }

  if (p.includes("\0")) {
    res.writeHead(400);
    return res.end();
  }

  // Публичные страницы, assets/ и фото товаров.
  if (["", "/", "/index.html"].includes(p)) p = "/shop.html";
  if (p === "/reviews" || p === "/assets/reviews.html") p = "/reviews.html";
  if (p === "/roulette.html" && new URL(req.url, "http://localhost").searchParams.get("view") !== "roulette") {
    const mode = quizMode();
    if (mode === "quiz") p = "/quiz.html";
    if (mode === "games") p = "/games.html";
  }
  if (p === "/paid-roulette.html") p = "/roulette.html";

  let root, rel;

  if (["/shop.html", "/reviews.html", "/roulette.html", "/quiz.html", "/games.html"].includes(p)) {
    root = path.resolve(__dirname);
    rel = p;
  } else if (p.startsWith("/assets/")) {
    // корень — только папка assets, а не весь проект (иначе /assets/../data.json)
    root = path.resolve(__dirname, "assets");
    rel = p.slice("/assets".length);
  } else if (p.startsWith("/product-images/")) {
    root = path.resolve(SHOP_IMAGES_DIR);
    rel = p.slice("/product-images".length);
  } else {
    res.writeHead(404);
    return res.end("Not found");
  }

  const file = path.resolve(root, "." + rel);
  const ext = path.extname(file).toLowerCase();
  const contentType = ["/assets/legal-links.js", "/assets/telegram-fullscreen.js", "/assets/weather.js"].includes(p)
    ? "text/javascript; charset=utf-8"
    : MIME[ext];

  if (!file.startsWith(root + path.sep) || !contentType) {
    console.warn("static: заблокирован путь", JSON.stringify(req.url.slice(0, 120)));
    res.writeHead(403);
    return res.end();
  }

  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }

    res.writeHead(200, {
      "Content-Type": contentType,
      ...(ext === ".html" || p === "/assets/skin-quiz.js" || p === "/assets/daily-games.js"
        ? { "Cache-Control": "no-store, must-revalidate" } : {}),
      "X-Content-Type-Options": "nosniff"
    });

    res.end(buf);
  });
}

// ---------- Сервер ----------

const server =
  http.createServer(
    async (req, res) => {

      try {

        req.url =
          req.url.replace(
            /^\/roulette(?=\/(?!index\.html(?:\?|$))[^?])/,
            ""
          ) || "/";

        if (req.method === "GET" && /^(?:\/roulette\/?|\/roulette\/index\.html)(?:\?|$)/.test(req.url)) {
          req.url = req.url.replace(/^\/roulette(?:\/index\.html|\/)?/, "/roulette.html");
        }

        const url = req.url.split("?")[0];

        // CORS

        res.setHeader(
          "Access-Control-Allow-Origin",
          "*"
        );

        res.setHeader(
          "Access-Control-Allow-Headers",
          "Content-Type, X-Telegram-Init-Data, X-Pinggy-No-Screen"
        );

        res.setHeader(
          "Access-Control-Allow-Methods",
          "GET, POST, OPTIONS"
        );

        if (
          req.method === "OPTIONS"
        ) {
          res.writeHead(204);
          return res.end();
        }

        if ([
          "/api/admin/prizes",
          "/api/prize-photos", "/api/public-history", "/api/public-history/consent"
        ].includes(url)) {
          return send(res, 410, { error: "Этот раздел больше недоступен." });
        }

        if (req.method === "POST" && /^\/api\/browser-login\/(start|verify|logout)$/.test(url)) {
          return await handleBrowserLogin(req, res, url);
        }

        const legalMatch = /^\/legal\/(terms|privacy)$/.exec(url);
        if (legalMatch && req.method === "GET") {
          return serveLegalDocument(res, legalMatch[1]);
        }

        // Публичная короткая ссылка ведёт только на сохранённый снимок шкафчика.
        const lockerLinkMatch = /^\/l\/([a-f0-9]{20})$/.exec(url);
        if (lockerLinkMatch && req.method === "GET") {
          const locker = shopDb.lockerLinks?.[lockerLinkMatch[1]];
          if (!locker) return send(res, 404, { error: "Ссылка на шкафчик не найдена." });
          fs.readFile(path.join(__dirname, "locker.html"), "utf8", (err, html) => {
            if (err) { res.writeHead(500); return res.end("Locker page unavailable"); }
            const snapshot = { itemIds: Array.isArray(locker.itemIds) ? locker.itemIds : null };
            const data = JSON.stringify(snapshot).replace(/</g, "\\u003c");
            const page = html.replace("const sharedLocker = null;", () => `const sharedLocker = ${data};`);
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" });
            res.end(page);
          });
          return;
        }

        // ---------- Вебхук Telegram ----------

        if (
          req.method === "POST" &&
          url ===
            `/telegram/${WEBHOOK_SECRET}`
        ) {

          const update =
            await readBody(req);

          // Telegram повторит update при ошибке доставки.
          await handleUpdate(update);
          res.writeHead(200);
          res.end("ok");

          return;
        }

        // ---------- Проверка счёта перед оплатой (pre_checkout_query) ----------
        // Основной бот вызывает это в обработчике pre_checkout_query
        // и отвечает в Telegram по полю ok.

        if (
          req.method === "POST" &&
          url === "/internal/precheckout"
        ) {
          if (!internalOk(req)) {
            return send(res, 403, { error: "forbidden" });
          }

          const b = await readBody(req);

          return send(res, 200, {
            ok: parseAccPayload(b.payload)
              ? isValidAccInvoice(b.userId, b.currency, b.totalAmount, b.payload, b.queryId).ok
              : !backupBlocked && validPaidSpinInvoice(b.userId, b.currency, b.totalAmount, b.payload)
          });
        }

        // ---------- Подтверждение покупки рандом-аккаунта от основного бота ----------
        // Основной бот шлёт это после successful_payment с payload "buyacc:...",
        // мы забираем аккаунт со склада (или возвращаем Stars, если он уже раскуплен)
        // и сами пишем покупателю и админу в личку.

        if (req.method === "POST" && url === "/internal/shop-deliver") {
          if (!internalOk(req)) {
            return send(res, 403, { error: "forbidden" });
          }

          if (backupBlocked) {
            return send(res, 503, { error: "storage not ready" });
          }

          const b = await readBody(req);

          if (!/^[1-9]\d{0,19}$/.test(String(b.userId || ""))) {
            return send(res, 400, { error: "bad userId" });
          }
          if (typeof b.chargeId !== "string" || !b.chargeId || b.chargeId.length > 512) {
            return send(res, 400, { error: "chargeId required" });
          }

          const spin = paidSpinPayload(b.payload);
          if (spin && spin.userId === String(b.userId)) {
            creditPaidSpin(spin.userId, b.chargeId);
            return send(res, 200, { ok: true });
          }

          const acc = parseAccPayload(b.payload);
          if (!acc || String(acc.userId) !== String(b.userId)) {
            return send(res, 400, { error: "bad payload" });
          }

          try {
            await deliverAccPurchase(
              acc,
              { id: Number(b.userId), username: b.username || "", first_name: b.firstName || "" },
              b.chargeId
            );
            return send(res, 200, { ok: true });
          } catch (e) {
            console.error("shop-deliver error:", e.message);
            return send(res, 500, { error: "delivery failed" });
          }
        }

        // ---------- Служебные эндпоинты для основного бота ----------

        if (url.startsWith("/internal/") && url !== "/internal/precheckout" && url !== "/internal/shop-deliver") {
          if (!internalOk(req)) {
            return send(res, 403, { error: "forbidden" });
          }

          if (url === "/internal/browser-login" && req.method === "POST") {
            req.setEncoding("utf8");
            const body = await readBody(req);
            const sent = /^[0-9a-f]{32}$/.test(body?.id || "") && await sendBrowserLoginCode(body.id, body.profile);
            return send(res, sent ? 200 : 410, { ok: sent });
          }

          // Основной бот проверяет права перед выдачей ссылки на шкафчик.
          if (url === "/internal/locker-share-permission" && req.method === "POST") {
            const b = await readBody(req), id = String(b.userId || "");
            if (!/^[1-9]\d{0,19}$/.test(id)) return send(res, 400, { error: "invalid user" });
            return send(res, 200, { allowed: permissionsFor({ id }).some(permission => ![CATALOG_PREVIEW_PERMISSION, SUPPLIER_LINKS_PERMISSION].includes(permission)) });
          }

          if (url === "/internal/locker-share" && req.method === "POST") {
            if (backupBlocked) return send(res, 503, { error: "storage not ready" });
            const b = await readBody(req), id = String(b?.userId || "");
            if (!/^[1-9]\d{0,19}$/.test(id) || !permissionsFor({ id }).some(permission => ![CATALOG_PREVIEW_PERMISSION, SUPPLIER_LINKS_PERMISSION].includes(permission))) return send(res, 403, { error: "Нет доступа." });
            const { accountKey, itemIds, skinCount } = b;
            if (typeof accountKey !== "string" || !/^[a-f0-9]{64}$/.test(accountKey) ||
                !Array.isArray(itemIds) || itemIds.length > 20000 || itemIds.some(item => typeof item !== "string" || !/^[a-z0-9_-]{1,160}$/.test(item)) ||
                !Number.isSafeInteger(skinCount) || skinCount < 0 || skinCount > itemIds.length) {
              return send(res, 400, { error: "Некорректные данные шкафчика." });
            }
            if (!shopDb.lockerLinks || typeof shopDb.lockerLinks !== "object") shopDb.lockerLinks = {};
            const existing = Object.keys(shopDb.lockerLinks).find(token => {
              const locker = shopDb.lockerLinks[token];
              return locker?.accountKey === accountKey && locker.ownerId === id;
            });
            const token = existing || crypto.randomBytes(10).toString("hex");
            const previous = shopDb.lockerLinks[token];
            shopDb.lockerLinks[token] = { accountKey, ownerId: id, itemIds: [...new Set(itemIds)], skinCount };
            try { saveShop(); } catch {
              if (previous) shopDb.lockerLinks[token] = previous;
              else delete shopDb.lockerLinks[token];
              return send(res, 500, { error: "Не удалось сохранить ссылку." });
            }
            return send(res, 200, { token });
          }

          if (url === "/internal/reviews" && req.method === "POST") {
            if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
            const b = await readBody(req), token = String(b.token || ""), userId = String(b.userId || "");
            if (!/^[0-9a-f]{32}$/.test(token) || !/^[1-9]\d{0,19}$/.test(userId)) return send(res, 400, { error: "Недействительная ссылка." });
            const invite = db.reviewInvites[token];
            if (!reviewInviteMatches(invite, userId, b.username)) return send(res, 403, { error: "Эта ссылка предназначена другому покупателю или недействительна." });
            if (b.action === "check") {
              if (invite.used) return send(res, 409, { error: "По этой ссылке отзыв уже оставлен." });
              if (!invite.userId) {
                invite.userId = userId;
                if (!flushSave()) {
                  delete invite.userId;
                  return send(res, 500, { error: "Не удалось открыть ссылку. Попробуйте ещё раз." });
                }
                dirty = true; backupSoon();
              }
              return send(res, 200, { product: invite.product });
            }
            if (b.action !== "submit") return send(res, 400, { error: "Неизвестное действие." });
            if (invite.used) {
              if (invite.reviewId && db.reviews.some(r => r.id === invite.reviewId && r.requestId === b.requestId)) return send(res, 200, { ok: true, duplicate: true });
              return send(res, 409, { error: "По этой ссылке отзыв уже оставлен." });
            }
            const rating = b.rating, reviewText = typeof b.text === "string" ? b.text.trim() : "";
            if (!Number.isInteger(rating) || rating < 1 || rating > 5 || !reviewText || reviewText.length > 1000 || !/^[0-9a-f]{32}$/.test(String(b.requestId || ""))) return send(res, 400, { error: "Укажите оценку 1–5 и текст до 1000 символов." });
            const review = { id: crypto.randomBytes(16).toString("hex"), requestId: b.requestId, userId, name: String(b.name || "Покупатель").trim().slice(0, 80) || "Покупатель", product: invite.product, rating, text: reviewText, at: Date.now(), hidden: false };
            const previousUserId = invite.userId;
            invite.userId = userId;
            db.reviews.push(review); invite.used = true; invite.reviewId = review.id;
            if (!flushSave()) {
              db.reviews.pop(); invite.used = false; delete invite.reviewId;
              if (previousUserId) invite.userId = previousUserId;
              else delete invite.userId;
              return send(res, 500, { error: "Не удалось сохранить отзыв." });
            }
            dirty = true; backupSoon(); return send(res, 200, { ok: true });
          }

          // статистика для /admin
          if (req.method === "GET" && url === "/internal/stats") {
            return send(res, 200, computeStats());
          }

          if (req.method === "GET" && url === "/internal/daily-stats") {
            const day = new URL(req.url, "http://localhost").searchParams.get("day");
            const stamp = Date.parse(day + "T00:00:00Z");
            if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== day) {
              return send(res, 400, { error: "Укажите дату в формате ГГГГ-ММ-ДД." });
            }
            return send(res, 200, dailyShopStats(day));
          }

          // Получатели рассылки: пользователи бота и рулетки, без повторов.
          if (req.method === "GET" && url === "/internal/broadcast-users") {
            const ids = [...new Set([...Object.keys(db.bot.users), ...Object.keys(db.users)])]
              .filter(id => /^[1-9]\d{0,19}$/.test(id));
            return send(res, 200, { users: ids });
          }

          if (req.method === "POST" && url === "/internal/announcement") {
            if (backupBlocked) return send(res, 503, { error: "storage not ready" });
            const b = await readBody(req);
            const text = typeof b.text === "string" ? b.text.trim() : "";
            if (!text || text.length > 4096) return send(res, 400, { error: "invalid text" });
            const previous = db.announcement;
            db.announcement = { id: crypto.randomBytes(12).toString("hex"), text, at: Date.now() };
            if (!save(true)) {
              db.announcement = previous;
              return send(res, 500, { error: "save failed" });
            }
            backupSoon(30000);
            return send(res, 200, { ok: true });
          }

          // события бота (старт, проверка шкафчика, открытие магазина...)
          if (req.method === "POST" && url === "/internal/track") {
            const r = trackBotEvent(await readBody(req));
            return send(res, r.status, r.body);
          }

          // проверка и рассылка «бесплатная крутка снова доступна» (бот дёргает его по таймеру,
          // это же будит сервер, если хостинг его усыпил)
          if (url === "/internal/notify-free") {
            return send(res, 200, { ok: true, disabled: true });
          }

          // бэкап прямо сейчас
          if (req.method === "POST" && url === "/internal/backup") {
            const r = await doBackup(true);
            return send(res, r.ok ? 200 : 500, r);
          }

          // ручное восстановление из файла бэкапа
          if (req.method === "POST" && url === "/internal/restore") {
            try {
              const b = await readBody(req);
              restoreFromObject(b.snapshot);
              return send(res, 200, {
                ok: true,
                users: Object.keys(db.users).length,
                products: shopDb.products.length
              });
            } catch (e) {
              return send(res, 400, { error: e.message });
            }
          }

          return send(res, 404, { error: "not found" });
        }

        if (url.startsWith("/api/games/") || url.startsWith("/api/admin/games/")) {
          const u = authUser(req, res); if (!u) return;
          const admin = url.startsWith("/api/admin/games/");
          const canManage = isAdmin(u) && !u.browserLogin;
          if (!gameAvailability().dailyGames) return send(res, 410, { error: "Ежедневные игры временно скрыты." });
          if (admin && !canManage) return send(res, 403, { error: "Нет доступа к управлению играми." });
          try {
            let data;
            if (req.method === "GET" && url === "/api/games/status") data = dailyGames.status(u.id);
            else if (req.method === "GET" && url === "/api/admin/games/status") data = dailyGames.adminStatus();
            else if (req.method === "POST") {
              if (rateLimited("daily-games:" + u.id, 60, 60000)) return send(res, 429, { error: "Повторите запрос через минуту." });
              const body = await readBody(req);
              if (url === "/api/games/duel/start") data = await dailyGames.startDuel(u.id);
              else if (url === "/api/games/duel/answer") data = dailyGames.answerDuel(u.id, body);
              else if (url === "/api/games/hunt/guess") data = dailyGames.guess(u.id, body);
              else if (url === "/api/admin/games/settings") data = dailyGames.settings(body);
              else if (url === "/api/admin/games/hunt") data = dailyGames.saveHunt(body);
            }
            if (!data) return send(res, 404, { error: "Раздел не найден." });
            if (data.hunt?.won) awardGameSpin(u.id, "hunt:" + data.hunt.id);
            return send(res, 200, { ...data, canManage });
          } catch (error) {
            if (!error.status) console.error("Ежедневные игры:", error.message);
            return send(res, error.status || 500, { error: error.status ? error.message : "Игра временно недоступна. Попробуйте позже." });
          }
        }

        if (url === "/api/quiz/status" && req.method === "GET") {
          const u = authUser(req, res); if (!u) return;
          if (!gameAvailability().skinQuiz) return send(res, 410, { error: "Игра «Угадай скин» временно скрыта." });
          const params = new URL(req.url, "http://localhost").searchParams;
          return send(res, 200, {
            ...skinQuiz.status(u.id, params.get("ref")), mode: quizMode(),
            canManage: isAdmin(u) && !u.browserLogin,
            modeLocked: ["quiz", "roulette", "games"].includes(process.env.DAILY_GAME_MODE)
          });
        }

        if (["/api/quiz/start", "/api/quiz/answer"].includes(url) && req.method === "POST") {
          const u = authUser(req, res); if (!u) return;
          if (!gameAvailability().skinQuiz) return send(res, 410, { error: "Игра «Угадай скин» временно скрыта." });
          if (rateLimited("skin-quiz:" + u.id, 60, 60000)) return send(res, 429, { error: "Слишком много запросов. Попробуйте через минуту." });
          const body = await readBody(req);
          try {
            if (url === "/api/quiz/start") rememberProfile(u);
            const data = url === "/api/quiz/start" ? await skinQuiz.start(u.id, body.ref) : skinQuiz.answer(u.id, body);
            if (data.run?.result?.score === data.run?.result?.total) {
              awardGameSpin(u.id, "quiz:" + data.run.id);
            }
            return send(res, 200, { ...data, mode: quizMode(), canManage: isAdmin(u) && !u.browserLogin,
              modeLocked: ["quiz", "roulette", "games"].includes(process.env.DAILY_GAME_MODE) });
          } catch (error) {
            if (!error.status) console.error("Угадай скин:", error.message);
            return send(res, error.status || 500, { error: error.status ? error.message : "Игра временно недоступна. Попробуйте позже." });
          }
        }

        if (url.startsWith("/api/admin/quiz/")) {
          const u = authUser(req, res); if (!u) return;
          if (!isAdmin(u) || u.browserLogin) return send(res, 403, { error: "Нет доступа." });
          if (url === "/api/admin/quiz/metrics" && req.method === "GET") return send(res, 200, skinQuiz.metrics());
          if (url === "/api/admin/quiz/mode" && req.method === "POST") {
            if (["quiz", "roulette", "games"].includes(process.env.DAILY_GAME_MODE)) return send(res, 409, { error: "Режим задан через DAILY_GAME_MODE на сервере." });
            const body = await readBody(req);
            if (!["quiz", "roulette", "games"].includes(body.mode)) return send(res, 400, { error: "Выберите игру." });
            if ((body.mode === "games" && !gameAvailability().dailyGames) ||
                (body.mode === "quiz" && !gameAvailability().skinQuiz)) {
              return send(res, 409, { error: "Сначала включите этот игровой режим." });
            }
            const previous = db.quizMode; db.quizMode = body.mode;
            if (!flushSave()) {
              if (previous === undefined) delete db.quizMode; else db.quizMode = previous;
              return send(res, 503, { error: "Не удалось сохранить режим." });
            }
            dirty = true; backupSoon();
            return send(res, 200, { mode: quizMode() });
          }
          if (["/api/admin/quiz/rewards/check", "/api/admin/quiz/rewards/redeem"].includes(url) && req.method === "POST") {
            const body = await readBody(req);
            try { return send(res, 200, url.endsWith("/check") ? skinQuiz.rewardCheck(body.code) : skinQuiz.redeemReward(body, u.id)); }
            catch (error) { return send(res, error.status || 500, { error: error.status ? error.message : "Не удалось обработать скидку." }); }
          }
          return send(res, 404, { error: "Раздел не найден." });
        }

        if (req.method === "GET" && url === "/api/bonus-wallet") {
          const u = authUser(req, res);
          if (!u) return;
          return send(res, 200, { wallet: bonusWallet(u.id) });
        }

        if (req.method === "GET" && url === "/api/free-status") {
          const u = requestUser(req);
          const prizes = freePrizeOptions();
          const paidPrizes = paidPrizeOptions();
          if (!u) {
            const preview = options => {
              const prize = options.find(item => item.weight > 0 && item.imageIndex > 0)
                || options.find(item => item.weight > 0);
              if (!prize) return null;
              const { name, desc, image, imageIndex, rewardKind, customName } = prize;
              return { name, desc, image, imageIndex, rewardKind, customName };
            };
            return send(res, 401, {
              error: "Войдите через Telegram, чтобы прокрутить рулетку.",
              freePreview: preview(prizes), paidPreview: preview(paidPrizes)
            });
          }
          const d = db.users[String(u.id)];
          const lastFree = Number(d?.lastFree) || 0;
          const bonusFreeSpins = Number.isSafeInteger(d?.bonusFreeSpins) ? Math.max(0, d.bonusFreeSpins) : 0;
          const totalWeight = prizes.reduce((sum, prize) => sum + Math.round(prize.weight * 100), 0);
          const result = Array.isArray(d?.history)
            ? d.history.find(entry => entry?.type === "free" && entry.imageIndex > 0 && entry.t === lastFree)
            : null;
          const paidResult = Array.isArray(d?.history) ? d.history.findLast(entry => entry?.type === "paid") : null;
          const withCurrentPhoto = (entry, options) => {
            if (!entry) return null;
            const prize = options.find(item => item.imageIndex === entry.imageIndex);
            return prize ? { ...entry, image: prize.image } : entry;
          };
          return send(res, 200, {
            leftMs: bonusFreeSpins ? 0 : Math.max(0, lastFree + FREE_SPIN_COOLDOWN - Date.now()),
            available: prizes.length > 0 && !backupBlocked,
            prizes: prizes.map(({ weight, ...prize }) => ({
              ...prize, chance: totalWeight ? Math.round(weight * 100) / totalWeight * 100 : 0
            })),
            result: withCurrentPhoto(result, prizes),
            wallet: bonusWallet(u.id),
            paidCredits: Number(db.users[String(u.id)]?.paidCredits) || 0,
            bonusFreeSpins,
            gameAvailability: gameAvailability(),
            spinPrice: db.spinPrice,
            paidPrizes: paidPrizes.map(({ weight, ...prize }) => ({ ...prize, chance: weight })),
            paidResult: withCurrentPhoto(paidResult, paidPrizes),
            canManage: isAdmin(u) && !u.browserLogin
          });
        }

        if (url === "/api/admin/game-availability" && ["GET", "POST"].includes(req.method)) {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u) || u.browserLogin) return send(res, 403, { error: "Нет доступа." });
          if (req.method === "POST") {
            const body = await readBody(req);
            if (typeof body.dailyGames !== "boolean" || typeof body.skinQuiz !== "boolean") {
              return send(res, 400, { error: "Укажите доступность игровых режимов." });
            }
            const previous = db.gameAvailability;
            db.gameAvailability = { dailyGames: body.dailyGames, skinQuiz: body.skinQuiz };
            if (!flushSave()) {
              if (previous === undefined) delete db.gameAvailability;
              else db.gameAvailability = previous;
              return send(res, 503, { error: "Не удалось сохранить игровые режимы." });
            }
            dirty = true;
            backupSoon();
          }
          return send(res, 200, gameAvailability());
        }

        if (req.method === "POST" && url === "/api/create-invoice") {
          const u = authUser(req, res);
          if (!u) return;
          if (backupBlocked) return send(res, 503, { error: "Оплата временно недоступна." });
          if (rateLimited("paid-spin-invoice:" + u.id, 5, 60000)) return send(res, 429, { error: "Слишком часто. Подождите минуту." });
          const price = db.spinPrice;
          const payload = `spin:${u.id}:${price}:${crypto.randomBytes(6).toString("hex")}`;
          try {
            const invoiceUrl = await tgApi("createInvoiceLink", {
              title: "Прокрутка рулетки",
              description: "Одна платная прокрутка рулетки HonestiStore",
              payload,
              provider_token: "",
              currency: "XTR",
              prices: [{ label: "Прокрутка", amount: price }]
            });
            return send(res, 200, { invoiceUrl });
          } catch (error) {
            console.error("paid spin invoice:", error.message);
            const details = error && typeof error.message === "string" ? error.message.slice(0, 300) : "неизвестная ошибка Telegram";
            return send(res, 500, { error: `Не удалось создать счёт на прокрутку: ${details}` });
          }
        }

        if (req.method === "POST" && url === "/api/spin") {
          const u = authUser(req, res);
          if (!u) return;
          if (backupBlocked) return send(res, 503, { error: "Прокрутка временно недоступна." });
          const id = String(u.id);
          const d = user(id);
          if (d.paidCredits <= 0) return send(res, 409, { error: "Оплата ещё подтверждается. Проверьте снова через пару секунд." });

          const previousUser = structuredClone(d);
          const now = Date.now();
          d.paidCredits--;
          const prizes = paidPrizeOptions();
          const roll = crypto.randomInt(10000);
          let cumulative = 0;
          const prize = prizes.find(item => (cumulative += Math.round(item.weight * 100)) > roll) || prizes[0];
          const account = prize.imageIndex > 0
            ? db.rouletteStock[String(prize.imageIndex)]?.find(item => item.status === "available" && item.credential?.trim())
            : null;
          const previousAccount = account && { ...account };
          const result = {
            t: now, type: "paid", prize: prize.name, desc: prize.desc,
            imageIndex: prize.imageIndex, image: prize.image, customName: prize.customName,
            ...(account ? { credential: account.credential } : {})
          };
          if (account) Object.assign(account, { status: "issued", userId: id, issuedAt: now });
          rememberProfile(u);
          d.history.push(result);
          if (!flushSave()) {
            db.users[id] = previousUser;
            if (account) {
              for (const key of Object.keys(account)) delete account[key];
              Object.assign(account, previousAccount);
            }
            return send(res, 500, { error: "Не удалось сохранить результат. Попробуйте ещё раз." });
          }
          dirty = true;
          backupSoon();
          return send(res, 200, { result, paidCredits: d.paidCredits, spinPrice: db.spinPrice });
        }

        if (req.method === "POST" && url === "/api/free-spin") {
          const u = authUser(req, res);
          if (!u) return;
          if (backupBlocked) return send(res, 503, { error: "Рулетка временно недоступна. Попробуйте позже." });
          const id = String(u.id);
          const previous = db.users[id] && structuredClone(db.users[id]);
          const now = Date.now();
          const bonusFreeSpins = Number.isSafeInteger(previous?.bonusFreeSpins) ? previous.bonusFreeSpins : 0;
          const leftMs = (Number(previous?.lastFree) || 0) + FREE_SPIN_COOLDOWN - now;
          if (bonusFreeSpins <= 0 && leftMs > 0) return send(res, 409, { error: "Бесплатная попытка уже использована.", leftMs });

          const prizes = freePrizeOptions();
          const totalWeight = prizes.reduce((sum, prize) => sum + Math.round(prize.weight * 100), 0);
          let roll = crypto.randomInt(totalWeight);
          const prize = prizes.find(p => (roll -= Math.round(p.weight * 100)) < 0);
          const account = prize.rewardKind === "coins" ? null : availableFreeAccount(prize.imageIndex);
          const coins = prize.rewardKind === "coins" ? (prize.coins || crypto.randomInt(1, 6)) : 0;
          const result = {
            t: now, type: "free", prize: coins ? `Бонусные монеты: ${coins}` : prize.name, desc: prize.desc,
            imageIndex: prize.imageIndex, image: prize.image, customName: prize.customName,
            ...(coins ? { rewardKind: "coins", coins } : account ? { credential: account.credential } : { delivery: "manual" })
          };
          const previousAccount = account && { ...account };
          if (account) Object.assign(account, { status: "issued", userId: id, issuedAt: now });
          rememberProfile(u);
          const d = user(id);
          if (coins) d.bonusCoins = bonusWallet(id).balance + coins;
          if (bonusFreeSpins > 0) {
            d.bonusFreeSpins = bonusFreeSpins - 1;
            result.bonusSpin = true;
          } else d.lastFree = now;
          d.history.push(result);
          if (!flushSave()) {
            if (previous) db.users[id] = previous;
            else delete db.users[id];
            if (account) {
              for (const key of Object.keys(account)) delete account[key];
              Object.assign(account, previousAccount);
            }
            return send(res, 500, { error: "Не удалось сохранить результат. Попробуйте ещё раз." });
          }
          dirty = true;
          backupSoon();
          const remainingMs = Math.max(0, (Number(d.lastFree) || 0) + FREE_SPIN_COOLDOWN - now);
          return send(res, 200, { result, leftMs: d.bonusFreeSpins ? 0 : remainingMs, bonusFreeSpins: d.bonusFreeSpins || 0, wallet: bonusWallet(id) });
        }

        if (req.method === "POST" && url === "/api/admin/paid-roulette") {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u) || u.browserLogin) return send(res, 403, { error: "Нет доступа." });
          if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
          const { price, chances } = (await readBody(req)) || {};
          if (!Number.isSafeInteger(price) || price < 1 || price > 100000 || !validPaidSpinChances(chances)) {
            return send(res, 400, { error: "Укажите цену от 1 до 100000 Stars и шансы с суммой 100%." });
          }
          const previousPrice = db.spinPrice;
          const previousChances = db.chances.paid;
          db.spinPrice = price;
          db.chances.paid = chances;
          if (!flushSave()) {
            db.spinPrice = previousPrice;
            db.chances.paid = previousChances;
            return send(res, 500, { error: "Не удалось сохранить настройки." });
          }
          dirty = true;
          backupSoon();
          return send(res, 200, { ok: true });
        }

        if (req.method === "POST" && url === "/api/admin/roulette-prizes") {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u) || u.browserLogin) return send(res, 403, { error: "Нет доступа." });
          if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });

          const { index, name, desc, emailAccess, imageData } = (await readBody(req)) || {};
          if (!Number.isInteger(index) || index < 1 || index > 6) {
            return send(res, 400, { error: "Выберите приз." });
          }
          const title = typeof name === "string" ? name.trim() : "";
          if (!title || title.length > 100 || title === "Пусто") {
            return send(res, 400, { error: "Введите название до 100 символов. Название «Пусто» зарезервировано." });
          }
          const previous = db.prizeConfig;
          const oldSettings = previous?.[index] || {};
          const defaultPrize = FREE_PRIZES[index];
          const selectedEmailAccess = emailAccess === true || emailAccess === false
            ? emailAccess
            : oldSettings.emailAccess === true || oldSettings.emailAccess === false
              ? oldSettings.emailAccess
              : /\+\s*доступ к почте/i.test(defaultPrize.desc);
          let description = desc === undefined
            ? (oldSettings.desc ?? defaultPrize.desc)
            : typeof desc === "string" ? desc.trim() : "";
          if (description.length > 200) {
            return send(res, 400, { error: "Описание должно быть не длиннее 200 символов." });
          }
          if (!description || /доступ к почте/i.test(description)) {
            description = selectedEmailAccess ? "+ доступ к почте" : "без доступа к почте";
          }

          let image = imageData === null ? null : undefined;
          if (imageData != null) {
            const match = typeof imageData === "string" &&
              /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(imageData);
            if (!match) return send(res, 400, { error: "Фото должно быть JPG, PNG или WEBP." });
            const bytes = Buffer.from(match[2], "base64");
            if (!bytes.length || bytes.length > 3 * 1024 * 1024) {
              return send(res, 400, { error: "Фото должно быть не больше 3 МБ." });
            }
            try {
              image = await uploadShopImage(bytes, `image/${match[1]}`);
            } catch (error) {
              console.error("Roulette prize image upload failed:", error.message);
              return send(res, 502, { error: "Не удалось загрузить фото в Cloudinary. Проверьте настройки и попробуйте снова." });
            }
          }

          const settings = { ...previous?.[index], name: title, desc: description };
          settings.emailAccess = selectedEmailAccess;
          if (image !== undefined) settings.image = image;
          db.prizeConfig = { ...previous, [index]: settings };
          if (!flushSave()) {
            db.prizeConfig = previous;
            return send(res, 500, { error: "Не удалось сохранить приз." });
          }
          dirty = true;
          backupSoon();
          return send(res, 200, { prizes: freePrizeOptions() });
        }

        if (["/api/admin/chances", "/api/admin/roulette-stock"].includes(url) &&
            ["GET", "POST"].includes(req.method)) {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          if (url === "/api/admin/chances") {
            if (req.method === "POST") {
              const { values } = await readBody(req);
              const weights = Array.isArray(values) ? [0, ...values] : null;
              if (!validPrizeWeights(weights)) {
                return send(res, 400, { error: "Укажите вес от 0 до 100 для каждого приза. Хотя бы один приз с монетами должен иметь положительный вес." });
              }
              const previous = db.chances.free;
              db.chances.free = weights;
              if (!flushSave()) {
                db.chances.free = previous;
                return send(res, 500, { error: "Не удалось сохранить вероятности." });
              }
              dirty = true;
              backupSoon();
            }
            return send(res, 200, { prizes: freePrizeOptions() });
          }

          if (req.method === "POST") {
            const { index, lines, removeId } = await readBody(req);
            if (!Number.isInteger(index) || index < 1 || index > 6) {
              return send(res, 400, { error: "Выберите приз." });
            }
            const previous = db.rouletteStock[String(index)];
            const items = previous || [];
            const credentials = String(lines || "").split("\n").map(line => line.trim()).filter(Boolean);
            if (!removeId && (!credentials.length || credentials.length > 100 || credentials.some(line => line.length > 2000))) {
              return send(res, 400, { error: "Введите от 1 до 100 строк длиной до 2000 символов." });
            }
            db.rouletteStock[String(index)] = removeId
              ? items.filter(item => !(item.status === "available" && String(item.id) === String(removeId)))
              : [...items, ...credentials.map(credential => ({ id: crypto.randomUUID(), credential, status: "available" }))];
            if (!flushSave()) {
              db.rouletteStock[String(index)] = previous;
              return send(res, 500, { error: "Не удалось сохранить склад." });
            }
            dirty = true;
            backupSoon();
          }
          const prizes = freePrizeOptions().filter(prize => prize.rewardKind !== "coins").map(prize => ({
            ...prize,
            items: (db.rouletteStock[String(prize.imageIndex)] || [])
              .filter(item => item.status === "available")
              .map(({ id, credential }) => ({ id, credential }))
          }));
          return send(res, 200, { prizes });
        }

        // ---------- ИНВЕНТАРЬ ----------

        if (
          req.method === "GET" &&
          url === "/api/inventory"
        ) {

          const u =
            authUser(req, res);

          if (!u) return;

          const d = db.users[String(u.id)] || {};

          const items =
            (
              Array.isArray(
                d.history
              )
                ? d.history
                : []
            )
              .filter(
                item =>
                  item?.prize && (item.type === "paid" ||
                    (item.type === "free" && item.prize !== "Пусто"))
              )
              .slice()
              .reverse()
              .map(item => {

                const prize =
                  FREE_PRIZES.find(
                    p =>
                      p.name ===
                      item.prize
                  );

                return {
                  t: item.t,
                  rewardKind: item.rewardKind,
                  coins: item.coins,
                  credential: item.credential || "",

                  type:
                    item.type,

                  prize:
                    item.prize,

                  desc:
                    item.desc ||
                    prize?.desc ||
                    "",

                  imageIndex:
                    item.imageIndex ??
                    prize?.imageIndex ??
                    0
                };

              });

          return send(
            res,
            200,
            {
              items
            }
          );
        }

        if (url === "/api/weather" && req.method === "GET") {
          return send(res, 200, currentWeather());
        }
        if (url === "/api/sounds" && req.method === "GET") {
          return send(res, 200, soundSettings());
        }
        if ((req.method === "GET" || req.method === "HEAD") && url.startsWith("/api/sounds/")) {
          const slot = url.slice("/api/sounds/".length);
          const sound = SOUND_SLOTS.includes(slot) && soundDb[slot];
          if (!sound) return send(res, 404, { error: "Звук не загружен." });
          return sendSound(req, res, sound);
        }
        if (url === "/api/admin/sounds" && req.method === "POST") {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u) || u.browserLogin) return send(res, 403, { error: "Нет доступа." });
          if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
          const body = await readBody(req);
          if (!SOUND_SLOTS.includes(body?.slot)) return send(res, 400, { error: "Неизвестный звук." });
          const next = { ...soundDb };
          if (body.data === null) delete next[body.slot];
          else {
            const sound = uploadedSound(body.data);
            if (!sound) return send(res, 400, { error: "Выберите аудиофайл MP3, WAV, OGG или M4A до 2 МБ." });
            next[body.slot] = sound;
          }
          writeAtomic(SOUND_DATA_FILE, JSON.stringify(next));
          soundDb = next;
          dirty = true;
          backupSoon(30000);
          return send(res, 200, soundSettings());
        }
        if (url === "/api/admin/legal-documents" && (req.method === "GET" || req.method === "POST")) {
          const u = authUser(req, res); if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          if (req.method === "GET") return send(res, 200, { terms: currentLegalDocument("terms"), privacy: currentLegalDocument("privacy") });

          req.setEncoding("utf8");
          const body = await readBody(req);
          if (!body || !["terms", "privacy"].includes(body.kind) || typeof body.text !== "string" || typeof body.url !== "string" || body.text.length > 30000 || body.url.length > 2000) {
            return send(res, 400, { error: "Проверьте текст и ссылку." });
          }
          const text = body.text.trim(), rawUrl = body.url.trim(), destination = legalUrl(rawUrl);
          if (rawUrl && (!destination || destination.length > 2000)) {
            return send(res, 400, { error: "Укажите полную ссылку, начинающуюся с https:// или http://." });
          }
          if (!text && !destination) return send(res, 400, { error: "Добавьте текст документа или ссылку." });
          const previous = db.legalDocuments;
          const document = { text, url: destination, revision: LEGAL_TEMPLATE_REVISION };
          db.legalDocuments = { ...previous, [body.kind]: document };
          if (!flushSave()) {
            if (previous === undefined) delete db.legalDocuments;
            else db.legalDocuments = previous;
            return send(res, 500, { error: "Не удалось сохранить документ." });
          }
          dirty = true; backupSoon();
          return send(res, 200, document);
        }

        if (url === "/api/admin/weather" && req.method === "POST") {
          const u = authUser(req, res); if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          const b = await readBody(req);
          if (b?.mode !== "auto" && !WEATHER_MODES.includes(b?.mode)) return send(res, 400, { error: "Неизвестная погода." });
          const old = db.weatherMode; db.weatherMode = b.mode;
          if (!flushSave()) { if (old === undefined) delete db.weatherMode; else db.weatherMode = old; return send(res, 500, { error: "Не удалось сохранить." }); }
          dirty = true; backupSoon();
          return send(res, 200, { ok: true, ...currentWeather() });
        }

        if (url === "/api/admin/promos" && (req.method === "GET" || req.method === "POST")) {
          const u = authUser(req, res); if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          if (req.method === "POST") {
            const b = await readBody(req), code = String(b.code || "").trim().toUpperCase();
            if (!/^[A-Z0-9_-]{3,32}$/.test(code)) return send(res, 400, { error: "Код: 3–32 латинские буквы, цифры, _ или -." });
            const previous = db.promos[code];
            if (b.action === "delete") delete db.promos[code];
            else {
              const percent = Number(b.percent), allProducts = b.allProducts === true;
              const productIds = [...new Set((Array.isArray(b.productIds) ? b.productIds : [b.productId]).filter(id => id != null && String(id) !== "").map(String))];
              if (!Number.isInteger(percent) || percent < 1 || percent > 99 || (!allProducts && (!productIds.length || productIds.some(id => !shopDb.products.some(p => p && String(p.id) === id && p.active !== false) || !shopStock[id]?.auto)))) return send(res, 400, { error: "Укажите скидку 1–99% и выберите товары с автоматической продажей." });
              db.promos[code] = allProducts ? { allProducts: true, percent } : { productIds, percent };
            }
            if (!flushSave()) { if (previous) db.promos[code] = previous; else delete db.promos[code]; return send(res, 500, { error: "Не удалось сохранить." }); }
            dirty = true; backupSoon();
          }
          return send(res, 200, {
            promos: db.promos,
            products: shopDb.products.filter(p => p && p.active !== false && shopStock[String(p.id)]?.auto).map(p => ({ id: String(p.id), name: p.name })),
            productNames: Object.fromEntries(shopDb.products.filter(Boolean).map(p => [String(p.id), p.name]))
          });
        }

        if (url === "/api/admin/promo-history" && (req.method === "GET" || req.method === "POST")) {
          const u = authUser(req, res); if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          if (req.method === "POST") {
            const b = await readBody(req);
            const entry = db.promoHistory.find(e => e.payload === b.payload);
            if (!entry || !["pending", "unknown"].includes(entry.status)) return send(res, 409, { error: "Блокировка уже снята или оплата подтверждена." });
            if (Date.now() - entry.at < 10 * 60 * 1000) return send(res, 409, { error: "Подождите 10 минут после проверки оплаты." });
            const key = `${entry.userId}:${entry.productId}`, use = db.promoUses[key];
            if (!use || use.payload !== entry.payload) return send(res, 409, { error: "Блокировка уже изменилась. Обновите историю." });
            const oldStatus = entry.status; entry.status = "released"; entry.releasedAt = Date.now(); entry.releasedBy = String(u.id); delete db.promoUses[key];
            if (!flushSave()) { entry.status = oldStatus; delete entry.releasedAt; delete entry.releasedBy; db.promoUses[key] = use; return send(res, 500, { error: "Не удалось сохранить." }); }
            dirty = true; backupSoon();
          }
          const items = db.promoHistory.slice(-200).reverse().map(e => ({
            payload: e.payload, code: e.code, userId: e.userId, productId: e.productId,
            productName: shopDb.products.find(p => String(p.id) === e.productId)?.name || "",
            price: e.price ?? db.promoInvoices[e.payload]?.price, at: e.at, status: e.status,
            paidAt: e.paidAt, releasedAt: e.releasedAt, releasedBy: e.releasedBy
          }));
          return send(res, 200, { items });
        }

        if (req.method === "GET" && ["/api/admin/history", "/api/admin/user"].includes(url)) {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          const params = new URL(req.url, "http://localhost").searchParams;
          if (url === "/api/admin/history") return send(res, 200, adminHistory(params));
          const result = adminUser(params);
          return send(res, result.status, result.body);
        }

        if (url === "/api/admin/managers" && (req.method === "GET" || req.method === "POST")) {
          const u = authUser(req, res); if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          if (req.method === "POST") {
            if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
            const b = await readBody(req), id = String(b.userId || "").trim();
            if (!/^[1-9]\d{0,19}$/.test(id) || id === ADMIN_ID || !Array.isArray(b.permissions) || b.permissions.some(p => !MANAGER_PERMISSIONS.includes(p))) return send(res, 400, { error: "Укажите ID менеджера и допустимые права." });
            const existed = Object.prototype.hasOwnProperty.call(db.managers, id), old = db.managers[id];
            db.managers[id] = [...new Set(b.permissions)];
            if (!flushSave()) { if (existed) db.managers[id] = old; else delete db.managers[id]; return send(res, 500, { error: "Не удалось сохранить." }); }
            dirty = true; backupSoon();
          }
          const ids = new Set([...SHOP_EDITOR_IDS, ...Object.keys(db.managers)]);
          return send(res, 200, { managers: [...ids].filter(id => id !== ADMIN_ID).map(id => ({ userId: id, permissions: permissionsFor({id}), fromEnvironment: SHOP_EDITOR_IDS.has(id) })) });
        }

        // Ссылка для username закрепляется за Telegram ID при первом открытии в боте.
        if (url === "/api/admin/review-invites" && req.method === "POST") {
          const u = authUser(req, res); if (!u) return;
          if (!hasPermission(u, "review_invites")) return send(res, 403, { error: "Нет доступа." });
          if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
          const b = await readBody(req), buyer = reviewInviteBuyer(b.buyer ?? b.userId ?? b.username), product = String(b.product || "").trim();
          if (!buyer || !product || product.length > 120) return send(res, 400, { error: "Укажите @username или Telegram ID покупателя и название товара (до 120 символов)." });
          const token = crypto.randomBytes(16).toString("hex");
          db.reviewInvites[token] = { ...buyer, product, createdAt: Date.now(), createdBy: String(u.id), used: false };
          if (!flushSave()) { delete db.reviewInvites[token]; return send(res, 500, { error: "Не удалось сохранить ссылку." }); }
          dirty = true; backupSoon();
          return send(res, 200, { token });
        }
        if (url === "/api/reviews" && req.method === "GET") {
          if (!authUser(req, res)) return;
          const reviews = db.reviews.filter(r => !r.hidden);
          const average = reviews.length ? reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length : 0;
          return send(res, 200, { count: reviews.length, average, items: reviews.slice(-100).reverse().map(({ name, product, rating, text, at }) => ({ name, product, rating, text, at })) });
        }
        if (url === "/api/admin/reviews" && (req.method === "GET" || req.method === "POST")) {
          const u = authUser(req, res); if (!u) return;
          if (!hasPermission(u, "review_moderation")) return send(res, 403, { error: "Нет доступа." });
          if (req.method === "POST") {
            const b = await readBody(req), review = db.reviews.find(r => r.id === b.id);
            if (!review || typeof b.hidden !== "boolean") return send(res, 400, { error: "Отзыв не найден." });
            const old = review.hidden; review.hidden = b.hidden;
            if (!flushSave()) { review.hidden = old; return send(res, 500, { error: "Не удалось сохранить." }); }
            dirty = true; backupSoon();
          }
          return send(res, 200, { items: db.reviews.slice(-100).reverse().map(({ id, name, product, rating, text, at, hidden }) => ({ id, name, product, rating, text, at, hidden: !!hidden })) });
        }

        if (url === "/api/locker-info" && req.method === "GET") {
          const u = authUser(req, res); if (!u) return;
          if (!canEditShop(u)) return send(res, 403, { error: "Нет доступа к управлению товарами." });
          const token = new URL(req.url, "http://localhost").searchParams.get("token") || "";
          const locker = /^[a-f0-9]{20}$/.test(token) ? shopDb.lockerLinks?.[token] : null;
          if (!locker) return send(res, 404, { error: "Ссылка на шкафчик не найдена." });
          return send(res, 200, { skinCount: locker.skinCount, itemIds: locker.itemIds ?? null });
        }

        // ---------- Каталог магазина ----------

        if (url === "/api/shop-categories" && req.method === "POST") {
          const u = authUser(req, res); if (!u) return;
          if (!canEditShop(u)) return send(res, 403, { error: "Нет доступа к управлению магазином." });
          const b = await readBody(req);
          if (b.action === "setVisibility") {
            const id = String(b.id || "");
            if (id === "stock" || !SHOP_CATEGORIES.some(c => c.id === id)) return send(res, 404, { error: "Вкладка не найдена." });
            if (typeof b.hidden !== "boolean") return send(res, 400, { error: "Укажите, нужно ли скрыть вкладку." });
            const previous = shopDb.hiddenCategoryIds;
            const hidden = new Set(hiddenShopCategories());
            if (b.hidden) hidden.add(id);
            else hidden.delete(id);
            shopDb.hiddenCategoryIds = [...hidden];
            try { saveShop(); } catch { shopDb.hiddenCategoryIds = previous; return send(res, 500, { error: "Не удалось сохранить видимость вкладки." }); }
            return send(res, 200, { categories: shopCategories() });
          }
          if (!Array.isArray(shopDb.categories)) shopDb.categories = [];
          const previous = shopDb.categories.slice();
          if (b.action === "delete") {
            const id = String(b.id || "");
            if (!shopDb.categories.some(c => c.id === id)) return send(res, 404, { error: "Раздел не найден." });
            if (shopDb.products.some(p => p && p.category === id)) return send(res, 400, { error: "Сначала перенесите товары в другой раздел или удалите их." });
            shopDb.categories = shopDb.categories.filter(c => c.id !== id);
          } else if (b.action === "add") {
            const name = String(b.name || "").trim().slice(0, 40), icon = (String(b.icon || "").trim() || "🛍️").slice(0, 16), subtitle = String(b.subtitle || "").trim().slice(0, 60);
            if (!name || !icon) return send(res, 400, { error: "Укажите название и иконку раздела." });
            if (shopDb.categories.length >= 30) return send(res, 400, { error: "Можно добавить не более 30 разделов." });
            shopDb.categories.push({ id: "custom_" + crypto.randomBytes(8).toString("hex"), name, icon, subtitle });
          } else return send(res, 400, { error: "Неизвестное действие." });
          try { saveShop(); } catch { shopDb.categories = previous; return send(res, 500, { error: "Не удалось сохранить разделы." }); }
          return send(res, 200, { categories: shopCategories() });
        }

        if (url === "/api/announcement" && req.method === "GET") {
          if (!authUser(req, res)) return;
          return send(res, 200, { announcement: db.announcement || null });
        }

        if (url === "/api/admin/catalog-preview/prices" && ["GET", "POST"].includes(req.method)) {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Настраивать цены может только владелец." });
          if (req.method === "GET") {
            try {
              return send(res, 200, await catalogPreviewPriceData(new URLSearchParams(req.url.split("?")[1])));
            } catch (error) {
              console.error("Не удалось загрузить группы цен:", error.message);
              return send(res, 502, { error: "Не удалось загрузить цены каталога. Попробуйте обновить список." });
            }
          }
          if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
          const body = await readBody(req);
          let prices;
          try { prices = updateCatalogPrices(currentCatalogPrices(), body.prices); }
          catch (error) { return send(res, 400, { error: error.message }); }
          const previous = shopDb.catalogPreviewPrices;
          shopDb.catalogPreviewPrices = prices;
          try { saveShop(); }
          catch {
            shopDb.catalogPreviewPrices = previous;
            return send(res, 500, { error: "Не удалось сохранить цены." });
          }
          return send(res, 200, { ok: true });
        }

        if (url === "/api/admin/catalog-preview/import" && req.method === "POST") {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          const body = await readBody(req);
          let products;
          try {
            products = normalizeCatalogImport(body);
          } catch (error) {
            return send(res, 400, { error: error.message });
          }
          const previous = shopDb.catalogPreviewImport;
          shopDb.catalogPreviewImport = { products, updatedAt: new Date().toISOString() };
          try {
            saveShop();
          } catch {
            shopDb.catalogPreviewImport = previous;
            return send(res, 500, { error: "Не удалось сохранить каталог." });
          }
          return send(res, 200, { imported: products.length, visible: catalogPreviewItems(products).length });
        }

        const previewLocker = /^\/api\/admin\/catalog-preview\/(account|locker|seasons)\/(\d{1,12})$/.exec(url);
        if (previewLocker && req.method === "GET") {
          const u = authUser(req, res);
          if (!u) return;
          if (!hasPermission(u, CATALOG_PREVIEW_PERMISSION) && !hasPermission(u, SUPPLIER_LINKS_PERMISSION)) return send(res, 403, { error: "Нет доступа к тестовому каталогу." });
          const [, section, productId] = previewLocker;
          try {
            const record = await cachedProductSection(section, productId);
            const data = record.payload;
            if (record.gone || data === null) {
              return send(res, 404, { error: "Аккаунт снят с продажи или продан." });
            }
            const metadata = { updatedAt: record.updated_at, stale: Date.now() - Date.parse(record.updated_at) >= DETAIL_TTL };
            if (section === "account") {
              let emailVerified = emailStatuses[productId] ?? accountEmailVerification(data);
              if (emailVerified === null) {
                emailVerified = await readEpicEmailStatus(productId);
                rememberEmailStatus(productId, emailVerified);
              }
              return send(res, 200, { ...metadata, rows: roboGamesAccountRows(data), emailVerified });
            }
            if (section === "seasons") return send(res, 200, { ...metadata, current: roboGamesCurrentSeason(data), seasons: roboGamesSeasons(data) });
            return send(res, 200, { ...metadata, sections: roboGamesLockerSections(data) });
          } catch (error) {
            console.warn("Не удалось загрузить раздел товара", section, productId, error.message);
            return send(res, 502, { error: "Данные товара временно недоступны. Попробуйте ещё раз." });
          }
        }

        const previewEmail = /^\/api\/admin\/catalog-preview\/email\/(\d{1,12})$/.exec(url);
        if (previewEmail && req.method === "GET") {
          const u = authUser(req, res);
          if (!u) return;
          if (!hasPermission(u, CATALOG_PREVIEW_PERMISSION) && !hasPermission(u, SUPPLIER_LINKS_PERMISSION)) return send(res, 403, { error: "Нет доступа к тестовому каталогу." });
          const productId = previewEmail[1];
          let emailVerified = emailStatuses[productId] ?? null;
          if (emailVerified === null) {
            emailVerified = await readEpicEmailStatus(productId);
            rememberEmailStatus(productId, emailVerified);
          }
          return send(res, 200, { emailVerified });
        }

        // Выкладывает выбранный аккаунт из тестового каталога в магазин (1 шт., со ссылкой на шкафчик).
        if (url === "/api/admin/catalog-preview/publish" && req.method === "POST") {
          const u = authUser(req, res);
          if (!u) return;
          if (!canEditShop(u) || (!hasPermission(u, CATALOG_PREVIEW_PERMISSION) && !hasPermission(u, SUPPLIER_LINKS_PERMISSION))) {
            return send(res, 403, { error: "Нет доступа к управлению магазином." });
          }
          if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
          const b = await readBody(req);
          const supplierId = String(b.id || "");
          if (!/^\d{1,12}$/.test(supplierId)) return send(res, 400, { error: "Не указан аккаунт." });
          if (!shopCategories().some(c => c.id === b.category)) return send(res, 400, { error: "Выберите существующий раздел." });
          const price = String(b.price ?? "").trim().slice(0, 60);
          if (priceKopecks(price) === null) return send(res, 400, { error: "Укажите цену в рублях, от 0,01 до 10 000 ₽." });
          if (shopDb.products.some(p => p && p.active !== false && p.supplierId === supplierId)) {
            return send(res, 409, { error: "Этот аккаунт уже выложен в магазин." });
          }
          const item = await findCatalogItem(supplierId);
          if (!item) return send(res, 404, { error: "Аккаунт не найден в каталоге. Обновите каталог." });
          const name = String(b.name ?? item.name ?? "Аккаунт Fortnite").trim().slice(0, 120);
          if (!name) return send(res, 400, { error: "Укажите название товара." });
          const description = typeof b.description === "string" ? b.description.trim().slice(0, 2000) : "";
          const incomingImages = b.imagesData === undefined ? [] : b.imagesData;
          if (!Array.isArray(incomingImages) || incomingImages.length > 7) {
            return send(res, 400, { error: "Можно загрузить не более 7 фотографий." });
          }
          const decodedImages = [];
          for (const imageData of incomingImages) {
            if (typeof imageData !== "string") return send(res, 400, { error: "Некорректное фото." });
            const match = imageData.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
            if (!match) return send(res, 400, { error: "Фото должно быть JPG, PNG или WEBP." });
            const bytes = Buffer.from(match[2], "base64");
            if (!bytes.length || bytes.length > 3 * 1024 * 1024) {
              return send(res, 400, { error: "Каждое фото — максимум 3 МБ." });
            }
            decodedImages.push({ bytes, mime: "image/" + match[1] });
          }
          let lockerSections;
          try {
            const record = await cachedProductSection("locker", supplierId);
            if (record.gone || !record.payload) return send(res, 404, { error: "Аккаунт снят с продажи или продан." });
            lockerSections = roboGamesLockerSections(record.payload);
          } catch {
            return send(res, 502, { error: "Шкафчик пока не загрузился. Попробуйте ещё раз." });
          }
          const itemIds = [...new Set(lockerSections.flatMap(s => s.items.map(i => i.id.toLowerCase())))]
            .filter(id => /^[a-z0-9_-]{1,160}$/.test(id));
          const skinCount = Math.min(itemIds.length, lockerSections.find(s => s.title === "Скины")?.items.length ?? item.skins);
          let emailVerified = emailStatuses[supplierId] ?? null;
          if (emailVerified === null) {
            emailVerified = await readEpicEmailStatus(supplierId);
            rememberEmailStatus(supplierId, emailVerified);
          }

          if (!shopDb.lockerLinks || typeof shopDb.lockerLinks !== "object") shopDb.lockerLinks = {};
          const accountKey = crypto.createHash("sha256").update("robogames:" + supplierId).digest("hex");
          const token = Object.keys(shopDb.lockerLinks).find(t => shopDb.lockerLinks[t]?.accountKey === accountKey) ||
            crypto.randomBytes(10).toString("hex");
          const previousLocker = shopDb.lockerLinks[token];
          shopDb.lockerLinks[token] = { accountKey, ownerId: String(u.id), itemIds, skinCount };
          const uploadedImages = [];
          try {
            for (const image of decodedImages) uploadedImages.push(await uploadShopImage(image.bytes, image.mime));
          } catch (error) {
            if (previousLocker) shopDb.lockerLinks[token] = previousLocker;
            else delete shopDb.lockerLinks[token];
            console.error("Catalog publish image upload failed:", error.message);
            return send(res, 502, { error: "Не удалось загрузить фотографии. Проверьте настройки Cloudinary и попробуйте ещё раз." });
          }
          const product = {
            id: Date.now() + crypto.randomInt(1, 1000), image: uploadedImages[0] || "", images: uploadedImages, createdAt: Date.now(),
            name,
            description,
            price, quantity: 1, category: b.category, skinCount, lockerToken: token,
            supplierId, supplierUrl: item.supplierUrl, supplierPriceKopecks: item.supplierPriceKopecks, emailVerified,
            active: true, updatedAt: Date.now()
          };
          shopDb.products.push(product);
          try { saveShop(); } catch {
            shopDb.products = shopDb.products.filter(p => p !== product);
            if (previousLocker) shopDb.lockerLinks[token] = previousLocker;
            else delete shopDb.lockerLinks[token];
            return send(res, 500, { error: "Не удалось сохранить товар." });
          }
          try { enqueueRestock(product, 1, 1); }
          catch (e) { console.error("Не удалось сохранить уведомление о пополнении:", e.message); }
          return send(res, 200, { ok: true, productId: product.id });
        }

        if (url === "/api/admin/catalog-preview" && req.method === "GET") {
          const u = authUser(req, res);
          if (!u) return;
          const mode = new URLSearchParams(req.url.split("?")[1]);
          if ((!hasPermission(u, CATALOG_PREVIEW_PERMISSION) && !hasPermission(u, SUPPLIER_LINKS_PERMISSION)) ||
              (!isAdmin(u) && (mode.has("examples") || mode.has("imported")))) {
            return send(res, 403, { error: "Нет доступа к этому каталогу." });
          }
          if (!mode.has("examples") && !mode.has("imported") && !SUPPLIER_CATALOG_URL && !SUPPLIER_CATALOG_FILE &&
              preparedSupplierCatalog) {
            try {
              await sendPreparedSupplierCatalog(res, u, mode);
            } catch (error) {
              if (res.destroyed) return;
              console.error("Не удалось показать сохранённый каталог:", error.message);
              if (res.headersSent) return res.destroy();
              return send(res, 500, { error: "Не удалось прочитать сохранённый каталог." });
            }
            return;
          }
          let html;
          try {
            const imported = mode.get("imported") === "1" ? shopDb.catalogPreviewImport : null;
            let data = mode.get("examples") === "1"
              ? { items: catalogPreviewItems(CATALOG_PREVIEW_EXAMPLES), example: true }
              : mode.get("imported") === "1"
              ? { items: catalogPreviewItems(imported?.products || []), complete: true, updatedAt: imported?.updatedAt }
              : await supplierPreviewData(Math.max(1, Math.min(999999, Number(mode.get("page")) || 1)));
            const prices = currentCatalogPrices();
            const includeLinks = data.roboGames && (isAdmin(u) || hasPermission(u, SUPPLIER_LINKS_PERMISSION));
            const { items: allItems, sourceRevision, fileVersion, ...metadata } = data;
            const items = data.roboGames ? allItems.map(item => ({
              ...item, emailVerified: emailStatuses[item.id] ?? item.emailVerified ?? null
            })) : allItems;
            // A revision of a single page cannot validate the other pages loaded by the browser.
            if (!(metadata.pages > 1)) {
              metadata.revision = catalogDigest([
                sourceRevision || catalogDigest(items), prices, Boolean(includeLinks), Boolean(metadata.example),
                Boolean(metadata.complete), Boolean(metadata.roboGames), Boolean(metadata.preparing), Boolean(metadata.stale)
              ]);
              if (mode.get("format") === "json" && mode.get("revision") === metadata.revision) {
                return send(res, 200, { ...metadata, unchanged: true });
              }
            }
            data = { ...metadata, items: items.map(item => applyCatalogPrice(item, prices)) };
            if (data?.roboGames) {
              if (includeLinks) {
                data = { ...data, supplierLinks: true };
              } else {
                data = { ...data, items: data.items.map(({ supplierUrl, ...item }) => item) };
              }
            }
            if (mode.get("format") === "json") return send(res, 200, data);
            html = await fs.promises.readFile(path.join(__dirname, "catalog-preview.html"), "utf8");
            if (data) html = html.replace(
              '<script type="application/json" id="catalog-data">null</script>',
              () => '<script type="application/json" id="catalog-data">' + JSON.stringify(data).replace(/</g, "\\u003c") + '</script>'
            );
          } catch (error) {
            console.error("Не удалось обновить каталог поставщика:", error.message);
            return send(res, 502, { error: "Не удалось обновить каталог поставщика: " + error.message });
          }
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "private, no-store",
            "Vary": "X-Telegram-Init-Data",
            "X-Content-Type-Options": "nosniff"
          });
          return res.end(html);
        }

        if (url === "/api/product-activity" && req.method === "POST") {
          if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
          const u = verifyInitData(req.headers["x-telegram-init-data"]);
          if (u && permissionsFor(u).length) return send(res, 200, { ok: true });
          if (!u && !sameBrowserOrigin(req)) return send(res, 403, { error: "Неверный источник запроса." });
          const body = await readBody(req);
          const product = shopDb.products.find(p => p && p.active !== false && String(p.id) === String(body?.productId));
          if (!product || !["view", "buy", "locker"].includes(body?.event)) {
            return send(res, 400, { error: "Неверный товар или действие." });
          }
          if (!u && (typeof body.visitorId !== "string" || !/^[a-f0-9]{32}$/.test(body.visitorId))) {
            return send(res, 400, { error: "Не указан посетитель." });
          }
          const visitor = u ? "tg:" + u.id : "browser:" + body.visitorId;
          if (rateLimited("product-activity:" + (u?.id || req.socket.remoteAddress), 120, 60000)) {
            return send(res, 429, { error: "Слишком много запросов." });
          }
          recordProductActivity(product, body.event, visitor);
          return send(res, 200, { ok: true });
        }

        if (url === "/api/shop-products" && req.method === "GET") {
          const u = verifyInitData(req.headers["x-telegram-init-data"]);
          const permissions = u ? permissionsFor(u) : [];
          const products = shopDb.products
            .filter(p => p && p.active !== false)
            .slice()
            .sort((a, b) => Number(b.id) - Number(a.id))
            .map(p => {
              const st = shopStock[String(p.id)];
              const locker = p.lockerToken && shopDb.lockerLinks?.[p.lockerToken];
              const { id, name, description, price, quantity, image, images, category, skinCount, withEmail } = p;
              return {
                id, name, description, quantity, image, images, category, skinCount, withEmail,
                priceKopecks: priceKopecks(price),
                ...(permissions.includes("products") ? { price } : {}),
                ...(locker ? { lockerToken: p.lockerToken, lockerItemIds: locker.itemIds ?? null } : {}),
                ...(u ? { emailNotice: p.emailNotice } : {}),
                ...(st?.auto ? { auto: true, priceStars: Number(st.priceStars) || 0, quantity: stockAvailable(p.id) } : {})
              };
            });
          return send(res, 200, {
            products,
            telegramContact: u?.username ? "@" + u.username : "",
            wallet: u ? bonusWallet(u.id) : null,
            categories: shopCategories(),
            isAdmin: permissions.includes("products"),
            isOwner: Boolean(u && isAdmin(u)),
            permissions
          });
        }

        if (url === "/api/shop-stock" && req.method === "GET") {
          const u = authUser(req, res);
          if (!u) return;
          if (!hasPermission(u, "stock")) return send(res, 403, { error: "Нет доступа к складу." });

          const productId = String(new URL(req.url, "http://localhost").searchParams.get("productId") || "");
          if (!productId) return send(res, 400, { error: "Не указан товар." });

          const st = stockOf(productId);
          return send(res, 200, {
            auto: Boolean(st.auto),
            priceStars: Number(st.priceStars) || 0,
            available: st.items.filter(it => it.status === "available"),
            sold: st.items
              .filter(it => it.status === "sold")
              .slice()
              .sort((a, b) => (b.soldAt || 0) - (a.soldAt || 0))
          });
        }

        if (url === "/api/shop-stock" && req.method === "POST") {
          const u = authUser(req, res);
          if (!u) return;
          if (!hasPermission(u, "stock")) return send(res, 403, { error: "Нет доступа к складу." });

          const b = await readBody(req);
          const productId = String(b.productId || "");
          if (!productId) return send(res, 400, { error: "Не указан товар." });
          const stockProduct = shopDb.products.find(p => p && String(p.id) === productId && p.active !== false);
          if (!stockProduct) return send(res, 404, { error: "Товар не найден." });
          const st = stockOf(productId);

          if (b.action === "config") {
            const auto = Boolean(b.auto);
            const price = Number(b.priceStars);
            if (!Number.isSafeInteger(price) || price < 0 || price > 1000000 || (auto && price === 0)) {
              return send(res, 400, { error: "Укажите целую цену от 1 до 1000000 Stars для авто-выдачи." });
            }
            const wasAuto = st.auto;
            st.auto = auto;
            st.priceStars = price;
            saveShopStock();
            const available = stockAvailable(productId);
            const previousQuantity = stockProduct.category === "random" ? 0 : Number(stockProduct.quantity) || 0;
            if (!wasAuto && auto && available > previousQuantity) {
              try { enqueueRestock(stockProduct, available - previousQuantity, available); }
              catch (e) { console.error("Не удалось сохранить уведомление о пополнении:", e.message); }
            }
            return send(res, 200, { ok: true, auto: st.auto, priceStars: st.priceStars });
          }

          if (b.action === "set-account") {
            if (!["full", "accounts"].includes(stockProduct.category)) return send(res, 400, { error: "Данные аккаунта можно прикрепить только к офферу в разделах «Полный доступ» или «Аккаунты»." });
            const cred = String(b.cred || "").trim();
            if (!cred || cred.length > 2000) return send(res, 400, { error: "Укажите данные аккаунта длиной до 2000 символов." });
            const available = st.items.filter(it => it.status === "available");
            if (available.length > 1) return send(res, 400, { error: "У оффера несколько записей на складе. Удалите лишние записи перед сохранением." });
            if (Object.prototype.hasOwnProperty.call(b, "expectedId") && (available[0]?.id ?? null) !== b.expectedId) return send(res, 409, { error: "Данные оффера изменились или аккаунт уже продан. Обновите данные перед сохранением." });
            const previous = st.items.slice();
            st.items = st.items.filter(it => it.status !== "available");
            st.items.push({ id: Date.now() + crypto.randomInt(1, 100000), cred, status: "available", addedAt: Date.now() });
            try { saveShopStock(); } catch { st.items = previous; return send(res, 500, { error: "Не удалось сохранить данные аккаунта." }); }
            if (st.auto && available.length === 0) {
              try { enqueueRestock(stockProduct, 1, 1); }
              catch (e) { console.error("Не удалось сохранить уведомление о пополнении:", e.message); }
            }
            return send(res, 200, { ok: true });
          }

          if (b.action === "add") {
            if (["full", "accounts"].includes(stockProduct.category)) return send(res, 400, { error: "Для этого раздела сохраните данные одного аккаунта у оффера." });
            const lines = String(b.lines || "")
              .split("\n")
              .map(x => x.trim())
              .filter(Boolean)
              .slice(0, 300);
            if (!lines.length) return send(res, 400, { error: "Добавьте хотя бы одну строку." });
            if (st.items.length + lines.length > 2000) {
              return send(res, 400, { error: "Слишком много записей на складе одного товара." });
            }
            for (const cred of lines) {
              st.items.push({
                id: Date.now() + crypto.randomInt(1, 100000),
                cred: cred.slice(0, 500),
                status: "available",
                addedAt: Date.now()
              });
            }
            saveShopStock();
            if (st.auto) {
              try { enqueueRestock(stockProduct, lines.length, stockAvailable(productId)); }
              catch (e) { console.error("Не удалось сохранить уведомление о пополнении:", e.message); }
            }
            return send(res, 200, { ok: true, added: lines.length, available: stockAvailable(productId) });
          }

          if (b.action === "remove") {
            const id = Number(b.id);
            const before = st.items.length;
            // Проданные записи — это история продаж, их не удаляем.
            st.items = st.items.filter(it => !(Number(it.id) === id && it.status === "available"));
            if (st.items.length === before) return send(res, 404, { error: "Запись не найдена или уже продана." });
            saveShopStock();
            return send(res, 200, { ok: true });
          }

          return send(res, 400, { error: "Неизвестное действие." });
        }

        // ---------- Счёт на покупку рандом-аккаунта (авто-выдача) ----------

        if (url === "/api/admin/purchases" && req.method === "GET") {
          const u = authUser(req, res);
          if (!u) return;
          if (!hasPermission(u, "purchase_archive")) return send(res, 403, { error: "Нет доступа к архиву покупок." });
          const params = new URL(req.url, "http://localhost").searchParams;
          return send(res, 200, purchaseArchive(params));
        }

        if (url === "/api/admin/checkout-contacts" && req.method === "GET") {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          const items = Object.values(db.checkoutContacts).sort((a, b) => b.at - a.at).slice(0, 100);
          return send(res, 200, { items });
        }

        if (url === "/api/shop-checkout" && req.method === "POST") {
          if (backupBlocked) return send(res, 503, { error: "Оплата временно недоступна." });
          const u = verifyInitData(req.headers["x-telegram-init-data"]);
          if (rateLimited("rub-checkout:" + (u?.id || req.socket.remoteAddress), 10, 60000)) {
            return send(res, 429, { error: "Слишком много запросов. Попробуйте позже." });
          }
          const b = await readBody(req);
          const product = shopDb.products.find(p => String(p.id) === String(b?.productId) && p.active !== false);
          if (!product) return send(res, 404, { error: "Товар не найден." });
          const amount = priceKopecks(product.price);
          if (!amount) return send(res, 409, { error: "Для оплаты нужна цена от 0,01 до 10 000 ₽." });
          if (amount !== b?.amount) return send(res, 409, { error: "Цена изменилась. Откройте карточку товара заново." });
          const quantity = shopStock[String(product.id)]?.auto ? stockAvailable(product.id) : Number(product.quantity);
          if (!(quantity > 0)) return send(res, 409, { error: "Товар закончился." });
          const contact = checkoutContact(u, b?.email);
          if (!contact) return send(res, 400, { error: "Укажите корректный email или войдите через Telegram с именем пользователя." });
          if (!saveCheckoutContact(product, u, contact, "Platega", amount)) {
            return send(res, 503, { error: "Не удалось сохранить контакт. Попробуйте позже." });
          }
          return send(res, 200, { amount, available: false, message: "Оплата через Platega пока недоступна. Деньги не списаны." });
        }

        if (url === "/api/shop-invoice" && req.method === "POST") {
          const u = authUser(req, res);
          if (!u) return;
          if (backupBlocked) return send(res, 503, { error: "Оплата временно недоступна, попробуйте позже." });
          if (rateLimited("shopinv:" + u.id, 5, 60000)) {
            return send(res, 429, { error: "Слишком часто. Подождите минуту." });
          }

          const b = await readBody(req);
          const productId = String(b.productId || "");
          const product = shopDb.products.find(p => String(p.id) === productId && p.active !== false);
          if (!product) return send(res, 404, { error: "Товар не найден." });
          if (!priceKopecks(product.price)) return send(res, 409, { error: "Для оплаты нужна цена от 0,01 до 10 000 ₽." });

          const st = shopStock[productId];
          if (!st || !st.auto || !(Number(st.priceStars) > 0)) {
            return send(res, 400, { error: "Для этого товара нет автоматической покупки." });
          }
          if (stockAvailable(productId) <= 0) {
            return send(res, 400, { error: "Товар закончился на складе." });
          }

          let price = Number(st.priceStars);
          const code = String(b.promo || "").trim().toUpperCase();
          if (b.useCoins !== undefined && typeof b.useCoins !== "boolean") return send(res, 400, { error: "Некорректный выбор бонусов." });
          if (code && b.useCoins) return send(res, 400, { error: "Выберите монеты или промокод: скидки не суммируются." });
          if (code) {
            const promo = db.promos[code];
            if (!promoAppliesTo(promo, productId)) return send(res, 400, { error: "Промокод недействителен для этого товара." });
            if (db.promoUses[`${u.id}:${productId}`]) return send(res, 409, { error: "Вы уже использовали промокод для этого товара." });
            price = Math.max(1, Math.ceil(price * (100 - promo.percent) / 100));
          }
          const coins = b.useCoins ? bonusDiscount(u.id, price) : 0;
          if (b.useCoins && !coins) return send(res, 409, { error: "Монет недостаточно или цена слишком мала для скидки. Обновите баланс." });
          if (b.useCoins && (b.bonusCoins !== coins || b.priceStars !== price)) {
            return send(res, 409, { error: "Баланс или цена изменились. Откройте карточку товара заново." });
          }
          const basePrice = price;
          price -= coins;
          const contact = checkoutContact(u, b.email);
          if (!contact) return send(res, 400, { error: "Укажите корректный email или добавьте имя пользователя в Telegram." });
          if (!saveCheckoutContact(product, u, contact, "Stars", price)) {
            return send(res, 503, { error: "Не удалось сохранить контакт. Попробуйте позже." });
          }
          const payload = `${code ? "buypromo" : "buyacc"}:${productId}:${u.id}:${price}:${crypto.randomBytes(6).toString("hex")}`;
          if (coins) {
            db.bonusInvoices[payload] = { userId: String(u.id), productId, basePrice, price, coins,
              status: "created", expiresAt: Date.now() + BONUS_INVOICE_TTL };
            if (!flushSave()) { delete db.bonusInvoices[payload]; return send(res, 500, { error: "Не удалось сохранить бонусный счёт." }); }
            dirty = true; backupSoon();
          }
          if (code) {
            db.promoInvoices[payload] = { userId: String(u.id), productId, price, code };
            if (!flushSave()) { delete db.promoInvoices[payload]; return send(res, 500, { error: "Не удалось сохранить счёт." }); }
            dirty = true; backupSoon();
          }

          try {
            const invoiceUrl = await tgApi("createInvoiceLink", {
              title: String(product.name || "Аккаунт").slice(0, 32),
              description: "Автоматическая выдача данных сразу после оплаты.",
              payload,
              provider_token: "",
              currency: "XTR",
              prices: [{ label: "Покупка", amount: price }]
            });
            return send(res, 200, { invoiceUrl });
          } catch (e) {
            console.error("shop-invoice error:", e.message);
            return send(res, 500, { error: "Ошибка создания счёта: " + e.message });
          }
        }

        if (url === "/api/shop-products" && req.method === "POST") {
          const u = authUser(req, res);
          if (!u) return;
          if (!canEditShop(u)) {
            return send(res, 403, { error: "Нет доступа к управлению магазином." });
          }

          const b = await readBody(req);
          if (b.action === "delete") {
            const id = Number(b.id);
            const before = shopDb.products.length;
            shopDb.products = shopDb.products.filter(p => Number(p.id) !== id);
            if (shopDb.products.length === before) return send(res, 404, { error: "Товар не найден." });
            saveShop();
            return send(res, 200, { ok: true });
          }

          const name = String(b.name || "").trim().slice(0, 120);
          const description = String(b.description || "").trim().slice(0, 2000);
          const price = String(b.price || "").trim().slice(0, 60);
          if (priceKopecks(price) === null) {
            return send(res, 400, { error: "Укажите цену товара в рублях, от 0,01 до 10 000 ₽." });
          }
          const quantity = Math.max(0, Math.min(1000000, Math.floor(Number(b.quantity) || 0)));
          if (!name) return send(res, 400, { error: "Укажите название товара." });

          const existingProduct = shopDb.products.find(p => Number(p.id) === Number(b.id));
          let product = existingProduct ? { ...existingProduct } : null;
          const oldQuantity = product && product.active !== false ? Number(product.quantity) || 0 : 0;
          if (!product) {
            product = { id: Date.now() + crypto.randomInt(1, 1000), image: "", createdAt: Date.now() };
          }
          product.name = name;
          product.description = description;
          if (Object.prototype.hasOwnProperty.call(b, "lockerToken")) {
            const token = String(b.lockerToken || "");
            if (token && (!/^[a-f0-9]{20}$/.test(token) || !shopDb.lockerLinks?.[token])) return send(res, 400, { error: "Ссылка на шкафчик не найдена." });
            if (token) product.lockerToken = token; else delete product.lockerToken;
          }
          if (Object.prototype.hasOwnProperty.call(b, "skinCount")) {
            if (b.skinCount === null) delete product.skinCount;
            else if (!Number.isSafeInteger(b.skinCount) || b.skinCount < 0 || b.skinCount > 1000000) return send(res, 400, { error: "Укажите целое количество скинов от 0 до 1000000." });
            else product.skinCount = b.skinCount;
          }
          product.price = price;
          product.quantity = quantity;
          if (typeof b.withEmail === "boolean") product.withEmail = b.withEmail;
          if (typeof b.emailNotice === "string") product.emailNotice = b.emailNotice.trim().slice(0, 1000);
          // Если клиент раздел не прислал (старая версия страницы), сохраняем прежний.
          if (b.category != null && !shopCategories().some(c => c.id === b.category)) return send(res, 400, { error: "Выберите существующий раздел." });
          product.category = b.category != null ? b.category : (product.category || "stock");
          product.active = true;
          product.updatedAt = Date.now();

          // До 7 фотографий на товар. Старый формат imageData тоже поддерживается.
          const incomingImages = Array.isArray(b.imagesData)
            ? b.imagesData
            : (typeof b.imageData === "string" && b.imageData ? [b.imageData] : []);
          if (incomingImages.length > 7) {
            return send(res, 400, { error: "Можно загрузить не более 7 фотографий." });
          }
          if (incomingImages.length) {
            const decodedImages = [];
            for (const imageData of incomingImages) {
              if (typeof imageData !== "string") return send(res, 400, { error: "Некорректное фото." });
              const match = imageData.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
              if (!match) return send(res, 400, { error: "Фото должно быть JPG, PNG или WEBP." });
              const bytes = Buffer.from(match[2], "base64");
              if (!bytes.length || bytes.length > 3 * 1024 * 1024) return send(res, 400, { error: "Каждое фото — максимум 3 МБ." });
              decodedImages.push({ bytes, mime: `image/${match[1]}` });
            }
            const savedImages = [];
            try {
              for (const img of decodedImages) savedImages.push(await uploadShopImage(img.bytes, img.mime));
            } catch (e) {
              console.error("Cloudinary upload failed:", e.message);
              return send(res, 502, { error: "Не удалось загрузить фотографии в Cloudinary. Проверьте настройки и попробуйте снова." });
            }
            product.images = savedImages;
            product.image = savedImages[0]; // совместимость со старой версией каталога
          } else if (!Array.isArray(product.images) && product.image) {
            product.images = [product.image];
          }

          if (existingProduct) Object.assign(existingProduct, product);
          else shopDb.products.push(product);
          saveShop();
          const autoStock = shopStock[String(product.id)];
          if (!(autoStock && autoStock.auto) && quantity > oldQuantity) {
            try { enqueueRestock(product, quantity - oldQuantity, quantity); }
            catch (e) { console.error("Не удалось сохранить уведомление о пополнении:", e.message); }
          }
          return send(res, 200, { ok: true, product });
        }

        // ---------- Статика ----------

        const icon = /^\/robogames-icons\/([a-f0-9]{64})$/.exec(url);
        if (req.method === "GET" && icon) {
          const saved = (await productCache.read("icon", icon[1]))?.payload;
          if (!saved || !["image/png", "image/jpeg", "image/webp"].includes(saved.mime)) return send(res, 404, { error: "Иконка пока не сохранена." });
          res.writeHead(200, { "Content-Type": saved.mime, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
          return res.end(Buffer.from(saved.base64, "base64"));
        }

        if (
          req.method === "GET"
        ) {
          return serveStatic(
            req,
            res
          );
        }

        res.writeHead(404);
        res.end();

      } catch (e) {

        console.error(e);

        if (!res.headersSent) {

          send(
            res,
            500,
            {
              error:
                "Ошибка сервера."
            }
          );

        }
      }

    }
  );

// ---------- Telegram update ----------

async function handleUpdate(update) {
  const message = update.message;
  const login = /^\/start(?:@\w+)? roulette_login_([0-9a-f]{32})$/.exec(message?.text || "");
  if (login && message.chat?.type === "private" && message.from) {
    if (!await sendBrowserLoginCode(login[1], message.from)) {
      await tgApi("sendMessage", { chat_id: message.chat.id, text: "Запрос входа недействителен. Получите новый код на странице входа." });
    }
    return;
  }

  // Telegram требует ответить
  // на pre_checkout_query
  // в течение 10 секунд

  if (
    update.pre_checkout_query
  ) {

    const q =
      update.pre_checkout_query;

    const acc = parseAccPayload(q.invoice_payload);

    let ok, errorMessage;

    if (acc) {
      const check = isValidAccInvoice(q.from.id, q.currency, q.total_amount, q.invoice_payload, q.id);
      ok = check.ok;
      errorMessage = check.reason === "sold_out"
        ? "Этот товар уже раскупили, оплата отменена."
        : "Неверный счёт";
    } else {
      ok = !backupBlocked && validPaidSpinInvoice(q.from.id, q.currency, q.total_amount, q.invoice_payload);
      errorMessage = "Не удалось подтвердить счёт на прокрутку.";
    }

    await tgApi(
      "answerPreCheckoutQuery",
      ok
        ? {
            pre_checkout_query_id:
              q.id,

            ok: true
          }
        : {
            pre_checkout_query_id:
              q.id,

            ok: false,

            error_message: errorMessage
          }
    );

    return;
  }

  const sp =
    update.message
      ?.successful_payment;

  if (sp) {

    const payload = sp.invoice_payload || "";
    const acc = parseAccPayload(payload);

    if (acc) {
      await deliverAccPurchase(acc, update.message.from, sp.telegram_payment_charge_id);
      return;
    }

    if (validPaidSpinInvoice(update.message.from.id, sp.currency, sp.total_amount, payload)) {
      creditPaidSpin(String(update.message.from.id), sp.telegram_payment_charge_id);
      return;
    }

    // Платёж списан, но ни под один известный вид счёта не подходит —
    // лучше не начислять наугад, а разобраться вручную.
    console.error("successful_payment: неизвестный payload", payload, "user", update.message.from.id);
    if (ADMIN_ID) {
      tgApi("sendMessage", {
        chat_id: ADMIN_ID,
        text: `⚠️ Оплата Stars с неизвестным payload «${payload}» от пользователя ${update.message.from.id}, charge_id: ${sp.telegram_payment_charge_id}. Нужно разобраться вручную.`
      }).catch(() => {});
    }
  }
}

// ---------- Запуск ----------

async function startServer() {
  await restoreSupplierCatalog();
  // Если диск пуст (например, Render пересоздал контейнер) — восстанавливаемся из бэкапа в Telegram.
  if (loadedFrom === "none" && dbIsEmpty()) {
    let r = "error";
    for (const wait of [0, 2000, 5000, 10000]) {
      if (wait) await new Promise(res => setTimeout(res, wait));
      r = await tryRestoreFromTelegram();
      if (r !== "error") break;
    }
    if (r === "error") {
      backupBlocked = "Восстановление из Telegram не удалось: автобэкапы отключены, чтобы не затереть закреплённый бэкап. Перезапустите сервис или сделайте /restore.";
      backupState.error = backupBlocked;
      console.error(backupBlocked);
    }
  }

  server.listen(
  PORT,
  async () => {
    if (!SUPPLIER_CATALOG_URL && !SUPPLIER_CATALOG_FILE) {
      void prepareSupplierCatalog()
        .catch(error => console.warn("Не удалось подготовить сохранённый каталог:", error.message))
        .then(recoverPartialSupplierCatalog)
        .catch(error => console.warn("Не удалось восстановить промежуточный каталог:", error.message))
        .then(warmPreparedProductDetails)
        .catch(error => console.warn("Не удалось поставить сохранённые карточки в очередь:", error.message))
        .finally(refreshRoboGamesIndex);
    }

    console.log(
      "Сервер запущен на порту",
      PORT
    );

    if (
      process.env.OWN_WEBHOOK !== "1"
    ) {

      console.log(
        "Свой вебхук отключён: основной бот передаёт покупки через /internal/shop-deliver."
      );

    } else if (PUBLIC_URL) {

      try {

        await tgApi(
          "setWebhook",
          {
            url:
              `${PUBLIC_URL}/telegram/${WEBHOOK_SECRET}`,

            allowed_updates: [
              "pre_checkout_query",
              "message"
            ]
          }
        );

        console.log(
          "Вебхук установлен:",
          `${PUBLIC_URL}/telegram/***`
        );

      } catch (e) {

        console.error(
          "setWebhook error:",
          e.message
        );

      }

    } else {

      console.warn(
        "PUBLIC_URL не задан: вебхук не установлен, оплата не подтвердится."
      );

    }

  }
);

  if (BACKUP_CHAT_ID) {
    console.log(`Бэкап в Telegram включён: каждые ${BACKUP_MS / 60000} мин при изменениях.`);
    setInterval(() => { doBackup(false); }, BACKUP_MS).unref();
    // первый бэкап через минуту после старта (после восстановления данные не меняются — пропустится)
    setTimeout(() => { doBackup(false); }, 60 * 1000).unref();
  } else {
    console.warn("ADMIN_ID/BACKUP_CHAT_ID не задан: бэкап и автовосстановление через Telegram выключены.");
  }

  setInterval(() => { void sendRestockNotifications(); }, 60 * 1000).unref();
  setTimeout(() => { void sendRestockNotifications(); }, 5000).unref();
  if (SUPPLIER_CATALOG_URL || SUPPLIER_CATALOG_FILE) {
    warmCompleteCatalog();
    setInterval(warmCompleteCatalog, COMPLETE_CATALOG_CACHE_MS).unref();
  }

  if (!process.env.DATA_DIR && !process.env.DATA_FILE) {
    console.warn("DATA_DIR не задан: данные лежат рядом с кодом и пропадут при пересоздании контейнера. Подключите постоянный диск и задайте DATA_DIR либо полагайтесь на бэкап в Telegram.");
  }
}

// При остановке контейнера пытаемся сохранить и отправить свежий бэкап.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    try {
      flushSave();
      await Promise.race([doBackup(true), new Promise(r => setTimeout(r, 6000))]);
    } catch {}
    process.exit(0);
  });
}

startServer();
