// Fındık TV'nin güncel şehir fiyatlarını merkez ve yıl başına JSON dosyalarına ekler.
// Kullanım: node archive.mjs [çıktı klasörü]   (varsayılan: public/history)
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SOURCE_URL = "https://www.findiktv.com/urunler/findik/fiyatlari";
const QUALITIES = ["Sivri", "Levant", "Giresun"];
const MONTHS = [
  "Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran",
  "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık",
];
const CELL = /^₺\s*(\d[\d.]*),(\d{2})\s*(\d{1,2}) (\p{L}+) (\d{4})$/u;

const text = (html) => html.replace(/<[^>]+>/g, "").replace(/&nbsp;|\s+/g, " ").trim();
const cellsOf = (row) => [...row.matchAll(/<t([dh])\b[^>]*>(.*?)<\/t\1>/gs)].map((m) => m[2]);

export function istanbulToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

/** "₺184,3125 Aralık 2026" → { date: "2026-12-25", cents: 18431 }; fiyatsız hücre → null. */
export function parseCell(value, today) {
  if (/^[-–—]?$/.test(value)) return null;
  const match = CELL.exec(value);
  const month = match ? MONTHS.indexOf(match[4]) + 1 : 0;
  if (!month) throw new Error(`Okunamayan fiyat hücresi: ${value}`);
  const [, lira, kurus, day, , year] = match;
  const date = `${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || date > today) {
    throw new Error(`Geçersiz fiyat tarihi: ${value}`);
  }
  const cents = Number(lira.replaceAll(".", "") + kurus);
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new Error(`Geçersiz fiyat: ${value}`);
  return { date, cents };
}

/** Şehir tablosunu okur. Beklenmeyen yapı hata verir; eksik veri yazılmaz. */
export function parsePrices(html, today = istanbulToday()) {
  for (const [table] of html.matchAll(/<table\b.*?<\/table>/gs)) {
    const rows = [...table.matchAll(/<tr\b.*?<\/tr>/gs)].map((m) => m[0]);
    const headerIndex = rows.findIndex((row) => text(cellsOf(row)[0] ?? "") === "Şehir");
    if (headerIndex < 0) continue;

    const header = cellsOf(rows[headerIndex]).map(text);
    const columns = QUALITIES.map((quality) => [quality, header.indexOf(quality)]);
    if (columns.some(([, index]) => index < 0)) throw new Error("Kalite sütunları değişmiş.");

    const records = [];
    const centers = new Set();
    for (const row of rows.slice(headerIndex + 1)) {
      const cells = cellsOf(row);
      const center = /href="[^"]*\/urunler\/findik\/([a-z0-9-]+)\/fiyati\/?"/.exec(cells[0] ?? "")?.[1];
      if (!center || cells.length !== header.length) throw new Error("Şehir satırı okunamadı.");
      if (centers.has(center)) throw new Error(`Yinelenen merkez: ${center}`);
      centers.add(center);
      for (const [quality, index] of columns) {
        const price = parseCell(text(cells[index]), today);
        if (price) records.push({ center, quality, ...price });
      }
    }
    if (!records.length) throw new Error("Şehir tablosunda fiyat yok.");
    return records;
  }
  throw new Error("Şehir fiyat tablosu bulunamadı.");
}

/** Tüm dosyaları önce bellekte hazırlar; okuma hatasında hiçbirini değiştirmez. */
export async function archive(records, directory) {
  const files = new Map();
  for (const { center, quality, date, cents } of records) {
    const file = path.join(directory, center, `${date.slice(0, 4)}.json`);
    if (!files.has(file)) {
      const before = await readFile(file, "utf8").catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const prices = before === null ? {} : JSON.parse(before).prices;
      if (!prices || typeof prices !== "object") throw new Error(`Bozuk arşiv dosyası: ${file}`);
      files.set(file, { before, center, prices });
    }
    const { prices } = files.get(file);
    prices[date] = { ...prices[date], [quality]: cents };
  }

  const changed = [];
  for (const [file, { before, center, prices }] of files) {
    const sorted = Object.fromEntries(Object.entries(prices).sort(([a], [b]) => (a < b ? -1 : 1)));
    const after = `${JSON.stringify({ source: SOURCE_URL, center, unit: "kurus/kg", prices: sorted }, null, 1)}\n`;
    if (after !== before) changed.push([file, after]);
  }
  for (const [file, content] of changed) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, content);
    await rename(`${file}.tmp`, file);
  }
  return changed.map(([file]) => file);
}

async function download(attempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(SOURCE_URL, {
        headers: { "User-Agent": "price-history-archiver/1.0", "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Kaynak HTTP ${response.status} döndürdü.`);
      return await response.text();
    } catch (error) {
      if (attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 10_000));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const records = parsePrices(await download());
  const changed = await archive(records, process.argv[2] ?? "public/history");
  console.log(`${records.length} fiyat okundu, ${changed.length} dosya güncellendi.`);
}
