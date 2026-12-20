"use strict";

const DEFAULT_MULTIPLIER = 8.5;
const validPrice = value => Number.isSafeInteger(value) && value > 0;

function supplierPriceKopecks(item) {
  if (validPrice(item.supplierPriceKopecks)) return item.supplierPriceKopecks;
  // Older snapshots contain only the retail price calculated with the fixed multiplier.
  const retail = Math.round(item.price * 100);
  const supplier = Math.round(retail / DEFAULT_MULTIPLIER);
  return validPrice(supplier) && Math.round(supplier * DEFAULT_MULTIPLIER) === retail ? supplier : null;
}

function retailPriceKopecks(supplier, prices = {}) {
  const custom = Object.prototype.hasOwnProperty.call(prices, supplier) ? prices[supplier] : null;
  return validPrice(custom) ? custom : Math.round(supplier * DEFAULT_MULTIPLIER);
}

function applyCatalogPrice(item, prices) {
  const supplier = supplierPriceKopecks(item);
  const { supplierPriceKopecks: cost, ...result } = item;
  if (supplier !== null) result.price = retailPriceKopecks(supplier, prices) / 100;
  return result;
}

function updateCatalogPrices(previous, changes) {
  if (!Array.isArray(changes) || changes.length > 50000) {
    throw new Error("Передайте список цен (до 50 000 строк).");
  }
  const next = { ...previous };
  const seen = new Set();
  for (const row of changes) {
    if (!row || !validPrice(row.supplierPriceKopecks) ||
        !Number.isSafeInteger(Math.round(row.supplierPriceKopecks * DEFAULT_MULTIPLIER)) ||
        !(row.priceKopecks === null || validPrice(row.priceKopecks))) {
      throw new Error("Цена должна быть больше нуля и указана в копейках целым числом.");
    }
    const key = String(row.supplierPriceKopecks);
    if (seen.has(key)) throw new Error("Одна закупочная цена указана несколько раз.");
    seen.add(key);
    if (row.priceKopecks === null) delete next[key];
    else next[key] = row.priceKopecks;
  }
  if (Object.keys(next).length > 50000) throw new Error("Можно сохранить до 50 000 отдельных цен.");
  return next;
}

function catalogPriceGroups(counts, prices = {}) {
  const costs = new Set([...counts.keys(), ...Object.keys(prices).map(Number).filter(validPrice)]);
  return [...costs].sort((a, b) => a - b).map(supplier => ({
    supplierPriceKopecks: supplier,
    count: counts.get(supplier) || 0,
    priceKopecks: retailPriceKopecks(supplier, prices),
    defaultPriceKopecks: Math.round(supplier * DEFAULT_MULTIPLIER),
    custom: Object.prototype.hasOwnProperty.call(prices, supplier) && validPrice(prices[supplier])
  }));
}

// Read one item at a time from the existing snapshot format, without loading the full catalog.
async function* readCatalogSnapshotItems(stream) {
  stream.setEncoding("utf8");
  const prefix = '{"items":[';
  let header = "", pending = "", depth = 0, quoted = false, escaped = false;
  for await (const chunk of stream) {
    let text = String(chunk);
    if (header.length < prefix.length) {
      const length = Math.min(prefix.length - header.length, text.length);
      header += text.slice(0, length);
      text = text.slice(length);
      if (!prefix.startsWith(header)) throw new Error("Некорректный снимок каталога.");
      if (header.length < prefix.length) continue;
    }
    let start = depth ? 0 : -1;
    for (let index = 0; index < text.length; index++) {
      const character = text[index];
      if (!depth) {
        if (character === "]") return;
        if (/[\s,]/.test(character)) continue;
        if (character !== "{") throw new Error("Некорректный товар в снимке каталога.");
        start = index;
        depth = 1;
        continue;
      }
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === "{" || character === "[") depth++;
      else if (character === "}" || character === "]") depth--;
      if (!depth) {
        yield JSON.parse(pending + text.slice(start, index + 1));
        pending = "";
        start = -1;
      }
    }
    if (start >= 0) pending += text.slice(start);
  }
  throw new Error("Снимок каталога прочитан не полностью.");
}

module.exports = {
  DEFAULT_MULTIPLIER, supplierPriceKopecks, retailPriceKopecks, applyCatalogPrice,
  updateCatalogPrices, catalogPriceGroups, readCatalogSnapshotItems
};
