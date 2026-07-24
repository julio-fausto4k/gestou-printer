# Como lançar uma nova versão do Gestou. Printer

O build e a publicação são **automáticos**: toda tag `v*` dispara o GitHub Actions
(`.github/workflows/release.yml`), que compila o instalador no Windows e publica no
**GitHub Releases**. O botão de download do site (`cardapio.gestou.online/solucoes`)
sempre aponta pro `latest`, então **não precisa mexer no site**.

## Passo a passo

```bash
cd C:\Dev2\gestou-printer
# 1) faça as suas mudanças no código
# 2) suba o "version" no package.json (ex.: 1.0.2 -> 1.0.3)
git add -A
git commit -m "descreva a mudança"
git tag v1.0.3          # a tag DEVE bater com o version do package.json (prefixo v)
git push
git push --tags
```

→ Em ~5 min a versão nova é publicada sozinha no Releases, e quem já instalou
**recebe o update automático** (electron-updater).

## Detalhes que já foram resolvidos (não mexer sem motivo)
- O CI usa `npm install` (NÃO `npm ci` — este projeto não tem package-lock).
- `releaseType: "release"` no `package.json` faz publicar direto (sem ficar como rascunho).
- O instalador tem nome fixo `GestouPrinter-Setup.exe` pro link do site nunca mudar.
- `@thiagoelg/node-printer` (impressão USB) é `optionalDependency`: se não compilar no
  runner, o app ainda sai e a impressão por **rede (IP:9100)** funciona.

## Pendências conhecidas
- **Assinatura de código:** sem certificado, o Windows mostra "Editor desconhecido" na
  1ª instalação (clicar em *Mais informações → Executar assim mesmo*). Pra remover, obter
  um certificado OV/EV e ligar a assinatura no CI (electron-builder via env vars).
- **Autostart:** ainda não inicia junto com o Windows (a fazer).
- **Impressão real:** validar o cupom em impressora térmica de verdade (largura 58/80,
  acentos, corte) e ajustar `escpos.js` conforme necessário.
