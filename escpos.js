// Geração e envio de comanda em ESC/POS (direto na térmica), sem diálogo do sistema.
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const ESC = 0x1b, GS = 0x1d;
const INIT = [ESC, 0x40];
const ALIGN_L = [ESC, 0x61, 0], ALIGN_C = [ESC, 0x61, 1];
const BOLD_ON = [ESC, 0x45, 1], BOLD_OFF = [ESC, 0x45, 0];
const BIG_ON = [GS, 0x21, 0x11], BIG_OFF = [GS, 0x21, 0x00];
const CUT = [GS, 0x56, 66, 0]; // corte parcial com avanço

function cols(width) { return width === 58 ? 32 : 48; }

// tira acentos (garante legibilidade em qualquer codepage de impressora)
function ascii(s) {
  return String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\x00-\x7f]/g, "");
}
function brl(c) { return "R$ " + (Number(c || 0) / 100).toFixed(2).replace(".", ","); }

class Doc {
  constructor(width) { this.w = cols(width); this.buf = [INIT]; }
  raw(a) { this.buf.push(a); return this; }
  text(s) { this.buf.push(Buffer.from(ascii(s), "latin1")); return this; }
  nl(n = 1) { for (let i = 0; i < n; i++) this.buf.push(Buffer.from("\n", "latin1")); return this; }
  line(ch = "-") { return this.text(ch.repeat(this.w)).nl(); }
  center(s) { this.raw(ALIGN_C).text(s).nl().raw(ALIGN_L); return this; }
  // esquerda + direita na mesma linha (quebra a esquerda se não couber)
  lr(left, right) {
    left = ascii(left); right = ascii(right);
    const max = this.w - right.length - 1;
    if (left.length <= max) {
      const pad = this.w - left.length - right.length;
      this.text(left + " ".repeat(Math.max(1, pad)) + right).nl();
    } else {
      // quebra o texto da esquerda em várias linhas; preço na última
      let l = left;
      while (l.length > this.w) { this.text(l.slice(0, this.w)).nl(); l = l.slice(this.w); }
      const pad = this.w - l.length - right.length;
      if (pad >= 1) this.text(l + " ".repeat(pad) + right).nl();
      else this.text(l).nl().lr("", right);
    }
    return this;
  }
  wrap(s, indent = "") {
    s = ascii(s);
    const max = this.w - indent.length;
    while (s.length > max) { this.text(indent + s.slice(0, max)).nl(); s = s.slice(max); }
    if (s) this.text(indent + s).nl();
    return this;
  }
  toBuffer() { this.raw(CUT); return Buffer.concat(this.buf.map((b) => (Buffer.isBuffer(b) ? b : Buffer.from(b)))); }
}

function buildReceipt(order, { width = 80, storeName = "", layout = "full", roleLabel = "" } = {}) {
  if (layout === "kitchen") return buildKitchenReceipt(order, { width, roleLabel });
  const d = new Doc(width);
  d.raw(ALIGN_C).raw(BOLD_ON).raw(BIG_ON).text(storeName || order.store_name || "Pedido").nl().raw(BIG_OFF).raw(BOLD_OFF);
  d.raw(BOLD_ON).text(`PEDIDO ${order.code || ""}`).nl().raw(BOLD_OFF);
  try { d.text(new Date(order.created_at).toLocaleString("pt-BR")).nl(); } catch { /* ignore */ }
  d.raw(ALIGN_L).line();

  const takeout = order.channel === "ONLINE_PICKUP";
  d.raw(BOLD_ON).text(takeout ? "RETIRADA NA LOJA" : "ENTREGA").nl().raw(BOLD_OFF);
  if (order.customer_name) d.text(order.customer_name).nl();
  if (order.customer_phone) d.text(order.customer_phone).nl();

  if (!takeout && order.address) {
    const a = order.address;
    d.wrap(`${a.street || ""}, ${a.number || ""}${a.complement ? " - " + a.complement : ""}`);
    if (a.neighborhood) d.text(a.neighborhood).nl();
    if (a.reference) d.wrap(`Ref: ${a.reference}`);
  }
  d.line();

  for (const it of order.items || []) {
    d.lr(`${it.qty}x ${it.product_name}`, brl(it.total_cents));
    for (const op of it.options || []) d.wrap(`+ ${op.option_name}`, "  ");
    if (it.notes) d.wrap(`obs: ${it.notes}`, "  ");
  }
  d.line();

  if (order.subtotal_cents != null) d.lr("Subtotal", brl(order.subtotal_cents));
  if (order.delivery_fee_cents) d.lr("Entrega", brl(order.delivery_fee_cents));
  if (order.service_fee_cents) d.lr("Servico", brl(order.service_fee_cents));
  if (order.discount_cents) d.lr("Desconto", "-" + brl(order.discount_cents));
  d.raw(BOLD_ON).lr("TOTAL", brl(order.total_cents)).raw(BOLD_OFF);

  const pay = order.payment_status === "PAID" ? "PAGO ONLINE"
    : order.pod_method ? `PAGA NA ${takeout ? "RETIRADA" : "ENTREGA"}: ${order.pod_method.toUpperCase()}`
    : "";
  if (pay) d.text(pay).nl();
  if (order.pod_method === "cash" && order.change_for_cents) d.text(`Troco para ${brl(order.change_for_cents)}`).nl();
  if (order.receipt_cpf) d.text(`CPF na nota: ${order.receipt_cpf}`).nl();
  if (order.notes) { d.line(); d.wrap(`Observacao: ${order.notes}`); }

  d.nl(1).center("gestou. cardapio").nl(2);
  return d.toBuffer();
}

// Via de PRODUÇÃO (cozinha/bar): sem preços nem pagamento — só o que a estação
// precisa pra montar o pedido, em letra grande.
function buildKitchenReceipt(order, { width = 80, roleLabel = "" } = {}) {
  const d = new Doc(width);
  d.raw(ALIGN_C).raw(BOLD_ON).raw(BIG_ON).text(roleLabel || "COZINHA").nl();
  d.text(`PEDIDO ${order.code || ""}`).nl().raw(BIG_OFF).raw(BOLD_OFF);
  try { d.text(new Date(order.created_at).toLocaleString("pt-BR")).nl(); } catch { /* ignore */ }
  d.raw(ALIGN_L).line();

  const takeout = order.channel === "ONLINE_PICKUP";
  d.raw(BOLD_ON).text(takeout ? "RETIRADA NA LOJA" : "ENTREGA").nl().raw(BOLD_OFF);
  if (order.customer_name) d.text(order.customer_name).nl();
  d.line();

  // com fonte dupla (BIG) cabem METADE das colunas — quebra na metade da largura
  const half = Math.max(10, Math.floor(cols(width) / 2));
  for (const it of order.items || []) {
    let line = ascii(`${it.qty}x ${it.product_name}`);
    d.raw(BOLD_ON).raw(BIG_ON);
    while (line.length > half) { d.text(line.slice(0, half)).nl(); line = line.slice(half); }
    if (line) d.text(line).nl();
    d.raw(BIG_OFF).raw(BOLD_OFF);
    for (const op of it.options || []) d.wrap(`+ ${op.option_name}`, "  ");
    if (it.notes) d.raw(BOLD_ON).wrap(`OBS: ${it.notes}`, "  ").raw(BOLD_OFF);
    d.nl();
  }

  if (order.notes) { d.line(); d.raw(BOLD_ON).wrap(`OBSERVACAO: ${order.notes}`).raw(BOLD_OFF); }
  d.nl(1).center("gestou. cardapio").nl(2);
  return d.toBuffer();
}

// ---- HTML da comanda (pra impressora instalada no Windows: impressão silenciosa via driver/GDID) ----
function esc(s) { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

// largura IMPRIMÍVEL (não a do papel): 58mm de papel = ~48mm imprimíveis; 80mm = ~72mm
function printableMm(width) { return width === 58 ? 48 : 72; }

function buildReceiptHtml(order, { width = 80, storeName = "", offsetMm = 0, layout = "full", roleLabel = "" } = {}) {
  if (layout === "kitchen") return buildKitchenReceiptHtml(order, { width, offsetMm, roleLabel });
  const mm = printableMm(width);
  const off = Number(offsetMm) || 0; // negativo = empurra p/ esquerda
  const takeout = order.channel === "ONLINE_PICKUP";
  let dt = "";
  try { dt = new Date(order.created_at).toLocaleString("pt-BR"); } catch { /* ignore */ }

  const items = (order.items || []).map((it) => {
    const opts = (it.options || []).map((o) => `<div class="opt">+ ${esc(o.option_name)}</div>`).join("");
    const notes = it.notes ? `<div class="opt">obs: ${esc(it.notes)}</div>` : "";
    return `<div class="row"><span>${it.qty}x ${esc(it.product_name)}</span><span>${brl(it.total_cents)}</span></div>${opts}${notes}`;
  }).join("");

  const addr = (!takeout && order.address)
    ? `<div class="line"></div><div>${esc(order.address.street || "")}, ${esc(order.address.number || "")}${order.address.complement ? " - " + esc(order.address.complement) : ""}</div>${order.address.neighborhood ? `<div>${esc(order.address.neighborhood)}</div>` : ""}${order.address.reference ? `<div>Ref: ${esc(order.address.reference)}</div>` : ""}`
    : "";

  const totalRow = (lbl, v, cls = "") => `<div class="tot ${cls}"><span>${lbl}</span><span>${v}</span></div>`;
  let totals = "";
  if (order.subtotal_cents != null) totals += totalRow("Subtotal", brl(order.subtotal_cents));
  if (order.delivery_fee_cents) totals += totalRow("Entrega", brl(order.delivery_fee_cents));
  if (order.service_fee_cents) totals += totalRow("Servico", brl(order.service_fee_cents));
  if (order.discount_cents) totals += totalRow("Desconto", "-" + brl(order.discount_cents));
  totals += totalRow("TOTAL", brl(order.total_cents), "b");

  const pay = order.payment_status === "PAID" ? "PAGO ONLINE"
    : order.pod_method ? `PAGA NA ${takeout ? "RETIRADA" : "ENTREGA"}: ${esc(order.pod_method).toUpperCase()}` : "";
  const change = order.pod_method === "cash" && order.change_for_cents ? `<div>Troco para ${brl(order.change_for_cents)}</div>` : "";

  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { margin: 0; }
    * { box-sizing: border-box; }
    html, body { width: ${mm}mm; margin: 0; padding: 0; }
    body { margin-left: ${off}mm; padding: 1mm 1mm 4mm; font-family: 'Courier New', monospace; font-size: 12px; line-height: 1.35; color: #000; }
    .c { text-align: center; } .b { font-weight: bold; } .big { font-size: 17px; font-weight: bold; }
    .line { border-top: 1px dashed #000; margin: 5px 0; }
    .row, .tot { display: flex; justify-content: space-between; gap: 6px; }
    .opt { padding-left: 10px; font-size: 11px; }
    .foot { text-align: center; margin-top: 8px; font-size: 11px; }
  </style></head><body>
    <div class="c big">${esc(storeName || order.store_name || "Pedido")}</div>
    <div class="c b">PEDIDO ${esc(order.code || "")}</div>
    ${dt ? `<div class="c">${esc(dt)}</div>` : ""}
    <div class="line"></div>
    <div class="b">${takeout ? "RETIRADA NA LOJA" : "ENTREGA"}</div>
    ${order.customer_name ? `<div>${esc(order.customer_name)}</div>` : ""}
    ${order.customer_phone ? `<div>${esc(order.customer_phone)}</div>` : ""}
    ${addr}
    <div class="line"></div>
    ${items}
    <div class="line"></div>
    ${totals}
    ${pay ? `<div style="margin-top:4px">${pay}</div>` : ""}
    ${change}
    ${order.receipt_cpf ? `<div>CPF na nota: ${esc(order.receipt_cpf)}</div>` : ""}
    ${order.notes ? `<div class="line"></div><div>Obs.: ${esc(order.notes)}</div>` : ""}
    <div class="foot">gestou. cardapio</div>
  </body></html>`;
}

// Via de PRODUÇÃO em HTML (cozinha/bar via driver do Windows): sem preços,
// itens em letra grande — só o que a estação precisa pra montar o pedido.
function buildKitchenReceiptHtml(order, { width = 80, offsetMm = 0, roleLabel = "" } = {}) {
  const mm = printableMm(width);
  const off = Number(offsetMm) || 0;
  const takeout = order.channel === "ONLINE_PICKUP";
  let dt = "";
  try { dt = new Date(order.created_at).toLocaleString("pt-BR"); } catch { /* ignore */ }

  const items = (order.items || []).map((it) => {
    const opts = (it.options || []).map((o) => `<div class="opt">+ ${esc(o.option_name)}</div>`).join("");
    const notes = it.notes ? `<div class="opt b">OBS: ${esc(it.notes)}</div>` : "";
    return `<div class="item">${it.qty}x ${esc(it.product_name)}</div>${opts}${notes}`;
  }).join("");

  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { margin: 0; }
    * { box-sizing: border-box; }
    html, body { width: ${mm}mm; margin: 0; padding: 0; }
    body { margin-left: ${off}mm; padding: 1mm 1mm 4mm; font-family: 'Courier New', monospace; font-size: 12px; line-height: 1.35; color: #000; }
    .c { text-align: center; } .b { font-weight: bold; } .big { font-size: 17px; font-weight: bold; }
    .line { border-top: 1px dashed #000; margin: 5px 0; }
    .item { font-size: 16px; font-weight: bold; margin-top: 4px; }
    .opt { padding-left: 10px; font-size: 12px; }
    .foot { text-align: center; margin-top: 8px; font-size: 11px; }
  </style></head><body>
    <div class="c big">${esc(roleLabel || "COZINHA")}</div>
    <div class="c big">PEDIDO ${esc(order.code || "")}</div>
    ${dt ? `<div class="c">${esc(dt)}</div>` : ""}
    <div class="line"></div>
    <div class="b">${takeout ? "RETIRADA NA LOJA" : "ENTREGA"}</div>
    ${order.customer_name ? `<div>${esc(order.customer_name)}</div>` : ""}
    <div class="line"></div>
    ${items}
    ${order.notes ? `<div class="line"></div><div class="b">OBSERVACAO: ${esc(order.notes)}</div>` : ""}
    <div class="foot">gestou. cardapio</div>
  </body></html>`;
}

function sendNetwork(buffer, ip, port = 9100) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: ip, port: Number(port) || 9100 }, () => sock.write(buffer, () => sock.end()));
    sock.on("close", () => resolve());
    sock.on("error", reject);
    sock.setTimeout(8000, () => { sock.destroy(); reject(new Error("timeout na impressora de rede")); });
  });
}

// Lista as impressoras instaladas no Windows via PowerShell (sem módulo nativo).
function listPrinters() {
  return new Promise((resolve) => {
    execFile(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", "Get-Printer | Select-Object -ExpandProperty Name"],
      { windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        resolve(stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      },
    );
  });
}

// P/Invoke winspool: manda os bytes ESC/POS em RAW pra impressora instalada (USB ou rede).
const _PS_RAW = `param([string]$printer,[string]$path)
$ErrorActionPreference='Stop'
Add-Type @"
using System; using System.Runtime.InteropServices;
public class GestouRaw {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] public struct DI { [MarshalAs(UnmanagedType.LPWStr)] public string n; [MarshalAs(UnmanagedType.LPWStr)] public string o; [MarshalAs(UnmanagedType.LPWStr)] public string t; }
 [DllImport("winspool.drv",CharSet=CharSet.Unicode,SetLastError=true)] public static extern bool OpenPrinter(string s,out IntPtr h,IntPtr p);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool ClosePrinter(IntPtr h);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool StartDocPrinter(IntPtr h,int l,ref DI d);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool EndDocPrinter(IntPtr h);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool StartPagePrinter(IntPtr h);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool EndPagePrinter(IntPtr h);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool WritePrinter(IntPtr h,byte[] b,int c,out int w);
 public static void Send(string pr,byte[] by){ IntPtr h; if(!OpenPrinter(pr,out h,IntPtr.Zero)) throw new Exception("Nao consegui abrir a impressora: "+pr); var d=new DI(); d.n="Gestou"; d.t="RAW"; StartDocPrinter(h,1,ref d); StartPagePrinter(h); int w; WritePrinter(h,by,by.Length,out w); EndPagePrinter(h); EndDocPrinter(h); ClosePrinter(h); }
}
"@
[GestouRaw]::Send($printer,[IO.File]::ReadAllBytes($path))`;

function sendPrinter(buffer, printerName) {
  return new Promise((resolve, reject) => {
    if (!printerName) return reject(new Error("Nenhuma impressora selecionada."));
    const stamp = Date.now() + "-" + Math.floor(Math.random() * 1e6);
    const bin = path.join(os.tmpdir(), `gestou-${stamp}.bin`);
    const ps1 = path.join(os.tmpdir(), `gestou-${stamp}.ps1`);
    try {
      fs.writeFileSync(bin, buffer);
      fs.writeFileSync(ps1, _PS_RAW, "utf8");
    } catch (e) {
      return reject(e);
    }
    execFile(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1, printerName, bin],
      { windowsHide: true, timeout: 15000 },
      (err, _stdout, stderr) => {
        try { fs.unlinkSync(bin); } catch { /* ignore */ }
        try { fs.unlinkSync(ps1); } catch { /* ignore */ }
        if (err) return reject(new Error((stderr || err.message || "falha na impressão").toString().trim().slice(0, 200)));
        resolve();
      },
    );
  });
}

module.exports = { buildReceipt, buildReceiptHtml, printableMm, listPrinters, sendNetwork, sendPrinter };
