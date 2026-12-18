# MK6 · Meta Ads ao vivo

Painel diário de tráfego pago da MK6 para os gestores:

- **Hoje:** cada gestor vê só os seus clientes, com leads de hoje, CPL do dia, CPL médio de 7 dias e alertas (saldo zerado, saldo acabando, conta parada, CPL alto).
- **Relatório:** KPIs, gráficos diários (Recharts) e tabela por período, gestor e cliente.
- **Clientes e contas:** cadastro de gestores com vínculo e desvínculo de BMs, clientes e contas de anúncio.

## Como funciona

A página é um artefato do claude.ai. Os dados vêm ao vivo do conector oficial da Meta (`FACEBOOK ADS`, mcp.facebook.com/ads) com o acesso de quem abre, e o cadastro fica salvo no banco do artefato. Por isso **os dados só aparecem com o painel aberto no claude.ai**; fora dele (por exemplo no GitHub Pages) a página mostra a interface e um botão para abrir no claude.ai.

Arquivos: `index.html` (estrutura e estilos), `app.js` (React + htm + Recharts, sem build), `logo-mk6.png`.
