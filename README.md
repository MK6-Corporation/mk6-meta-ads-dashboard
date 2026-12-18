# MK6 · Meta Ads ao vivo

Painel diário de tráfego pago da MK6 para os gestores:

- **Hoje:** cada gestor vê só os seus clientes, com leads de hoje, CPL do dia, CPL médio de 7 dias e alertas (saldo zerado, saldo acabando, conta parada, CPL alto).
- **Relatório:** KPIs, gráficos diários (Recharts) e tabela por período, gestor e cliente.
- **Clientes e contas:** cadastro de gestores com vínculo e desvínculo de BMs, clientes e contas de anúncio.

## Duas formas de abrir

1. **No GitHub Pages, com login da equipe** (`https://mk6-corporation.github.io/mk6-meta-ads-dashboard/`).
   O site pede usuário e senha. Quem confere o login e busca os dados na Meta é um servidor no Google Apps Script (`backend/Code.gs`). O token da Meta e a senha ficam guardados só nesse servidor, nunca neste repositório público.
2. **No claude.ai, como artefato.** Usa o conector oficial da Meta de quem abre, sem servidor.

## Configurar o servidor (uma vez)

### 1. Token da Meta (do seu perfil)
As contas estão no seu perfil do Facebook, então o token é o do seu perfil: com ele a Meta devolve todas as contas que você vê no Gerenciador de Anúncios.

1. Abra o [Explorador da API do Graph](https://developers.facebook.com/tools/explorer/). Em **Meta App**, escolha um app seu (se não tiver, crie um em [developers.facebook.com/apps](https://developers.facebook.com/apps), tipo **Empresa**).
2. Em **Permissões**, adicione `ads_read` e `business_management` e clique em **Generate Access Token**. Entre com o seu perfil e autorize **todas** as contas e empresas.
3. Clique no **ⓘ** ao lado do token → **Abrir na Ferramenta de Token de Acesso** → **Estender token de acesso** (botão no fim da página). Copie o token novo, que vale cerca de **60 dias**.
4. Esse token não vai para o GitHub nem para o chat; ele só entra no Apps Script (passo 2).

**Validade:** o painel mostra um aviso vermelho 10 dias antes de o token vencer. Para renovar, repita os passos 1 a 3 e troque o `META_TOKEN` no Apps Script, sem mexer em mais nada.

> Alternativa sem vencimento: um **usuário do sistema** no Gerenciador de Negócios, com token "Nunca expira". Mas ele só enxerga as contas atribuídas a ele dentro de uma BM, não as que estão só no seu perfil.

### 2. Servidor no Apps Script
1. Em [script.google.com](https://script.google.com), crie um projeto **MK6 Meta Ads API**.
2. Apague o conteúdo de `Código.gs` e cole o de [`backend/Code.gs`](backend/Code.gs).
3. Em **Configurações do projeto → Propriedades do script**, adicione:
   - `META_TOKEN`: o token do passo 1
   - `APP_USER`: o usuário da equipe
   - `APP_PASS`: a senha da equipe
4. Opcional: rode a função `testarToken` (botão **Executar**) e veja no registro quantas contas ele encontrou.
5. **Implantar → Nova implantação → App da Web**: *Executar como* **Eu**, *Quem pode acessar* **Qualquer pessoa**. Autorize e copie o endereço que termina em `/exec`.

### 3. Ligar o site ao servidor
Cole o endereço `/exec` em [`config.js`](config.js):

```js
window.MK6_CONFIG = { apiUrl: "https://script.google.com/macros/s/…/exec" };
```

Esse endereço pode ficar público: sem usuário e senha ele não entrega nada.

### 4. GitHub Pages
**Settings → Pages → Deploy from a branch → main → / (root) → Save.**

## Instalar no celular (app)
O painel é um PWA: abre como aplicativo, com o ícone da MK6 Meta Ads.
- **Android (Chrome):** abra o site → menu ⋮ → **Instalar app** (ou "Adicionar à tela inicial").
- **iPhone (Safari):** abra o site → botão Compartilhar → **Adicionar à Tela de Início**.

O app guarda só os arquivos do painel para abrir rápido. Os dados da Meta e o login vão sempre direto ao servidor.

## Alertas automáticos (WhatsApp e e-mail)
Cada gestor recebe de manhã o resumo só dos clientes dele: leads e CPL de ontem, saldo zerado ou acabando, conta parada, pagamento pendente, anúncios reprovados e metas fora do ritmo.
Durante o dia (8h às 21h), quando uma conta zera, para de rodar ou fica com pagamento pendente, chega um aviso na hora, uma vez só por problema.
A administração recebe o resumo da equipe e o aviso de token da Meta vencendo.

1. No painel, aba **Equipe**:
   - preencha a **Evolution API**: endereço do servidor, nome da instância e a apikey global;
   - clique em **Conectar WhatsApp (QR Code)** e leia o código no celular da MK6 (WhatsApp → Aparelhos conectados → Conectar um aparelho). Se a instância não existir, o painel a cria;
   - preencha os **WhatsApps e e-mails** dos gestores e da administração. Um grupo do WhatsApp também serve: use o ID do grupo (`...@g.us`).
2. No Apps Script, rode **uma vez** a função `instalarAlertas` (Executar → instalarAlertas). Ela pede as permissões de enviar e-mail e de rodar em horários, e cria os horários.
3. Use **Enviar teste**, **Ver prévia das mensagens** e **Enviar resumo agora** para conferir.

O fuso horário dos alertas é o do projeto do Apps Script (Configurações do projeto → Fuso horário: `(GMT-03:00) São Paulo`).
A chave da Evolution fica só no servidor, nas Propriedades do script (`EVO_KEY`), e o painel nunca a mostra de volta.

## O que mais o painel faz
- **Metas por cliente:** CPL máximo, leads por mês e verba do mês. Mostra a projeção no cartão do cliente e gera alertas.
- **Detalhes do cliente:**
  - campanhas e anúncios com miniatura do criativo, mais os anúncios reprovados;
  - histórico de alterações dos últimos 14 dias;
  - anotações e registro de recargas, com a previsão da próxima.
- **Relatório do cliente:**
  - PDF com a marca MK6, baixado direto (botão **Gerar PDF** no Relatório, nos detalhes do cliente e no link do cliente);
  - link só de leitura para mandar ao cliente. Ao gerar um link novo, o anterior é desativado.
- **Comparação com o período anterior** nos números do Relatório, e **ranking de gestores** (só administradores).
- **Exportar planilha:** CSV que abre no Excel e no Google Sheets, em todas as tabelas.
- **Conferência diária:** o gestor marca "contas conferidas", e a aba Equipe mostra quem conferiu nos últimos 7 dias.
- **Registro de acessos:** quem entrou e quando, incluindo senhas erradas.

## Usuários e papéis
| Papel | Quem é | O que vê e faz |
|---|---|---|
| **Chefe geral** | `APP_USER` / `APP_PASS` das Propriedades do script | Tudo. Cria, edita e remove usuários. |
| **Administrador** | criado na aba **Usuários** | Tudo: todas as contas, clientes, gestores e usuários. |
| **Gestor** | criado na aba **Usuários**, ligado a um gestor cadastrado | Só as abas Hoje e Relatório, só com os clientes dele. Pode informar saldo. |

Passo a passo:
1. Entre como chefe geral. Em **Clientes e contas**, cadastre os gestores e vincule as BMs de cada um.
2. Na aba **Usuários**, crie o login de cada gestor (papel *Gestor*, escolha o gestor) e dos outros administradores.
3. Passe o login e a senha para a pessoa. Ela troca a senha em **Minha senha**.

O filtro por gestor é feito no servidor: um gestor não consegue ler contas de outro, nem pelo navegador.
Usuário desativado ou removido perde o acesso na próxima ação. As senhas ficam guardadas com hash nas Propriedades do script (`user:<login>`).
**Não apague `SESSION_SECRET`:** as senhas dependem dele; sem ele, todos os usuários precisam ser recriados.

## Segurança
- A sessão dura 12 horas e fica só na memória da aba (fechou, entra de novo). O servidor bloqueia o login por 10 minutos depois de 8 senhas erradas.
- Para trocar a senha do chefe geral, mude `APP_PASS` nas Propriedades do script. Não é preciso mexer no código.
- Use uma senha forte: qualquer pessoa com o link do site vê a tela de login.

## Como os números são calculados
- **Leads** = leads de formulário (ou pixel) + conversas iniciadas no WhatsApp/Messenger. No claude.ai, é o resultado de cada campanha.
- **Saldo:** em contas pré-pagas ou com limite de gastos, o servidor lê o saldo direto da Meta. Nas outras, o gestor informa o saldo e o painel desconta o que foi gasto depois.
- Os dados ficam em cache por 5 minutos (hoje) ou 30 minutos (dias passados). O botão **Atualizar** busca na hora.

Arquivos: `index.html` (estrutura e estilos), `app.js` (React + htm + Recharts, sem build), `config.js`, `logo-mk6.png`, `backend/Code.gs`.
