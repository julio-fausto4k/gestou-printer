// Geração e envio de comanda em ESC/POS (direto na térmica), sem diálogo do sistema.
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const ESC = 0x1b, GS = 0x1d, DC2 = 0x12;
const INIT = [ESC, 0x40];

// ---- intensidade (por que a comanda saia CLARA) ------------------------------------
// Duas causas, e a segunda so aparece comparando com outro app na MESMA impressora:
//  1) no modo USB a comanda ia como IMAGEM (HTML pelo driver do Windows) — texto com
//     antialias vira dithering na termica, ou seja, cinza. O ESC/POS nativo usa a fonte
//     da propria impressora, ponto cheio: preto solido. (o conserto esta no main.js)
//  2) o ESC @ reseta a termica para o aquecimento de FABRICA (heating time 800us), que
//     e conservador. Estes comandos sobem a energia por ponto.
// ESC 7 n1 n2 n3 = max heating dots (unidade 8 pontos, padrao 7) / heating time (10us,
//   padrao 80, faixa 3-255) / heating interval (10us, padrao 2).
// DC2 # n = densidade nos bits D4-D0 (50% + 5%*n) e break time em D7-D5 (n*250us).
// Impressora que nao conhece o comando ignora — por isso o nivel mais agressivo e opcional.
const HEAT = (dots, time, interval) => [ESC, 0x37, dots, time, interval];
const DENSITY = (density, breakTime) => [DC2, 0x23, ((breakTime & 7) << 5) | (density & 31)];

const DARKNESS = {
  normal: [],                                        // como saia antes (padrao de fabrica)
  dark: [HEAT(11, 150, 40)],                         // ~1,5ms por ponto (fabrica: 0,8ms)
  darker: [HEAT(11, 210, 40), DENSITY(14, 2)],       // para termica gasta / papel ruim
};
function darknessCmds(level) {
  return DARKNESS[level] || DARKNESS.dark;
}
const ALIGN_L = [ESC, 0x61, 0], ALIGN_C = [ESC, 0x61, 1];
const BOLD_ON = [ESC, 0x45, 1], BOLD_OFF = [ESC, 0x45, 0];
// GS ! n: bits 4-6 = largura, bits 0-2 = altura.
//  BIG  (0x11) = largura E altura dobradas -> le de longe, mas cabe METADE das colunas.
//  TALL (0x01) = so a ALTURA dobra -> letra alta e legivel SEM perder coluna nenhuma,
//  que e o que faz o nome do item caber numa linha em vez de virar sopa de 3 linhas.
const BIG_ON = [GS, 0x21, 0x11], BIG_OFF = [GS, 0x21, 0x00];
const TALL_ON = [GS, 0x21, 0x01], TALL_OFF = [GS, 0x21, 0x00];
const CUT = [GS, 0x56, 66, 0]; // corte parcial com avanço

function cols(width) { return width === 58 ? 32 : 48; }

// tira acentos (garante legibilidade em qualquer codepage de impressora)
function ascii(s) {
  return String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\x00-\x7f]/g, "");
}
function brl(c) { return "R$ " + (Number(c || 0) / 100).toFixed(2).replace(".", ","); }

// Quebra por PALAVRA. Cortar no meio da palavra ("1x Combo Ryo (11 Pec" / "as + Temaki")
// e o que mais atrapalha quem le a comanda correndo na cozinha.
const NOBREAK = ""; // marcador interno: espaco que NAO pode virar quebra de linha
function wordWrap(s, max) {
  const out = [];
  let line = "";
  // "R$ 200,00" e UM token: sem isso a quebra separava o R$ do valor e a comanda saia
  // com "Troco para R$" numa linha e "59,40)" na outra — o mesmo defeito do preco.
  const src = String(s ?? "").replace(/R\$\s+/g, "R$" + NOBREAK);
  for (const w of src.split(/\s+/).filter(Boolean)) {
    let word = w;
    while (word.length > max) {           // palavra maior que a linha inteira: corta mesmo
      if (line) { out.push(line); line = ""; }
      out.push(word.slice(0, max));
      word = word.slice(max);
    }
    if (!line) line = word;
    else if (line.length + 1 + word.length <= max) line += " " + word;
    else { out.push(line); line = word; }
  }
  if (line) out.push(line);
  return (out.length ? out : [""]).map((l) => l.split(NOBREAK).join(" "));
}

// forma de pagamento em portugues (a comanda saia com o codigo cru: "PAGA NA ENTREGA: CASH")
const POD = { cash: "Dinheiro", credit: "Cartao de credito", debit: "Cartao de debito", pix: "Pix na entrega" };

class Doc {
  constructor(width, darkness = "dark") {
    this.w = cols(width);
    // o ESC @ zera a configuracao da impressora, entao a intensidade vem LOGO DEPOIS
    this.buf = [INIT, ...darknessCmds(darkness)];
  }
  raw(a) { this.buf.push(a); return this; }
  text(s) { this.buf.push(Buffer.from(ascii(s), "latin1")); return this; }
  nl(n = 1) { for (let i = 0; i < n; i++) this.buf.push(Buffer.from("\n", "latin1")); return this; }
  line(ch = "-") { return this.text(ch.repeat(this.w)).nl(); }
  center(s) { this.raw(ALIGN_C).text(s).nl().raw(ALIGN_L); return this; }
  // centrado com quebra: a linha do troco ("Troco para R$ 200,00 (levar R$ 59,40)" = 38
  // caracteres) estourava as 32 colunas do papel de 58mm e a impressora quebrava onde
  // queria — inclusive no meio do valor.
  centerWrap(s) {
    this.raw(ALIGN_C);
    for (const l of wordWrap(ascii(s), this.w)) this.text(l).nl();
    this.raw(ALIGN_L);
    return this;
  }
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
    const max = Math.max(4, this.w - indent.length);
    for (const l of wordWrap(ascii(s), max)) this.text(indent + l).nl();
    return this;
  }
  // Item da comanda: NOME em altura dupla (o que o operador procura primeiro) e o preco
  // na mesma linha quando cabe; quando nao cabe, embaixo e alinhado a direita — no mesmo
  // tamanho, porque misturar tamanhos na mesma linha depende da impressora.
  item(label, price = "") {
    const lines = wordWrap(ascii(label), this.w);
    const last = lines[lines.length - 1];
    const cabe = price && last.length + 2 + price.length <= this.w;
    this.raw(BOLD_ON).raw(TALL_ON);
    lines.forEach((l, i) => {
      const ultima = i === lines.length - 1;
      if (ultima && cabe) this.text(l + " ".repeat(this.w - l.length - price.length) + price).nl();
      else this.text(l).nl();
    });
    if (price && !cabe) this.text(" ".repeat(Math.max(0, this.w - price.length)) + price).nl();
    this.raw(TALL_OFF).raw(BOLD_OFF);
    return this;
  }
  // separador ENTRE itens (nao depois do ultimo): e o respiro que faz a lista ser lida
  // como uma lista, em vez de um bloco de texto corrido
  sep() { return this.text("  " + "-".repeat(Math.min(14, Math.max(6, this.w - 4)))).nl(); }
  toBuffer() { this.raw(CUT); return Buffer.concat(this.buf.map((b) => (Buffer.isBuffer(b) ? b : Buffer.from(b)))); }
}

function buildReceipt(order, { width = 80, storeName = "", layout = "full", roleLabel = "", darkness = "dark", storeTag = "" } = {}) {
  if (layout === "kitchen") return buildKitchenReceipt(order, { width, roleLabel, darkness, storeTag });
  const d = new Doc(width, darkness);
  d.raw(ALIGN_C).raw(BOLD_ON).raw(BIG_ON).text(storeName || order.store_name || "Pedido").nl().raw(BIG_OFF).raw(BOLD_OFF);
  d.raw(BOLD_ON).text(`PEDIDO ${order.code || ""}`).nl().raw(BOLD_OFF);
  try { d.text(new Date(order.created_at).toLocaleString("pt-BR")).nl(); } catch { /* ignore */ }
  d.raw(ALIGN_L).line();

  const takeout = order.channel === "ONLINE_PICKUP";
  d.raw(BOLD_ON).text(takeout ? "RETIRADA NA LOJA" : "ENTREGA").nl().raw(BOLD_OFF);
  if (order.customer_name) d.raw(BOLD_ON).wrap(order.customer_name).raw(BOLD_OFF);
  if (order.customer_phone) d.raw(BOLD_ON).text(order.customer_phone).nl().raw(BOLD_OFF);

  if (!takeout && order.address) {
    // endereco e a informacao critica da via de entrega: cada parte na sua linha, em
    // destaque. Junto tudo numa linha so, o complemento virava orfao no fim da quebra.
    const a = order.address;
    d.raw(BOLD_ON);
    d.wrap(`${a.street || ""}, ${a.number || ""}`);
    if (a.complement) d.wrap(`Compl.: ${a.complement}`);
    if (a.neighborhood) d.wrap(a.neighborhood);
    d.raw(BOLD_OFF);
    if (a.reference) d.wrap(`Ref: ${a.reference}`);
  }
  d.line();

  const itens = order.items || [];
  d.raw(BOLD_ON).text("ITENS").nl().raw(BOLD_OFF);
  itens.forEach((it, i) => {
    if (i) d.sep();
    d.item(`${it.qty}x ${it.product_name}`, brl(it.total_cents));
    for (const op of it.options || []) d.wrap(`+ ${op.option_name}`, "   ");
    if (it.notes) d.wrap(`obs: ${it.notes}`, "   ");
  });
  d.line();

  if (order.subtotal_cents != null) d.lr("Subtotal", brl(order.subtotal_cents));
  if (order.delivery_fee_cents) d.lr("Entrega", brl(order.delivery_fee_cents));
  if (order.service_fee_cents) d.lr("Servico", brl(order.service_fee_cents));
  if (order.discount_cents) d.lr("Desconto", "-" + brl(order.discount_cents));
  d.raw(BOLD_ON).lr("TOTAL", brl(order.total_cents)).raw(BOLD_OFF);

  d.nl();
  if (order.payment_status === "PAID") {
    d.raw(BOLD_ON).center("* JA PAGO - NAO COBRAR *").raw(BOLD_OFF);
    d.center("pago online no cardapio");
  } else {
    d.raw(BOLD_ON).center("* COBRAR DO CLIENTE *").nl();
    d.raw(BIG_ON).center(brl(order.total_cents)).raw(BIG_OFF).raw(BOLD_OFF);
    const forma = POD[order.pod_method] || "forma nao informada";
    d.centerWrap(forma);
    if (order.pod_method === "cash") {
      if (order.change_for_cents) {
        d.centerWrap(`Troco para ${brl(order.change_for_cents)}`);
        d.raw(BOLD_ON).centerWrap(`LEVAR ${brl(Math.max(0, order.change_for_cents - order.total_cents))}`).raw(BOLD_OFF);
      } else {
        d.centerWrap("Nao precisa de troco");
      }
    }
  }
  d.nl();
  if (order.receipt_cpf) d.text(`CPF na nota: ${order.receipt_cpf}`).nl();
  if (order.notes) { d.line(); d.wrap(`Observacao: ${order.notes}`); }

  d.nl(1).center("gestou. cardapio").nl(2);
  return d.toBuffer();
}

// Via de PRODUÇÃO (cozinha/bar): sem preços nem pagamento — só o que a estação
// precisa pra montar o pedido, em letra grande.
function buildKitchenReceipt(order, { width = 80, roleLabel = "", darkness = "dark", storeTag = "" } = {}) {
  const d = new Doc(width, darkness);
  d.raw(ALIGN_C).raw(BOLD_ON).raw(BIG_ON).text(roleLabel || "COZINHA").nl();
  d.text(`PEDIDO ${order.code || ""}`).nl().raw(BIG_OFF).raw(BOLD_OFF);
  // com DUAS lojas na mesma impressora, a via de producao TEM que dizer de qual
  // loja e o pedido - sem isso as duas marcas saem com comandas identicas
  if (storeTag) d.raw(BOLD_ON).text(storeTag).nl().raw(BOLD_OFF);
  try { d.text(new Date(order.created_at).toLocaleString("pt-BR")).nl(); } catch { /* ignore */ }
  d.raw(ALIGN_L).line();

  const takeout = order.channel === "ONLINE_PICKUP";
  d.raw(BOLD_ON).text(takeout ? "RETIRADA NA LOJA" : "ENTREGA").nl().raw(BOLD_OFF);
  if (order.customer_name) d.wrap(order.customer_name);
  d.line();

  // com fonte dupla (BIG) cabem METADE das colunas — e a quebra e por PALAVRA, senao
  // "Combo Ryo (11 Pecas...)" saia partido no meio da palavra, ilegivel de longe
  const half = Math.max(10, Math.floor(cols(width) / 2));
  const itens = order.items || [];
  itens.forEach((it, i) => {
    if (i) d.sep();
    d.raw(BOLD_ON).raw(BIG_ON);
    for (const l of wordWrap(ascii(`${it.qty}x ${it.product_name}`), half)) d.text(l).nl();
    d.raw(BIG_OFF).raw(BOLD_OFF);
    for (const op of it.options || []) d.wrap(`+ ${op.option_name}`, "   ");
    if (it.notes) d.raw(BOLD_ON).wrap(`OBS: ${it.notes}`, "   ").raw(BOLD_OFF);
  });
  d.nl();

  if (order.notes) { d.line(); d.raw(BOLD_ON).wrap(`OBSERVACAO: ${order.notes}`).raw(BOLD_OFF); }
  d.nl(1).center("gestou. cardapio").nl(2);
  return d.toBuffer();
}

// ---- HTML da comanda (pra impressora instalada no Windows: impressão silenciosa via driver/GDID) ----
function esc(s) { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

// largura IMPRIMÍVEL (não a do papel): 58mm de papel = ~48mm imprimíveis; 80mm = ~72mm
function printableMm(width) { return width === 58 ? 48 : 72; }

function buildReceiptHtml(order, { width = 80, storeName = "", offsetMm = 0, layout = "full", roleLabel = "", storeTag = "" } = {}) {
  if (layout === "kitchen") return buildKitchenReceiptHtml(order, { width, offsetMm, roleLabel, storeTag });
  const mm = printableMm(width);
  const off = Number(offsetMm) || 0; // negativo = empurra p/ esquerda
  const takeout = order.channel === "ONLINE_PICKUP";
  let dt = "";
  try { dt = new Date(order.created_at).toLocaleString("pt-BR"); } catch { /* ignore */ }

  const items = (order.items || []).map((it) => {
    const opts = (it.options || []).map((o) => `<div class="opt">+ ${esc(o.option_name)}</div>`).join("");
    const notes = it.notes ? `<div class="opt">obs: ${esc(it.notes)}</div>` : "";
    return `<div class="it"><div class="it-top"><span class="it-name">${it.qty}x ${esc(it.product_name)}</span>`
      + `<span class="it-price">${brl(it.total_cents)}</span></div>${opts}${notes}</div>`;
  }).join("");

  const a = order.address || {};
  const addr = (!takeout && order.address)
    ? `<div class="line"></div><div class="addr">${esc(a.street || "")}, ${esc(a.number || "")}</div>`
      + (a.complement ? `<div class="addr">Compl.: ${esc(a.complement)}</div>` : "")
      + (a.neighborhood ? `<div class="addr">${esc(a.neighborhood)}</div>` : "")
      + (a.reference ? `<div>Ref: ${esc(a.reference)}</div>` : "")
    : "";

  const totalRow = (lbl, v, cls = "") => `<div class="tot ${cls}"><span>${lbl}</span><span>${v}</span></div>`;
  let totals = "";
  if (order.subtotal_cents != null) totals += totalRow("Subtotal", brl(order.subtotal_cents));
  if (order.delivery_fee_cents) totals += totalRow("Entrega", brl(order.delivery_fee_cents));
  if (order.service_fee_cents) totals += totalRow("Servico", brl(order.service_fee_cents));
  if (order.discount_cents) totals += totalRow("Desconto", "-" + brl(order.discount_cents));
  totals += totalRow("TOTAL", brl(order.total_cents), "b");

  const trocoTxt = order.pod_method !== "cash" ? ""
    : order.change_for_cents
      ? `Troco para ${brl(order.change_for_cents)}<div class="b">LEVAR ${brl(Math.max(0, order.change_for_cents - order.total_cents))}</div>`
      : "Nao precisa de troco";
  const pay = order.payment_status === "PAID"
    ? '<div class="c b">* JA PAGO - NAO COBRAR *</div><div class="c">pago online no cardapio</div>'
    : `<div class="c b">* COBRAR DO CLIENTE *</div><div class="c big">${brl(order.total_cents)}</div>`
      + `<div class="c">${esc(POD[order.pod_method] || "forma nao informada")}</div>`;
  const change = trocoTxt ? `<div class="c">${trocoTxt}</div>` : "";

  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { margin: 0; }
    * { box-sizing: border-box; }
    html, body { width: ${mm}mm; margin: 0; padding: 0; }
    /* o cinza do modo grafico vem do ANTIALIAS: as bordas suavizadas viram pontos
       esparsos na termica. Sem suavizado e com peso maior, o preto fecha. */
    body { margin-left: ${off}mm; padding: 1mm 1mm 4mm; font-family: 'Courier New', monospace; font-size: 13px;
      line-height: 1.4; color: #000; font-weight: 700;
      -webkit-font-smoothing: none; font-smooth: never; text-rendering: geometricPrecision; }
    .c { text-align: center; } .b { font-weight: bold; } .big { font-size: 18px; font-weight: bold; }
    .line { border-top: 1px dashed #000; margin: 5px 0; }
    .sec { font-weight: bold; margin: 2px 0 4px; letter-spacing: 1px; }
    /* quem recebe e onde entregar: o entregador confere isso na porta, entao nao pode
       sair no mesmo peso do resto */
    .who { font-size: 15px; font-weight: 800; }
    .addr { font-size: 14px; font-weight: 800; line-height: 1.3; }
    .tot { display: flex; justify-content: space-between; gap: 6px; }
    /* ITEM: o nome e o que o operador procura primeiro, entao vem maior que o resto.
       O preco NAO pode encolher (flex-shrink 0 + nowrap) — sem isso ele quebrava no
       meio e saia "R$" numa linha e "26,90" na outra. */
    .it { padding: 6px 0; }
    .it + .it { border-top: 1px dashed #777; }
    .it-top { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .it-name { font-size: 16px; font-weight: 800; line-height: 1.25; }
    .it-price { flex: 0 0 auto; white-space: nowrap; font-weight: 800; }
    /* papel estreito: o preco ao lado do nome espremia o nome em 3 linhas. Aqui ele
       desce e fica alinhado a direita — o mesmo que a via ESC/POS ja faz em 58mm. */
    ${mm <= 48 ? ".it-top { flex-wrap: wrap; } .it-name { flex: 1 1 100%; } .it-price { margin-left: auto; }" : ""}
    .opt { padding-left: 12px; font-size: 12px; margin-top: 2px; }
    .foot { text-align: center; margin-top: 8px; font-size: 11px; }
  </style></head><body>
    <div class="c big">${esc(storeName || order.store_name || "Pedido")}</div>
    <div class="c b">PEDIDO ${esc(order.code || "")}</div>
    ${dt ? `<div class="c">${esc(dt)}</div>` : ""}
    <div class="line"></div>
    <div class="sec">${takeout ? "RETIRADA NA LOJA" : "ENTREGA"}</div>
    ${order.customer_name ? `<div class="who">${esc(order.customer_name)}</div>` : ""}
    ${order.customer_phone ? `<div class="who">${esc(order.customer_phone)}</div>` : ""}
    ${addr}
    <div class="line"></div>
    <div class="sec">ITENS</div>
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
function buildKitchenReceiptHtml(order, { width = 80, offsetMm = 0, roleLabel = "", storeTag = "" } = {}) {
  const mm = printableMm(width);
  const off = Number(offsetMm) || 0;
  const takeout = order.channel === "ONLINE_PICKUP";
  let dt = "";
  try { dt = new Date(order.created_at).toLocaleString("pt-BR"); } catch { /* ignore */ }

  const items = (order.items || []).map((it) => {
    const opts = (it.options || []).map((o) => `<div class="opt">+ ${esc(o.option_name)}</div>`).join("");
    const notes = it.notes ? `<div class="opt b">OBS: ${esc(it.notes)}</div>` : "";
    return `<div class="it"><div class="item">${it.qty}x ${esc(it.product_name)}</div>${opts}${notes}</div>`;
  }).join("");

  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { margin: 0; }
    * { box-sizing: border-box; }
    html, body { width: ${mm}mm; margin: 0; padding: 0; }
    /* o cinza do modo grafico vem do ANTIALIAS: as bordas suavizadas viram pontos
       esparsos na termica. Sem suavizado e com peso maior, o preto fecha. */
    body { margin-left: ${off}mm; padding: 1mm 1mm 4mm; font-family: 'Courier New', monospace; font-size: 12px;
      line-height: 1.35; color: #000; font-weight: 700;
      -webkit-font-smoothing: none; font-smooth: never; text-rendering: geometricPrecision; }
    .c { text-align: center; } .b { font-weight: bold; } .big { font-size: 17px; font-weight: bold; }
    .line { border-top: 1px dashed #000; margin: 5px 0; }
    .it { padding: 7px 0; }
    .it + .it { border-top: 1px dashed #777; }
    .item { font-size: 19px; font-weight: 800; line-height: 1.25; }
    .opt { padding-left: 12px; font-size: 13px; margin-top: 2px; }
    .foot { text-align: center; margin-top: 8px; font-size: 11px; }
  </style></head><body>
    <div class="c big">${esc(roleLabel || "COZINHA")}</div>
    <div class="c big">PEDIDO ${esc(order.code || "")}</div>
    ${storeTag ? `<div class="c b">${esc(storeTag)}</div>` : ""}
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
// P/Invoke winspool: manda os bytes ESC/POS em RAW pra impressora instalada (USB ou rede).
//
// DOIS BUGS QUE FAZIAM ISTO NUNCA FUNCIONAR (corrigidos na 1.5.2):
//  1) StartDocPrinter estava declarado SEM CharSet.Unicode, entao o P/Invoke resolvia
//     para StartDocPrinterA (ANSI) e lia a struct Unicode como ANSI: o datatype "RAW"
//     (R A W ) virava "R", que nao existe -> ERRO 1804 (ERROR_INVALID_DATATYPE).
//     Provado ao vivo: a MESMA impressora recusa em ANSI e aceita em Unicode.
//  2) o retorno de StartDocPrinter/StartPagePrinter/WritePrinter nao era conferido, entao
//     a falha passava batido e o app dizia que imprimiu sem ter saido nada -- a pior
//     forma de falhar, porque some o pedido sem ninguem ficar sabendo.
const _PS_RAW = `param([string]$printer,[string]$path)
$ErrorActionPreference='Stop'
Add-Type @"
using System; using System.Runtime.InteropServices;
public class GestouRaw {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] public struct DI { [MarshalAs(UnmanagedType.LPWStr)] public string n; [MarshalAs(UnmanagedType.LPWStr)] public string o; [MarshalAs(UnmanagedType.LPWStr)] public string t; }
 [DllImport("winspool.drv",CharSet=CharSet.Unicode,SetLastError=true)] public static extern bool OpenPrinter(string s,out IntPtr h,IntPtr p);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool ClosePrinter(IntPtr h);
 [DllImport("winspool.drv",CharSet=CharSet.Unicode,EntryPoint="StartDocPrinterW",SetLastError=true)] public static extern bool StartDocPrinter(IntPtr h,int l,ref DI d);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool EndDocPrinter(IntPtr h);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool StartPagePrinter(IntPtr h);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool EndPagePrinter(IntPtr h);
 [DllImport("winspool.drv",SetLastError=true)] public static extern bool WritePrinter(IntPtr h,byte[] b,int c,out int w);
 public static void Send(string pr,byte[] by){
  IntPtr h; if(!OpenPrinter(pr,out h,IntPtr.Zero)) throw new Exception("Nao consegui abrir a impressora ["+pr+"] (erro "+Marshal.GetLastWin32Error()+")");
  try {
   var d=new DI(); d.n="Gestou"; d.t="RAW";
   if(!StartDocPrinter(h,1,ref d)) throw new Exception("A impressora recusou o envio direto (erro "+Marshal.GetLastWin32Error()+")");
   if(!StartPagePrinter(h)) throw new Exception("StartPagePrinter falhou (erro "+Marshal.GetLastWin32Error()+")");
   int w; if(!WritePrinter(h,by,by.Length,out w)) throw new Exception("WritePrinter falhou (erro "+Marshal.GetLastWin32Error()+")");
   if(w!=by.Length) throw new Exception("A impressora aceitou so "+w+" de "+by.Length+" bytes");
   EndPagePrinter(h); EndDocPrinter(h);
  } finally { ClosePrinter(h); }
 }
}
"@
[GestouRaw]::Send($printer,[IO.File]::ReadAllBytes($path))`;

// O PowerShell precisa ser chamado pelo CAMINHO ABSOLUTO: o app pode subir pelo
// autostart do Windows com um PATH mínimo, e aí "powershell" simplesmente não é achado
// (o erro vem como ENOENT, que não diz nada pra quem lê).
function _powershellExe() {
  const root = process.env.SystemRoot || process.env.windir || "C:\Windows";
  const abs = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try { return fs.existsSync(abs) ? abs : "powershell"; } catch { return "powershell"; }
}

// O PowerShell devolve a exceção com stack trace e o caminho do .ps1 temporário. Quem
// lê isso é o lojista na tela do app — então fica só a frase que importa.
function _limpaErroPs(stderr) {
  const t = String(stderr || "").trim();
  if (!t) return "";
  const aspas = t.match(/"([^"]{8,200})"\s*$/m) || t.match(/:\s*"([^"]{8,200})"/);
  if (aspas) return aspas[1].trim();
  const linhas = t.split("\n").map((l) => l.trim()).filter(Boolean);
  return (linhas[0] || "").slice(0, 200);
}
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
      _powershellExe(),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1, printerName, bin],
      // latin1: o PowerShell escreve na codepage do Windows — lendo como utf8 a
      // mensagem chega ilegível justo quando ela é a única pista que temos
      { windowsHide: true, timeout: 40000, encoding: "latin1" },  // Add-Type compila C#; PC de loja é lento
      (err, _stdout, stderr) => {
        try { fs.unlinkSync(bin); } catch { /* ignore */ }
        try { fs.unlinkSync(ps1); } catch { /* ignore */ }
        if (err) {
          // a mensagem tem que dizer O QUE aconteceu: é ela que aparece na tela do
          // lojista quando a comanda cai no modo gráfico (e chega até nós num print)
          const motivo = _limpaErroPs(stderr) || err.message || "falha na impressão";
          const cod = err.code === "ETIMEDOUT" ? "demorou demais" : err.code ? `código ${err.code}` : "";
          return reject(new Error([`impressora "${printerName}"`, cod, motivo].filter(Boolean).join(" · ").slice(0, 300)));
        }
        resolve();
      },
    );
  });
}

module.exports = { buildReceipt, buildReceiptHtml, printableMm, listPrinters, sendNetwork, sendPrinter };
