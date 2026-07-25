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
let lastStatus = { ok: true, msg: "iniciando…" };

function createWindow() {
  win = new BrowserWindow({
    width: 720, height: 760, minWidth: 560, minHeight: 560,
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
    w.webContents.once("did-finish-load", async () => {
      try {
        // mede a altura real do conteúdo e imprime numa página do tamanho EXATO da comanda
        // (largura imprimível + altura do conteúdo) — evita página em branco / conteúdo fora da área
        const px = await w.webContents.executeJavaScript("document.body.scrollHeight");
        const MICRON = 25400 / 96; // 1px CSS (96dpi) em microns
        const width = Math.round((widthMm || 72) * 1000);
        const height = Math.max(Math.round((Number(px) + 6) * MICRON), 20000);
        w.webContents.print(
          { silent: true, deviceName: deviceName || undefined, margins: { marginType: "none" }, printBackground: true, pageSize: { width, height } },
          (ok, err) => finish(ok ? resolve : reject, ok ? undefined : new Error(err || "impressão não concluída pelo Windows")),
        );
      } catch (e) {
        finish(reject, e);
      }
    });
    w.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  });
}

async function doPrint(order, cfg) {
  const copies = Math.max(1, Math.min(5, cfg.copies || 1));
  for (let i = 0; i < copies; i++) {
    if (cfg.mode === "network") {
      await escpos.sendNetwork(escpos.buildReceipt(order, { width: cfg.width, storeName: cfg.storeName }), cfg.ip, cfg.port);
    } else {
      await printHtmlSilent(escpos.buildReceiptHtml(order, { width: cfg.width, storeName: cfg.storeName }), cfg.printerName, escpos.printableMm(cfg.width));
    }
  }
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
async function poll() {
  const cfg = store.load();
  if (!cfg.token) { lastStatus = { ok: false, msg: "não pareado" }; pushStatus(); return; }
  try {
    const data = await api("/print/pending?after_id=0&limit=30");
    if (data.store_name && data.store_name !== cfg.storeName) store.save({ storeName: data.store_name });
    const orders = (data.orders || []).slice().sort((a, b) => a.id - b.id); // asc
    const novos = orders.filter((o) => o.id > (store.load().lastPrintedId || 0));
    if (cfg.auto) {
      for (const o of novos) {
        try {
          await doPrint(o, store.load());
          store.save({ lastPrintedId: Math.max(store.load().lastPrintedId || 0, o.id) });
        } catch (e) {
          lastStatus = { ok: false, msg: "erro ao imprimir: " + e.message };
          pushStatus();
          return; // para; tenta de novo no próximo ciclo (não pula pedido)
        }
      }
    }
    lastStatus = { ok: true, msg: `conectado · ${data.store_name || ""}` };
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
  const allowed = ["mode", "printerName", "ip", "port", "width", "copies", "auto", "apiUrl"];
  const clean = {};
  for (const k of allowed) if (k in patch) clean[k] = patch[k];
  const c = store.save(clean);
  return { ok: true, config: { ...c, token: c.token ? "•••" : null, paired: !!c.token } };
});
ipcMain.handle("list-printers", () => escpos.listPrinters());
ipcMain.handle("pair", async (_e, code) => {
  const data = await api("/print/claim", { method: "POST", body: { code: String(code).trim().toUpperCase(), name: os.hostname() } });
  // ao parear, pula o histórico: só imprime pedidos que chegarem daqui pra frente
  store.save({ token: data.token, storeName: data.store_name });
  try {
    const pend = await api("/print/pending?after_id=0&limit=1", { token: data.token });
    const maxId = (pend.orders || []).reduce((m, o) => Math.max(m, o.id), 0);
    store.save({ lastPrintedId: maxId });
  } catch { /* sem pedidos ainda */ }
  startPolling();
  return { ok: true, store_name: data.store_name };
});
ipcMain.handle("unpair", () => { store.save({ token: null, storeName: null, lastPrintedId: 0 }); return { ok: true }; });
ipcMain.handle("test-print", async () => {
  await doPrint(SAMPLE, store.load());
  return { ok: true };
});
ipcMain.handle("print-order", async (_e, order, copies) => {
  await doPrint(order, { ...store.load(), copies: copies || store.load().copies });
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

app.whenReady().then(() => {
  createWindow();
  createTray();
  startPolling();
  // auto-atualização (baixa do GitHub Releases e instala no próximo reinício)
  if (autoUpdater) {
    autoUpdater.autoDownload = true;
    autoUpdater.checkForUpdatesAndNotify().catch(() => {});
    setInterval(() => autoUpdater.checkForUpdatesAndNotify().catch(() => {}), 6 * 60 * 60 * 1000);
  }
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on("window-all-closed", () => { /* mantém rodando na bandeja */ });
