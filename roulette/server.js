// Сервер рулетки honestiTG: оплата Telegram Stars + призы + бесплатная прокрутка.
// Без зависимостей, нужен Node.js 18+.
//
// Переменные окружения:
//   BOT_TOKEN       токен бота из @BotFather (обязательно)
//   PUBLIC_URL      публичный https-адрес сервера, например https://roulette.onrender.com (обязательно)
//   WEBHOOK_SECRET  любая случайная строка из букв/цифр (обязательно)
//   PORT            порт (хостинг обычно задаёт сам)
//   DATA_DIR        папка для всех данных (data.json, shop-data.json, product-images).
//                   Если на хостинге есть постоянный диск — укажите путь к нему (например /var/data).
//   DATA_FILE       путь к файлу с данными (по умолчанию DATA_DIR/data.json)
//   ADMIN_ID        Telegram ID админа (рулетка-админка, /admin в боте, куда уходят бэкапы)
//   BACKUP_CHAT_ID  куда слать бэкап данных (по умолчанию ADMIN_ID)
//   BACKUP_MINUTES  как часто делать бэкап в Telegram, если данные менялись (по умолчанию 10)
//   SHOP_EDITOR_IDS Telegram ID людей, которым можно управлять товарами магазина (через запятую)
//   FREE_NOTIFY     0 — не слать уведомления «бесплатная прокрутка снова доступна» (по умолчанию включено)
//   ROULETTE_MINIAPP_URL  адрес Mini App для кнопки в уведомлении (по умолчанию PUBLIC_URL/roulette)
//   STATS_TZ        сдвиг часового пояса для статистики по дням, часы (по умолчанию 3 = МСК)

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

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
const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || "";
const CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || "";
const CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || "";
const BACKUP_CHAT_ID = String(process.env.BACKUP_CHAT_ID || ADMIN_ID || "");
const SHOP_CHANNEL_ID = String(process.env.SHOP_CHANNEL_ID || "@honestistore");
const BACKUP_MS = Math.max(1, Number(process.env.BACKUP_MINUTES || 10)) * 60 * 1000;
const STATS_TZ = Number(process.env.STATS_TZ === undefined ? 3 : process.env.STATS_TZ);
const SPIN_PRICE_DEFAULT = 100;  // стартовая цена, если админ ещё ни разу её не менял
const FREE_MS = 24 * 60 * 60 * 1000;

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
  }
];

// Платные крутки. Сумма шансов: 100.
const PAID_CHANCES = {
  "Пусто": 87.38,
  "10–20 скинов": 10,
  "20–50 скинов": 2.22,
  "100–150 скинов": 0.4
};
const PAID_PRIZES = FREE_PRIZES.map(p => ({
  ...p,
  chance: PAID_CHANCES[p.name] ?? p.chance
}));

// Крутки, выданные админом. Сумма шансов: 100, неуказанные призы не выпадают.
const GIFT_CHANCES = {
  "Пусто": 90,
  "10–20 скинов": 7,
  "20–50 скинов": 3
};
const GIFT_PRIZES = FREE_PRIZES.map(p => ({
  ...p,
  chance: GIFT_CHANCES[p.name] ?? 0
}));

function prizeTable(type) {
  const defaults = { free: FREE_PRIZES, paid: PAID_PRIZES, gift: GIFT_PRIZES }[type];
  const values = db.chances?.[type];
  return defaults.map((p, i) => ({ ...p, ...(db.prizeConfig?.[i] || {}), imageIndex: i, chance: values ? values[i] : p.chance }));
}

function pick(prizes) {
  const roll = crypto.randomInt(0, 10000) / 100;

  let sum = 0;

  for (const p of prizes) {
    sum += p.chance;

    if (roll < sum) {
      return p;
    }
  }

  return prizes[0];
}

// ---------- Хранилище ----------
// Файлы пишутся атомарно (tmp -> rename) и дублируются в .bak.
// Если основной файл повреждён, читаем .bak; битый файл не затирается, а переименовывается.

let db = {
  users: {}
};

// Отдельное постоянное хранилище каталога магазина.
let shopDb = { products: [] };
const SHOP_CATEGORIES = [
  { id: "stock", name: "В наличии", icon: "📦", description: "Конкретные товары с фотографиями и описанием. Откройте карточку, чтобы узнать подробности." },
  { id: "random", name: "Рандом", icon: "🎲", description: "Случайный аккаунт: состав заранее неизвестен. Условия смотрите в описании товара." },
  { id: "full", name: "Полный доступ", icon: "🔑", description: "Аккаунты с полным доступом. Подробности и условия указаны в карточке товара." },
  { id: "accounts", name: "Аккаунты", icon: "👤", subtitle: "без почты", description: "Аккаунты без доступа к почте. Подробности и условия указаны в карточке товара." }
];
function shopCategories() { return [...SHOP_CATEGORIES, ...(Array.isArray(shopDb.categories) ? shopDb.categories : [])]; }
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

let freeNotifyFromNew = false;

// В старой копии может остаться согласие, которое пользователь уже отозвал.
function clearRestoredHistoryConsents(data) {
  for (const d of Object.values(data.users)) delete d.publicHistoryConsent;
}

function normalizeDb(x) {
  if (!x.users || typeof x.users !== "object") x.users = {};
  if (!Array.isArray(x.grants)) x.grants = [];
  if (!x.managers || typeof x.managers !== "object" || Array.isArray(x.managers)) x.managers = {};
  if (!x.reviewInvites || typeof x.reviewInvites !== "object" || Array.isArray(x.reviewInvites)) x.reviewInvites = {};
  if (!Array.isArray(x.reviews)) x.reviews = [];
  if (!x.rouletteStock || typeof x.rouletteStock !== "object" || Array.isArray(x.rouletteStock)) x.rouletteStock = {};
  if (!x.promos || typeof x.promos !== "object") x.promos = {};
  if (!x.promoInvoices || typeof x.promoInvoices !== "object") x.promoInvoices = {};
  if (!x.promoUses || typeof x.promoUses !== "object") x.promoUses = {};
  if (!Array.isArray(x.promoHistory)) {
    x.promoHistory = Object.entries(x.promoUses).map(([key, use]) => {
      const [userId, productId] = key.split(":");
      return { ...use, userId, productId, status: "unknown" };
    });
  }
  if (!x.chances || typeof x.chances !== "object") x.chances = {};
  for (const type of ["free", "paid", "gift"]) {
    const v = x.chances[type];
    if (!Array.isArray(v) || v.length !== FREE_PRIZES.length || v.some(n => !Number.isFinite(n) || n < 0 || n > 100 || Math.abs(Math.round(n * 100) - n * 100) > 1e-7) || Math.abs(v.reduce((a,b) => a+b,0)-100) > 0.000001) delete x.chances[type];
  }
  if (!Array.isArray(x.payLog)) x.payLog = [];
  if (!x.bot || typeof x.bot !== "object") x.bot = {};
  if (!x.bot.users || typeof x.bot.users !== "object") x.bot.users = {};
  if (!x.bot.daily || typeof x.bot.daily !== "object") x.bot.daily = {};
  if (!Array.isArray(x.bot.eids)) x.bot.eids = [];
  // Уведомления «бесплатная крутка снова доступна» действуют только для тех, у кого
  // кулдаун закончился ПОСЛЕ этого момента: так при первом запуске никто не получит лавину сообщений.
  if (!Number.isFinite(x.freeNotifyFrom)) { x.freeNotifyFrom = Date.now(); freeNotifyFromNew = true; }
  // Цену можно менять из админки («🛠 Админ-меню» → «Цена крутки»), без перезапуска сервера.
  x.spinPrice = Math.max(1, Math.min(100000, Math.floor(Number(x.spinPrice) || SPIN_PRICE_DEFAULT)));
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
      history: [],
      payments: []
    };
  }

  const u = db.users[id];
  if (!Array.isArray(u.payments)) u.payments = [];
  if (!Array.isArray(u.history)) u.history = [];
  if (!Number.isFinite(u.paidCredits)) u.paidCredits = 0;
  return u;
}

// Проверка счёта перед оплатой (общая для своего вебхука и для основного бота)
function isValidSpinInvoice(userId, currency, amount, payload) {
  const match = /^spin:(\d+):(?:(\d+):)?([0-9a-f]+)$/.exec(String(payload || ""));
  return Boolean(
    match && match[1] === String(userId) && currency === "XTR" &&
    Number.isSafeInteger(Number(amount)) && Number(amount) > 0 &&
    (match[2] === undefined || Number(match[2]) === Number(amount))
  );
}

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
  const ok =
    currency === "XTR" &&
    String(acc.userId) === String(userId) &&
    Number(amount) === acc.price &&
    Boolean(st && st.auto && acc.price > 0);
  if (!ok) return { ok: false, acc };
  if (stockAvailable(acc.productId) <= 0) {
    return { ok: false, acc, reason: "sold_out" };
  }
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
  item.soldAt = Date.now();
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
        "Сохраните данные сразу — это сообщение больше нигде не продублируется. " +
        "Если что-то не подходит, напишите менеджеру @honestitg." +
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

// ---------- Выдача круток админом ----------

const MAX_GRANT = 100;

// target: числовой Telegram ID или @username.
// count: положительное число выдаёт крутки, отрицательное забирает.
function grantSpins(adminId, target, count) {
  const value = String(target || "").trim();
  const fail = (status, error) => ({ status, body: { error } });

  if (!Number.isInteger(count) || count === 0 || Math.abs(count) > MAX_GRANT) {
    return fail(400, `Количество: целое число от 1 до ${MAX_GRANT} (с минусом, чтобы забрать).`);
  }

  let id;

  if (/^[1-9]\d{0,19}$/.test(value)) {
    id = value;
  } else {
    const username = value.replace(/^@/, "").toLowerCase();

    if (!/^[a-z0-9_]{3,32}$/.test(username)) {
      return fail(400, "Укажите числовой ID или @username.");
    }

    const matches = Object.keys(db.users).filter(
      k => String(db.users[k].username || "").toLowerCase() === username
    );

    if (!matches.length) {
      return fail(404, "Такой @username не найден. Пусть пользователь откроет рулетку, или укажите его числовой ID.");
    }

    // username в Telegram можно передать другому человеку
    if (matches.length > 1) {
      return fail(409, "Этот @username записан у нескольких пользователей. Укажите числовой ID.");
    }

    id = matches[0];
  }

  const known = Object.prototype.hasOwnProperty.call(db.users, id);

  if (!known && count < 0) {
    return fail(404, "Пользователь не найден.");
  }

  const d = user(id);
  const before = d.bonusSpins || 0;
  d.bonusSpins = Math.max(0, before + count);
  const changed = d.bonusSpins - before;

  if (!changed) {
    return fail(409, "У пользователя нет выданных круток.");
  }

  if (!Array.isArray(db.grants)) db.grants = [];

  db.grants.push({
    t: Date.now(),
    adminId: String(adminId),
    userId: id,
    count: changed
  });

  save(true);
  backupSoon(30000);

  return {
    status: 200,
    body: {
      ok: true,
      userId: id,
      name: d.name || "",
      username: d.username || "",
      changed,
      balance: d.bonusSpins,
      // false: по этому ID ещё никто не заходил, возможна опечатка
      known
    }
  };
}

function recentGrants() {
  return (db.grants || [])
    .slice(-20)
    .reverse()
    .map(g => {
      const d = db.users[g.userId] || {};
      return {
        ...g,
        name: d.name || "",
        username: d.username || "",
        balance: d.bonusSpins || 0
      };
    });
}

// Записывает крутку в историю и возвращает приз вместе со временем выпадения.
// Имя и username сохраняются, чтобы админ видел, кто крутил.
function recordSpin(u, type, prize, previousUser) {
  const d = user(u.id), t = Date.now();
  rememberProfile(u);
  const stock = db.rouletteStock[String(prize.imageIndex)] || [];
  const account = prize.imageIndex > 0 ? stock.find(item => item.status === "available") : null;
  if (account) { account.status = "issued"; account.userId = String(u.id); account.issuedAt = t; }
  const entry = { t, type, prize: prize.name, desc: prize.desc, imageIndex: prize.imageIndex,
    ...(account ? { credential: account.credential } : {}) };
  d.history.push(entry);
  if (!flushSave()) {
    db.users[u.id] = previousUser;
    if (account) { account.status = "available"; delete account.userId; delete account.issuedAt; }
    throw new Error("Не удалось сохранить результат. Попробуйте ещё раз.");
  }
  dirty = true; backupSoon(30000);
  return { ...prize, t, delivery: account ? "auto" : "manual" };
}

// Редакторы магазина: ADMIN_ID + Telegram ID из SHOP_EDITOR_IDS (через запятую или пробел).
// Могут добавлять, менять и удалять товары, но не получают доступ к админке рулетки.
const SHOP_EDITOR_IDS = new Set(
  String(process.env.SHOP_EDITOR_IDS || "")
    .split(/[\s,;]+/)
    .filter(x => /^[1-9]\d{0,19}$/.test(x))
);

const MANAGER_PERMISSIONS = ["products", "stock", "review_invites", "review_moderation"];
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

// Все крутки всех пользователей, новые сверху.
function adminHistory(params) {
  const filter = params.get("filter") || "all";
  const query = (params.get("q") || "").trim().replace(/^@/, "").toLowerCase();
  const offset = Math.max(0, Math.floor(Number(params.get("offset")) || 0));
  const LIMIT = 50;

  const all = [];

  for (const [id, d] of Object.entries(db.users)) {
    for (const h of Array.isArray(d.history) ? d.history : []) {
      if (!h) continue;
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
    wins: all.filter(isWin).length,
    paid: all.filter(s => s.type === "paid").length,
    free: all.filter(s => s.type === "free").length,
    gift: all.filter(s => s.type === "gift").length
  };

  const found = all
    .filter(s =>
      filter === "wins" ? isWin(s) :
      ["paid", "free", "gift"].includes(filter) ? s.type === filter :
      true
    )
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

      if (!list.length) return fail(404, "Пользователь не найден. Он должен хотя бы раз открыть рулетку.");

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
  const hist = (Array.isArray(d.history) ? d.history : []).filter(Boolean);
  const isWin = h => Boolean(h.prize && h.prize !== "Пусто");

  const prizes = {};
  for (const h of hist) if (isWin(h)) prizes[h.prize] = (prizes[h.prize] || 0) + 1;

  const found = hist
    .filter(h =>
      filter === "wins" ? isWin(h) :
      filter === "empty" ? !isWin(h) :
      ["paid", "free", "gift"].includes(filter) ? h.type === filter :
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
        lastSpin: hist.length ? Math.max(...hist.map(h => h.t || 0)) : 0,
        bonusSpins: d.bonusSpins || 0,
        paidCredits: d.paidCredits || 0
      },
      stats: {
        total: hist.length,
        wins: hist.filter(isWin).length,
        paid: hist.filter(h => h.type === "paid").length,
        free: hist.filter(h => h.type === "free").length,
        gift: hist.filter(h => h.type === "gift").length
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

// ---------- Общая история круток (видна всем пользователям) ----------
const PUBLIC_HISTORY_CONSENT_VERSION = 1;

function publicNick(name) {
  const clean = String(name || "")
    .replace(/(?:https?:\/\/|www\.)\S+/gi, "")
    .replace(/(?:t|telegram)\.me\/\S*/gi, "")
    .replace(/@[A-Za-z0-9_]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!clean) return "Игрок";

  const chars = Array.from(clean);
  return chars.length > 24 ? chars.slice(0, 24).join("") + "…" : clean;
}

let publicCache = { at: 0, list: [] };

function historyConsent(d) {
  const consent = d.publicHistoryConsent;
  return consent?.version === PUBLIC_HISTORY_CONSENT_VERSION ? consent : null;
}

function historyConsentChoice(d) {
  return historyConsent(d)?.allowed ?? null;
}

function publicSpinList() {
  const now = Date.now();
  if (now - publicCache.at < 5000) return publicCache.list;

  const all = [];

  for (const d of Object.values(db.users)) {
    const consent = historyConsent(d);

    for (const h of Array.isArray(d.history) ? d.history : []) {
      if (!h || !h.t || !h.prize) continue;

      const win = h.prize !== "Пусто";

      all.push({
        t: h.t,
        name: consent?.allowed === true && h.t > consent.at ? consent.name || "Игрок" : "Игрок",
        prize: h.prize,
        desc: win ? (h.desc || "") : "",
        imageIndex: h.imageIndex ?? 0
      });
    }
  }

  all.sort((a, b) => b.t - a.t);
  publicCache = { at: now, list: all };
  return all;
}

function publicHistory(params) {
  const offset = Math.max(0, Math.floor(Number(params.get("offset")) || 0));

  // wins=1: только выигрыши за последние 7 дней (для полоски наверху рулетки)
  if (params.get("wins") === "1") {
    const from = Date.now() - 7 * 24 * 3600e3;
    const limit = Math.min(30, Math.max(1, Math.floor(Number(params.get("limit")) || 10)));
    const wins = publicSpinList().filter(x => x.prize !== "Пусто" && x.t >= from);
    return { total: wins.length, items: wins.slice(0, limit), hasMore: false };
  }

  const LIMIT = 30;
  const list = publicSpinList();

  return {
    total: list.length,
    items: list.slice(offset, offset + LIMIT),
    hasMore: offset + LIMIT < list.length
  };
}

// ---------- Журнал оплат ----------

function logPayment(userId, chargeId, amount) {
  if (!Array.isArray(db.payLog)) db.payLog = [];
  db.payLog.push({
    t: Date.now(),
    userId: String(userId),
    chargeId: chargeId || "",
    amount: Number.isSafeInteger(Number(amount)) && Number(amount) > 0 ? Number(amount) : 0
  });
}

// ---------- События основного бота (старты, проверки шкафчика и т.д.) ----------

const BOT_EVENTS = new Set([
  "start", "check", "check_ok", "check_fail", "shop", "roulette", "order"
]);

function dayKey(t) {
  return new Date(t + STATS_TZ * 3600e3).toISOString().slice(0, 10);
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

  if (kind === "order") {
    if (!Array.isArray(bot.orders)) bot.orders = [];
    const charge = String(b.chargeId || "");
    if (charge && bot.orders.some(o => o.chargeId === charge)) {
      return { status: 200, body: { ok: true, duplicate: true } };
    }
    bot.orders.push({ t, userId: uid, chargeId: charge, amount: Number(b.amount) || 0 });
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
  let paidUnused = 0, bonusOut = 0, withSpins = 0;

  for (const [id, d] of users) {
    const hist = (Array.isArray(d.history) ? d.history : []).filter(Boolean);
    paidUnused += d.paidCredits || 0;
    bonusOut += d.bonusSpins || 0;
    if (hist.length) withSpins++;

    let wins = 0;
    for (const h of hist) {
      spins.push({ id, t: h.t, type: h.type, prize: h.prize });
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
      paid: hist.filter(h => h.type === "paid").length,
      first: firstT,
      last: lastT
    });
  }

  const cnt = (arr, from) => arr.filter(x => x.t >= from).length;
  const period = from => ({
    spins: cnt(spins, from),
    paid: spins.filter(x => x.t >= from && x.type === "paid").length,
    free: spins.filter(x => x.t >= from && x.type === "free").length,
    gift: spins.filter(x => x.t >= from && x.type === "gift").length,
    wins: spins.filter(x => x.t >= from && x.prize && x.prize !== "Пусто").length,
    newUsers: perUser.filter(u => u.first && u.first >= from).length,
    active: new Set(spins.filter(x => x.t >= from).map(x => x.id)).size,
    stars: db.payLog.filter(p => p.t >= from).reduce((a, p) => a + (p.amount || 0), 0),
    payments: db.payLog.filter(p => p.t >= from).length
  });

  const totalPayments = Object.values(db.users).reduce((a, d) => a + (d.payments || []).length, 0);
  const totalWins = spins.filter(x => x.prize && x.prize !== "Пусто").length;

  // последние 7 дней по дням
  const series = [];
  for (let i = 6; i >= 0; i--) {
    const from = startOfToday - i * DAY;
    const to = from + DAY;
    const day = spins.filter(x => x.t >= from && x.t < to);
    series.push({
      day: dayKey(from + 1),
      spins: day.length,
      paid: day.filter(x => x.type === "paid").length,
      stars: db.payLog.filter(p => p.t >= from && p.t < to).reduce((a, p) => a + (p.amount || 0), 0)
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
    const r = { start: 0, check: 0, check_ok: 0, check_fail: 0, shop: 0, roulette: 0, order: 0 };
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
  const orders = Array.isArray(bot.orders) ? bot.orders : [];

  const lastBackup = backupState;

  return {
    generatedAt: now,
    tz: STATS_TZ,
    roulette: {
      users: users.length,
      withSpins,
      totalSpins: spins.length,
      byType: {
        paid: spins.filter(x => x.type === "paid").length,
        free: spins.filter(x => x.type === "free").length,
        gift: spins.filter(x => x.type === "gift").length
      },
      wins: totalWins,
      winRate: spins.length ? totalWins / spins.length : 0,
      payments: totalPayments,
      stars: db.payLog.reduce((a, p) => a + (Number(p.amount) || 0), 0),
      paidUnused,
      bonusOutstanding: bonusOut,
      grantsTotal: db.grants.reduce((a, g) => a + (g.count > 0 ? g.count : 0), 0),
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
      month: botPeriod(since(30)),
      orders: { count: orders.length, stars: orders.reduce((a, o) => a + (o.amount || 0), 0) }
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
    images,
    imagesSkipped: skipped
  };
}

async function tgUpload(method, fields, fileField, fileName, buffer) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  form.append(fileField, new Blob([buffer], { type: "application/json" }), fileName);

  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    body: form
  });
  const data = await r.json().catch(() => ({}));
  if (!data.ok) throw new Error(`${method}: ${data.description || r.status}`);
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
  publicCache.at = 0;
  shopDb = snap.shop && Array.isArray(snap.shop.products) ? snap.shop : { products: [] };
  shopStock = snap.stock && typeof snap.stock === "object" ? snap.stock : {};

  save(true);
  try { writeAtomic(SHOP_DATA_FILE, JSON.stringify(shopDb, null, 2)); } catch (e) { console.error(e.message); }
  try { writeAtomic(SHOP_STOCK_FILE, JSON.stringify(shopStock, null, 2)); } catch (e) { console.error(e.message); }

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
    throw new Error(
      `${method}: ${data.description || r.status}`
    );
  }

  return data.result;
}

// Очередь хранится в каталоге магазина и входит в существующий бэкап Telegram.
let restockSending = false;
function enqueueRestock(product, added, available) {
  if (!Array.isArray(shopDb.restockNotifications)) shopDb.restockNotifications = [];
  shopDb.restockNotifications.push({
    id: crypto.randomUUID(), productId: String(product.id), name: String(product.name || "Аккаунт").slice(0, 120),
    category: product.category === "random" ? "random" : "stock",
    added, available
  });
  saveShop();
  void sendRestockNotifications();
}

async function sendRestockNotifications() {
  if (restockSending) return;
  restockSending = true;
  try {
    while (Array.isArray(shopDb.restockNotifications) && shopDb.restockNotifications.length) {
      const item = shopDb.restockNotifications[0];
      const section = item.category === "random" ? "🎲 Рандом-аккаунты" : "📦 Аккаунты в наличии";
      await tgApi("sendMessage", {
        chat_id: SHOP_CHANNEL_ID,
        text: `🛍 Пополнение магазина!\n\n${section}\n${item.name}\nДобавлено: ${item.added}\nДоступно на момент пополнения: ${item.available}\n\nОткрывай раздел «Наличие магазина» в нашем боте.`,
        ...(/^\d+$/.test(String(item.productId || "")) ? {
          reply_markup: { inline_keyboard: [[{ text: "🛒 Открыть товар", url: `https://t.me/HonestiStore_bot/shop?startapp=p_${item.productId}` }]] }
        } : {})
      });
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
const BROWSER_ROULETTE_ROUTES = new Set([
  "/api/free-status", "/api/free-spin", "/api/gift-spin", "/api/create-invoice", "/api/spin",
  "/api/inventory", "/api/public-history", "/api/public-history/consent", "/api/reviews", "/api/weather", "/api/announcement"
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
      text: `Код входа в рулетку: ${login.code}\n\nВведите его на странице рулетки в том браузере, где начали вход. Никому не пересылайте код.`
    }, AbortSignal.timeout(10000));
    return true;
  } catch {
    login.sentAt = 0;
    throw new Error("Не удалось отправить код входа через Telegram.");
  }
}

async function handleBrowserLogin(req, res, url) {
  if (!sameBrowserOrigin(req)) return send(res, 403, { error: "Откройте страницу рулетки и повторите вход." });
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

function authUser(req, res) {

  let u = verifyInitData(
    req.headers["x-telegram-init-data"]
  );
  if (!u && BROWSER_ROULETTE_ROUTES.has(req.url.split("?")[0]) &&
      (req.method === "GET" || sameBrowserOrigin(req))) u = browserUser(req);

  if (!u) {

    send(
      res,
      401,
      {
        error:
          "Войдите через Telegram или откройте рулетку внутри Telegram."
      }
    );

    return null;
  }

  return u;
}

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

function serveLegalDocument(res, kind) {
  const document = db.legalDocuments?.[kind];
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
<main><h1>${title}</h1><div class="document-text">${body}</div>${source}</main></html>`);
}

// ---------- Статика ----------

const MIME = {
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
  if (p === "/" || p === "") p = "/index.html";
  if (p === "/reviews" || p === "/assets/reviews.html") p = "/reviews.html";

  let root, rel;

  if (["/index.html", "/shop.html", "/reviews.html"].includes(p)) {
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
    root = path.resolve(__dirname);
    rel = "/index.html";
  }

  const file = path.resolve(root, "." + rel);
  const ext = path.extname(file).toLowerCase();
  const contentType = p === "/assets/legal-links.js" ? "text/javascript; charset=utf-8" : MIME[ext];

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
      ...(ext === ".html" ? { "Cache-Control": "no-store" } : {}),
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
            /^\/roulette(?=\/|\?|$)/,
            ""
          ) || "/";

        const url =
          req.url.split("?")[0];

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
            ok: parseAccPayload(b.payload) ? isValidAccInvoice(b.userId, b.currency, b.totalAmount, b.payload, b.queryId).ok : isValidSpinInvoice(b.userId, b.currency, b.totalAmount, b.payload)
          });
        }

        // ---------- Подтверждение оплаты от основного бота ----------

        if (
          req.method === "POST" &&
          url === "/internal/payment"
        ) {

          if (
            !internalOk(req)
          ) {
            return send(
              res,
              403,
              {
                error:
                  "forbidden"
              }
            );
          }

          const b =
            await readBody(req);

          if (!/^[1-9]\d{0,19}$/.test(String(b.userId || ""))) {
            return send(res, 400, { error: "bad userId" });
          }

          // Без chargeId дедупликации нет — такой платёж принять нельзя.
          if (typeof b.chargeId !== "string" || !b.chargeId || b.chargeId.length > 512) {
            return send(res, 400, { error: "chargeId required" });
          }

          const d =
            user(b.userId);

          // База не восстановлена после перезапуска: не принимаем оплату,
          // бот оставит её в очереди и повторит позже.
          if (backupBlocked) {
            return send(res, 503, { error: "storage not ready" });
          }

          if (
            b.chargeId &&
            d.payments.includes(
              b.chargeId
            )
          ) {
            // подтверждаем только то, что реально записано на диск
            if (!flushSave()) return send(res, 500, { error: "save failed" });
            return send(
              res,
              200,
              {
                ok: true,
                duplicate: true
              }
            );
          }

          if (b.chargeId) {
            d.payments.push(
              b.chargeId
            );
          }

          d.paidCredits++;
          logPayment(b.userId, b.chargeId, b.amount);

          const saved = flushSave();
          dirty = true;
          backupSoon();

          // не 200: бот повторит, повтор не начислит вторую крутку
          if (!saved) return send(res, 500, { error: "save failed" });

          return send(
            res,
            200,
            {
              ok: true
            }
          );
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

        if (url.startsWith("/internal/") && url !== "/internal/payment" && url !== "/internal/precheckout" && url !== "/internal/shop-deliver") {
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
            return send(res, 200, { allowed: isAdmin({ id }) || permissionsFor({ id }).length > 0 });
          }

          if (url === "/internal/locker-share" && req.method === "POST") {
            if (backupBlocked) return send(res, 503, { error: "storage not ready" });
            const b = await readBody(req), id = String(b?.userId || "");
            if (!/^[1-9]\d{0,19}$/.test(id) || !(isAdmin({ id }) || permissionsFor({ id }).length > 0)) return send(res, 403, { error: "Нет доступа." });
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

          // зачисленные платежи (для сверки с Telegram)
          if (req.method === "GET" && url === "/internal/charges") {
            if (backupBlocked) return send(res, 503, { error: "storage not ready" });
            return send(res, 200, {
              charges: Object.values(db.users).flatMap(d => d.payments || [])
            });
          }

          if (url === "/internal/reviews" && req.method === "POST") {
            if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
            const b = await readBody(req), token = String(b.token || ""), userId = String(b.userId || "");
            if (!/^[0-9a-f]{32}$/.test(token) || !/^[1-9]\d{0,19}$/.test(userId)) return send(res, 400, { error: "Недействительная ссылка." });
            const invite = db.reviewInvites[token];
            if (!invite || invite.userId !== userId) return send(res, 403, { error: "Эта ссылка предназначена другому покупателю или недействительна." });
            if (b.action === "check") {
              if (invite.used) return send(res, 409, { error: "По этой ссылке отзыв уже оставлен." });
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
            db.reviews.push(review); invite.used = true; invite.reviewId = review.id;
            if (!flushSave()) { db.reviews.pop(); invite.used = false; delete invite.reviewId; return send(res, 500, { error: "Не удалось сохранить отзыв." }); }
            dirty = true; backupSoon(); return send(res, 200, { ok: true });
          }

          // статистика для /admin
          if (req.method === "GET" && url === "/internal/stats") {
            return send(res, 200, computeStats());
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
            return send(res, 200, await processFreeNotifications());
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

        // ---------- Создание счёта ----------

        if (
          req.method === "POST" &&
          url ===
            "/api/create-invoice"
        ) {

          const u =
            authUser(req, res);

          if (!u) return;

          if (backupBlocked) {
            return send(res, 503, { error: "Оплата временно недоступна, попробуйте позже." });
          }

          if (rateLimited("inv:" + u.id, 5, 60000)) {
            return send(res, 429, { error: "Слишком часто. Подождите минуту." });
          }

          const price = db.spinPrice;
          const payload =
            `spin:${u.id}:${price}:${crypto.randomBytes(6).toString("hex")}`;

          try {

            const invoiceUrl =
              await tgApi(
                "createInvoiceLink",
                {
                  title:
                    "Прокрутка рулетки",

                  description:
                    "Одна прокрутка рулетки honestiTG",

                  payload,

                  provider_token: "",

                  currency: "XTR",

                  prices: [
                    {
                      label:
                        "Прокрутка",

                      amount:
                        price
                    }
                  ]
                }
              );

            return send(
              res,
              200,
              {
                invoiceUrl
              }
            );

          } catch (e) {

            console.error(
              e.message
            );

            return send(
              res,
              500,
              {
                error:
                  "Ошибка создания счёта: " +
                  e.message
              }
            );
          }
        }

        // ---------- Платная прокрутка ----------

        if (
          req.method === "POST" &&
          url === "/api/spin"
        ) {

          const u =
            authUser(req, res);

          if (!u) return;
          if (backupBlocked) return send(res, 503, { error: "Прокрутка временно недоступна." });

          const d =
            user(u.id);

          if (
            d.paidCredits <= 0
          ) {

            return send(
              res,
              409,
              {
                error:
                  "Оплата ещё не подтверждена."
              }
            );
          }

          const previousUser = structuredClone(d);
          d.paidCredits--;

          const prize =
            pick(prizeTable("paid"));

          return send(
            res,
            200,
            recordSpin(u, "paid", prize, previousUser)
          );
        }

        // ---------- ИНВЕНТАРЬ ----------

        if (
          req.method === "GET" &&
          url === "/api/inventory"
        ) {

          const u =
            authUser(req, res);

          if (!u) return;

          const d =
            user(u.id);

          const allPrizes = [
            ...FREE_PRIZES,
            ...PAID_PRIZES
          ];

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
                  item &&
                  item.prize &&
                  item.prize !==
                    "Пусто"
              )
              .slice()
              .reverse()
              .map(item => {

                const prize =
                  allPrizes.find(
                    p =>
                      p.name ===
                      item.prize
                  );

                return {
                  t: item.t,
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

        // ---------- Прокрутка, выданная админом ----------

        if (
          req.method === "POST" &&
          url === "/api/gift-spin"
        ) {

          const u =
            authUser(req, res);

          if (!u) return;
          if (backupBlocked) return send(res, 503, { error: "Прокрутка временно недоступна." });

          const d =
            user(u.id);

          if (!(d.bonusSpins > 0)) {
            return send(res, 409, {
              error: "У вас нет выданных круток.",
              bonusSpins: 0
            });
          }

          const previousUser = structuredClone(d);
          d.bonusSpins--;

          // выданная крутка разыгрывается по своей таблице
          const prize =
            recordSpin(u, "gift", pick(prizeTable("gift")), previousUser);

          return send(res, 200, {
            ...prize,
            bonusSpins: d.bonusSpins
          });
        }

        // ---------- Админ: выдача круток ----------

        if (url === "/api/admin/grant" && (req.method === "GET" || req.method === "POST")) {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });

          if (req.method === "GET") {
            return send(res, 200, { grants: recentGrants() });
          }

          const b = await readBody(req);
          const result = grantSpins(u.id, b.target, Number(b.count));
          return send(res, result.status, result.body);
        }

        // ---------- Статус бесплатной прокрутки ----------

        if (
          req.method === "GET" &&
          url ===
            "/api/free-status"
        ) {

          const u =
            authUser(req, res);

          if (!u) return;

          if (rememberProfile(u)) save();

          const left =
            Math.max(
              0,

              FREE_MS -
                (
                  Date.now() -
                  user(u.id)
                    .lastFree
                )
            );

          return send(
            res,
            200,
            {
              msLeft:
                left,

              isAdmin:
                !u.browserLogin && isAdmin(u),

              browserLogin: Boolean(u.browserLogin),
              publicHistoryConsent: historyConsentChoice(user(u.id)),

              bonusSpins:
                user(u.id).bonusSpins || 0,

              paidCredits:
                user(u.id).paidCredits || 0,

              spinPrice:
                db.spinPrice
            }
          );
        }

        if (url === "/api/weather" && req.method === "GET") {
          if (!authUser(req, res)) return;
          const modes = ["snow", "blizzard", "clear", "rain"];
          const mode = modes.includes(db.weatherMode) ? db.weatherMode : "auto";
          const period = 2 * 60 * 60 * 1000;
          return send(res, 200, { mode, weather: mode === "auto" ? modes[Math.floor(Date.now() / period) % modes.length] : mode, nextChange: mode === "auto" ? (Math.floor(Date.now() / period) + 1) * period : null });
        }
        if (url === "/api/admin/legal-documents" && (req.method === "GET" || req.method === "POST")) {
          const u = authUser(req, res); if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          if (req.method === "GET") return send(res, 200, db.legalDocuments || {});

          req.setEncoding("utf8");
          const body = await readBody(req);
          if (!body || !["terms", "privacy"].includes(body.kind) || typeof body.text !== "string" || typeof body.url !== "string" || body.text.length > 30000 || body.url.length > 2000) {
            return send(res, 400, { error: "Проверьте текст и ссылку." });
          }
          const text = body.text.trim(), rawUrl = body.url.trim(), destination = legalUrl(rawUrl);
          if (rawUrl && (!destination || destination.length > 2000)) {
            return send(res, 400, { error: "Укажите полную ссылку, начинающуюся с https:// или http://." });
          }
          const previous = db.legalDocuments;
          const document = { text, url: destination };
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
          if (!["auto", "snow", "blizzard", "clear", "rain"].includes(b.mode)) return send(res, 400, { error: "Неизвестная погода." });
          const old = db.weatherMode; db.weatherMode = b.mode;
          if (!flushSave()) { if (old === undefined) delete db.weatherMode; else db.weatherMode = old; return send(res, 500, { error: "Не удалось сохранить." }); }
          dirty = true; backupSoon();
          return send(res, 200, { ok: true });
        }

        if (url === "/api/prize-photos" && req.method === "GET") {
          return send(res, 200, { photos: FREE_PRIZES.map((p, i) => db.prizeConfig?.[i]?.image || `/assets/fortnite-${i + 1}.jpg`) });
        }

        if (url === "/api/admin/prizes" && (req.method === "GET" || req.method === "POST")) {
          const u = authUser(req, res); if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          if (req.method === "POST") {
            const b = await readBody(req), i = b.index;
            if (!Number.isInteger(i) || i < 0 || i >= FREE_PRIZES.length) return send(res, 400, { error: "Неизвестная награда." });
            const name = typeof b.name === "string" ? b.name.trim() : "", desc = typeof b.desc === "string" ? b.desc.trim() : "";
            if (!name || name.length > 120 || desc.length > 300) return send(res, 400, { error: "Укажите название до 120 и описание до 300 символов." });
            if ((i === 0 && name !== "Пусто") || (i !== 0 && name.toLowerCase() === "пусто")) return send(res, 400, { error: "Название «Пусто» закреплено за результатом без приза." });
            if (prizeTable("free").some((p, n) => n !== i && p.name.toLocaleLowerCase("ru") === name.toLocaleLowerCase("ru"))) return send(res, 400, { error: "Названия наград должны отличаться." });
            const prior = db.prizeConfig?.[i] || {}, next = { name, desc, ...(prior.image ? { image: prior.image } : {}) };
            if (b.imageData) {
              const m = typeof b.imageData === "string" && b.imageData.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
              if (!m) return send(res, 400, { error: "Фото должно быть JPG, PNG или WEBP." });
              const bytes = Buffer.from(m[2], "base64");
              if (!bytes.length || bytes.length > 3 * 1024 * 1024) return send(res, 400, { error: "Фото должно быть не больше 3 МБ." });
              try { next.image = await uploadShopImage(bytes, `image/${m[1]}`); }
              catch (e) { return send(res, 502, { error: e.message || "Не удалось загрузить фото." }); }
            }
            const old = db.prizeConfig; db.prizeConfig = { ...(old || {}), [i]: next };
            if (!flushSave()) { if (old === undefined) delete db.prizeConfig; else db.prizeConfig = old; return send(res, 500, { error: "Не удалось сохранить награду." }); }
            dirty = true; backupSoon();
          }
          return send(res, 200, { prizes: prizeTable("free").map((p, i) => ({ name:p.name, desc:p.desc, image:db.prizeConfig?.[i]?.image || `/assets/fortnite-${i + 1}.jpg` })) });
        }

        if (url === "/api/admin/chances" && (req.method === "GET" || req.method === "POST")) {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          if (req.method === "POST") {
            const b = await readBody(req), v = b.values;
            if (!["free", "paid", "gift"].includes(b.type) || !Array.isArray(v) || v.length !== FREE_PRIZES.length || v.some(n => typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 100 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-7) || Math.abs(v.reduce((a,c) => a+c, 0) - 100) > 1e-7) return send(res, 400, { error: "Укажите шансы от 0 до 100 с точностью до 0,01%; сумма должна быть 100%." });
            const old = db.chances[b.type]; db.chances[b.type] = v;
            if (!flushSave()) { if (old) db.chances[b.type] = old; else delete db.chances[b.type]; return send(res, 500, { error: "Не удалось сохранить." }); }
            dirty = true; backupSoon();
          }
          return send(res, 200, { prizes: prizeTable("free").map(p => p.name), chances: Object.fromEntries(["free", "paid", "gift"].map(t => [t, prizeTable(t).map(p => p.chance)])) });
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

        // ---------- Админ: изменить цену платной крутки ----------

        if (req.method === "POST" && url === "/api/admin/spin-price") {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });

          const b = await readBody(req);
          const price = Math.floor(Number(b.price));

          if (!(price >= 1) || price > 100000) {
            return send(res, 400, { error: "Цена должна быть от 1 до 100000 ⭐." });
          }

          db.spinPrice = price;
          save(true);
          backupSoon();

          return send(res, 200, { ok: true, spinPrice: db.spinPrice });
        }

        // ---------- Админ: история круток ----------

        if (
          req.method === "GET" &&
          url === "/api/admin/history"
        ) {

          const u =
            authUser(req, res);

          if (!u) return;

          if (!isAdmin(u)) {
            return send(res, 403, { error: "Нет доступа." });
          }

          return send(
            res,
            200,
            adminHistory(
              new URL(req.url, "http://localhost").searchParams
            )
          );
        }

        // ---------- Админ: история одного пользователя ----------

        if (
          req.method === "GET" &&
          url === "/api/admin/user"
        ) {
          const u = authUser(req, res);
          if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });

          const result = adminUser(new URL(req.url, "http://localhost").searchParams);
          return send(res, result.status, result.body);
        }

        // ---------- Бесплатная прокрутка ----------

        if (
          req.method === "POST" &&
          url ===
            "/api/free-spin"
        ) {

          const u =
            authUser(req, res);

          if (!u) return;
          if (backupBlocked) return send(res, 503, { error: "Прокрутка временно недоступна." });

          const d =
            user(u.id);

          const left =
            Math.max(
              0,

              FREE_MS -
                (
                  Date.now() -
                  d.lastFree
                )
            );

          if (left > 0) {

            return send(
              res,
              429,
              {
                error:
                  "Бесплатная прокрутка уже использована.",

                msLeft:
                  left
              }
            );
          }

          const previousUser = structuredClone(d);
          d.lastFree =
            Date.now();

          const prize =
            pick(prizeTable("free"));

          return send(
            res,
            200,
            recordSpin(u, "free", prize, previousUser)
          );
        }

        if (req.method === "POST" && url === "/api/public-history/consent") {
          const u = authUser(req, res);
          if (!u) return;

          const body = await readBody(req);
          if (typeof body?.allowed !== "boolean" ||
              (body.allowed && body.version !== PUBLIC_HISTORY_CONSENT_VERSION)) {
            return send(res, 400, { error: "Обновите страницу и попробуйте ещё раз." });
          }

          const d = user(u.id);
          if (historyConsentChoice(d) === body.allowed) return send(res, 200, { allowed: body.allowed });

          const previous = d.publicHistoryConsent;
          const profileName = [u.first_name, u.last_name].filter(Boolean).join(" ");
          d.publicHistoryConsent = {
            allowed: body.allowed,
            at: Date.now(),
            version: PUBLIC_HISTORY_CONSENT_VERSION,
            ...(body.allowed ? { name: publicNick(profileName) } : {})
          };
          if (!flushSave()) {
            if (previous === undefined) delete d.publicHistoryConsent;
            else d.publicHistoryConsent = previous;
            return send(res, 500, { error: "Не удалось сохранить выбор. Попробуйте ещё раз." });
          }

          publicCache.at = 0;
          dirty = true;
          backupSoon();
          return send(res, 200, { allowed: body.allowed });
        }

        // ---------- Общая история круток ----------

        if (req.method === "GET" && url === "/api/public-history") {
          const u = authUser(req, res);
          if (!u) return;

          if (rateLimited("ph:" + u.id, 30, 60000)) {
            return send(res, 429, { error: "Слишком часто. Подождите минуту." });
          }

          return send(
            res,
            200,
            publicHistory(new URL(req.url, "http://localhost").searchParams)
          );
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

        // Ссылки выдаются только администратору; подтверждение привязано к Telegram ID.
        if (url === "/api/admin/review-invites" && req.method === "POST") {
          const u = authUser(req, res); if (!u) return;
          if (!hasPermission(u, "review_invites")) return send(res, 403, { error: "Нет доступа." });
          if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
          const b = await readBody(req), userId = String(b.userId || "").trim(), product = String(b.product || "").trim();
          if (!/^[1-9]\d{0,19}$/.test(userId) || !product || product.length > 120) return send(res, 400, { error: "Укажите числовой Telegram ID покупателя и название товара (до 120 символов)." });
          const token = crypto.randomBytes(16).toString("hex");
          db.reviewInvites[token] = { userId, product, createdAt: Date.now(), createdBy: String(u.id), used: false };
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
                id, name, description, price, quantity, image, images, category, skinCount, withEmail,
                ...(locker ? { lockerToken: p.lockerToken, lockerItemIds: locker.itemIds ?? null } : {}),
                ...(u ? { emailNotice: p.emailNotice } : {}),
                ...(st?.auto ? { auto: true, priceStars: Number(st.priceStars) || 0, quantity: stockAvailable(p.id) } : {})
              };
            });
          return send(res, 200, {
            products,
            categories: shopCategories(),
            isAdmin: permissions.includes("products"),
            isOwner: Boolean(u && isAdmin(u)),
            permissions
          });
        }

        // Отдельный склад призов рулетки; содержимое доступно только администратору.
        if (url === "/api/admin/roulette-stock" && (req.method === "GET" || req.method === "POST")) {
          const u = authUser(req, res); if (!u) return;
          if (!isAdmin(u)) return send(res, 403, { error: "Нет доступа." });
          if (req.method === "GET") return send(res, 200, { prizes: prizeTable("free").slice(1).map(p => ({ index: p.imageIndex, name: p.name, items: (db.rouletteStock[String(p.imageIndex)] || []).filter(x => x.status === "available").map(({id, credential}) => ({id, credential})) })) });
          if (backupBlocked) return send(res, 503, { error: "Хранилище временно недоступно." });
          const b = await readBody(req), index = Number(b.index);
          if (!Number.isInteger(index) || index < 1 || index >= FREE_PRIZES.length) return send(res, 400, { error: "Награда не найдена." });
          const key = String(index), previous = structuredClone(db.rouletteStock[key] || []);
          const items = db.rouletteStock[key] = previous.slice();
          if (b.action === "add") {
            const lines = String(b.lines || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean);
            if (!lines.length || lines.length > 300 || lines.some(x => x.length > 2000) || items.length + lines.length > 5000) return send(res, 400, { error: "Укажите от 1 до 300 строк, каждая до 2000 символов." });
            for (const credential of lines) items.push({ id: crypto.randomBytes(16).toString("hex"), credential, status: "available" });
          } else if (b.action === "remove") {
            const n = items.findIndex(x => x.id === b.id && x.status === "available");
            if (n < 0) return send(res, 404, { error: "Запись не найдена или уже выдана." });
            items.splice(n, 1);
          } else return send(res, 400, { error: "Неизвестное действие." });
          if (!flushSave()) { db.rouletteStock[key] = previous; return send(res, 500, { error: "Не удалось сохранить склад." }); }
          dirty = true; backupSoon(30000); return send(res, 200, { ok: true });
        }

        // ---------- Склад аккаунтов для авто-выдачи (только админ/редактор) ----------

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
            const product = shopDb.products.find(p => String(p.id) === productId && p.active !== false);
            if (!wasAuto && auto && product && product.category === "random" && stockAvailable(productId) > 0) {
              try { enqueueRestock(product, stockAvailable(productId), stockAvailable(productId)); }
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
            const product = shopDb.products.find(p => String(p.id) === productId && p.active !== false);
            if (product && product.category === "random" && st.auto) {
              try { enqueueRestock(product, lines.length, stockAvailable(productId)); }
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

          const st = shopStock[productId];
          if (!st || !st.auto || !(Number(st.priceStars) > 0)) {
            return send(res, 400, { error: "Для этого товара нет автоматической покупки." });
          }
          if (stockAvailable(productId) <= 0) {
            return send(res, 400, { error: "Товар закончился на складе." });
          }

          let price = Number(st.priceStars);
          const code = String(b.promo || "").trim().toUpperCase();
          if (code) {
            const promo = db.promos[code];
            if (!promoAppliesTo(promo, productId)) return send(res, 400, { error: "Промокод недействителен для этого товара." });
            if (db.promoUses[`${u.id}:${productId}`]) return send(res, 409, { error: "Вы уже использовали промокод для этого товара." });
            price = Math.max(1, Math.ceil(price * (100 - promo.percent) / 100));
          }
          const payload = `${code ? "buypromo" : "buyacc"}:${productId}:${u.id}:${price}:${crypto.randomBytes(6).toString("hex")}`;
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
          // Раздел магазина: "stock" — в наличии, "random" — рандом-аккаунты.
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
      await tgApi("sendMessage", { chat_id: message.chat.id, text: "Запрос входа недействителен. Получите новый код на странице рулетки." });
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
      ok = isValidSpinInvoice(q.from.id, q.currency, q.total_amount, q.invoice_payload);
      errorMessage = "Неверный счёт";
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

    if (!payload.startsWith("spin:")) {
      // Платёж списан, но ни под один известный вид счёта не подходит —
      // лучше не начислять наугад, а разобраться вручную.
      console.error("successful_payment: неизвестный payload", payload, "user", update.message.from.id);
      if (ADMIN_ID) {
        tgApi("sendMessage", {
          chat_id: ADMIN_ID,
          text: `⚠️ Оплата Stars с неизвестным payload «${payload}» от пользователя ${update.message.from.id}, charge_id: ${sp.telegram_payment_charge_id}. Нужно разобраться вручную.`
        }).catch(() => {});
      }
      return;
    }

    const id =
      update.message.from.id;

    const d =
      user(id);

    if (
      d.payments.includes(
        sp.telegram_payment_charge_id
      )
    ) {
      return;
    }

    d.payments.push(
      sp.telegram_payment_charge_id
    );

    d.paidCredits++;
    logPayment(id, sp.telegram_payment_charge_id, sp.total_amount);

    save(true);
    backupSoon();

    console.log(
      `Оплата: user ${id}, charge ${sp.telegram_payment_charge_id}`
    );
  }
}

// ---------- Уведомления: бесплатная прокрутка снова доступна ----------
// Раз в минуту смотрим, у кого закончился 24-часовой кулдаун, и шлём сообщение от бота.
// Отправка один раз на каждый цикл: d.freeNotified хранит время бесплатной крутки,
// за которую уже отправили уведомление. Новым пользователям (lastFree = 0) ничего не шлём.
// FREE_NOTIFY=0 отключает рассылку.

const FREE_NOTIFY = process.env.FREE_NOTIFY !== "0";
const MINIAPP_URL = (
  process.env.ROULETTE_MINIAPP_URL || (PUBLIC_URL ? `${PUBLIC_URL}/roulette` : "")
).replace(/\/$/, "");
const FREE_NOTIFY_TEXT =
  "🎁 Бесплатная прокрутка снова доступна!\n\nЗаходите в рулетку и испытайте удачу 🎰";
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
let notifyBusy = false;

async function processFreeNotifications() {
  if (!FREE_NOTIFY) return { ok: true, disabled: true };
  if (notifyBusy) return { ok: true, busy: true };
  if (backupBlocked) return { ok: false, error: "storage not ready" };

  notifyBusy = true;
  const result = { ok: true, sent: 0, dropped: 0, pending: 0 };

  try {
    const now = Date.now();
    const due = [];

    for (const [id, d] of Object.entries(db.users)) {
      if (!(d.lastFree > 0)) continue;
      if (d.freeNotified === d.lastFree) continue;            // за этот цикл уже писали
      if (now - d.lastFree < FREE_MS) continue;               // кулдаун ещё идёт
      if (d.lastFree + FREE_MS < db.freeNotifyFrom) continue; // закончился до включения функции
      due.push([id, d]);
    }

    due.sort((a, b) => a[1].lastFree - b[1].lastFree);
    result.pending = due.length;

    let changed = false;

    for (const [id, d] of due.slice(0, 150)) {
      const cycle = d.lastFree;

      try {
        const body = { chat_id: id, text: FREE_NOTIFY_TEXT };

        if (MINIAPP_URL) {
          body.reply_markup = {
            inline_keyboard: [[{ text: "🎰 Открыть рулетку", web_app: { url: MINIAPP_URL } }]]
          };
        }

        await tgApi("sendMessage", body);
        d.freeNotified = cycle;
        d.freeNotifyTries = 0;
        result.sent++;
        changed = true;
      } catch (e) {
        const msg = String(e.message || "");

        if (/blocked|deactivated|chat not found|forbidden|peer_id_invalid/i.test(msg)) {
          // пользователь заблокировал бота или удалил аккаунт: повторять бессмысленно
          d.freeNotified = cycle;
          result.dropped++;
          changed = true;
        } else {
          d.freeNotifyTries = (d.freeNotifyTries || 0) + 1;

          if (d.freeNotifyTries >= 5) {
            d.freeNotified = cycle;
            d.freeNotifyTries = 0;
            result.dropped++;
          }

          changed = true;
          console.error("free notify error:", id, msg);

          // упёрлись в лимит Telegram: остальных отправим на следующем проходе
          if (/too many requests|retry after/i.test(msg)) break;
        }
      }

      await sleepMs(60); // ~16 сообщений в секунду, лимит Telegram — 30
    }

    if (changed) save();
  } catch (e) {
    console.error("processFreeNotifications:", e.message);
    result.ok = false;
    result.error = e.message;
  } finally {
    notifyBusy = false;
  }

  return result;
}

// ---------- Запуск ----------

async function startServer() {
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

    console.log(
      "Сервер запущен на порту",
      PORT
    );

    if (
      process.env.OWN_WEBHOOK !== "1"
    ) {

      console.log(
        "Свой вебхук отключён: оплату должен подтверждать основной бот через /internal/payment."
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

  // При первом запуске фиксируем момент включения уведомлений на диск.
  if (freeNotifyFromNew) flushSave();

  setInterval(() => { void sendRestockNotifications(); }, 60 * 1000).unref();
  setTimeout(() => { void sendRestockNotifications(); }, 5000).unref();

  if (FREE_NOTIFY) {
    console.log("Уведомления о бесплатной прокрутке включены.");
    setInterval(() => { processFreeNotifications(); }, 60 * 1000).unref();
    setTimeout(() => { processFreeNotifications(); }, 30 * 1000).unref();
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
