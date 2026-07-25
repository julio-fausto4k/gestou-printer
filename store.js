// Config persistente do Gestou. Printer (fica no userData; sobrevive a updates).
// O TOKEN é permanente — só sai se o lojista revogar no painel ou apagar aqui.
const fs = require("fs");
const path = require("path");
const { app } = require("electron");

const FILE = () => path.join(app.getPath("userData"), "gestou-printer.json");

const DEFAULTS = {
  apiUrl: "https://pdv360-api.onrender.com",
  token: null,           // token permanente do device
  storeName: null,
  // impressão
  mode: "network",       // "network" (IP:9100) | "printer" (impressora instalada no Windows, RAW)
  printerName: "",       // quando mode=printer
  ip: "",                // quando mode=network
  port: 9100,
  width: 80,             // 58 | 80 (mm)
  offsetMm: 0,           // ajuste horizontal do conteúdo (negativo = esquerda) p/ compensar driver
  copies: 1,
  auto: true,            // imprime sozinho os novos pedidos
  lastPrintedId: 0,      // maior id já impresso (dedup do modo automático)
};

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(FILE(), "utf8")) };
  } catch {
    cache = { ...DEFAULTS };
  }
  return cache;
}

function save(patch) {
  cache = { ...load(), ...patch };
  try {
    fs.writeFileSync(FILE(), JSON.stringify(cache, null, 2), "utf8");
  } catch (e) {
    console.error("erro ao salvar config:", e);
  }
  return cache;
}

module.exports = { load, save, DEFAULTS };
