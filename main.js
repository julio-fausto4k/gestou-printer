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
// jobs de reimpressão já impressos nesta sessão (evita repetir se o ack /done falhar)
const doneJobs = new Set();
let lastStatus = { ok: true, msg: "iniciando…" };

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
// Devolve COMO imprimiu ("escpos" | "grafico") — o teste mostra isso na tela, que é
// como se descobre, em cada cliente, se a via boa está valendo.
//
// POR QUE ISTO IMPORTA (a comanda saía cinza): pela impressora do Windows a comanda ia
// como HTML, ou seja, o Chromium rasterizava a página e o driver mandava uma IMAGEM.
// Texto com antialias vira dithering na térmica — pontos esparsos, cinza. O ESC/POS
// nativo usa a fonte da própria impressora, com o ponto cheio: preto sólido, igual ao
// de qualquer outro app de pedidos. O caminho gráfico fica como reserva, porque nem
// toda impressora instalada aceita RAW (impressora virtual, driver "Generic/Text Only").
async function printOn(order, p, cfg) {
  const copies = Math.max(1, Math.min(5, Number(p.copies) || 1));
  const opts = {
    width: p.width, storeName: cfg.storeName, layout: p.layout, roleLabel: p.label,
    darkness: p.darkness || "dark",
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

// Imprime em TODAS as impressoras ativas (Caixa, Cozinha 1..N, Fiscal...).
// auto=true filtra as que participam da impressão automática.
// Falha PARCIAL (uma imprimiu, outra não) não lança — devolve { fails } pro status
// avisar qual setor falhou, sem reimprimir as que deram certo no próximo ciclo.
// Só lança quando NENHUMA imprimiu (aí o poll tenta de novo).
async function doPrint(order, cfg, { auto = false } = {}) {
  const printers = (cfg.printers || []).filter((p) => p && p.enabled !== false && (!auto || p.auto !== false));
  if (!printers.length) throw new Error("nenhuma impressora ativa — configure em Impressoras");
  const fails = [];
  let okCount = 0;
  for (const p of printers) {
    try {
      await printOn(order, p, cfg);
      okCount++;
    } catch (e) {
      fails.push(`${p.label || "impressora"}: ${e.message}`);
    }
  }
  if (!okCount) throw new Error(fails.join(" · "));
  return { okCount, fails };
}

// ---------- API ----------
async function api(pathname, { method = "GET", body, token } = {}) {
  const cfg = store.load();
  const headers = { "Content-Type": "application/json" };
  if (token || cfg.token) headers["X-Print-Token"] = token || cfg.token;
  const res = await fetch(cfg.apiUrl.replace(/\/$/, "") + pathname, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `Erro ${res.status}`);
  return data;
}

// ---------- loop de impressão ----------
function markPrinted(id) {
  if (!id) return;
  const c = store.load();
  const ids = (c.printedIds || []).filter((x) => x !== id);
  ids.push(id);
  while (ids.length > 500) ids.shift();
  store.save({ printedIds: ids });
}

async function poll() {
  const cfg = store.load();
  if (!cfg.token) { lastStatus = { ok: false, msg: "não pareado" }; pushStatus(); return; }
  try {
    const data = await api("/print/pending?after_id=0&limit=30");
    if (data.store_name && data.store_name !== cfg.storeName) store.save({ storeName: data.store_name });
    const orders = (data.orders || []).slice().sort((a, b) => a.id - b.id); // asc

    // 1º ciclo desta instalação/pareamento: marca o histórico como já impresso —
    // pedido antigo (ou já aceito antes do update) não sai de novo; só fica em aberto
    // o que ainda está aguardando aceite (PLACED).
    let c = store.load();
    if (!c.printedSeeded) {
      const hist = orders.filter((o) => o.status !== "PLACED" || o.id <= (c.lastPrintedId || 0)).map((o) => o.id);
      c = store.save({ printedIds: [...new Set([...(c.printedIds || []), ...hist])], printedSeeded: true });
    }

    // Falhas parciais do ciclo (uma impressora imprimiu, outra não): não bloqueiam
    // o pedido (não reimprime as que deram certo), mas aparecem no status.
    let partialFails = [];

    // Reimpressões pedidas no PAINEL (botão Imprimir): sempre imprime, independente
    // do modo automático e do dedupe — o lojista pediu explicitamente. Ack via /done.
    for (const j of data.jobs || []) {
      if (!j || !j.order || doneJobs.has(j.job_id)) continue;
      try {
        const r = await doPrint(j.order, store.load());
        partialFails.push(...r.fails);
        doneJobs.add(j.job_id); // não repete nem se o ack falhar (guarda em memória)
        api(`/print/jobs/${j.job_id}/done`, { method: "POST", body: {} }).catch(() => {});
      } catch (e) {
        lastStatus = { ok: false, msg: "erro ao imprimir: " + e.message };
        pushStatus();
        return; // tenta de novo no próximo ciclo
      }
    }

    const printed = new Set(c.printedIds || []);
    const mode = c.autoMode || "accepted";
    // "accepted": imprime quando o pedido SAI de Recebidos (a loja aceitou) — inclui
    // pedidos de balcão/PDV que já nascem confirmados. "arrival": imprime na chegada.
    const fila = mode === "off"
      ? []
      : orders.filter((o) => !printed.has(o.id) && (mode === "arrival" || o.status !== "PLACED"));
    for (const o of fila) {
      try {
        const r = await doPrint(o, store.load(), { auto: true });
        partialFails.push(...r.fails);
        markPrinted(o.id);
      } catch (e) {
        lastStatus = { ok: false, msg: "erro ao imprimir: " + e.message };
        pushStatus();
        return; // para; tenta de novo no próximo ciclo (não pula pedido)
      }
    }
    lastStatus = partialFails.length
      ? { ok: false, msg: "impresso com falha em: " + [...new Set(partialFails)].join(" · ") }
      : { ok: true, msg: `conectado · ${data.store_name || ""}` };
    if (win && !win.isDestroyed()) win.webContents.send("orders", orders.slice().reverse()); // desc p/ UI
    pushStatus();
  } catch (e) {
    lastStatus = { ok: false, msg: e.message };
    pushStatus();
  }
}

function pushStatus() {
  if (win && !win.isDestroyed()) win.webContents.send("status", lastStatus);
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  poll();
  pollTimer = setInterval(poll, 8000);
}

// ---------- IPC ----------
ipcMain.handle("get-config", () => {
  const c = store.load();
  return { ...c, token: c.token ? "•••" : null, paired: !!c.token, version: app.getVersion() }; // não expõe o token cru
});
ipcMain.handle("save-config", (_e, patch) => {
  const allowed = ["printers", "autoMode", "apiUrl", "autostart"];
  const clean = {};
  for (const k of allowed) if (k in patch) clean[k] = patch[k];
  if (clean.autoMode && !["accepted", "arrival", "off"].includes(clean.autoMode)) delete clean.autoMode;
  if ("autostart" in clean) clean.autostart = !!clean.autostart;
  if ("printers" in clean && !Array.isArray(clean.printers)) delete clean.printers;
  const c = store.save(clean); // store.save sanitiza cada impressora
  if ("autostart" in clean) applyAutostart(clean.autostart);
  return { ok: true, config: { ...c, token: c.token ? "•••" : null, paired: !!c.token } };
});
ipcMain.handle("list-printers", () => escpos.listPrinters());
ipcMain.handle("pair", async (_e, code) => {
  const data = await api("/print/claim", { method: "POST", body: { code: String(code).trim().toUpperCase(), name: os.hostname() } });
  // ao parear, zera o controle: o 1º ciclo do poll marca o histórico como já impresso
  // e só sai comanda de pedido daqui pra frente
  store.save({ token: data.token, storeName: data.store_name, printedIds: [], printedSeeded: false, lastPrintedId: 0 });
  startPolling();
  return { ok: true, store_name: data.store_name };
});
ipcMain.handle("unpair", () => { store.save({ token: null, storeName: null, printedIds: [], printedSeeded: false, lastPrintedId: 0 }); return { ok: true }; });
// Teste: com printerId testa SÓ aquela impressora (mesmo desativada — pra calibrar);
// sem id, testa todas as ativas.
ipcMain.handle("test-print", async (_e, printerId) => {
  const cfg = store.load();
  if (printerId) {
    const p = (cfg.printers || []).find((x) => x.id === printerId);
    if (!p) throw new Error("impressora não encontrada — salve antes de testar");
    const r = await printOn(SAMPLE, p, cfg);
    return { ok: true, how: r.how, motivo: r.motivo };
  }
  const r = await doPrint(SAMPLE, cfg);
  if (r.fails.length) throw new Error("falha em: " + r.fails.join(" · "));
  return { ok: true };
});
ipcMain.handle("print-order", async (_e, order) => {
  const r = await doPrint(order, store.load());
  markPrinted(order.id); // impresso na mão não sai de novo quando o pedido for aceito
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
