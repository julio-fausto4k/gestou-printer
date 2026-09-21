const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage } = require("electron");
const os = require("os");
const path = require("path");
const store = require("./store");
const escpos = require("./escpos");
let autoUpdater = null;
try { ({ autoUpdater } = require("electron-updater")); } catch { /* dev sem updater */ }

let win = null;
let tray = null;
let pollTimer = null;
// jobs de reimpressão já impressos nesta sessão (evita repetir se o ack /done falhar).
// A chave leva a LOJA junto: dois pareamentos são duas filas independentes.
const doneJobs = new Set();
let lastStatus = { ok: true, msg: "iniciando…", stores: [] };
const storeStatus = {};   // id local da loja → { ok, msg }
const storeOrders = {};   // id local da loja → pedidos recentes (pra lista da tela)

function createWindow(show = true) {
  win = new BrowserWindow({
    width: 720, height: 760, minWidth: 560, minHeight: 560, show,
    title: "Gestou Printer",
    icon: path.join(__dirname, "assets", "icon.png"),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  win.on("close", (e) => { // fecha pra bandeja em vez de encerrar (segue imprimindo)
    if (!app.isQuitting) { e.preventDefault(); win.hide(); }
  });
}

function createTray() {
  try {
    let icon = nativeImage.createFromPath(path.join(__dirname, "assets", "tray.png"));
    if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, "assets", "icon.png"));
    tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
    tray.setToolTip("Gestou Printer");
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Abrir", click: () => win && win.show() },
      { type: "separator" },
      { label: "Sair", click: () => { app.isQuitting = true; app.quit(); } },
    ]));
    tray.on("double-click", () => win && win.show());
  } catch { /* bandeja é opcional */ }
}

// ---------- autostart ----------
// Registra o app pra iniciar junto com o Windows (HKCU Run). Com "--hidden" ele
// nasce direto na bandeja, sem abrir a janela — a impressão automática já fica ativa.
function applyAutostart(enabled) {
  if (!app.isPackaged) return; // em dev registraria o electron.exe — pula
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled, args: ["--hidden"] });
  } catch { /* sem permissão de registro — segue sem autostart */ }
}

// ---------- impressão ----------
// Impressora instalada no Windows (ex.: POS58 com driver GDI): renderiza a comanda em
// HTML e imprime SILENCIOSO pelo driver (mesmo caminho da "pagina de teste" do Windows,
// mas sem diálogo). RAW ESC/POS não funciona nesses drivers.
function printHtmlSilent(html, deviceName, widthMm) {
  return new Promise((resolve, reject) => {
    const w = new BrowserWindow({ show: false, webPreferences: { offscreen: false } });
    let done = false;
    const finish = (fn, arg) => { if (done) return; done = true; try { w.destroy(); } catch { /* */ } fn(arg); };
    w.webContents.once("did-fail-load", () => finish(reject, new Error("falha ao preparar a comanda")));
    w.webContents.once("did-finish-load", () => {
      // NÃO forçar pageSize: o driver da térmica (POS58/GDI) ignora tamanho customizado e
      // manda uma página minúscula. Sem pageSize, o Electron usa o PAPEL PADRÃO da impressora
      // (o rolo) — o mesmo caminho da "página de teste" do Windows, que sai perfeita.
      setTimeout(() => {
        w.webContents.print(
          { silent: true, deviceName: deviceName || undefined, margins: { marginType: "none" }, printBackground: true },
          (ok, err) => finish(ok ? resolve : reject, ok ? undefined : new Error(err || "impressão não concluída pelo Windows")),
        );
      }, 250); // pequena espera pra garantir layout/fontes
    });
    w.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  });
}

// Imprime o pedido em UMA impressora configurada (com as cópias/layout dela).
// ctx = { storeName, multi } — a loja de onde veio o pedido. Com mais de uma loja
// pareada, o nome dela vai IMPRESSO também na via de produção: sem isso, duas marcas
// no mesmo balcão saem com comandas idênticas e ninguém sabe qual é qual.
// Devolve COMO imprimiu ("escpos" | "grafico") — o teste mostra isso na tela, que é
// como se descobre, em cada cliente, se a via boa está valendo.
//
// POR QUE ISTO IMPORTA (a comanda saía cinza): pela impressora do Windows a comanda ia
// como HTML, ou seja, o Chromium rasterizava a página e o driver mandava uma IMAGEM.
// Texto com antialias vira dithering na térmica — pontos esparsos, cinza. O ESC/POS
// nativo usa a fonte da própria impressora, com o ponto cheio: preto sólido, igual ao
// de qualquer outro app de pedidos. O caminho gráfico fica como reserva, porque nem
// toda impressora instalada aceita RAW (impressora virtual, driver "Generic/Text Only").
async function printOn(order, p, ctx) {
  const copies = Math.max(1, Math.min(5, Number(p.copies) || 1));
  const storeName = (ctx && ctx.storeName) || "";
  const opts = {
    width: p.width, storeName, layout: p.layout, roleLabel: p.label,
    darkness: p.darkness || "dark",
    storeTag: ctx && ctx.multi ? storeName : "", // via de produção: de qual loja é
  };
  let how = "escpos";
  let motivo = "";
  for (let i = 0; i < copies; i++) {
    if (p.mode === "network") {
      await escpos.sendNetwork(escpos.buildReceipt(order, opts), p.ip, p.port);
      continue;
    }
    if ((p.render || "escpos") === "escpos") {
      try {
        await escpos.sendPrinter(escpos.buildReceipt(order, opts), p.printerName);
        continue;
      } catch (e) {
        // nunca deixar o pedido sem sair por causa disto: cai no caminho gráfico.
        // O MOTIVO sobe junto — sem ele, "saiu no modo gráfico" é um beco sem saída
        // pra quem está do outro lado tentando entender por que a comanda saiu clara.
        motivo = e.message || String(e);
        console.warn(`[gestou-printer] "${p.label}": ESC/POS falhou (${motivo}) — caindo no modo gráfico`);
      }
    }
    await printHtmlSilent(escpos.buildReceiptHtml(order, { ...opts, offsetMm: p.offsetMm }), p.printerName, escpos.printableMm(p.width));
    how = "grafico";
  }
  return { how, motivo };
}

// Esta impressora atende esta loja? Sem filtro (null/vazio) = todas — é o padrão, e é
// o que resolve o caso comum: duas lojas no mesmo balcão saindo na mesma térmica.
function printerServesStore(p, localStoreId) {
  if (!p.stores || !p.stores.length) return true;
  if (!localStoreId) return true; // pedido sem loja conhecida (teste): não filtra
  return p.stores.includes(localStoreId);
}

// Imprime em TODAS as impressoras ativas da loja do pedido (Caixa, Cozinha 1..N, Fiscal).
// auto=true filtra as que participam da impressão automática.
// Falha PARCIAL (uma imprimiu, outra não) não lança — devolve { fails } pro status
// avisar qual setor falhou, sem reimprimir as que deram certo no próximo ciclo.
// Só lança quando NENHUMA imprimiu (aí o poll tenta de novo).
async function doPrint(order, cfg, { auto = false, store: st = null } = {}) {
  const stores = cfg.stores || [];
  const multi = stores.length > 1;
  const sid = st ? st.id : (order && order._storeId) || null;
  const storeName = (st && st.name) || (order && order._storeName) || cfg.storeName || "";
  const active = (cfg.printers || []).filter((p) => p && p.enabled !== false && (!auto || p.auto !== false));
  const printers = active.filter((p) => printerServesStore(p, sid));
  if (!printers.length) {
    throw new Error(active.length && sid
      ? `nenhuma impressora configurada para ${storeName || "esta loja"} — marque a loja na impressora`
      : "nenhuma impressora ativa — configure em Impressoras");
  }
  const fails = [];
  let okCount = 0;
  for (const p of printers) {
    try {
      await printOn(order, p, { storeName, multi });
      okCount++;
    } catch (e) {
      fails.push(`${p.label || "impressora"}: ${e.message}`);
    }
  }
  if (!okCount) throw new Error(fails.join(" · "));
  return { okCount, fails };
}

// ---------- API ----------
// O token é SEMPRE explícito: cada loja pareada tem o seu, e puxar a fila com o token
// errado traria os pedidos da loja errada.
async function api(pathname, { method = "GET", body, token } = {}) {
  const cfg = store.load();
  const headers = { "Content-Type": "application/json" };
  if (token) headers["X-Print-Token"] = token;
  const res = await fetch(cfg.apiUrl.replace(/\/$/, "") + pathname, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `Erro ${res.status}`);
  return data;
}

// ---------- lojas ----------
function getStore(localId) {
  return (store.load().stores || []).find((s) => s.id === localId) || null;
}

function patchStore(localId, patch) {
  const c = store.load();
  const stores = (c.stores || []).map((s) => (s.id === localId ? { ...s, ...patch } : s));
  return store.save({ stores });
}

// ---------- loop de impressão ----------
function markPrinted(localStoreId, id) {
  if (!id) return;
  const s = getStore(localStoreId);
  if (!s) return;
  const ids = (s.printedIds || []).filter((x) => x !== id);
  ids.push(id);
  while (ids.length > 500) ids.shift();
  patchStore(localStoreId, { printedIds: ids });
}

// Um ciclo de UMA loja. Erro aqui não derruba as outras lojas (o poll captura).
async function pollStore(st) {
  const data = await api("/print/pending?after_id=0&limit=30", { token: st.token });
  const name = data.store_name || st.name;
  const sid = data.store_id == null ? st.storeId : Number(data.store_id);
  if (name !== st.name || sid !== st.storeId) patchStore(st.id, { name, storeId: sid });

  const orders = (data.orders || []).slice().sort((a, b) => a.id - b.id); // asc
  // a lista da tela mistura as lojas — cada pedido carrega de qual veio
  storeOrders[st.id] = orders.slice().reverse().map((o) => ({ ...o, _storeId: st.id, _storeName: name }));

  // 1º ciclo DESTA loja: marca o histórico como já impresso — pedido antigo (ou já
  // aceito antes de parear) não sai de novo; só fica em aberto o que ainda aguarda
  // aceite (PLACED). É por loja: parear a 2ª não pode cuspir o histórico dela.
  let cur = getStore(st.id);
  if (!cur) return null;
  if (!cur.printedSeeded) {
    const hist = orders.filter((o) => o.status !== "PLACED" || o.id <= (cur.lastPrintedId || 0)).map((o) => o.id);
    patchStore(st.id, { printedIds: [...new Set([...(cur.printedIds || []), ...hist])], printedSeeded: true });
    cur = getStore(st.id);
  }

  // Falhas parciais do ciclo (uma impressora imprimiu, outra não): não bloqueiam
  // o pedido (não reimprime as que deram certo), mas aparecem no status.
  const partialFails = [];

  // Reimpressões pedidas no PAINEL (botão Imprimir): sempre imprime, independente
  // do modo automático e do dedupe — o lojista pediu explicitamente. Ack via /done.
  for (const j of data.jobs || []) {
    const key = st.id + ":" + (j && j.job_id);
    if (!j || !j.order || doneJobs.has(key)) continue;
    const r = await doPrint({ ...j.order, _storeId: st.id, _storeName: name }, store.load(), { store: getStore(st.id) });
    partialFails.push(...r.fails);
    doneJobs.add(key); // não repete nem se o ack falhar (guarda em memória)
    api(`/print/jobs/${j.job_id}/done`, { method: "POST", body: {}, token: st.token }).catch(() => {});
  }

  const printed = new Set(cur.printedIds || []);
  const mode = store.load().autoMode || "accepted";
  // "accepted": imprime quando o pedido SAI de Recebidos (a loja aceitou) — inclui
  // pedidos de balcão/PDV que já nascem confirmados. "arrival": imprime na chegada.
  const fila = mode === "off"
    ? []
    : orders.filter((o) => !printed.has(o.id) && (mode === "arrival" || o.status !== "PLACED"));
  for (const o of fila) {
    const r = await doPrint({ ...o, _storeId: st.id, _storeName: name }, store.load(), { auto: true, store: getStore(st.id) });
    partialFails.push(...r.fails);
    markPrinted(st.id, o.id);
  }

  return { name, partialFails };
}

async function poll() {
  const stores = store.load().stores || [];
  if (!stores.length) {
    for (const k of Object.keys(storeStatus)) delete storeStatus[k];
    for (const k of Object.keys(storeOrders)) delete storeOrders[k];
    lastStatus = { ok: false, msg: "não pareado", stores: [] };
    pushStatus(); pushOrders();
    return;
  }
  const live = new Set(stores.map((s) => s.id));
  for (const k of Object.keys(storeStatus)) if (!live.has(k)) delete storeStatus[k];
  for (const k of Object.keys(storeOrders)) if (!live.has(k)) delete storeOrders[k];

  for (const st of stores) {
    try {
      const r = await pollStore(st);
      storeStatus[st.id] = r && r.partialFails.length
        ? { ok: false, msg: "impresso com falha em: " + [...new Set(r.partialFails)].join(" · ") }
        : { ok: true, msg: "conectado" };
    } catch (e) {
      // erro de impressão para NESTA loja (tenta de novo no próximo ciclo, sem pular
      // pedido); as outras lojas seguem imprimindo normalmente.
      storeStatus[st.id] = { ok: false, msg: e.message };
    }
  }

  const list = stores.map((s) => ({ id: s.id, name: s.name, ...(storeStatus[s.id] || { ok: false, msg: "aguardando…" }) }));
  const bad = list.filter((s) => !s.ok);
  lastStatus = bad.length
    ? { ok: false, msg: list.length > 1 ? `${bad[0].name}: ${bad[0].msg}` : bad[0].msg, stores: list }
    : { ok: true, msg: list.length > 1 ? `conectado · ${list.length} lojas` : `conectado · ${list[0].name}`, stores: list };
  pushOrders();
  pushStatus();
}

function pushStatus() {
  if (win && !win.isDestroyed()) win.webContents.send("status", lastStatus);
}

// Lista única com os pedidos de todas as lojas, do mais novo pro mais antigo.
function pushOrders() {
  if (!win || win.isDestroyed()) return;
  const all = [];
  for (const k of Object.keys(storeOrders)) all.push(...(storeOrders[k] || []));
  all.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0) || b.id - a.id);
  win.webContents.send("orders", all.slice(0, 40));
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  poll();
  pollTimer = setInterval(poll, 8000);
}

// ---------- IPC ----------
// Nunca expõe os tokens das lojas ao renderer.
function publicConfig(c) {
  const out = { ...c };
  delete out.token;
  out.stores = (c.stores || []).map((s) => ({ id: s.id, name: s.name }));
  out.paired = (c.stores || []).length > 0;
  return out;
}

ipcMain.handle("get-config", () => ({ ...publicConfig(store.load()), version: app.getVersion() }));
ipcMain.handle("save-config", (_e, patch) => {
  const allowed = ["printers", "autoMode", "apiUrl", "autostart"];
  const clean = {};
  for (const k of allowed) if (k in patch) clean[k] = patch[k];
  if (clean.autoMode && !["accepted", "arrival", "off"].includes(clean.autoMode)) delete clean.autoMode;
  if ("autostart" in clean) clean.autostart = !!clean.autostart;
  if ("printers" in clean && !Array.isArray(clean.printers)) delete clean.printers;
  const c = store.save(clean); // store.save sanitiza cada impressora
  if ("autostart" in clean) applyAutostart(clean.autostart);
  return { ok: true, config: publicConfig(c) };
});
ipcMain.handle("list-printers", () => escpos.listPrinters());
ipcMain.handle("pair", async (_e, code) => {
  const data = await api("/print/claim", { method: "POST", body: { code: String(code).trim().toUpperCase(), name: os.hostname() } });
  const c = store.load();
  const stores = (c.stores || []).slice();
  const sid = data.store_id == null ? null : Number(data.store_id);
  // MESMA loja pareada de novo (código novo porque o antigo foi revogado): troca o
  // token na linha que já existe. Criar uma 2ª linha faria cada pedido sair DUAS vezes.
  const i = stores.findIndex((s) => (sid != null && s.storeId === sid) || (sid == null && s.name === data.store_name));
  if (i >= 0) {
    stores[i] = { ...stores[i], token: data.token, name: data.store_name, storeId: sid };
  } else {
    // loja nova: o 1º ciclo do poll marca o histórico DELA como já impresso e só sai
    // comanda de pedido daqui pra frente
    stores.push({
      id: store.newId("s"), storeId: sid, token: data.token, name: data.store_name,
      printedIds: [], printedSeeded: false, lastPrintedId: 0,
    });
  }
  store.save({ stores });
  startPolling();
  return { ok: true, store_name: data.store_name, already: i >= 0 };
});
ipcMain.handle("unpair", (_e, localStoreId) => {
  const c = store.load();
  const stores = (c.stores || []).filter((s) => !localStoreId || s.id !== localStoreId);
  // tira a loja removida do filtro das impressoras; ficando sem nenhuma, volta a
  // "todas" — impressora com filtro órfão nunca imprimiria nada, em silêncio
  const printers = (c.printers || []).map((p) => {
    if (!p.stores || !p.stores.length) return p;
    const rest = p.stores.filter((id) => id !== localStoreId);
    return { ...p, stores: rest.length ? rest : null };
  });
  store.save({ stores, printers, ...(stores.length ? {} : { token: null, storeName: null }) });
  delete storeStatus[localStoreId];
  delete storeOrders[localStoreId];
  poll();
  return { ok: true };
});
// Teste: com printerId testa SÓ aquela impressora (mesmo desativada — pra calibrar);
// sem id, testa todas as ativas.
ipcMain.handle("test-print", async (_e, printerId) => {
  const cfg = store.load();
  const first = (cfg.stores || [])[0] || null;
  const ctx = { storeName: (first && first.name) || "Loja de Teste", multi: (cfg.stores || []).length > 1 };
  if (printerId) {
    const p = (cfg.printers || []).find((x) => x.id === printerId);
    if (!p) throw new Error("impressora não encontrada — salve antes de testar");
    const r = await printOn(SAMPLE, p, ctx);
    return { ok: true, how: r.how, motivo: r.motivo };
  }
  const r = await doPrint(SAMPLE, cfg);
  if (r.fails.length) throw new Error("falha em: " + r.fails.join(" · "));
  return { ok: true };
});
ipcMain.handle("print-order", async (_e, order) => {
  const cfg = store.load();
  const st = (cfg.stores || []).find((s) => s.id === order._storeId) || null;
  const r = await doPrint(order, cfg, { store: st });
  if (st) markPrinted(st.id, order.id); // impresso na mão não sai de novo quando o pedido for aceito
  if (r.fails.length) throw new Error("falha em: " + r.fails.join(" · "));
  return { ok: true };
});

const SAMPLE = {
  code: "#TESTE", created_at: new Date().toISOString(), channel: "ONLINE_DELIVERY",
  customer_name: "Cliente de Teste", customer_phone: "(21) 99999-9999",
  address: { street: "Rua Exemplo", number: "100", neighborhood: "Centro", reference: "Portao azul" },
  items: [{ qty: 1, product_name: "Combo Teste", total_cents: 3990, options: [{ option_name: "Sem cebola" }], notes: "capricha" }],
  subtotal_cents: 3990, delivery_fee_cents: 500, discount_cents: 0, total_cents: 4490,
  payment_status: "PAID",
};

const startHidden = process.argv.includes("--hidden"); // vindo do autostart do Windows

// Instância única: se o app já está rodando (ex.: iniciou com o Windows) e o usuário
// clica no atalho, só traz a janela existente pra frente — não abre duplicado.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
  });

  app.whenReady().then(() => {
    createWindow(!startHidden); // autostart → nasce escondido na bandeja
    createTray();
    startPolling();
    // reaplica o registro de autostart a cada boot — quem atualizou de versão antiga
    // (sem a config) ganha o padrão ligado sem precisar mexer em nada
    applyAutostart(store.load().autostart !== false);
    // auto-atualização (baixa do GitHub Releases e instala no próximo reinício)
    if (autoUpdater) {
      autoUpdater.autoDownload = true;
      autoUpdater.checkForUpdatesAndNotify().catch(() => {});
      setInterval(() => autoUpdater.checkForUpdatesAndNotify().catch(() => {}), 6 * 60 * 60 * 1000);
    }
    app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
}
app.on("window-all-closed", () => { /* mantém rodando na bandeja */ });
