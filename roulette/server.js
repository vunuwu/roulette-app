// Сервер рулетки honestiTG: оплата Telegram Stars + призы + бесплатная прокрутка.
// Без зависимостей, нужен Node.js 18+.
//
// Переменные окружения:
//   BOT_TOKEN       токен бота из @BotFather (обязательно)
//   PUBLIC_URL      публичный https-адрес сервера, например https://roulette.onrender.com (обязательно)
//   WEBHOOK_SECRET  любая случайная строка из букв/цифр (обязательно)
//   PORT            порт (хостинг обычно задаёт сам)
//   DATA_FILE       путь к файлу с данными (по умолчанию ./data.json)

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const BOT_TOKEN = process.env.BOT_TOKEN;
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const PORT = Number(process.env.PORT || 3000);
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const ADMIN_ID = String(process.env.ADMIN_ID || "");
const SHOP_DATA_FILE = process.env.SHOP_DATA_FILE || path.join(__dirname, "shop-data.json");
const SHOP_IMAGES_DIR = process.env.SHOP_IMAGES_DIR || path.join(__dirname, "product-images");
const SPIN_PRICE = 100;
const FREE_MS = 24 * 60 * 60 * 1000;

if (!BOT_TOKEN || !WEBHOOK_SECRET) {
  console.error("Задайте переменные BOT_TOKEN и WEBHOOK_SECRET");
  process.exit(1);
}

// ---------- Призы ----------

const FREE_PRIZES = [
  {
    name: "Пусто",
    desc: "В этот раз ничего не выпало",
    chance: 88.56,
    imageIndex: 0
  },
  {
    name: "1–5 скинов",
    desc: "+ доступ к почте",
    chance: 1.11,
    imageIndex: 1
  },
  {
    name: "10–20 скинов",
    desc: "без доступа к почте",
    chance: 7,
    imageIndex: 2
  },
  {
    name: "20–50 скинов",
    desc: "без доступа к почте",
    chance: 2.22,
    imageIndex: 3
  },
  {
    name: "100–150 скинов",
    desc: "без доступа к почте",
    chance: 0.74,
    imageIndex: 4
  },
  {
    name: "30 скинов",
    desc: "+ доступ к почте",
    chance: 0.33,
    imageIndex: 5
  },
  {
    name: "100 скинов",
    desc: "+ доступ к почте",
    chance: 0.04,
    imageIndex: 6
  }
];

// ВАЖНО: таблицу платных призов поставьте свою.
const PAID_PRIZES = FREE_PRIZES;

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

let db = {
  users: {}
};

try {
  db = JSON.parse(
    fs.readFileSync(DATA_FILE, "utf8")
  );
} catch {}

// Отдельное постоянное хранилище каталога магазина.
let shopDb = { products: [] };
try {
  const loadedShop = JSON.parse(fs.readFileSync(SHOP_DATA_FILE, "utf8"));
  if (loadedShop && Array.isArray(loadedShop.products)) shopDb = loadedShop;
} catch {}

function saveShop() {
  try {
    fs.mkdirSync(path.dirname(SHOP_DATA_FILE), { recursive: true });
    fs.writeFileSync(SHOP_DATA_FILE + ".tmp", JSON.stringify(shopDb, null, 2));
    fs.renameSync(SHOP_DATA_FILE + ".tmp", SHOP_DATA_FILE);
  } catch (e) {
    console.error("shop save error", e.message);
    throw e;
  }
}

function save() {
  try {
    fs.writeFileSync(
      DATA_FILE + ".tmp",
      JSON.stringify(db)
    );

    fs.renameSync(
      DATA_FILE + ".tmp",
      DATA_FILE
    );

  } catch (e) {
    console.error("save error", e.message);
  }
}

function user(id) {
  if (!db.users[id]) {
    db.users[id] = {
      lastFree: 0,
      paidCredits: 0,
      history: [],
      payments: []
    };
  }

  return db.users[id];
}

// Проверка счёта перед оплатой (общая для своего вебхука и для основного бота)
function isValidSpinInvoice(userId, currency, amount, payload) {
  return (
    currency === "XTR" &&
    Number(amount) === SPIN_PRICE &&
    String(payload || "").startsWith(`spin:${userId}:`)
  );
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

  save();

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
function recordSpin(u, type, prize) {
  const d = user(u.id);
  const t = Date.now();

  rememberProfile(u);

  if (!Array.isArray(d.history)) d.history = [];

  d.history.push({
    t,
    type,
    prize: prize.name,
    desc: prize.desc,
    imageIndex: prize.imageIndex
  });

  save();

  return { ...prize, t };
}

function isAdmin(u) {
  return Boolean(ADMIN_ID && String(u.id) === ADMIN_ID);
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

// ---------- Telegram ----------

async function tgApi(method, body) {
  const r = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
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

function authUser(req, res) {

  const u = verifyInitData(
    req.headers["x-telegram-init-data"]
  );

  if (!u) {

    send(
      res,
      401,
      {
        error:
          "Откройте рулетку внутри Telegram."
      }
    );

    return null;
  }

  return u;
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

function serveStatic(req, res) {

  let p =
    decodeURIComponent(
      req.url.split("?")[0]
    );

  // Разрешаем главную страницу, отдельную страницу магазина,
  // игровые assets и загруженные фотографии товаров.
  if (p === "/" || p === "") p = "/index.html";
  if (!(p === "/index.html" || p === "/shop.html" || p.startsWith("/assets/") || p.startsWith("/product-images/"))) {
    p = "/index.html";
  }

  const root = path.resolve(__dirname);
  const file = path.resolve(root, "." + p);

  if (file !== root && !file.startsWith(root + path.sep)) {
    res.writeHead(403);
    return res.end();
  }

  fs.readFile(file, (err, buf) => {

    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }

    res.writeHead(200, {
      "Content-Type":
        MIME[
          path.extname(file)
            .toLowerCase()
        ] ||
        "application/octet-stream"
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

        // ---------- Вебхук Telegram ----------

        if (
          req.method === "POST" &&
          url ===
            `/telegram/${WEBHOOK_SECRET}`
        ) {

          const update =
            await readBody(req);

          res.writeHead(200);
          res.end("ok");

          handleUpdate(update)
            .catch(e =>
              console.error(
                "update error",
                e.message
              )
            );

          return;
        }

        // ---------- Проверка счёта перед оплатой (pre_checkout_query) ----------
        // Основной бот вызывает это в обработчике pre_checkout_query
        // и отвечает в Telegram по полю ok.

        if (
          req.method === "POST" &&
          url === "/internal/precheckout"
        ) {
          if (req.headers["x-secret"] !== WEBHOOK_SECRET) {
            return send(res, 403, { error: "forbidden" });
          }

          const b = await readBody(req);

          return send(res, 200, {
            ok: isValidSpinInvoice(
              b.userId,
              b.currency,
              b.totalAmount,
              b.payload
            )
          });
        }

        // ---------- Подтверждение оплаты от основного бота ----------

        if (
          req.method === "POST" &&
          url === "/internal/payment"
        ) {

          if (
            req.headers["x-secret"] !==
            WEBHOOK_SECRET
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

          if (!b.userId) {
            return send(res, 400, { error: "userId required" });
          }

          const d =
            user(b.userId);

          if (
            b.chargeId &&
            d.payments.includes(
              b.chargeId
            )
          ) {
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

          save();

          return send(
            res,
            200,
            {
              ok: true
            }
          );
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

          const payload =
            `spin:${u.id}:${crypto.randomBytes(6).toString("hex")}`;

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
                        SPIN_PRICE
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

          d.paidCredits--;

          const prize =
            pick(PAID_PRIZES);

          return send(
            res,
            200,
            recordSpin(u, "paid", prize)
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

          const d =
            user(u.id);

          if (!(d.bonusSpins > 0)) {
            return send(res, 409, {
              error: "У вас нет выданных круток.",
              bonusSpins: 0
            });
          }

          d.bonusSpins--;

          // выданная крутка разыгрывается по таблице платной
          const prize =
            recordSpin(u, "gift", pick(PAID_PRIZES));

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
                isAdmin(u),

              bonusSpins:
                user(u.id).bonusSpins || 0
            }
          );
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

        // ---------- Бесплатная прокрутка ----------

        if (
          req.method === "POST" &&
          url ===
            "/api/free-spin"
        ) {

          const u =
            authUser(req, res);

          if (!u) return;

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

          d.lastFree =
            Date.now();

          const prize =
            pick(FREE_PRIZES);

          return send(
            res,
            200,
            recordSpin(u, "free", prize)
          );
        }

        // ---------- Каталог магазина ----------

        if (url === "/api/shop-products" && req.method === "GET") {
          const u = authUser(req, res);
          if (!u) return;
          const products = shopDb.products
            .filter(p => p && p.active !== false)
            .slice()
            .sort((a, b) => Number(b.id) - Number(a.id));
          return send(res, 200, {
            products,
            isAdmin: Boolean(ADMIN_ID && String(u.id) === ADMIN_ID)
          });
        }

        if (url === "/api/shop-products" && req.method === "POST") {
          const u = authUser(req, res);
          if (!u) return;
          if (!ADMIN_ID || String(u.id) !== ADMIN_ID) {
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

          let product = shopDb.products.find(p => Number(p.id) === Number(b.id));
          if (!product) {
            product = { id: Date.now() + crypto.randomInt(1, 1000), image: "", createdAt: Date.now() };
            shopDb.products.push(product);
          }
          product.name = name;
          product.description = description;
          product.price = price;
          product.quantity = quantity;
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
            const savedImages = [];
            fs.mkdirSync(SHOP_IMAGES_DIR, { recursive: true });
            for (const imageData of incomingImages) {
              if (typeof imageData !== "string") return send(res, 400, { error: "Некорректное фото." });
              const match = imageData.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
              if (!match) return send(res, 400, { error: "Фото должно быть JPG, PNG или WEBP." });
              const ext = match[1] === "jpeg" ? "jpg" : match[1];
              const bytes = Buffer.from(match[2], "base64");
              if (!bytes.length || bytes.length > 3 * 1024 * 1024) return send(res, 400, { error: "Каждое фото — максимум 3 МБ." });
              const filename = `${product.id}-${crypto.randomBytes(5).toString("hex")}.${ext}`;
              fs.writeFileSync(path.join(SHOP_IMAGES_DIR, filename), bytes);
              savedImages.push(`/product-images/${filename}`);
            }
            product.images = savedImages;
            product.image = savedImages[0]; // совместимость со старой версией каталога
          } else if (!Array.isArray(product.images) && product.image) {
            product.images = [product.image];
          }

          saveShop();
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

  // Telegram требует ответить
  // на pre_checkout_query
  // в течение 10 секунд

  if (
    update.pre_checkout_query
  ) {

    const q =
      update.pre_checkout_query;

    const ok = isValidSpinInvoice(
      q.from.id,
      q.currency,
      q.total_amount,
      q.invoice_payload
    );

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

            error_message:
              "Неверный счёт"
          }
    );

    return;
  }

  const sp =
    update.message
      ?.successful_payment;

  if (sp) {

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

    save();

    console.log(
      `Оплата: user ${id}, charge ${sp.telegram_payment_charge_id}`
    );
  }
}

// ---------- Запуск ----------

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
