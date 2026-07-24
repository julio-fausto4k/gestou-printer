# Gestou. Printer

App de desktop (Windows) que imprime os pedidos do gestou **direto na impressora térmica (ESC/POS), sem abrir a janela de impressão**. Pareamento por código → **token permanente** (não desconecta sozinho).

## Como funciona
1. No painel do gestou: **Configurações → Pedidos → Gestou. Printer → Gerar código**.
2. No app: cole o código em **Parear**. Pronto — o token fica salvo pra sempre (só sai se você "Desconectar" aqui ou revogar no painel).
3. Configure a impressora (USB instalada no Windows **ou** IP de rede), largura (58/80mm), cópias e o modo **automático** (imprime sozinho os pedidos novos) ou **manual** (você imprime na lista).

## Rodar em desenvolvimento
```bash
cd C:\Dev2\gestou-printer
npm install
npm start
```

## Gerar o instalador (.exe)
```bash
npm run dist   # gera em dist/ um instalador NSIS pra Windows
```

## Impressão
- **USB (impressora instalada no Windows):** usa o módulo nativo `@thiagoelg/node-printer` em modo RAW. Se der erro de módulo nativo com o Electron, rode:
  ```bash
  npx electron-rebuild
  ```
- **Rede (IP):** manda ESC/POS direto pro `IP:9100` (não precisa de módulo nativo). Caminho mais simples/estável se a impressora for de rede ou estiver compartilhada com IP fixo.

## Notas
- O app fica na **bandeja** (system tray) e segue imprimindo com a janela fechada.
- Ao parear, ele **pula o histórico** e só imprime pedidos que chegarem dali pra frente (não despeja a fila antiga).
- No modo automático, se a impressora falhar, ele **não pula o pedido** — tenta de novo no próximo ciclo (a cada ~8s).
- Backend: endpoints `/print/*` em `pdv360-api`. A URL padrão é `https://pdv360-api.onrender.com` (editável no `store.js`/config).
