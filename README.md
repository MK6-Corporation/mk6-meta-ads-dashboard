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

### 1. Token da Meta
No Gerenciador de Negócios da MK6: **Configurações do negócio → Usuários → Usuários do sistema**.
- Crie um usuário do sistema (tipo Administrador) e, em **Atribuir ativos**, dê a ele acesso de visualização a todas as contas de anúncio que o painel deve mostrar.
- Clique em **Gerar novo token**, escolha o app da MK6, marque as permissões `ads_read` e `business_management` e escolha validade **Nunca**.
- Copie o token. Ele não vai para o GitHub nem para o chat.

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

## Segurança
- A sessão dura 12 horas e fica só na memória da aba (fechou, entra de novo). O servidor bloqueia por 10 minutos depois de 10 senhas erradas.
- Para trocar a senha, mude `APP_PASS` nas Propriedades do script. Não é preciso mexer no código.
- Use uma senha forte: qualquer pessoa com o link do site vê a tela de login.

## Como os números são calculados
- **Leads** = leads de formulário (ou pixel) + conversas iniciadas no WhatsApp/Messenger. No claude.ai, é o resultado de cada campanha.
- **Saldo:** em contas pré-pagas ou com limite de gastos, o servidor lê o saldo direto da Meta. Nas outras, o gestor informa o saldo e o painel desconta o que foi gasto depois.
- Os dados ficam em cache por 5 minutos (hoje) ou 30 minutos (dias passados). O botão **Atualizar** busca na hora.

Arquivos: `index.html` (estrutura e estilos), `app.js` (React + htm + Recharts, sem build), `config.js`, `logo-mk6.png`, `backend/Code.gs`.
