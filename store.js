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
  // quando imprimir sozinho:
  //   "accepted" = quando a loja ACEITA o pedido no painel (recomendado)
  //   "arrival"  = assim que o pedido chega (antes de aceitar)
  //   "off"      = nunca (só manual na lista)
  autoMode: "accepted",
  autostart: true,       // inicia junto com o Windows (escondido na bandeja)
  printedIds: [],        // ids já impressos (dedup — pedidos não são aceitos em ordem)
  printedSeeded: false,  // 1º ciclo marca o histórico como impresso (não reimprime pedido velho)
  lastPrintedId: 0,      // legado (marca d'água do modo antigo; usado só na migração)
};

let cache = null;

function load() {
  if (cache) return cache;
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(FILE(), "utf8"));
  } catch { /* primeira execução */ }
  // migração do antigo boolean "auto": ligado era "imprime na chegada"; desligado
  // vira o novo padrão "imprime quando aceito" (era o comportamento que faltava)
  if (!saved.autoMode) saved.autoMode = saved.auto === true ? "arrival" : "accepted";
  cache = { ...DEFAULTS, ...saved };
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
