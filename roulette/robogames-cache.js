"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

// One file/row per product section or shared icon. Catalog scan IDs change independently.
function createRoboGamesCache({ directory, remote, now = Date.now, warn = console.warn }) {
  const reads = new Map(), updates = new Map(), retryAfter = new Map();

  function once(tasks, key, work) {
    if (!tasks.has(key)) tasks.set(key, work().finally(() => tasks.delete(key)));
    return tasks.get(key);
  }

  function filename(kind, id) {
    if (!/^(account|locker|seasons|icon)$/.test(kind) || !/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Некорректный ключ данных RoboGames.");
    return path.join(directory, kind, id + ".json");
  }

  async function write(file, record) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(tmp, JSON.stringify(record));
      await fs.rename(tmp, file);
    } finally { await fs.rm(tmp, { force: true }); }
  }

  function valid(row) {
    return row && Number.isFinite(Date.parse(row.updated_at)) && Object.hasOwn(row, "payload");
  }

  function read(kind, id) {
    return once(reads, kind + "/" + id, async () => {
      const file = filename(kind, id);
      try {
        const row = JSON.parse(await fs.readFile(file, "utf8"));
        if (valid(row)) return row;
      } catch (error) { if (error.code !== "ENOENT") warn("Копия RoboGames на диске:", error.message); }
      if (remote) {
        try {
          const row = await remote.read(kind, id);
          if (valid(row)) {
            const restored = { ...row, synced: true };
            await write(file, restored).catch(error => warn("Сохранение копии на диске:", error.message));
            return restored;
          }
        } catch (error) { warn("Чтение копии из Supabase:", error.message); }
      }
      return null;
    });
  }

  function fresh(row, ttl) {
    return row && now() - Date.parse(row.updated_at) < (row.gone ? 60000 : ttl);
  }

  function refresh(kind, id, ttl, download, initialRead) {
    const key = kind + "/" + id;
    return once(updates, key, async () => {
      let row = initialRead === undefined ? await read(kind, id) : initialRead;
      if (retryAfter.get(key) > now()) {
        if (row) return row;
        throw Error("Ожидается повторная загрузка данных RoboGames.");
      }
      retryAfter.delete(key);
      const file = filename(kind, id);
      let diskSaved = Boolean(row);
      if (!fresh(row, ttl)) {
        let next;
        try {
          const payload = await download();
          next = { updated_at: new Date(now()).toISOString(), payload: payload ?? row?.payload ?? null, gone: payload === null, synced: false };
        } catch (error) {
          retryAfter.set(key, now() + (row ? 60000 : 5000));
          if (!row) throw error;
          warn("Обновление " + key + " отложено:", error.message);
        }
        if (next) {
          try { await write(file, next); diskSaved = true; }
          catch (error) {
            diskSaved = false;
            warn("Сохранение копии на диске:", error.message);
            if (!remote) throw error;
          }
          row = next;
        }
      }
      if (remote && !row.synced) {
        try {
          await remote.save(kind, id, row);
          row = { ...row, synced: true };
          await write(file, row).catch(error => warn("Сохранение отметки синхронизации:", error.message));
        } catch (error) {
          retryAfter.set(key, now() + 60000);
          warn("Сохранение " + key + " в Supabase:", error.message);
          if (!diskSaved) throw error;
        }
      }
      return row;
    });
  }

  async function get(kind, id, ttl, download) {
    const saved = await read(kind, id);
    if (!saved) return refresh(kind, id, ttl, download, null);
    if ((!fresh(saved, ttl) || (remote && !saved.synced)) && !(retryAfter.get(kind + "/" + id) > now())) {
      void refresh(kind, id, ttl, download).catch(error => warn("Обновление копии:", error.message));
    }
    return saved;
  }

  return { read, get, refresh };
}

module.exports = { createRoboGamesCache };
