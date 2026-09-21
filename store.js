// Config persistente do Gestou. Printer (fica no userData; sobrevive a updates).
// Os TOKENS são permanentes — só somem se o lojista revogar no painel ou apagar aqui.
const fs = require("fs");
const path = require("path");
const { app } = require("electron");

const FILE = () => path.join(app.getPath("userData"), "gestou-printer.json");

const DEFAULTS = {
  apiUrl: "https://pdv360-api.onrender.com",
  // ---- lojas pareadas (multi) ----
  // O MESMO computador pode atender várias lojas (duas marcas no mesmo balcão, por
  // exemplo). Cada loja é um pareamento separado no painel dela → um token próprio.
  // Cada entrada: { id (local), storeId (tenant no servidor), token, name,
  //                 printedIds, printedSeeded, lastPrintedId }
  // printedIds é POR LOJA de propósito: o controle do que já saiu é de cada loja, e
  // parear a 2ª loja não pode reimprimir o histórico dela nem mexer no da 1ª.
  stores: [],
  // legado (pareamento único, pré-1.6) — migrado p/ stores[] no load()
  token: null,
  storeName: null,
  // ---- impressoras (multi) ----
  // Cada entrada: { id, label ("Caixa", "Cozinha 1", "Fiscal"...), enabled, auto,
  //                 mode: "printer"|"network", printerName, ip, port,
  //                 width: 58|80, offsetMm, copies, layout: "full"|"kitchen",
  //                 render: "escpos"|"grafico", darkness: "normal"|"dark"|"darker",
  //                 stores: null|string[] (ids locais das lojas; null = todas) }
  // "full"    = comanda completa (preços, totais, pagamento) — caixa/balcão/fiscal
  // "kitchen" = via de produção (sem preços, itens em letra grande) — cozinha/bar
  printers: [],
  // legado (config de impressora única, pré-1.4) — migrado p/ printers[] no load()
  mode: "network",
  printerName: "",
  ip: "",
  port: 9100,
  width: 80,
  offsetMm: 0,
  copies: 1,
  // quando imprimir sozinho:
  //   "accepted" = quando a loja ACEITA o pedido no painel (recomendado)
  //   "arrival"  = assim que o pedido chega (antes de aceitar)
  //   "off"      = nunca (só manual na lista)
  autoMode: "accepted",
  autostart: true,       // inicia junto com o Windows (escondido na bandeja)
  printedIds: [],        // legado (dedupe global, pré-1.6) — migrado p/ a 1ª loja
  printedSeeded: false,  // legado
  lastPrintedId: 0,      // legado (marca d'água do modo antigo; usado só na migração)
};

function newId(prefix) {
  return (prefix || "p") + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
}

// Normaliza uma loja pareada (defaults + tipos certos).
function sanitizeStore(s) {
  s = s || {};
  const ids = Array.isArray(s.printedIds) ? s.printedIds.map(Number).filter((n) => !Number.isNaN(n)) : [];
  return {
    id: String(s.id || newId("s")),
    // id da loja no servidor (tenant). É por ele que se reconhece um RE-pareamento da
    // MESMA loja — sem isso, parear de novo criaria uma 2ª linha e todo pedido sairia
    // em duplicata. Pode vir null em pareamento antigo; aí o nome é o desempate.
    storeId: s.storeId == null ? null : Number(s.storeId),
    token: s.token ? String(s.token) : null,
    name: s.name ? String(s.name).slice(0, 80) : "Loja",
    printedIds: ids.slice(-500),
    printedSeeded: !!s.printedSeeded,
    lastPrintedId: Number(s.lastPrintedId) || 0,
  };
}

// Normaliza uma entrada de impressora (defaults + tipos certos).
function sanitizePrinter(p) {
  p = p || {};
  // quais lojas saem nesta impressora. null/vazio = TODAS (default seguro: impressora
  // sem loja marcada nunca imprimiria nada, e isso some em silêncio).
  let stores = null;
  if (Array.isArray(p.stores)) {
    const list = p.stores.map(String).filter(Boolean);
    stores = list.length ? [...new Set(list)] : null;
  }
  return {
    id: String(p.id || newId()),
    label: String(p.label || "Caixa").slice(0, 40),
    enabled: p.enabled !== false,
    auto: p.auto !== false,      // participa da impressão automática
    stores,
    mode: p.mode === "network" ? "network" : "printer",
    printerName: String(p.printerName || ""),
    ip: String(p.ip || ""),
    port: Number(p.port) || 9100,
    width: Number(p.width) === 58 ? 58 : 80,
    offsetMm: Number(p.offsetMm) || 0,
    copies: Math.max(1, Math.min(5, Number(p.copies) || 1)),
    layout: p.layout === "kitchen" ? "kitchen" : "full",
    // como a comanda vai pra impressora instalada no Windows:
    //   "escpos"  = texto nativo da impressora (preto sólido) — padrão desde a 1.5
    //   "grafico" = a página renderizada como imagem pelo driver (saía cinza; fica como
    //               reserva para impressora que não aceita RAW)
    render: p.render === "grafico" ? "grafico" : "escpos",
    // energia por ponto: "normal" (fábrica) | "dark" (padrão) | "darker" (térmica gasta)
    darkness: ["normal", "dark", "darker"].includes(p.darkness) ? p.darkness : "dark",
  };
}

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
  // migração pré-1.4: a config de impressora única vira a primeira entrada de printers[]
  if (!Array.isArray(saved.printers) || saved.printers.length === 0) {
    const legacy = { ...DEFAULTS, ...saved };
    saved.printers = [{
      id: newId(), label: "Caixa", enabled: true, auto: true,
      mode: legacy.mode, printerName: legacy.printerName, ip: legacy.ip, port: legacy.port,
      width: legacy.width, offsetMm: legacy.offsetMm, copies: legacy.copies, layout: "full",
    }];
  }
  saved.printers = saved.printers.map(sanitizePrinter);
  // migração pré-1.6: o pareamento único vira a primeira (e única) loja, LEVANDO JUNTO
  // o que já foi impresso — sem isso, o update reimprimiria o histórico inteiro.
  if (!Array.isArray(saved.stores) || saved.stores.length === 0) {
    saved.stores = saved.token
      ? [{
          id: newId("s"), storeId: null, token: saved.token, name: saved.storeName || "Loja",
          printedIds: saved.printedIds || [], printedSeeded: !!saved.printedSeeded,
          lastPrintedId: saved.lastPrintedId || 0,
        }]
      : [];
  }
  saved.stores = saved.stores.map(sanitizeStore).filter((s) => s.token);
  cache = { ...DEFAULTS, ...saved };
  return cache;
}

function save(patch) {
  if (Array.isArray(patch.printers)) patch = { ...patch, printers: patch.printers.map(sanitizePrinter) };
  if (Array.isArray(patch.stores)) patch = { ...patch, stores: patch.stores.map(sanitizeStore).filter((s) => s.token) };
  cache = { ...load(), ...patch };
  try {
    fs.writeFileSync(FILE(), JSON.stringify(cache, null, 2), "utf8");
  } catch (e) {
    console.error("erro ao salvar config:", e);
  }
  return cache;
}

module.exports = { load, save, DEFAULTS, sanitizePrinter, sanitizeStore, newId };
