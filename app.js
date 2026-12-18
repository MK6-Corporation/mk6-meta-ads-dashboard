{
const { useState, useEffect, useMemo, useRef, useCallback } = React;
const html = htm.bind(React.createElement);
const { ResponsiveContainer, LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend } = Recharts;

/* ---------- Configuração ---------- */
const SERVER = "FACEBOOK ADS"; // conector oficial da Meta (mcp.facebook.com/ads) no claude.ai
const PRESETS = [["last_7d","Últimos 7 dias"],["last_14d","Últimos 14 dias"],["last_30d","Últimos 30 dias"],["this_month","Este mês"],["last_month","Mês passado"]];
const MSG = "actions:onsite_conversion.messaging_conversation_started_7d";
const FIELDS = ["amount_spent","impressions","clicks","results","lead",MSG];
const CID = (() => { const c = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"; const a = new Uint32Array(20); crypto.getRandomValues(a); let s = ""; for (const n of a) s += c[n % c.length]; return s; })();

/* ---------- Formatação segura ---------- */
const brlF = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const intF = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const ok = x => typeof x === "number" && isFinite(x);
const brl = x => ok(x) ? brlF.format(x) : "—";
const int = x => ok(x) ? intF.format(x) : "—";
const pct = x => ok(x) ? x.toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + "%" : "—";
const div = (a, b) => ok(a) && ok(b) && b > 0 ? a / b : null;
const dLabel = s => { const p = String(s || "").split("-"); return p.length === 3 ? p[2] + "/" + p[1] : String(s || ""); };
const presetName = p => (PRESETS.find(x => x[0] === p) || [, p])[1];

function num(v) {
  if (v == null) return 0;
  if (typeof v === "number") return isFinite(v) ? v : 0;
  if (typeof v === "object") {
    if (Array.isArray(v.values)) {
      const d = v.values.find(x => Array.isArray(x && x.attribution_windows) && x.attribution_windows.includes("default")) || v.values[0];
      return num(d && d.value);
    }
    if ("value" in v) return num(v.value);
    return 0;
  }
  let s = String(v).replace(/[^\d,.\-]/g, "");
  if (!s) return 0;
  if (s.includes(",") && s.includes(".")) s = s.replace(/\./g, "").replace(",", ".");
  else if (s.includes(",")) s = s.replace(",", ".");
  const n = parseFloat(s);
  return isFinite(n) ? n : 0;
}
const hasResults = v => !!(v && typeof v === "object" && Array.isArray(v.values) && v.values.length);

/* ---------- Extração dos blocos do MCP (sempre por type, nunca por posição) ---------- */
function textBlocks(blocks, out) {
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "mcp_tool_result") textBlocks(b.content, out);          // formato da API Anthropic
    else if (b.type === "text" && typeof b.text === "string") { try { out.push(JSON.parse(b.text)); } catch (e) {} }
  }
  return out;
}
function payloads(res) {
  if (res && res.structuredContent && typeof res.structuredContent === "object") return [res.structuredContent];
  const out = textBlocks(res && res.content, []);
  if (!out.length && res && res.payload && typeof res.payload === "object") out.push(res.payload);
  return out;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function withRetry(fn) {
  try { return await fn(); }
  catch (e) {
    if (e && e.retryable) { await sleep((e.retryAfterMs || 800) + Math.random() * 700); return fn(); }
    throw e;
  }
}
async function callAds(mcp, tool, input, fresh) {
  const res = await mcp.callTool(SERVER, tool,
    { client_conversation_id: CID, advertiser_job: "report_measure_or_look_up", ...input },
    { cache: { staleTime: 10 * 60e3, gcTime: 60 * 60e3, refresh: !!fresh } });
  return payloads(res);
}

let TOKEN_EXP = null; // validade do token da Meta no modo independente (segundos), quando o servidor informa
async function fetchAccounts(mcp, fresh) {
  const all = new Map(); let cursor = null;
  for (let i = 0; i < 20; i++) {
    const input = { limit: 50 }; if (cursor) input.cursor = cursor;
    const ps = await withRetry(() => callAds(mcp, "ads_get_ad_accounts", input, fresh));
    let next = null;
    for (const p of ps) {
      for (const a of Array.isArray(p && p.ad_accounts) ? p.ad_accounts : []) {
        const id = String(a && a.ad_account_id || ""); if (!id) continue;
        const status = String(a.account_status || "");
        all.set(id, {
          id, name: String(a.ad_account_name || id), bmId: String(a.business_id || ""), bmName: String(a.business_name || "").trim(),
          status, currency: String(a.currency || "BRL"),
          hasPay: a.has_payment_method !== false,
          saldoMeta: a.saldo_meta != null && isFinite(Number(a.saldo_meta)) ? Number(a.saldo_meta) : null,
          usable: a.is_ads_mcp_enabled !== false && a.is_queryable !== false && !["DISABLED","CLOSED"].includes(status),
          reason: String(a.not_queryable_reason || a.is_ads_mcp_disabled_reason || "")
        });
      }
      if (p && p.next_cursor) next = String(p.next_cursor);
      if (p && p.token_expires_at != null && isFinite(Number(p.token_expires_at))) TOKEN_EXP = Number(p.token_expires_at);
    }
    if (!next || next === cursor) break; cursor = next;
  }
  return [...all.values()].sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
}

async function fetchInsights(mcp, accId, range, fresh, level, inc) {
  const rows = []; let cursor = null;
  for (let i = 0; i < 10; i++) {
    const input = { ad_account_id: accId, level: level || "campaign", fields: level === "ad_account" ? ["amount_spent"] : FIELDS, time_increment: inc || "1",
      limit: 5000, include_additional_context: false, reporting_purpose: ["metric_lookup"] };
    if (typeof range === "string") input.date_preset = range; else input.time_range = JSON.stringify(range);
    if (cursor) input.cursor = cursor;
    const ps = await withRetry(() => callAds(mcp, "ads_get_ad_entities", input, fresh));
    let next = null;
    for (const p of ps) {
      let e = p && p.ad_entities;
      if (typeof e === "string") { try { e = JSON.parse(e); } catch (x) { e = []; } }
      if (Array.isArray(e)) rows.push(...e);
      const nc = p && p.pagination && p.pagination.next_cursor; if (nc) next = String(nc);
    }
    if (!next || next === cursor) break; cursor = next;
  }
  return rows.map(r => ({
    date: String(r && r.date_start || ""),
    spend: num(r && r.amount_spent), impr: num(r && r.impressions), clicks: num(r && r.clicks),
    res: hasResults(r && r.results) ? num(r.results) : (num(r && r.lead) || num(r && r[MSG]))
  })).filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.date));
}

function aggregate(ids, bucket, accMap, clienteNome) {
  const days = new Map(), per = [], foreign = [], errs = [];
  let pending = 0;
  for (const id of ids) {
    const e = bucket[id], a = accMap.get(id);
    if (!e) { pending++; continue; }
    if (e.err) { errs.push({ acc: a, err: e.err }); continue; }
    if (a && a.currency && a.currency !== "BRL") { if (e.rows.some(r => r.spend > 0)) foreign.push(a); continue; }
    const t = { id, name: a ? a.name : id, cliente: clienteNome(a), spend: 0, impr: 0, clicks: 0, res: 0 };
    for (const r of e.rows) {
      let d = days.get(r.date); if (!d) { d = { date: r.date, spend: 0, impr: 0, clicks: 0, res: 0 }; days.set(r.date, d); }
      d.spend += r.spend; d.impr += r.impr; d.clicks += r.clicks; d.res += r.res;
      t.spend += r.spend; t.impr += r.impr; t.clicks += r.clicks; t.res += r.res;
    }
    if (t.spend > 0 || t.impr > 0) per.push(t);
  }
  const keys = [...days.keys()].sort(); let daily = [];
  if (keys.length) {
    const [y, m, d] = keys[0].split("-").map(Number); const dt = new Date(Date.UTC(y, m - 1, d)); const end = keys[keys.length - 1];
    for (let i = 0; i < 400; i++) { const k = dt.toISOString().slice(0, 10); daily.push(days.get(k) || { date: k, spend: 0, impr: 0, clicks: 0, res: 0 }); if (k >= end) break; dt.setUTCDate(dt.getUTCDate() + 1); }
  }
  const enrich = d => { const c = div(d.clicks, d.impr); return { ...d, label: dLabel(d.date), ctr: c == null ? null : c * 100, cpc: div(d.spend, d.clicks), cpl: div(d.spend, d.res) }; };
  daily = daily.map(enrich);
  const tot = enrich(daily.reduce((s, d) => ({ spend: s.spend + d.spend, impr: s.impr + d.impr, clicks: s.clicks + d.clicks, res: s.res + d.res }), { spend: 0, impr: 0, clicks: 0, res: 0 }));
  per.sort((a, b) => b.spend - a.spend);
  return { daily, tot, per: per.map(enrich), foreign, errs, pending };
}

function errText(e) {
  switch (e && e.code) {
    case "unauthorized": return "Sua sessão expirou. Saia e entre de novo.";
    case "needs_reauth": if (STANDALONE) return "O token da Meta expirou ou foi revogado. Gere um novo e atualize o META_TOKEN no Apps Script.";
      return "A conexão com a Meta expirou. Reconecte o conector " + SERVER + " em claude.ai → Configurações → Conectores.";
    case "server_not_connected": case "server_not_found": return "O conector " + SERVER + " não está conectado para você. Verifique em claude.ai → Configurações → Conectores.";
    case "selection_required": return "Há mais de um conector com o nome " + SERVER + ". Escolha qual usar no aviso do Claude.";
    case "approval_required": return "Esta página precisa da sua permissão para ler os dados da Meta.";
    case "not_in_manifest": return "O acesso à Meta foi recusado para esta página.";
    case "blocked_by_policy": return "Esta consulta da Meta não está disponível para você.";
    case "tool_error": return "A Meta recusou a consulta: " + String(e.message || "sem detalhes");
    case "server_unavailable": case "rate_limited": return "A Meta não respondeu a tempo. Tente atualizar em instantes.";
    case "response_too_large": return "A resposta veio grande demais. Escolha um período menor.";
    case "not_granted": case "capability_disabled": case "capability_removed": case "held_export": return (e && e.message) || "Os conectores não estão disponíveis nesta visualização. Abra o painel no claude.ai.";
    default: return String((e && e.message) || "Falha desconhecida.");
  }
}

const role = () => STANDALONE && STANDALONE.user ? STANDALONE.user.papel : "master";
const isGestorUser = () => !!STANDALONE && role() === "gestor";
let STANDALONE = null; // { mcp, db, logout } quando aberto fora do claude.ai (GitHub Pages)
async function getClaude() {
  if (STANDALONE) return { use: async n => n === "mcp" ? STANDALONE.mcp : n === "db" ? STANDALONE.db : null };
  for (let i = 0; i < 40 && !(window.claude && window.claude.use); i++) await sleep(100);
  return window.claude && window.claude.use ? window.claude : null;
}

/* ---------- Modo independente: servidor Apps Script guarda o token da Meta e confere o login ---------- */
function apiCaller(url, getToken) {
  return async (action, params) => {
    let r;
    try { r = await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ action, token: getToken(), ...(params || {}) }) }); }
    catch (e) { throw { code: "server_unavailable", retryable: true, message: "Sem conexão com o servidor do painel." }; }
    if (!r.ok) throw { code: "server_unavailable", retryable: r.status >= 500, message: "Servidor do painel respondeu " + r.status };
    let j; try { j = await r.json(); } catch (e) { throw { code: "upstream_error", message: "Resposta inválida do servidor do painel." }; }
    if (j && j.error) throw { code: j.code || "tool_error", message: String(j.error), retryable: !!j.retryable };
    return j ? j.data : null;
  };
}
function makeStandalone(call) {
  const mcp = { callTool: async (server, tool, input, opts) => {
    const data = await call("tool", { tool, input, fresh: !!(opts && opts.cache && opts.cache.refresh) });
    return { content: [{ type: "text", text: JSON.stringify(data) }] };
  } };
  let docs = null, loading = null; const subs = new Set();
  const meta = { fromCache: false, hasPendingWrites: false };
  const snapOf = c => { const list = Object.entries(docs || {}).filter(([k]) => { const p = k.split("/"); return p.length === 2 && p[0] === c; }).map(([k, v]) => ({ id: k.split("/")[1], exists: true, data: () => v, metadata: meta })); return { docs: list, size: list.length, empty: !list.length, metadata: meta, docChanges: () => [] }; };
  const emit = () => { for (const s of subs) s.f(snapOf(s.c)); };
  const load = async () => { const d = await call("dbList", {}); docs = d && typeof d === "object" ? d : {}; emit(); };
  const ensure = () => { if (!loading) { loading = load().catch(e => { for (const s of subs) s.e && s.e({ code: "unavailable", message: String(e && e.message || e) }); }); setInterval(() => { if (document.visibilityState === "visible") load().catch(() => {}); }, 60000); } return loading; };
  const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const docRef = path => ({ id: path.split("/").pop(), path,
    set: async d => { await call("dbSet", { path, data: d }); docs = { ...(docs || {}), [path]: d }; emit(); },
    update: async d => { const cur = docs && docs[path]; if (!cur) throw { code: "unavailable", message: "Registro não encontrado; atualize a página." }; const n = { ...cur, ...d }; await call("dbSet", { path, data: n }); docs = { ...docs, [path]: n }; emit(); },
    delete: async () => { await call("dbDelete", { path }); const n = { ...(docs || {}) }; delete n[path]; docs = n; emit(); } });
  const db = { doc: docRef, collection: c => ({ path: c, doc: id => docRef(c + "/" + (id || rid())),
    onSnapshot: (f, e) => { const s = { c, f, e }; subs.add(s); ensure().then(() => { if (subs.has(s) && docs) f(snapOf(c)); }); return () => subs.delete(s); } }) };
  return { mcp, db, call };
}

function Login({ apiUrl, onOk }) {
  const [user, setUser] = useState(""); const [pass, setPass] = useState("");
  const [st, setSt] = useState({ busy: false, err: "" });
  const go = async () => {
    if (st.busy || !user.trim() || !pass) return;
    setSt({ busy: true, err: "" });
    try {
      const data = await apiCaller(apiUrl, () => null)("login", { user: user.trim(), pass });
      if (!data || !data.token) throw { message: "Usuário ou senha incorretos." };
      onOk(data.token, data.user || null);
    } catch (e) { setSt({ busy: false, err: String(e && e.message || "Não foi possível entrar.") }); }
  };
  const key = e => { if (e.key === "Enter") go(); };
  return html`<div class="login">
    <div class="lbox">
      <div class="lhead"><img src="logo-mk6.png" alt="MK6" width="118" height="40" /><span>Meta Ads ao vivo</span></div>
      <div class="lbody">
        <h1>Entrar no painel</h1>
        <p class="note">Acesso restrito à equipe MK6.</p>
        <label>Usuário<input id="login-user" autocomplete="username" value=${user} onInput=${e => setUser(e.target.value)} onKeyDown=${key} autoFocus /></label>
        <label>Senha<input id="login-pass" type="password" autocomplete="current-password" value=${pass} onInput=${e => setPass(e.target.value)} onKeyDown=${key} /></label>
        ${st.err ? html`<p class="lerr" role="alert">${st.err}</p>` : null}
        <button class="btn red" onClick=${go} disabled=${st.busy || !user.trim() || !pass}>${st.busy ? html`<span class="spin"></span> Entrando…` : "Entrar"}</button>
      </div>
    </div>
  </div>`;
}

/* ---------- Componentes ---------- */
const tipStyle = { background: "var(--card)", border: "1px solid var(--line)", borderRadius: 10, color: "var(--ink)", fontSize: 13 };

function Kpis({ t, n }) {
  const items = [
    ["Investimento total", brl(t.spend), n ? brl(t.spend / n) + " por dia" : "", true],
    ["Impressões", int(t.impr), n ? int(t.impr / n) + " por dia" : ""],
    ["Cliques", int(t.clicks), n ? int(t.clicks / n) + " por dia" : ""],
    ["CTR", pct(t.ctr), "cliques ÷ impressões"],
    ["CPC", brl(t.cpc), "custo por clique"],
    ["Resultados", int(t.res), "leads, conversas e outros"],
    ["CPL", brl(t.cpl), "custo por resultado"]
  ];
  return html`<div class="kpis">${items.map(([l, v, s, hl]) => html`<div class=${"kpi" + (hl ? " hl" : "")} key=${l}><div class="l">${l}</div><div class="v">${v}</div><div class="s">${s}</div></div>`)}</div>`;
}

function Charts({ daily }) {
  const [mode, setMode] = useState("clicks");
  return html`<div class="grid2">
    <div class="panel"><h2>Gasto e resultados por dia</h2><p class="sub">Linha vermelha: investimento (R$, eixo esquerdo) · azul: resultados (eixo direito)</p>
      <div class="chart"><${ResponsiveContainer} width="100%" height="100%">
        <${LineChart} data=${daily} margin=${{ top: 8, right: 4, left: 0, bottom: 0 }}>
          <${CartesianGrid} strokeDasharray="3 3" vertical=${false} />
          <${XAxis} dataKey="label" tickLine=${false} axisLine=${false} minTickGap=${12} fontSize=${12} />
          <${YAxis} yAxisId="l" tickLine=${false} axisLine=${false} fontSize=${12} width=${64} tickFormatter=${v => "R$" + intF.format(v)} />
          <${YAxis} yAxisId="r" orientation="right" tickLine=${false} axisLine=${false} fontSize=${12} width=${36} allowDecimals=${false} />
          <${Tooltip} contentStyle=${tipStyle} formatter=${(v, n) => n === "Investimento" ? [brl(v), n] : [int(v), n]} />
          <${Legend} wrapperStyle=${{ fontSize: 13 }} />
          <${Line} yAxisId="l" type="monotone" dataKey="spend" name="Investimento" stroke="#e3122c" strokeWidth=${2.5} dot=${false} activeDot=${{ r: 4 }} />
          <${Line} yAxisId="r" type="monotone" dataKey="res" name="Resultados" stroke="#3d6bf0" strokeWidth=${2.5} dot=${false} activeDot=${{ r: 4 }} />
        </${LineChart}>
      </${ResponsiveContainer}></div>
    </div>
    <div class="panel"><div class="ph"><div><h2>${mode === "clicks" ? "Cliques por dia" : "CTR por dia"}</h2><p class="sub">${mode === "clicks" ? "Total de cliques no dia" : "Cliques ÷ impressões, em %"}</p></div>
      <div class="seg" role="group" aria-label="Métrica do gráfico de barras">
        <button aria-pressed=${mode === "clicks"} onClick=${() => setMode("clicks")}>Cliques</button>
        <button aria-pressed=${mode === "ctr"} onClick=${() => setMode("ctr")}>CTR</button>
      </div></div>
      <div class="chart"><${ResponsiveContainer} width="100%" height="100%">
        <${BarChart} data=${daily} margin=${{ top: 8, right: 4, left: 0, bottom: 0 }}>
          <${CartesianGrid} strokeDasharray="3 3" vertical=${false} />
          <${XAxis} dataKey="label" tickLine=${false} axisLine=${false} minTickGap=${8} fontSize=${12} />
          <${YAxis} tickLine=${false} axisLine=${false} fontSize=${12} width=${44} tickFormatter=${v => mode === "ctr" ? pct(v) : intF.format(v)} />
          <${Tooltip} contentStyle=${tipStyle} cursor=${{ fill: "rgba(127,127,127,.12)" }} formatter=${v => [mode === "ctr" ? pct(v) : int(v), mode === "ctr" ? "CTR" : "Cliques"]} />
          <${Bar} dataKey=${mode} fill="#7c828c" radius=${[4, 4, 0, 0]} maxBarSize=${36} />
        </${BarChart}>
      </${ResponsiveContainer}></div>
    </div>
  </div>`;
}

function DailyTable({ daily, tot }) {
  const rows = [...daily].reverse();
  return html`<div class="panel"><h2>Detalhamento diário</h2><p class="sub">Soma de todas as campanhas das contas selecionadas, dia a dia</p>
    <div class="scroll"><table>
      <thead><tr><th>Data</th><th>Investimento</th><th>Impressões</th><th>Cliques</th><th>CTR</th><th>CPC</th><th>Resultados</th><th>CPL</th></tr></thead>
      <tbody>${rows.map(d => html`<tr key=${d.date}><td>${dLabel(d.date)}</td><td>${brl(d.spend)}</td><td>${int(d.impr)}</td><td>${int(d.clicks)}</td><td>${pct(d.ctr)}</td><td>${brl(d.cpc)}</td><td>${int(d.res)}</td><td>${brl(d.cpl)}</td></tr>`)}</tbody>
      <tfoot><tr><td>Total</td><td>${brl(tot.spend)}</td><td>${int(tot.impr)}</td><td>${int(tot.clicks)}</td><td>${pct(tot.ctr)}</td><td>${brl(tot.cpc)}</td><td>${int(tot.res)}</td><td>${brl(tot.cpl)}</td></tr></tfoot>
    </table></div></div>`;
}

function AccountTable({ per }) {
  if (!per.length) return null;
  return html`<div class="panel"><h2>Por conta</h2><p class="sub">Contas com entrega no período, da que mais investiu para a que menos investiu</p>
    <div class="scroll"><table>
      <thead><tr><th>Conta</th><th>Cliente</th><th>Investimento</th><th>Cliques</th><th>CTR</th><th>Resultados</th><th>CPL</th></tr></thead>
      <tbody>${per.map(a => html`<tr key=${a.id}><td class="tl">${a.name}</td><td class="tl">${a.cliente || "—"}</td><td>${brl(a.spend)}</td><td>${int(a.clicks)}</td><td>${pct(a.ctr)}</td><td>${int(a.res)}</td><td>${brl(a.cpl)}</td></tr>`)}</tbody>
    </table></div></div>`;
}

function Dashboard({ ids, bucket, accMap, prog, preset, clienteNome, scopeLabel, onRefresh, loading }) {
  const ag = useMemo(() => aggregate(ids, bucket, accMap, clienteNome), [ids, bucket, accMap, clienteNome]);
  const [showErr, setShowErr] = useState(false);
  const { tot, daily } = ag;
  const nDays = daily.length;
  const busy = !!prog;
  if (!ids.length) return html`<div class="panel empty"><h3>Nenhuma conta neste filtro</h3><p>Vincule contas a clientes e clientes a gestores na aba Clientes e contas.</p></div>`;
  const allErr = ag.errs.length === ids.length && ids.length > 0;
  return html`<div>
    <section class="hero">
      <h1>${tot.spend > 0 ? `${brl(tot.spend)} investidos, ${int(tot.res)} resultados a ${brl(tot.cpl)} cada` : (busy ? "Buscando os dados na Meta…" : "Sem investimento neste período")}</h1>
      <p>${scopeLabel} · ${presetName(preset)} · ${ids.length} ${ids.length === 1 ? "conta" : "contas"} consultadas${per(ag)}</p>
    </section>
    <div class="bar-st">
      ${busy ? html`<span class="pill"><span class="spin"></span> Buscando ${prog.done} de ${prog.total} contas</span>` : null}
      ${ag.errs.length ? html`<button class="pill err" style=${{ cursor: "pointer" }} onClick=${() => setShowErr(!showErr)}>${ag.errs.length} ${ag.errs.length === 1 ? "conta com erro" : "contas com erro"} · ${showErr ? "ocultar" : "ver"}</button>` : null}
      ${ag.foreign.length ? html`<span class="pill">${ag.foreign.length} ${ag.foreign.length === 1 ? "conta" : "contas"} em outra moeda fora do total: ${ag.foreign.map(a => a.name + " (" + a.currency + ")").join(", ")}</span>` : null}
    </div>
    ${busy ? html`<div class="prog" role="progressbar" aria-valuemin="0" aria-valuemax=${prog.total} aria-valuenow=${prog.done}><i style=${{ width: (100 * prog.done / Math.max(1, prog.total)) + "%" }}></i></div>` : null}
    ${showErr && ag.errs.length ? html`<div class="panel"><h2>Contas que não responderam</h2><div class="scroll"><table><thead><tr><th>Conta</th><th>Motivo</th></tr></thead><tbody>${ag.errs.map((x, i) => html`<tr key=${i}><td class="tl">${x.acc ? x.acc.name : "—"}</td><td class="tl">${errText(x.err)}</td></tr>`)}</tbody></table></div></div>` : null}
    ${allErr ? html`<div class="panel empty"><h3>Não foi possível ler as contas</h3><p>${errText(ag.errs[0].err)}</p><button class="btn red" onClick=${onRefresh} disabled=${loading}>Tentar de novo</button></div>` : html`
      <${Kpis} t=${tot} n=${nDays} />
      ${daily.length ? html`<${Charts} daily=${daily} /><${DailyTable} daily=${daily} tot=${tot} /><${AccountTable} per=${ag.per} />`
        : html`<div class="panel empty"><h3>${busy ? "Carregando…" : "Nenhuma entrega no período"}</h3><p>${busy ? "Os gráficos aparecem conforme as contas respondem." : "As contas deste filtro não tiveram gasto nem impressões em " + presetName(preset).toLowerCase() + "."}</p></div>`}`}
  </div>`;
}
function per(ag) { return ag.per.length ? ` · ${ag.per.length} com entrega` : ""; }

/* ---------- Cadastro (gestores, clientes, contas) ---------- */
function Config({ db, dbSt, accounts, gestores, clientes, contas, clienteDe, bmList, readOnly, onWrite, ui, setUi }) {
  const [q, setQ] = useState("");
  const [confirm, setConfirm] = useState(null);
  const [busy, setBusy] = useState(false);
  const canWrite = !!db && dbSt === "ok" && !readOnly;
  const gName = id => (gestores.find(g => g.id === id) || {}).nome || "";
  const [linking, setLinking] = useState(false);
  const bmsDo = gid => bmList.filter(b => clientes.some(c => c.bmId === b.id && c.gestorId === gid));
  const donoBm = bid => [...new Set(clientes.filter(c => c.bmId === bid && c.gestorId).map(c => gName(c.gestorId)).filter(Boolean))].join(", ");
  const linkBm = async (bid, gid) => {
    if (!canWrite || linking) return; setLinking(true);
    try {
      const cs = clientes.filter(c => c.bmId === bid);
      if (cs.length) { for (const c of cs) if (c.gestorId !== gid) await onWrite(db.doc("clientes/" + c.id).update({ gestorId: gid })); }
      else { const b = bmList.find(x => x.id === bid) || {}; await onWrite(db.collection("clientes").doc().set({ nome: b.name || ("BM " + bid), gestorId: gid, bmId: bid, origem: "bm", criadoEm: Date.now() })); }
    } finally { setLinking(false); }
  };
  const unlinkBm = async (bid, gid) => {
    if (!canWrite || linking) return; setLinking(true);
    try { for (const c of clientes.filter(c => c.bmId === bid && c.gestorId === gid)) await onWrite(db.doc("clientes/" + c.id).update({ gestorId: null })); }
    finally { setLinking(false); }
  };
  const cById = id => clientes.find(c => c.id === id);
  const missingBms = bmList.filter(b => !clientes.some(c => c.bmId === b.id));
  const countByCli = useMemo(() => { const m = {}; for (const a of accounts) { const c = clienteDe(a); if (c) m[c] = (m[c] || 0) + 1; } return m; }, [accounts, clienteDe]);

  const addGestor = () => { const nome = ui.newGestor.trim(); if (!nome || !canWrite) return; onWrite(db.collection("gestores").doc().set({ nome, criadoEm: Date.now() })); setUi({ newGestor: "" }); };
  const addCliente = () => { const nome = ui.newCliente.trim(); if (!nome || !canWrite) return; onWrite(db.collection("clientes").doc().set({ nome, gestorId: ui.newClienteGestor || null, bmId: null, origem: "manual", criadoEm: Date.now() })); setUi({ newCliente: "" }); };
  const genFromBms = async () => {
    if (!canWrite || busy) return; setBusy(true);
    try { for (const b of missingBms) await onWrite(db.collection("clientes").doc().set({ nome: b.name || ("BM " + b.id), gestorId: null, bmId: b.id, origem: "bm", criadoEm: Date.now() })); }
    finally { setBusy(false); }
  };
  const rename = (col, id, field, val, old) => { const v = val.trim(); if (!canWrite || !v || v === old) return; onWrite(db.doc(col + "/" + id).update({ [field]: v })); };
  const delGestor = async id => {
    setConfirm(null); if (!canWrite) return;
    for (const c of clientes.filter(c => c.gestorId === id)) await onWrite(db.doc("clientes/" + c.id).update({ gestorId: null }));
    await onWrite(db.doc("gestores/" + id).delete());
  };
  const delCliente = async id => {
    setConfirm(null); if (!canWrite) return;
    for (const [acc, v] of Object.entries(contas)) if (v && v.clienteId === id) await onWrite(db.doc("contas/" + acc).delete());
    await onWrite(db.doc("clientes/" + id).delete());
  };
  const setConta = (acc, val) => {
    if (!canWrite) return;
    if (val === "__auto") onWrite(db.doc("contas/" + acc.id).delete());
    else onWrite(db.doc("contas/" + acc.id).set({ clienteId: val, nome: acc.name, atualizadoEm: Date.now() }));
  };
  const autoCli = a => clientes.find(c => c.bmId && c.bmId === a.bmId);
  const ql = q.trim().toLowerCase();
  const shown = accounts.filter(a => !ql || (a.name + " " + a.bmName + " " + a.id).toLowerCase().includes(ql));

  return html`<div class="cfg" style=${{ paddingTop: 22 }}>
    ${!db ? html`<div class="panel empty"><h3>Cadastro indisponível nesta visualização</h3><p>Abra o painel no claude.ai, com sua conta, para cadastrar gestores e clientes.</p></div>` : null}
    ${db && dbSt === "loading" ? html`<p class="note"><span class="spin"></span> Carregando o cadastro…</p>` : null}
    ${db && dbSt === "slow" ? html`<p class="note">O cadastro ainda não respondeu. O que aparece pode estar desatualizado; a edição libera assim que ele responder.</p>` : null}
    ${db && dbSt === "err" ? html`<p class="note">Não foi possível ler o cadastro agora.</p>` : null}
    ${readOnly ? html`<p class="note">Seu acesso a este painel é só de leitura: o cadastro pode ser visto, mas não alterado.</p>` : null}

    <div class="panel"><h2>Gestores de tráfego</h2><p class="sub">Cadastre os gestores e vincule as BMs de cada um. Ao vincular uma BM, os clientes e contas dela passam para o gestor; ao desvincular, ficam sem gestor.</p>
      <div class="row">
        <input id="novo-gestor" placeholder="Nome do gestor" value=${ui.newGestor} onInput=${e => setUi({ newGestor: e.target.value })} onKeyDown=${e => e.key === "Enter" && addGestor()} disabled=${!canWrite} aria-label="Nome do novo gestor" />
        <button class="btn pri" onClick=${addGestor} disabled=${!canWrite || !ui.newGestor.trim()}>Adicionar gestor</button>
      </div>
      ${gestores.length ? html`<div class="gcards">${gestores.map(g => { const mineBms = bmsDo(g.id);
        return html`<div class="gcard" key=${g.id}>
          <div class="gch">
            <input class="gname" defaultValue=${g.nome || ""} aria-label="Nome do gestor" disabled=${!canWrite} onBlur=${e => rename("gestores", g.id, "nome", e.target.value, g.nome)} onKeyDown=${e => e.key === "Enter" && e.target.blur()} />
            ${confirm === "g" + g.id ? html`<span class="row"><button class="btn sm red" onClick=${() => delGestor(g.id)}>Remover</button><button class="btn sm" onClick=${() => setConfirm(null)}>Cancelar</button></span>`
              : html`<button class="x" title="Remover gestor" aria-label=${"Remover gestor " + (g.nome || "")} disabled=${!canWrite} onClick=${() => setConfirm("g" + g.id)}>×</button>`}
          </div>
          <div class="l">${mineBms.length ? mineBms.length + (mineBms.length === 1 ? " BM vinculada" : " BMs vinculadas") + " · " + int(mineBms.reduce((n, b) => n + accounts.filter(a => a.bmId === b.id && a.status !== "CLOSED").length, 0)) + " contas" : "Nenhuma BM vinculada"}</div>
          <div class="bms">${mineBms.map(b => html`<span class="bm" key=${b.id}>${b.name || b.id}<button class="x sm" title="Desvincular BM" aria-label=${"Desvincular " + (b.name || b.id)} disabled=${!canWrite || linking} onClick=${() => unlinkBm(b.id, g.id)}>×</button></span>`)}</div>
          <select class="inl" value="" aria-label=${"Vincular BM a " + (g.nome || "gestor")} disabled=${!canWrite || linking} onChange=${e => { const v = e.target.value; e.target.value = ""; if (v) linkBm(v, g.id); }}>
            <option value="">+ Vincular BM…</option>
            ${bmList.filter(b => !mineBms.some(m => m.id === b.id)).map(b => { const o = donoBm(b.id); return html`<option key=${b.id} value=${b.id}>${(b.name || b.id) + (o ? " (hoje com " + o + ")" : "")}</option>`; })}
          </select>
        </div>`; })}</div>` : html`<p class="note" style=${{ marginTop: 10 }}>Nenhum gestor cadastrado ainda.</p>`}
    </div>

    <div class="panel"><div class="ph"><div><h2>Clientes</h2><p class="sub">Um cliente agrupa contas de anúncio e pertence a um gestor. Contas da mesma BM entram sozinhas no cliente ligado àquela BM.</p></div>
      <button class="btn red" onClick=${genFromBms} disabled=${!canWrite || !missingBms.length || busy}>${busy ? html`<span class="spin"></span> Criando…` : missingBms.length ? `Criar ${missingBms.length} ${missingBms.length === 1 ? "cliente" : "clientes"} pelas BMs` : "Todas as BMs já têm cliente"}</button></div>
      <div class="row" style=${{ margin: "6px 0 12px" }}>
        <input id="novo-cliente" placeholder="Nome do cliente" value=${ui.newCliente} onInput=${e => setUi({ newCliente: e.target.value })} onKeyDown=${e => e.key === "Enter" && addCliente()} disabled=${!canWrite} aria-label="Nome do novo cliente" />
        <select id="novo-cliente-gestor" value=${ui.newClienteGestor} onChange=${e => setUi({ newClienteGestor: e.target.value })} disabled=${!canWrite} aria-label="Gestor do novo cliente">
          <option value="">Sem gestor</option>${gestores.map(g => html`<option key=${g.id} value=${g.id}>${g.nome}</option>`)}
        </select>
        <button class="btn pri" onClick=${addCliente} disabled=${!canWrite || !ui.newCliente.trim()}>Adicionar cliente</button>
      </div>
      ${clientes.length ? html`<div class="scroll"><table class="stack">
        <thead><tr><th>Cliente</th><th>Gestor</th><th>BM vinculada</th><th>Contas</th><th></th></tr></thead>
        <tbody>${[...clientes].sort((a, b) => String(a.nome || "").localeCompare(String(b.nome || ""), "pt-BR")).map(c => html`<tr key=${c.id}>
          <td class="tl"><input class="inl" defaultValue=${c.nome || ""} aria-label="Nome do cliente" disabled=${!canWrite} onBlur=${e => rename("clientes", c.id, "nome", e.target.value, c.nome)} onKeyDown=${e => e.key === "Enter" && e.target.blur()} /></td>
          <td class="tl"><select class="inl" value=${c.gestorId || ""} aria-label="Gestor do cliente" disabled=${!canWrite} onChange=${e => onWrite(db.doc("clientes/" + c.id).update({ gestorId: e.target.value || null }))}>
            <option value="">Sem gestor</option>${gestores.map(g => html`<option key=${g.id} value=${g.id}>${g.nome}</option>`)}</select></td>
          <td class="tl"><select class="inl" value=${c.bmId || ""} aria-label="BM do cliente" disabled=${!canWrite} onChange=${e => onWrite(db.doc("clientes/" + c.id).update({ bmId: e.target.value || null }))}>
            <option value="">Nenhuma</option>${bmList.map(b => html`<option key=${b.id} value=${b.id}>${b.name || b.id}</option>`)}</select></td>
          <td>${int(countByCli[c.id] || 0)}</td>
          <td>${confirm === "c" + c.id ? html`<span class="row"><button class="btn sm red" onClick=${() => delCliente(c.id)}>Remover</button><button class="btn sm" onClick=${() => setConfirm(null)}>Cancelar</button></span>`
            : html`<button class="x" title="Remover cliente" aria-label="Remover cliente" disabled=${!canWrite} onClick=${() => setConfirm("c" + c.id)}>×</button>`}</td>
        </tr>`)}</tbody></table></div>` : html`<p class="note">Nenhum cliente ainda. Use o botão acima para criar um cliente para cada BM ou cadastre um manualmente.</p>`}
    </div>

    <div class="panel"><div class="ph"><div><h2>Contas de anúncio</h2><p class="sub">${accounts.length} contas encontradas na Meta. Troque o cliente de uma conta quando a BM não indicar o cliente certo.</p></div>
      <input type="search" id="busca-conta" placeholder="Buscar conta ou BM" value=${q} onInput=${e => setQ(e.target.value)} aria-label="Buscar conta" /></div>
      <div class="scroll"><table class="stack">
        <thead><tr><th>Conta</th><th>BM</th><th>Cliente</th><th>Gestor</th></tr></thead>
        <tbody>${shown.map(a => { const ov = contas[a.id]; const auto = autoCli(a); const cid = clienteDe(a); const v = ov && typeof ov.clienteId === "string" ? ov.clienteId : "__auto"; const cli = cById(cid);
          return html`<tr key=${a.id}>
            <td class="tl"><div>${a.name}</div><div class="row" style=${{ marginTop: 3 }}><span class="tag">${a.id}</span>${!a.usable ? html`<span class="tag r" title=${a.reason}>${a.status === "ACTIVE" ? "sem acesso pelo MCP" : a.status.toLowerCase()}</span>` : null}${a.currency !== "BRL" ? html`<span class="tag">${a.currency}</span>` : null}</div></td>
            <td class="tl">${a.bmName || "Sem BM"}</td>
            <td class="tl"><select class="inl" value=${v} aria-label=${"Cliente da conta " + a.name} disabled=${!canWrite} onChange=${e => setConta(a, e.target.value)}>
              <option value="__auto">${auto ? "Pela BM: " + (auto.nome || "") : "Automático (sem cliente)"}</option>
              <option value="">Sem cliente</option>
              ${clientes.map(c => html`<option key=${c.id} value=${c.id}>${c.nome}</option>`)}</select></td>
            <td class="tl">${cli && cli.gestorId ? gName(cli.gestorId) || "—" : "—"}</td>
          </tr>`; })}</tbody></table></div>
    </div>
  </div>`;
}

/* ---------- Hoje: atenção por gestor ---------- */
const iso = d => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const addDays = (s, n) => { const [y, m, d] = s.split("-").map(Number); return iso(new Date(y, m - 1, d + n)); };
const todayISO = () => iso(new Date());
const fmtMoney = (x, cur) => { if (!ok(x)) return "—"; if (!cur || cur === "BRL") return brl(x); try { return new Intl.NumberFormat("pt-BR", { style: "currency", currency: cur }).format(x); } catch (e) { return brl(x); } };
const DIAS = ["domingo","segunda","terça","quarta","quinta","sexta","sábado"];

function analyzeAccount(a, entry, saldoEntry, saldoInfo, T) {
  const alerts = []; const add = (lvl, txt) => alerts.push({ lvl, txt });
  const out = { acc: a, alerts, loading: false, err: null };
  if (a.status === "UNSETTLED") add(2, "Pagamento pendente na Meta: a conta está parada");
  else if (a.status === "DISABLED") add(2, "Conta desativada pela Meta");
  else if (!a.usable) add(1, "Sem acesso pelo conector: " + (a.reason || "verifique a conta"));
  if (!a.usable) return out;
  if (!entry) { out.loading = true; return out; }
  if (entry.err) { out.err = entry.err; add(1, "Não consegui ler a conta: " + errText(entry.err)); return out; }
  const by = {}; for (const r of entry.rows) { const d = by[r.date] || (by[r.date] = { spend: 0, res: 0 }); d.spend += r.spend; d.res += r.res; }
  const day = k => by[k] || { spend: 0, res: 0 };
  const t = day(T), y = day(addDays(T, -1));
  let spend7 = 0, res7 = 0, active = 0;
  for (let i = 1; i <= 7; i++) { const d = day(addDays(T, -i)); spend7 += d.spend; res7 += d.res; if (i > 1 && d.spend > 0) active++; }
  Object.assign(out, { spendT: t.spend, resT: t.res, cplT: div(t.spend, t.res), spend7, res7, cpl7: div(spend7, res7), avgDaily: spend7 / 7, spendY: y.spend });
  // Saldo informado pelo gestor
  const saldoAlert = () => {
    out.saldoDias = out.avgDaily > 0 ? out.saldo / out.avgDaily : null;
    if (out.saldo <= 0) add(2, "Saldo zerado");
    else if (out.saldoDias != null && out.saldoDias <= 1) add(2, "Saldo acaba hoje ou amanhã");
    else if (out.saldoDias != null && out.saldoDias <= 3) { const n = Math.max(1, Math.floor(out.saldoDias)); add(1, "Saldo dura cerca de " + n + (n === 1 ? " dia" : " dias")); }
  };
  if (ok(a.saldoMeta)) { out.saldo = a.saldoMeta; out.saldoMeta = true; saldoAlert(); }
  else if (saldoInfo && ok(saldoInfo.valor) && /^\d{4}-\d{2}-\d{2}$/.test(String(saldoInfo.dia || ""))) {
    let since = null;
    if (saldoInfo.dia >= addDays(T, -7)) { since = 0; for (const [k, v] of Object.entries(by)) if (k >= saldoInfo.dia) since += v.spend; }
    else if (saldoEntry && saldoEntry.total != null) since = saldoEntry.total;
    if (since != null) {
      const est = saldoInfo.valor - Math.max(0, since - (num(saldoInfo.gastoNoDia) || 0));
      out.saldo = est; saldoAlert();
    } else out.saldoLoading = true;
  }
  if (out.saldo == null || out.saldo > 0) if (y.spend === 0 && t.spend === 0 && active >= 2) add(2, "Parou de veicular desde ontem: confira saldo e pagamento");
  if (out.res7 === 0 && spend7 > 0) add(1, "Nenhum lead nos últimos 7 dias");
  else if (out.cpl7 && t.res === 0 && t.spend >= 1.5 * out.cpl7) add(1, "Gastou " + fmtMoney(t.spend, a.currency) + " hoje sem nenhum lead");
  else if (out.cpl7 && out.cplT && out.cplT > 1.4 * out.cpl7 && t.spend >= 0.5 * out.cpl7) add(1, "CPL de hoje " + Math.round((out.cplT / out.cpl7 - 1) * 100) + "% acima da média");
  return out;
}

function Today({ ctx }) {
  const { gestores, gestorSel, setGestorSel, lockGestor, clientes, accounts, clienteDe, todayBucket, saldoBucket, contas, T, prog, onSaveSaldo, canWrite, goConfig, lastAt } = ctx;
  const [only, setOnly] = useState(false);
  const [editing, setEditing] = useState(null);
  const [val, setVal] = useState("");
  const mine = clientes.filter(c => c.gestorId && c.gestorId === gestorSel);
  const cards = mine.map(c => {
    const accs = accounts.filter(a => a.status !== "CLOSED" && clienteDe(a) === c.id);
    const an = accs.map(a => analyzeAccount(a, todayBucket[a.id], saldoBucket[a.id], contas[a.id] && contas[a.id].saldo, T));
    const cur = accs.length && accs.every(a => a.currency === accs[0].currency) ? accs[0].currency : "BRL";
    const sum = k => an.reduce((s, x) => s + (x.acc.currency === cur && ok(x[k]) ? x[k] : 0), 0);
    const spendT = sum("spendT"), resT = sum("resT"), spend7 = sum("spend7"), res7 = sum("res7");
    const lvl = Math.max(0, ...an.flatMap(x => x.alerts.map(y => y.lvl)));
    return { c, accs, an, cur, spendT, resT, spend7, res7, cplT: div(spendT, resT), cpl7: div(spend7, res7), lvl, loading: an.some(x => x.loading) };
  }).sort((a, b) => b.lvl - a.lvl || b.spendT - a.spendT || String(a.c.nome).localeCompare(String(b.c.nome), "pt-BR"));
  const nAtt = cards.filter(x => x.lvl > 0).length;
  const allAlerts = cards.flatMap(x => x.an.flatMap(y => y.alerts));
  const zerou = cards.filter(x => x.an.some(y => y.alerts.some(a => a.lvl === 2 && /zerado|Pagamento pendente|Parou de veicular|desativada/.test(a.txt)))).length;
  const acabando = cards.filter(x => x.an.some(y => y.alerts.some(a => /Saldo acaba|Saldo dura/.test(a.txt)))).length;
  const brlCards = cards.filter(x => x.cur === "BRL");
  const tSpend = brlCards.reduce((s, x) => s + x.spendT, 0), tRes = cards.reduce((s, x) => s + x.resT, 0);
  const t7S = brlCards.reduce((s, x) => s + x.spend7, 0), t7R = brlCards.reduce((s, x) => s + x.res7, 0);
  const [y, m, d] = T.split("-").map(Number); const dow = DIAS[new Date(y, m - 1, d).getDay()];
  const shown = only ? cards.filter(x => x.lvl > 0) : cards;
  const gNome = (gestores.find(g => g.id === gestorSel) || {}).nome || "";
  const busy = !!prog;
  const saveSaldo = async a => {
    const v = num(val); if (!ok(v) || !String(val).trim()) return;
    const x = cards.flatMap(c => c.an).find(z => z.acc.id === a.id);
    await onSaveSaldo(a, { valor: v, dia: T, gastoNoDia: x && ok(x.spendT) ? x.spendT : 0, em: Date.now() });
    setEditing(null); setVal("");
  };

  const picker = lockGestor ? html`<div class="gsel">Gestor<strong class="gfix">${(gestores.find(g => g.id === gestorSel) || {}).nome || STANDALONE.user.nome || ""}</strong></div>` : html`<label class="gsel">Gestor
    <select id="hoje-gestor" value=${gestorSel} onChange=${e => setGestorSel(e.target.value)}>
      <option value="">Escolha seu nome</option>${gestores.map(g => html`<option key=${g.id} value=${g.id}>${g.nome}</option>`)}</select></label>`;
  if (lockGestor && !gestorSel) return html`<div class="panel empty" style=${{ marginTop: 22 }}><h3>Seu usuário ainda não está ligado a um gestor</h3><p>Peça a um administrador para ligar seu usuário ao seu nome de gestor.</p></div>`;
  if (!gestores.length) return html`<div class="panel empty" style=${{ marginTop: 22 }}><h3>${lockGestor ? "Você ainda não tem clientes" : "Cadastre os gestores primeiro"}</h3><p>Crie os gestores e indique o gestor de cada cliente.</p><button class="btn red" onClick=${goConfig}>Ir para Clientes e contas</button></div>`;
  if (!gestorSel) return html`<div class="hero">${picker}<h1 style=${{ marginTop: 18 }}>Bom dia! Quem está olhando as contas hoje?</h1><p>Escolha seu nome para ver só os seus clientes. Dica: salve o link desta tela depois de escolher, ele já abre no seu nome.</p></div>`;

  return html`<div>
    <section class="hero">
      ${picker}
      <h1 style=${{ marginTop: 16 }}>${busy && !cards.some(x => !x.loading) ? "Checando as contas de " + gNome + "…" : nAtt ? `${nAtt} de ${cards.length} ${cards.length === 1 ? "cliente precisa" : "clientes precisam"} de atenção agora` : cards.length ? "Tudo em ordem nas contas de " + gNome : gNome + " ainda não tem clientes"}</h1>
      <p>Hoje, ${dow} ${dLabel(T)}${lastAt ? " · atualizado às " + lastAt.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : ""}</p>
    </section>
    ${busy ? html`<div class="prog" role="progressbar" aria-valuemin="0" aria-valuemax=${prog.total} aria-valuenow=${prog.done}><i style=${{ width: (100 * prog.done / Math.max(1, prog.total)) + "%" }}></i></div>` : null}
    ${cards.length ? html`<div class="kpis">
      <div class=${"kpi" + (zerou ? " crit" : "")}><div class="l">Saldo zerado ou conta parada</div><div class="v">${int(zerou)}</div><div class="s">${zerou === 1 ? "cliente" : "clientes"}</div></div>
      <div class=${"kpi" + (acabando ? " warn" : "")}><div class="l">Saldo acabando</div><div class="v">${int(acabando)}</div><div class="s">até 3 dias de verba</div></div>
      <div class="kpi hl"><div class="l">Leads hoje</div><div class="v">${int(tRes)}</div><div class="s">em ${cards.length} ${cards.length === 1 ? "cliente" : "clientes"}</div></div>
      <div class="kpi"><div class="l">CPL hoje</div><div class="v">${brl(div(tSpend, tRes))}</div><div class="s">${brl(tSpend)} investidos</div></div>
      <div class="kpi"><div class="l">CPL médio 7 dias</div><div class="v">${brl(div(t7S, t7R))}</div><div class="s">${int(t7R)} leads na semana</div></div>
    </div>
    <div class="bar-st"><div class="seg" role="group" aria-label="Filtro de clientes">
      <button aria-pressed=${!only} onClick=${() => setOnly(false)}>Todos (${cards.length})</button>
      <button aria-pressed=${only} onClick=${() => setOnly(true)}>Precisam de atenção (${nAtt})</button></div></div>` : html`<div class="panel empty"><h3>Nenhum cliente com este gestor</h3><p>Na aba Clientes e contas, vincule as BMs de ${gNome}.</p><button class="btn red" onClick=${goConfig}>Vincular BMs</button></div>`}
    <div class="cards">${shown.map(x => {
      const st = x.lvl === 2 ? "crit" : x.lvl === 1 ? "warn" : "ok";
      const delta = x.cplT && x.cpl7 ? (x.cplT / x.cpl7 - 1) * 100 : null;
      return html`<article class=${"cc " + st} key=${x.c.id}>
        <div class="cch"><h3>${x.c.nome || "Cliente"}</h3><span class=${"st " + st}>${x.loading ? "carregando" : st === "crit" ? "Urgente" : st === "warn" ? "Atenção" : "Em dia"}</span></div>
        ${x.accs.length ? html`
        <div class="ccn">
          <div><div class="l">Leads hoje</div><div class="v">${x.loading ? "…" : int(x.resT)}</div></div>
          <div><div class="l">CPL hoje</div><div class="v">${x.loading ? "…" : fmtMoney(x.cplT, x.cur)}</div>${delta != null ? html`<div class=${"dl " + (delta > 15 ? "up" : delta < -15 ? "down" : "")}>${(delta > 0 ? "+" : "") + Math.round(delta)}% vs média</div>` : null}</div>
          <div><div class="l">CPL médio 7d</div><div class="v">${x.loading ? "…" : fmtMoney(x.cpl7, x.cur)}</div><div class="dl">${int(x.res7)} leads</div></div>
        </div>
        <p class="ccs">Gasto hoje ${fmtMoney(x.spendT, x.cur)} · média ${fmtMoney(x.spend7 / 7, x.cur)} por dia</p>
        ${x.an.flatMap(z => z.alerts).length ? html`<ul class="al">${x.an.flatMap((z, i) => z.alerts.map((a, j) => html`<li key=${i + "-" + j} class=${a.lvl === 2 ? "c" : "w"}>${a.txt}${x.accs.length > 1 ? html` <span class="tag">${z.acc.name}</span>` : null}</li>`))}</ul>` : null}
        <div class="sl">${x.an.map(z => { const s = contas[z.acc.id] && contas[z.acc.id].saldo; const ed = editing === z.acc.id;
          return html`<div class="slr" key=${z.acc.id}>
            <div><div class="l">${z.saldoMeta ? "Saldo na Meta" : "Saldo"}${x.accs.length > 1 ? " · " + z.acc.name : ""}</div>
              <div class="sv">${z.saldo != null ? html`${fmtMoney(z.saldo, z.acc.currency)} <span class="note">${z.saldoDias != null && z.saldo > 0 ? "≈ " + (z.saldoDias < 1 ? "menos de 1 dia" : Math.floor(z.saldoDias) + (Math.floor(z.saldoDias) === 1 ? " dia" : " dias")) : ""}</span>`
                : z.saldoLoading ? "calculando…" : s ? "—" : html`<span class="note">não informado</span>`}</div>
              ${z.saldoMeta ? html`<div class="note">Lido direto da conta</div>` : s && s.dia ? html`<div class="note">Informado ${fmtMoney(num(s.valor), z.acc.currency)} em ${dLabel(s.dia)}</div>` : null}</div>
            ${z.saldoMeta ? null : ed ? html`<div class="row"><input id=${"saldo-" + z.acc.id} inputmode="decimal" placeholder="Saldo atual em R$" value=${val} onInput=${e => setVal(e.target.value)} onKeyDown=${e => e.key === "Enter" && saveSaldo(z.acc)} aria-label="Saldo atual da conta" /><button class="btn sm red" onClick=${() => saveSaldo(z.acc)}>Salvar</button><button class="btn sm" onClick=${() => setEditing(null)}>Cancelar</button></div>`
              : html`<button class="btn sm" disabled=${!canWrite || !z.acc.usable} onClick=${() => { setEditing(z.acc.id); setVal(""); }}>${s ? "Atualizar saldo" : "Informar saldo"}</button>`}
          </div>`; })}</div>` : html`<p class="note">Nenhuma conta de anúncio vinculada a este cliente.</p>`}
      </article>`; })}</div>
    ${cards.length ? html`<p class="note" style=${{ marginTop: 14 }}>"Zerou" vem do saldo lido na Meta (quando ela informa), de pagamento pendente, conta desativada, conta que parou de veicular ou do saldo que você informou menos o que já foi gasto desde então.</p>` : null}
  </div>`;
}

/* ---------- Usuários (só no site com login) ---------- */
const PAPEL = { master: "Chefe geral", admin: "Administrador", gestor: "Gestor" };

function Users({ gestores }) {
  const [list, setList] = useState(null);
  const [err, setErr] = useState("");
  const [form, setForm] = useState({ nome: "", login: "", senha: "", papel: "gestor", gestorId: "" });
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState(null); // login em edição
  const [ed, setEd] = useState({});
  const [confirm, setConfirm] = useState(null);
  const [msg, setMsg] = useState("");
  const call = STANDALONE.call;
  const load = useCallback(async () => { try { setList(await call("usersList", {})); setErr(""); } catch (e) { setErr(String(e && e.message || e)); } }, []);
  useEffect(() => { load(); }, [load]);
  const gName = id => (gestores.find(g => g.id === id) || {}).nome || "";
  const F = p => setForm(f => ({ ...f, ...p }));
  const run = async (fn, okMsg) => { if (busy) return false; setBusy(true); setErr(""); setMsg(""); try { await fn(); await load(); if (okMsg) setMsg(okMsg); return true; } catch (e) { setErr(String(e && e.message || e)); return false; } finally { setBusy(false); } };
  const create = () => run(async () => { await call("userSave", { user: { ...form, novo: true } }); setForm({ nome: "", login: "", senha: "", papel: form.papel, gestorId: "" }); }, "Usuário criado. Passe o login e a senha para a pessoa.");
  const pickGestorByName = nome => { const g = gestores.find(x => String(x.nome || "").trim().toLowerCase() === nome.trim().toLowerCase()); return g ? g.id : ""; };
  const valid = form.nome.trim() && /^[a-z0-9._-]{3,40}$/.test(form.login.trim().toLowerCase()) && form.senha.length >= 6 && (form.papel === "admin" || form.gestorId);
  const users = list ? list.users : [];
  return html`<div class="cfg" style=${{ paddingTop: 22 }}>
    <div class="panel"><h2>Novo usuário</h2><p class="sub">Gestores veem só os próprios clientes. Administradores veem tudo, cadastram gestores e BMs e criam usuários.</p>
      <div class="ufrm">
        <label>Nome<input id="u-nome" value=${form.nome} onInput=${e => { const v = e.target.value; F({ nome: v, gestorId: form.gestorId || pickGestorByName(v) }); }} placeholder="Ex.: Ana Souza" /></label>
        <label>Usuário (login)<input id="u-login" value=${form.login} onInput=${e => F({ login: e.target.value.toLowerCase().replace(/\s+/g, "") })} placeholder="ex.: ana" autocomplete="off" /></label>
        <label>Senha<input id="u-senha" type="text" value=${form.senha} onInput=${e => F({ senha: e.target.value })} placeholder="mínimo 6 caracteres" autocomplete="new-password" /></label>
        <label>Papel<select id="u-papel" value=${form.papel} onChange=${e => F({ papel: e.target.value })}><option value="gestor">Gestor</option><option value="admin">Administrador</option></select></label>
        ${form.papel === "gestor" ? html`<label>Gestor ligado<select id="u-gestor" value=${form.gestorId} onChange=${e => F({ gestorId: e.target.value })}><option value="">Escolha o gestor</option>${gestores.map(g => html`<option key=${g.id} value=${g.id}>${g.nome}</option>`)}</select></label>` : null}
        <button class="btn red" onClick=${create} disabled=${!valid || busy}>${busy ? html`<span class="spin"></span>` : "Criar usuário"}</button>
      </div>
      ${form.papel === "gestor" && !gestores.length ? html`<p class="note">Cadastre o gestor primeiro na aba Clientes e contas.</p>` : null}
      ${err ? html`<p class="lerr" role="alert">${err}</p>` : null}
      ${msg ? html`<p class="note okm" role="status">${msg}</p>` : null}
    </div>
    <div class="panel"><h2>Usuários</h2><p class="sub">Quem é removido ou desativado perde o acesso na hora.</p>
      ${!list ? html`<p class="note">${err ? "" : html`<span class="spin"></span> Carregando…`}</p>` : html`<div class="scroll"><table class="stack">
        <thead><tr><th class="tl">Nome</th><th class="tl">Usuário</th><th class="tl">Papel</th><th class="tl">Gestor</th><th class="tl">Situação</th><th></th></tr></thead>
        <tbody>
          ${list.master ? html`<tr><td class="tl">Chefe geral</td><td class="tl">${list.master}</td><td class="tl">Chefe geral</td><td class="tl">Todos</td><td class="tl">Ativo</td><td class="tl"><span class="note">Senha no Apps Script</span></td></tr>` : null}
          ${users.map(u => edit === u.login ? html`<tr key=${u.login}>
            <td class="tl"><input class="inl" value=${ed.nome} onInput=${e => setEd({ ...ed, nome: e.target.value })} aria-label="Nome" /></td>
            <td class="tl">${u.login}</td>
            <td class="tl"><select class="inl" value=${ed.papel} onChange=${e => setEd({ ...ed, papel: e.target.value })} aria-label="Papel"><option value="gestor">Gestor</option><option value="admin">Administrador</option></select></td>
            <td class="tl">${ed.papel === "gestor" ? html`<select class="inl" value=${ed.gestorId || ""} onChange=${e => setEd({ ...ed, gestorId: e.target.value })} aria-label="Gestor"><option value="">Escolha</option>${gestores.map(g => html`<option key=${g.id} value=${g.id}>${g.nome}</option>`)}</select>` : "Todos"}</td>
            <td class="tl"><input class="inl" type="text" value=${ed.senha || ""} onInput=${e => setEd({ ...ed, senha: e.target.value })} placeholder="nova senha (opcional)" aria-label="Nova senha" autocomplete="new-password" /></td>
            <td class="tl"><span class="row"><button class="btn sm red" disabled=${busy || (ed.papel === "gestor" && !ed.gestorId)} onClick=${async () => { if (await run(() => call("userSave", { user: { login: u.login, nome: ed.nome, papel: ed.papel, gestorId: ed.gestorId, senha: ed.senha || undefined, ativo: u.ativo } }), "Usuário atualizado.")) setEdit(null); }}>Salvar</button><button class="btn sm" onClick=${() => setEdit(null)}>Cancelar</button></span></td>
          </tr>` : html`<tr key=${u.login}>
            <td class="tl">${u.nome}</td><td class="tl">${u.login}</td><td class="tl">${PAPEL[u.papel] || u.papel}</td>
            <td class="tl">${u.papel === "gestor" ? gName(u.gestorId) || html`<span class="tag r">gestor removido</span>` : "Todos"}</td>
            <td class="tl">${u.ativo ? "Ativo" : html`<span class="tag r">Desativado</span>`}</td>
            <td class="tl">${confirm === u.login ? html`<span class="row"><button class="btn sm red" disabled=${busy} onClick=${async () => { await run(() => call("userDelete", { login: u.login }), "Usuário removido."); setConfirm(null); }}>Remover</button><button class="btn sm" onClick=${() => setConfirm(null)}>Cancelar</button></span>`
              : html`<span class="row">
                <button class="btn sm" onClick=${() => { setEdit(u.login); setEd({ nome: u.nome, papel: u.papel, gestorId: u.gestorId || "", senha: "" }); }}>Editar</button>
                <button class="btn sm" disabled=${busy} onClick=${() => run(() => call("userSave", { user: { login: u.login, nome: u.nome, papel: u.papel, gestorId: u.gestorId, ativo: !u.ativo } }), u.ativo ? "Usuário desativado." : "Usuário reativado.")}>${u.ativo ? "Desativar" : "Reativar"}</button>
                ${u.login === (STANDALONE.user && STANDALONE.user.login) ? null : html`<button class="x" title="Remover usuário" aria-label=${"Remover " + u.nome} onClick=${() => setConfirm(u.login)}>×</button>`}
              </span>`}</td>
          </tr>`)}
        </tbody></table></div>`}
      ${list && !users.length ? html`<p class="note">Nenhum usuário criado ainda além do chefe geral.</p>` : null}
    </div>
  </div>`;
}

function PassDialog({ onClose }) {
  const [a, setA] = useState(""), [n, setN] = useState(""), [n2, setN2] = useState("");
  const [st, setSt] = useState({ busy: false, err: "", ok: false });
  const save = async () => {
    if (n !== n2) { setSt({ busy: false, err: "As duas senhas novas não são iguais.", ok: false }); return; }
    setSt({ busy: true, err: "", ok: false });
    try { await STANDALONE.call("changePass", { atual: a, nova: n }); setSt({ busy: false, err: "", ok: true }); }
    catch (e) { setSt({ busy: false, err: String(e && e.message || e), ok: false }); }
  };
  return html`<div class="modal" role="dialog" aria-modal="true" aria-label="Trocar senha" onKeyDown=${e => e.key === "Escape" && onClose()}>
    <div class="lbox"><div class="lbody">
      <h1 style=${{ fontSize: 24 }}>Trocar minha senha</h1>
      ${st.ok ? html`<p class="note okm">Senha trocada. Use a nova no próximo login.</p><button class="btn red" onClick=${onClose}>Fechar</button>` : html`
        <label>Senha atual<input id="pw-atual" type="password" value=${a} onInput=${e => setA(e.target.value)} autocomplete="current-password" autoFocus /></label>
        <label>Nova senha<input id="pw-nova" type="password" value=${n} onInput=${e => setN(e.target.value)} autocomplete="new-password" /></label>
        <label>Repita a nova senha<input id="pw-nova2" type="password" value=${n2} onInput=${e => setN2(e.target.value)} onKeyDown=${e => e.key === "Enter" && save()} autocomplete="new-password" /></label>
        ${st.err ? html`<p class="lerr" role="alert">${st.err}</p>` : null}
        <div class="row"><button class="btn red" onClick=${save} disabled=${st.busy || !a || n.length < 6 || !n2}>${st.busy ? html`<span class="spin"></span>` : "Salvar"}</button><button class="btn" onClick=${onClose}>Cancelar</button></div>`}
    </div></div>
  </div>`;
}

/* ---------- App ---------- */
const hashGestor = () => { const m = /^#gestor-([A-Za-z0-9_-]+)$/.exec(location.hash || ""); return m ? m[1] : ""; };

function App({ boot }) {
  const [mcp, setMcp] = useState(undefined);
  const [db, setDb] = useState(undefined);
  const gUser = isGestorUser() ? STANDALONE.user : null;
  const canAdmin = !STANDALONE || !gUser;
  const tabKeys = gUser ? ["hoje","relatorio"] : STANDALONE ? ["hoje","relatorio","config","usuarios"] : ["hoje","relatorio","config"];
  const [tab, setTab] = useState(tabKeys.includes(boot.tab) ? boot.tab : "hoje");
  const [preset, setPreset] = useState(PRESETS.some(p => p[0] === boot.preset) ? boot.preset : "last_7d");
  const [gestorSel, setGestorSelS] = useState(gUser ? String(gUser.gestorId || "") : hashGestor() || (typeof boot.gestorSel === "string" ? boot.gestorSel : ""));
  const [repGestor, setRepGestor] = useState(gUser ? String(gUser.gestorId || "") : typeof boot.repGestor === "string" ? boot.repGestor : "");
  const [pwOpen, setPwOpen] = useState(false);
  const [clienteSel, setClienteSel] = useState(typeof boot.clienteSel === "string" ? boot.clienteSel : "");
  const [ui, setUiS] = useState({ newGestor: String(boot.newGestor || ""), newCliente: String(boot.newCliente || ""), newClienteGestor: String(boot.newClienteGestor || "") });
  const setUi = p => setUiS(s => ({ ...s, ...p }));
  const [accounts, setAccounts] = useState([]);
  const [accSt, setAccSt] = useState({ st: "idle" });
  const [store, setStore] = useState({});
  const [prog, setProg] = useState(null);
  const [lastAt, setLastAt] = useState(null);
  const [gestores, setGestores] = useState([]);
  const [clientes, setClientes] = useState([]);
  const [contas, setContas] = useState({});
  const [dbSt, setDbSt] = useState("loading");
  const [readOnly, setReadOnly] = useState(false);
  const [wErr, setWErr] = useState(null);
  const [T, setT] = useState(todayISO());

  const setGestorSel = id => { setGestorSelS(id); try { history.replaceState(null, "", id ? "#gestor-" + id : location.pathname + location.search); } catch (e) {} };
  useEffect(() => { const f = () => { const g = hashGestor(); if (g && !isGestorUser()) { setGestorSelS(g); setTab("hoje"); } }; addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  useEffect(() => { const f = () => { if (document.visibilityState === "visible") setT(todayISO()); }; document.addEventListener("visibilitychange", f); return () => document.removeEventListener("visibilitychange", f); }, []);

  const snap = useRef(null);
  snap.current = { tab, preset, gestorSel, repGestor, clienteSel, ...ui };
  useEffect(() => { try { window.claude && window.claude.hot && window.claude.hot.snapshot(() => snap.current); } catch (e) {} }, []);

  useEffect(() => {
    let live = true;
    (async () => { try { const c = await getClaude(); const m = c ? await c.use("mcp") : null; if (live) setMcp(m || null); } catch (e) { if (live) setMcp(null); } })();
    (async () => { try { const c = await getClaude(); const d = c ? await c.use("db") : null; if (live) setDb(d || null); } catch (e) { if (live) setDb(null); } })();
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (db === undefined) return;
    if (!db) { setDbSt("off"); return; }
    const timer = setTimeout(() => setDbSt(s => s === "loading" ? "slow" : s), 10000);
    const onErr = () => { clearTimeout(timer); setDbSt("err"); };
    const confirmed = s => { if (!s.metadata.fromCache) { clearTimeout(timer); setDbSt("ok"); } };
    const subs = [
      db.collection("gestores").onSnapshot(s => { setGestores(s.docs.map(d => ({ id: d.id, ...(d.data() || {}) })).sort((a, b) => String(a.nome || "").localeCompare(String(b.nome || ""), "pt-BR"))); confirmed(s); }, onErr),
      db.collection("clientes").onSnapshot(s => { setClientes(s.docs.map(d => ({ id: d.id, ...(d.data() || {}) }))); confirmed(s); }, onErr),
      db.collection("contas").onSnapshot(s => { const m = {}; for (const d of s.docs) m[d.id] = d.data() || {}; setContas(m); }, () => {})
    ];
    return () => { clearTimeout(timer); subs.forEach(u => u()); };
  }, [db]);

  const onWrite = useCallback(async p => {
    try { await p; setWErr(null); }
    catch (e) { if (e && e.code === "invalid_argument") setReadOnly(true); else setWErr(e); }
  }, []);

  const loadAccounts = useCallback(async fresh => {
    if (!mcp) return;
    setAccSt(s => ({ st: s.st === "ok" ? "ok" : "loading" }));
    try { const a = await fetchAccounts(mcp, fresh); setAccounts(a); setAccSt({ st: "ok" }); }
    catch (e) { setAccSt({ st: "error", err: e }); }
  }, [mcp]);
  useEffect(() => { if (mcp) loadAccounts(false); }, [mcp, loadAccounts]);

  const accMap = useMemo(() => new Map(accounts.map(a => [a.id, a])), [accounts]);
  const bmList = useMemo(() => { const m = new Map(); for (const a of accounts) if (a.bmId && !m.has(a.bmId)) m.set(a.bmId, { id: a.bmId, name: a.bmName }); return [...m.values()].sort((a, b) => a.name.localeCompare(b.name, "pt-BR")); }, [accounts]);
  const clienteDe = useCallback(acc => {
    if (!acc) return null;
    const o = contas[acc.id];
    if (o && typeof o.clienteId === "string") return o.clienteId && clientes.some(c => c.id === o.clienteId) ? o.clienteId : null;
    const c = clientes.find(c => c.bmId && c.bmId === acc.bmId);
    return c ? c.id : null;
  }, [contas, clientes]);
  const clienteNome = useCallback(acc => { const id = clienteDe(acc); const c = id && clientes.find(x => x.id === id); return c ? String(c.nome || "") : ""; }, [clienteDe, clientes]);

  // Escopo de cada aba
  const idsDoGestor = useCallback((gid, cid) => {
    const ok = new Set(cid ? [cid] : clientes.filter(c => c.gestorId && c.gestorId === gid).map(c => c.id));
    return accounts.filter(a => a.usable && ok.has(clienteDe(a))).map(a => a.id);
  }, [accounts, clientes, clienteDe]);
  const repClientes = useMemo(() => clientes.filter(c => !repGestor || c.gestorId === repGestor).sort((a, b) => String(a.nome || "").localeCompare(String(b.nome || ""), "pt-BR")), [clientes, repGestor]);
  const repIds = useMemo(() => repGestor || clienteSel ? idsDoGestor(repGestor, clienteSel) : accounts.filter(a => a.usable).map(a => a.id), [repGestor, clienteSel, idsDoGestor, accounts]);
  const hojeIds = useMemo(() => gestorSel ? idsDoGestor(gestorSel, "") : [], [gestorSel, idsDoGestor]);
  const hojeKey = "hoje:" + T, hojeRange = useMemo(() => ({ since: addDays(T, -7), until: T }), [T]);
  const saldoNeeds = useMemo(() => hojeIds.map(id => { const s = contas[id] && contas[id].saldo; return s && /^\d{4}-\d{2}-\d{2}$/.test(String(s.dia || "")) && s.dia < addDays(T, -7) ? { id, dia: s.dia } : null; }).filter(Boolean), [hojeIds, contas, T]);

  const storeRef = useRef(store); storeRef.current = store;
  const runRef = useRef(0);
  const loadData = useCallback(async (jobs, fresh) => {
    if (!mcp) return;
    const run = ++runRef.current;
    const todo = fresh ? jobs.slice() : jobs.filter(j => !(storeRef.current[j.key] || {})[j.id]);
    if (!todo.length) { setProg(null); return; }
    let done = 0; setProg({ done, total: todo.length });
    const queue = todo.slice();
    const worker = async () => {
      while (queue.length) {
        const j = queue.shift(); let entry;
        try {
          if (j.saldo) { const rows = await fetchInsights(mcp, j.id, j.range, fresh, "ad_account", "all_days"); entry = { total: rows.reduce((s, r) => s + r.spend, 0) }; }
          else entry = { rows: await fetchInsights(mcp, j.id, j.range, fresh), at: Date.now() };
        } catch (e) { entry = { err: e, at: Date.now() }; }
        setStore(s => ({ ...s, [j.key]: { ...(s[j.key] || {}), [j.id]: entry } }));
        done++; if (run === runRef.current) setProg({ done, total: todo.length });
      }
    };
    try { await Promise.all(Array.from({ length: Math.min(4, todo.length) }, worker)); }
    finally { if (run === runRef.current) { setProg(null); setLastAt(new Date()); } }
  }, [mcp]);

  const jobsFor = useCallback(() => {
    if (tab === "hoje") return [
      ...hojeIds.map(id => ({ id, key: hojeKey, range: hojeRange })),
      ...saldoNeeds.map(n => ({ id: n.id, key: "saldo:" + n.dia + ":" + T, range: { since: n.dia, until: T }, saldo: true }))
    ];
    if (tab === "relatorio") return repIds.map(id => ({ id, key: preset, range: preset }));
    return [];
  }, [tab, hojeIds, hojeKey, hojeRange, saldoNeeds, repIds, preset, T]);
  const jobsKey = JSON.stringify(jobsFor().map(j => j.key + j.id));
  useEffect(() => { if (mcp && accSt.st === "ok") loadData(jobsFor(), false); }, [mcp, accSt.st, jobsKey]); // eslint-disable-line

  const refresh = () => { if (!mcp) return; const t = todayISO(); if (t !== T) { setT(t); loadAccounts(true); return; } loadAccounts(true); loadData(jobsFor(), true); };
  const onSaveSaldo = (acc, saldo) => { const cur = contas[acc.id] || {}; return onWrite(db.doc("contas/" + acc.id).set({ ...cur, nome: acc.name, saldo })); };
  const busy = !!prog || accSt.st === "loading";
  const canWrite = !!db && dbSt === "ok" && !readOnly;
  const saldoBucket = useMemo(() => { const o = {}; for (const n of saldoNeeds) { const e = (store["saldo:" + n.dia + ":" + T] || {})[n.id]; if (e) o[n.id] = e; } return o; }, [saldoNeeds, store, T]);
  const repGNome = (gestores.find(g => g.id === repGestor) || {}).nome || "";
  const cliNome = (clientes.find(c => c.id === clienteSel) || {}).nome || "";

  let body;
  if (mcp === undefined) body = html`<div class="panel empty" style=${{ marginTop: 22 }}><h3><span class="spin"></span> Conectando à Meta…</h3></div>`;
  else if (mcp === null) body = html`<div class="panel empty" style=${{ marginTop: 22 }}><h3>Conector da Meta indisponível aqui</h3><p>Os dados ao vivo só aparecem com o painel aberto no claude.ai, com o conector ${SERVER} conectado à sua conta.</p><a class="btn red" style=${{ textDecoration: "none", marginTop: 10 }} href="https://claude.ai/artifact/VBY4LAMCHqj5TT2DmXoDVD">Abrir no claude.ai</a></div>`;
  else if (accSt.st === "error") body = html`<div class="panel empty" style=${{ marginTop: 22 }}><h3>Não foi possível listar as contas da Meta</h3><p>${errText(accSt.err)}</p><button class="btn red" onClick=${() => loadAccounts(true)}>${accSt.err && accSt.err.code === "approval_required" ? "Permitir acesso à Meta" : "Tentar de novo"}</button></div>`;
  else if (accSt.st !== "ok") body = html`<div class="panel empty" style=${{ marginTop: 22 }}><h3><span class="spin"></span> Listando as contas de anúncio…</h3>${STANDALONE ? null : html`<p>Na primeira vez o Claude pede sua permissão para ler o Meta Ads.</p>`}</div>`;
  else if (tab === "config") body = html`<${Config} db=${db} dbSt=${dbSt} accounts=${accounts} gestores=${gestores} clientes=${clientes} contas=${contas} clienteDe=${clienteDe} bmList=${bmList} readOnly=${readOnly} onWrite=${onWrite} ui=${ui} setUi=${setUi} />`;
  else if (tab === "hoje") body = html`<${Today} ctx=${{ gestores, gestorSel, setGestorSel, clientes, accounts, clienteDe, todayBucket: store[hojeKey] || {}, saldoBucket, contas, T, prog, onSaveSaldo, canWrite, goConfig: () => setTab("config"), lastAt, lockGestor: !!gUser }} />`;
  else if (tab === "usuarios" && STANDALONE && canAdmin) body = html`<${Users} gestores=${gestores} />`;
  else body = html`<div>
      <div class="fil">
        <label>Período<select id="periodo" value=${preset} onChange=${e => setPreset(e.target.value)}>${PRESETS.map(([v, l]) => html`<option key=${v} value=${v}>${l}</option>`)}</select></label>
        ${gUser ? null : html`<label>Gestor<select id="sel-gestor" value=${repGestor} onChange=${e => { setRepGestor(e.target.value); setClienteSel(""); }}>
          <option value="">Todos os gestores</option>${gestores.map(g => html`<option key=${g.id} value=${g.id}>${g.nome}</option>`)}</select></label>`}
        <label>Cliente<select id="sel-cliente" value=${clienteSel} onChange=${e => setClienteSel(e.target.value)}>
          <option value="">Todos os clientes</option>${repClientes.map(c => html`<option key=${c.id} value=${c.id}>${c.nome}</option>`)}</select></label>
      </div>
      <${Dashboard} ids=${repIds} bucket=${store[preset] || {}} accMap=${accMap} prog=${prog} preset=${preset} clienteNome=${clienteNome} scopeLabel=${cliNome || repGNome || "Todas as contas"} onRefresh=${refresh} loading=${busy} />
    </div>`;

  const tabNames = { hoje: "Hoje", relatorio: "Relatório", config: "Clientes e contas", usuarios: "Usuários" };
  const tabs = tabKeys.map(k => [k, tabNames[k]]);
  return html`<div>
    <header><div class="wrap">
      <div class="top">
        <div class="brand"><img src="logo-mk6.png" alt="MK6" width="94" height="32" /><small>Meta Ads ao vivo</small></div>
        <div class="sp"></div>
        ${STANDALONE ? html`<span class="who">${STANDALONE.user.nome || STANDALONE.user.login || ""}<small>${PAPEL[role()] || ""}</small></span>` : null}
        <div class="acts">
        ${STANDALONE && role() !== "master" ? html`<button class="btn ghost" onClick=${() => setPwOpen(true)}>Minha senha</button>` : null}
        ${STANDALONE ? html`<button class="btn ghost" onClick=${STANDALONE.logout}>Sair</button>` : null}
        <button class="btn pri" onClick=${refresh} disabled=${!mcp || busy}>${busy ? html`<span class="spin"></span> Atualizando` : "Atualizar"}</button>
        </div>
      </div>
      <div class="tabs" role="tablist">${tabs.map(([k, l]) => html`<button key=${k} class="tab" role="tab" aria-selected=${tab === k} onClick=${() => setTab(k)}>${l}</button>`)}</div>
    </div></header>
    <main class="wrap">
      ${STANDALONE && TOKEN_EXP > 0 && accSt.st === "ok" && (TOKEN_EXP * 1000 - Date.now()) < 10 * 864e5 ? html`<div class="bar-st"><span class="pill err">${TOKEN_EXP * 1000 < Date.now() ? "O token da Meta venceu. Gere um novo e atualize o META_TOKEN no Apps Script." : "O token da Meta vence em " + Math.max(1, Math.ceil((TOKEN_EXP * 1000 - Date.now()) / 864e5)) + " dias (" + new Date(TOKEN_EXP * 1000).toLocaleDateString("pt-BR") + "). Gere um novo e atualize o META_TOKEN no Apps Script."}</span></div>` : null}
      ${wErr ? html`<div class="bar-st"><span class="pill err">Não foi possível salvar: ${String(wErr.message || wErr.code || "erro")}</span></div>` : null}
      ${body}
    </main>
    ${pwOpen ? html`<${PassDialog} onClose=${() => setPwOpen(false)} />` : null}
    <footer class="wrap">${STANDALONE ? "Dados ao vivo da API da Meta pelo servidor do painel." : "Dados ao vivo do Meta Ads pelo conector " + SERVER + ", com o seu acesso."} ${lastAt ? "Última busca às " + lastAt.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) + ". " : ""}Leads são os resultados de cada campanha (formulários, conversas e outros). Contas em outra moeda ficam fora dos totais em R$.</footer>
  </div>`;
}

/* ---------- Início ---------- */
const root = ReactDOM.createRoot(document.getElementById("root"));
const start = data => root.render(html`<${App} boot=${data && typeof data === "object" ? data : {}} />`);
const apiUrl = String((window.MK6_CONFIG && window.MK6_CONFIG.apiUrl) || "").trim();
(async () => {
for (let i = 0; i < 15 && !window.claude; i++) await sleep(100);
if (window.claude || !/^https:\/\//.test(apiUrl)) {
  try {
    const h = window.claude && window.claude.hot;
    if (h && h.ready) h.ready(start); else start(h && h.data || {});
  } catch (e) { start({}); }
} else {
  // Fora do claude.ai: tela de login; o token da sessão fica só na memória desta aba
  let token = null;
  const enter = (t, user) => { token = t; STANDALONE = { ...makeStandalone(apiCaller(apiUrl, () => token)), user: user || { papel: "master", nome: "" }, logout: () => { token = null; STANDALONE = null; location.reload(); } }; start({}); };
  root.render(html`<${Login} apiUrl=${apiUrl} onOk=${enter} />`);
}
})();
}
