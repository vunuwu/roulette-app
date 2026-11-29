--- /home/claude/w/roulette-app-main/roulette/server.js	2026-11-29 13:29:24.000000000 +0000
+++ roulette-app-main/roulette/server.js	2026-11-29 14:14:35.046096566 +0000
@@ -39,6 +39,35 @@
   process.exit(1);
 }
 
+// Секрет для /internal/* (бот на Termux). По умолчанию тот же WEBHOOK_SECRET,
+// но лучше задать отдельный INTERNAL_SECRET (на Termux он должен совпадать с ROULETTE_SECRET).
+const INTERNAL_SECRET = process.env.INTERNAL_SECRET || WEBHOOK_SECRET;
+
+function safeEqual(a, b) {
+  const x = crypto.createHash("sha256").update(String(a || "")).digest();
+  const y = crypto.createHash("sha256").update(String(b || "")).digest();
+  return crypto.timingSafeEqual(x, y);
+}
+
+function internalOk(req) {
+  return safeEqual(req.headers["x-secret"], INTERNAL_SECRET);
+}
+
+// Простейший ограничитель частоты (в памяти): не более max событий за windowMs на ключ.
+const rlMap = new Map();
+function rateLimited(key, max, windowMs) {
+  const now = Date.now();
+  const arr = (rlMap.get(key) || []).filter(t => now - t < windowMs);
+  if (arr.length >= max) { rlMap.set(key, arr); return true; }
+  arr.push(now);
+  rlMap.set(key, arr);
+  return false;
+}
+setInterval(() => {
+  const now = Date.now();
+  for (const [k, a] of rlMap) if (!a.length || now - a[a.length - 1] > 120000) rlMap.delete(k);
+}, 60000).unref();
+
 // ---------- Призы ----------
 
 const FREE_PRIZES = [
@@ -190,15 +219,25 @@
   }
 }
 
-function save() {
+// Частые события (старты, статистика бота) пишутся с задержкой 1.5 с одной записью,
+// деньги и крутки — сразу (save(true)).
+let saveTimer = null;
+
+function flushSave() {
+  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
   try {
     writeAtomic(DATA_FILE, JSON.stringify(db));
-    dirty = true;
   } catch (e) {
     console.error("save error", e.message);
   }
 }
 
+function save(immediate) {
+  dirty = true;
+  if (immediate) return flushSave();
+  if (!saveTimer) saveTimer = setTimeout(flushSave, 1500);
+}
+
 function user(id) {
   if (!db.users[id]) {
     db.users[id] = {
@@ -210,7 +249,11 @@
     };
   }
 
-  return db.users[id];
+  const u = db.users[id];
+  if (!Array.isArray(u.payments)) u.payments = [];
+  if (!Array.isArray(u.history)) u.history = [];
+  if (!Number.isFinite(u.paidCredits)) u.paidCredits = 0;
+  return u;
 }
 
 // Проверка счёта перед оплатой (общая для своего вебхука и для основного бота)
@@ -303,7 +346,7 @@
     count: changed
   });
 
-  save();
+  save(true);
 
   return {
     status: 200,
@@ -353,7 +396,7 @@
     imageIndex: prize.imageIndex
   });
 
-  save();
+  save(true);
 
   return { ...prize, t };
 }
@@ -651,6 +694,16 @@
 
 const backupState = { at: 0, error: "", size: 0, restored: false, msgId: 0 };
 let backupBusy = false;
+// Если при старте база пуста и восстановиться из Telegram не удалось (сетевой сбой),
+// автобэкапы отключаются, чтобы пустая база не затёрла закреплённый хороший бэкап.
+let backupBlocked = "";
+let backupSoonTimer = null;
+
+// Бэкап вскоре после платежа: окно потери данных — секунды, а не BACKUP_MINUTES.
+function backupSoon(ms = 5000) {
+  if (!BACKUP_CHAT_ID || backupSoonTimer) return;
+  backupSoonTimer = setTimeout(() => { backupSoonTimer = null; doBackup(false); }, ms);
+}
 
 function collectImages() {
   const out = {};
@@ -696,6 +749,7 @@
 
 async function doBackup(force) {
   if (!BACKUP_CHAT_ID) return { ok: false, error: "BACKUP_CHAT_ID/ADMIN_ID не задан" };
+  if (backupBlocked) { backupState.error = backupBlocked; return { ok: false, error: backupBlocked }; }
   if (backupBusy) return { ok: false, error: "бэкап уже выполняется" };
   if (!force && !dirty) return { ok: true, skipped: true };
 
@@ -772,7 +826,7 @@
   db = normalizeDb(snap.db);
   shopDb = snap.shop && Array.isArray(snap.shop.products) ? snap.shop : { products: [] };
 
-  save();
+  save(true);
   try { writeAtomic(SHOP_DATA_FILE, JSON.stringify(shopDb, null, 2)); } catch (e) { console.error(e.message); }
 
   if (snap.images && typeof snap.images === "object") {
@@ -784,8 +838,9 @@
   }
 }
 
+// Возвращает "ok" (восстановлено), "none" (бэкапа нет — чистый старт) или "error" (сбой, можно повторить).
 async function tryRestoreFromTelegram() {
-  if (!BACKUP_CHAT_ID) return false;
+  if (!BACKUP_CHAT_ID) return "none";
 
   try {
     const chat = await tgApi("getChat", { chat_id: BACKUP_CHAT_ID });
@@ -793,7 +848,7 @@
 
     if (!doc || !String(chat.pinned_message.caption || "").startsWith(BACKUP_TAG)) {
       console.warn("Закреплённого бэкапа рулетки в Telegram нет, стартуем с пустой базой.");
-      return false;
+      return "none";
     }
 
     const file = await tgApi("getFile", { file_id: doc.file_id });
@@ -809,16 +864,17 @@
     dirty = false;
 
     console.warn(`Данные восстановлены из бэкапа Telegram: пользователей ${Object.keys(db.users).length}, товаров ${shopDb.products.length}`);
-    return true;
+    return "ok";
   } catch (e) {
     console.error("restore error:", e.message);
-    return false;
+    return "error";
   }
 }
 
 // ручное восстановление (админ присылает файл через бота: /restore)
 function restoreFromObject(snap) {
   applyBackup(snap);
+  backupBlocked = "";
   backupState.restored = true;
   dirty = true;
 }
@@ -1001,49 +1057,57 @@
 };
 
 function serveStatic(req, res) {
+  let p;
+  try {
+    p = decodeURIComponent(req.url.split("?")[0]);
+  } catch {
+    res.writeHead(400);
+    return res.end();
+  }
 
-  let p =
-    decodeURIComponent(
-      req.url.split("?")[0]
-    );
+  if (p.includes("\0")) {
+    res.writeHead(400);
+    return res.end();
+  }
 
-  // Разрешаем главную страницу, отдельную страницу магазина,
-  // игровые assets и загруженные фотографии товаров.
+  // Разрешены: главная, страница магазина, assets/ и фото товаров.
   if (p === "/" || p === "") p = "/index.html";
-  if (!(p === "/index.html" || p === "/shop.html" || p.startsWith("/assets/") || p.startsWith("/product-images/"))) {
-    p = "/index.html";
-  }
 
-  let root = path.resolve(__dirname);
-  let rel = p;
+  let root, rel;
 
-  // фото товаров лежат в SHOP_IMAGES_DIR (может быть на постоянном диске)
-  if (p.startsWith("/product-images/")) {
+  if (p === "/index.html" || p === "/shop.html") {
+    root = path.resolve(__dirname);
+    rel = p;
+  } else if (p.startsWith("/assets/")) {
+    // корень — только папка assets, а не весь проект (иначе /assets/../data.json)
+    root = path.resolve(__dirname, "assets");
+    rel = p.slice("/assets".length);
+  } else if (p.startsWith("/product-images/")) {
     root = path.resolve(SHOP_IMAGES_DIR);
     rel = p.slice("/product-images".length);
+  } else {
+    root = path.resolve(__dirname);
+    rel = "/index.html";
   }
 
   const file = path.resolve(root, "." + rel);
+  const ext = path.extname(file).toLowerCase();
 
-  if (file !== root && !file.startsWith(root + path.sep)) {
+  if (!file.startsWith(root + path.sep) || !MIME[ext]) {
+    console.warn("static: заблокирован путь", JSON.stringify(req.url.slice(0, 120)));
     res.writeHead(403);
     return res.end();
   }
 
   fs.readFile(file, (err, buf) => {
-
     if (err) {
       res.writeHead(404);
       return res.end("Not found");
     }
 
     res.writeHead(200, {
-      "Content-Type":
-        MIME[
-          path.extname(file)
-            .toLowerCase()
-        ] ||
-        "application/octet-stream"
+      "Content-Type": MIME[ext],
+      "X-Content-Type-Options": "nosniff"
     });
 
     res.end(buf);
@@ -1124,7 +1188,7 @@
           req.method === "POST" &&
           url === "/internal/precheckout"
         ) {
-          if (req.headers["x-secret"] !== WEBHOOK_SECRET) {
+          if (!internalOk(req)) {
             return send(res, 403, { error: "forbidden" });
           }
 
@@ -1148,8 +1212,7 @@
         ) {
 
           if (
-            req.headers["x-secret"] !==
-            WEBHOOK_SECRET
+            !internalOk(req)
           ) {
             return send(
               res,
@@ -1164,8 +1227,13 @@
           const b =
             await readBody(req);
 
-          if (!b.userId) {
-            return send(res, 400, { error: "userId required" });
+          if (!/^[1-9]\d{0,19}$/.test(String(b.userId || ""))) {
+            return send(res, 400, { error: "bad userId" });
+          }
+
+          // Без chargeId дедупликации нет — такой платёж принять нельзя.
+          if (typeof b.chargeId !== "string" || !b.chargeId || b.chargeId.length > 128) {
+            return send(res, 400, { error: "chargeId required" });
           }
 
           const d =
@@ -1196,7 +1264,8 @@
           d.paidCredits++;
           logPayment(b.userId, b.chargeId);
 
-          save();
+          save(true);
+          backupSoon();
 
           return send(
             res,
@@ -1210,7 +1279,7 @@
         // ---------- Служебные эндпоинты для основного бота ----------
 
         if (url.startsWith("/internal/") && url !== "/internal/payment" && url !== "/internal/precheckout") {
-          if (req.headers["x-secret"] !== WEBHOOK_SECRET) {
+          if (!internalOk(req)) {
             return send(res, 403, { error: "forbidden" });
           }
 
@@ -1262,6 +1331,10 @@
 
           if (!u) return;
 
+          if (rateLimited("inv:" + u.id, 5, 60000)) {
+            return send(res, 429, { error: "Слишком часто. Подождите минуту." });
+          }
+
           const payload =
             `spin:${u.id}:${crypto.randomBytes(6).toString("hex")}`;
 
@@ -1800,7 +1873,8 @@
     d.paidCredits++;
     logPayment(id, sp.telegram_payment_charge_id);
 
-    save();
+    save(true);
+    backupSoon();
 
     console.log(
       `Оплата: user ${id}, charge ${sp.telegram_payment_charge_id}`
@@ -1813,7 +1887,17 @@
 async function startServer() {
   // Если диск пуст (например, Render пересоздал контейнер) — восстанавливаемся из бэкапа в Telegram.
   if (loadedFrom === "none" && dbIsEmpty()) {
-    await tryRestoreFromTelegram();
+    let r = "error";
+    for (const wait of [0, 2000, 5000, 10000]) {
+      if (wait) await new Promise(res => setTimeout(res, wait));
+      r = await tryRestoreFromTelegram();
+      if (r !== "error") break;
+    }
+    if (r === "error") {
+      backupBlocked = "Восстановление из Telegram не удалось: автобэкапы отключены, чтобы не затереть закреплённый бэкап. Перезапустите сервис или сделайте /restore.";
+      backupState.error = backupBlocked;
+      console.error(backupBlocked);
+    }
   }
 
   server.listen(
@@ -1893,7 +1977,7 @@
 for (const sig of ["SIGTERM", "SIGINT"]) {
   process.on(sig, async () => {
     try {
-      save();
+      flushSave();
       await Promise.race([doBackup(true), new Promise(r => setTimeout(r, 6000))]);
     } catch {}
     process.exit(0);
