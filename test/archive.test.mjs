import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { archive, carriedPrices, istanbulToday, parseCell, parsePrices } from "../archive.mjs";

const TODAY = "2026-12-27";
const cell = (price, date) => `<td class="x"><div><span>₺${price}</span></div><span>${date}</span></td>`;
const row = (center, ...cells) =>
  `<tr><th scope="row"><a href="/urunler/findik/${center}/fiyati">${center}</a></th>${cells.join("")}</tr>`;
const page = (...rows) => `<table><tr><th>Tüccar</th></tr></table><table><thead><tr><th>Şehir</th>
  <th>Sivri</th><th>Levant</th><th>Giresun</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
const day = "25 Aralık 2026";

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "price-history-"));
  t.after(() => rm(directory, { recursive: true }));
  return directory;
}

test("fiyata bitişik tarihi ve binlik ayırıcıyı ayırır", () => {
  assert.deepEqual(parseCell("₺184,3125 Aralık 2026", TODAY), { date: "2026-12-25", cents: 18431 });
  assert.deepEqual(parseCell("₺1.184,305 Şubat 2026", TODAY), { date: "2026-02-05", cents: 118430 });
  assert.equal(parseCell("—", TODAY), null);
});

test("bozuk fiyat, olmayan gün ve gelecek tarih hata verir", () => {
  for (const value of ["₺184,31", "yakında", "₺0,0025 Aralık 2026", "₺10,0031 Şubat 2026", "₺10,0028 Aralık 2026"]) {
    assert.throws(() => parseCell(value, TODAY), undefined, value);
  }
});

test("her kaliteyi kendi kaynak tarihiyle okur", () => {
  const html = page(row("ordu", cell("188,98", day), "<td>-</td>", cell("190,62", "24 Aralık 2026")));
  assert.deepEqual(parsePrices(html, TODAY), [
    { center: "ordu", quality: "Sivri", date: "2026-12-25", cents: 18898 },
    { center: "ordu", quality: "Giresun", date: "2026-12-24", cents: 19062 },
  ]);
});

test("beklenmeyen sayfa yapısı hata verir", () => {
  const cells = [cell("1,00", day), cell("1,00", day), cell("1,00", day)];
  assert.throws(() => parsePrices("<html></html>", TODAY));
  assert.throws(() => parsePrices(page(), TODAY));
  assert.throws(() => parsePrices(page(row("ordu", cells[0])), TODAY));
  assert.throws(() => parsePrices(page(row("../x", ...cells)), TODAY));
  assert.throws(() => parsePrices(page(row("ordu", ...cells), row("ordu", ...cells)), TODAY));
  assert.throws(() => parsePrices(page(row("ordu", ...cells)).replace("Levant", "Palaz"), TODAY));
});

test("eski günleri korur, yılı ayırır ve tekrar çalışınca dosyayı değiştirmez", async (t) => {
  const directory = await temporary(t);
  const old = { center: "ordu", quality: "Sivri", date: "2026-12-31", cents: 100 };
  const next = [
    { center: "ordu", quality: "Levant", date: "2026-12-31", cents: 200 },
    { center: "ordu", quality: "Sivri", date: "2027-01-01", cents: 300 },
  ];
  await archive([old], directory, "2027-01-01");
  assert.equal((await archive(next, directory, "2027-01-01")).length, 2);
  assert.equal((await archive(next, directory, "2027-01-01")).length, 0);
  const read = async (year) => JSON.parse(await readFile(path.join(directory, "ordu", `${year}.json`), "utf8")).prices;
  assert.deepEqual(await read(2026), { "2026-12-31": { Sivri: 100, Levant: 200 } });
  assert.deepEqual(await read(2027), { "2027-01-01": { Sivri: 300 } });
});

test("boş günleri düne kadar işaretli doldurur, gerçek fiyatlara karıştırmaz", async (t) => {
  const directory = await temporary(t);
  const records = [
    { center: "ordu", quality: "Giresun", date: "2026-12-24", cents: 300 },
    { center: "ordu", quality: "Sivri", date: "2026-12-25", cents: 100 },
  ];
  const read = async () => JSON.parse(await readFile(path.join(directory, "ordu", "2026.json"), "utf8"));
  await archive(records, directory, "2026-12-28");
  const { prices, carried } = await read();
  assert.deepEqual(prices, { "2026-12-24": { Giresun: 300 }, "2026-12-25": { Sivri: 100 } });
  assert.deepEqual(carried, {
    "2026-12-25": { Giresun: 300 },
    "2026-12-26": { Sivri: 100, Giresun: 300 },
    "2026-12-27": { Sivri: 100, Giresun: 300 },
  });
  assert.equal((await archive(records, directory, "2026-12-28")).length, 0);

  // Geç girilen fiyat, o günden sonraki işaretli kayıtları da düzeltir.
  await archive([{ center: "ordu", quality: "Sivri", date: "2026-12-26", cents: 110 }], directory, "2026-12-28");
  const later = await read();
  assert.deepEqual(later.prices["2026-12-26"], { Sivri: 110 });
  assert.deepEqual(later.carried["2026-12-26"], { Giresun: 300 });
  assert.deepEqual(later.carried["2026-12-27"], { Sivri: 110, Giresun: 300 });
});

test("yılbaşından sonra önceki yılın fiyatını yeni yılda sürdürür", async (t) => {
  const directory = await temporary(t);
  const old = [{ center: "ordu", quality: "Sivri", date: "2026-12-30", cents: 100 }];
  await archive(old, directory, "2027-01-03");
  const read = async (year) => JSON.parse(await readFile(path.join(directory, "ordu", `${year}.json`), "utf8"));
  assert.deepEqual((await read(2026)).carried, { "2026-12-31": { Sivri: 100 } });
  const { prices, carried } = await read(2027);
  assert.deepEqual(prices, {});
  assert.deepEqual(carried, { "2027-01-01": { Sivri: 100 }, "2027-01-02": { Sivri: 100 } });
});

test("fiyatı olmayan kaliteyi doldurmaz", () => {
  assert.deepEqual(carriedPrices({}, TODAY), {});
  assert.deepEqual(carriedPrices({ [TODAY]: { Sivri: 100 } }, TODAY), {});
});

test("bozuk arşiv dosyası varsa hiçbir dosyaya yazmaz", async (t) => {
  const directory = await temporary(t);
  await mkdir(path.join(directory, "ordu"));
  await writeFile(path.join(directory, "ordu", "2026.json"), "{bozuk");
  await assert.rejects(archive([
    { center: "fatsa", quality: "Sivri", date: "2026-12-25", cents: 1 },
    { center: "ordu", quality: "Sivri", date: "2026-12-25", cents: 1 },
  ], directory));
  assert.deepEqual(await readdir(directory), ["ordu"]);
});

test("gün İstanbul saatine göre değişir", () => {
  assert.equal(istanbulToday(new Date("2026-12-26T21:30:00Z")), TODAY);
});
