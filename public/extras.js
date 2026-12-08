'use strict';
/* Extras: transferências entre armazéns, disponibilidade da equipa, notificações push e modo offline.
   Usa os globais de app.js (S, api, act, render, esc, fmt, toast, load...). */

/* ---------- Modo offline: fila de ações da equipa (saída/devolução por QR e confirmação de escala) ---------- */
const OQ = 'rc_offq';
const qGet = () => { try { return JSON.parse(localStorage.getItem(OQ) || '[]'); } catch { return []; } };
const qSet = a => { try { localStorage.setItem(OQ, JSON.stringify(a)); } catch { } };
const QUEUABLE = [/^POST \/api\/checks\/\d+$/, /^POST \/api\/my-projects\/\d+\/ack$/];
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(36).padStart(2, '0')).join('').slice(0, 20);
const isNetErr = e => e instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(String(e?.message));
function applyOps(url, d) {   // aplica por cima dos dados guardados as ações ainda por enviar
  const m = /^\/api\/checks\/(\d+)$/.exec(url.split('?')[0]); if (!m || !d?.rows) return d;
  const ops = qGet().filter(o => o.method === 'POST' && o.url === url.split('?')[0]); if (!ops.length) return d;
  const rows = d.rows.map(r => ({ ...r }));
  for (const o of ops) {
    const r = rows.find(x => x.item_id === o.body.item_id); if (!r) continue;
    const k = o.body.mode === 'in' ? 'in_qty' : 'out_qty', max = o.body.mode === 'in' ? r.out_qty : r.qty;
    r[k] = Math.max(0, Math.min(max, o.body.delta !== undefined ? r[k] + o.body.delta : o.body.qty));
  }
  return { ...d, rows };
}
const api0 = api;
api = async function (method, url, body) {
  const key = method + ' ' + url.split('?')[0], queuable = QUEUABLE.some(r => r.test(key));
  if (url === '/api/logout' || url === '/api/login') { try { await caches.delete('aluguer-data'); } catch { } }
  if (queuable && body && !body.op) body = { ...body, op: uid() };
  try { const d = await api0(method, url, body); return method === 'GET' ? applyOps(url, d) : d; }
  catch (e) {
    if (!(queuable && isNetErr(e))) throw e;
    const q = qGet(); q.push({ method, url, body, at: Date.now() }); qSet(q); sysBar?.();
    if (/\/ack$/.test(url)) return { ok: true, queued: true };
    return applyOps(url, await api0('GET', url));   // dados guardados + esta ação
  }
};
let flushing = false;
async function flushQ() {
  if (flushing || !S.me) return; const q = qGet(); if (!q.length) return;
  flushing = true; let done = 0, failed = 0;
  try {
    while (q.length && S.me) {
      const o = q[0];
      try { await api0(o.method, o.url, o.body); q.shift(); done++; qSet(q); }
      catch (e) { if (isNetErr(e) || !S.me) break; q.shift(); failed++; qSet(q); }
    }
  } finally { flushing = false; }
  if (done || failed) { toast(`${done} ação(ões) sincronizada(s)${failed ? `, ${failed} recusada(s) pelo servidor` : ''}.`); try { await load(); } catch { } render(); }
  else sysBar?.();
}
function offlineBar() {   // usado pela barra do sistema
  const n = qGet().length, off = !navigator.onLine || S.stale;
  if (!off && !n) return '';
  return `<div class="sysb" style="background:#374151;color:#fff"><span>${off ? '<b>Sem ligação</b>: a mostrar os últimos dados guardados. ' : ''}${n ? `${n} ação(ões) por sincronizar, seguem quando houver rede.` : 'As saídas e devoluções por QR e a confirmação da escala ficam guardadas e seguem quando voltar a rede.'}</span>${n && navigator.onLine ? '<button class="btn small" data-ex="sync">Sincronizar</button>' : ''}</div>`;
}
window.addEventListener('online', () => { S.stale = false; flushQ(); });
window.addEventListener('offline', () => sysBar?.());
setInterval(flushQ, 30000);
setTimeout(flushQ, 3000);

/* ---------- Notificações push ---------- */
const b64ToU8 = s => { const p = '='.repeat((4 - s.length % 4) % 4), r = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(r, c => c.charCodeAt(0)); };
async function pushState() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  try { const reg = await navigator.serviceWorker.ready; return (await reg.pushManager.getSubscription()) ? 'on' : 'off'; } catch { return 'unsupported'; }
}
async function pushOn() {
  const perm = await Notification.requestPermission(); if (perm !== 'granted') throw new Error('As notificações foram bloqueadas. Permita-as nas definições do navegador.');
  const reg = await navigator.serviceWorker.ready, key = (await api('GET', '/api/push/key')).key;
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(key) });
  await api('POST', '/api/push/subscribe', sub.toJSON());
}
async function pushOff() { const reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription(); if (sub) { await api('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => { }); await sub.unsubscribe(); } }
function pushCard() {
  const st = S.pushSt;
  const msg = { unsupported: 'Este navegador não suporta notificações. No iPhone, adicione primeiro a app ao ecrã principal (Partilhar → Adicionar ao ecrã principal).', denied: 'As notificações estão bloqueadas neste navegador. Permita-as nas definições do site para as receber.', on: 'Ativas neste dispositivo: recebe aviso quando é escalado ou quando a escala muda.', off: 'Receba um aviso no telemóvel quando for escalado ou quando a escala mudar.' }[st] || 'A verificar...';
  return `<div class="card"><h2>Notificações no telemóvel</h2><p class="note">${msg}</p>
    ${st === 'off' ? '<button class="btn" data-ex="pushon">Ativar notificações</button>' : st === 'on' ? '<div class="row"><button class="btn ghost" data-ex="pushtest">Enviar teste</button><button class="btn ghost danger" data-ex="pushoff">Desativar</button></div>' : ''}</div>`;
}

/* ---------- Disponibilidade (colaborador) ---------- */
const AV = () => S.myAvail || [];
function availCard() {
  return `<div class="card"><h2>Os meus dias indisponíveis</h2><p class="note">Marque férias, folgas ou dias em que não pode trabalhar. A empresa só lhe propõe projetos nos dias livres.</p>
    <div class="row" style="flex-wrap:wrap;gap:8px"><label>De <input type="date" id="av-from" value="${S.avF || todayIso()}"></label><label>Até <input type="date" id="av-to" value="${S.avT || ''}"></label><label style="flex:1;min-width:140px">Motivo (opcional) <input id="av-reason" maxlength="120" placeholder="Ex.: férias" style="width:100%"></label><button class="btn" data-ex="avadd">Marcar</button></div>
    ${AV().length ? `<div class="tablewrap" style="margin-top:8px"><table><tbody>${AV().map(a => `<tr><td>${fmt(a.from_date)}${a.to_date !== a.from_date ? ' a ' + fmt(a.to_date) : ''}</td><td>${esc(a.reason)}${a.self ? '' : ' <span class="note">(registado pela empresa)</span>'}</td><td>${a.self ? `<button class="btn ghost small danger" data-ex="avdel" data-id="${a.id}">Remover</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}</div>`;
}
const vmp0 = viewMyProjects;
viewMyProjects = function () { const h = vmp0(); return S.myProjId && S.myProj ? h : h + availCard() + pushCard(); };

/* ---------- Transferências entre armazéns ---------- */
S.transfers = []; S.tr = { from: '', to: '', lines: [], driver: '', vehicle: '', note: '' };
async function loadTransfers() { S.transfers = S.me?.role === 'funcionario' ? [] : await api('GET', '/api/transfers').catch(() => []); }
const trPill = s => `<span class="pill ${{ preparada: 'warn', 'em transporte': 'warn', recebida: 'good', cancelada: 'muted' }[s] || 'muted'}">${esc(s)}</span>`;
const trWhs = () => (S.warehouses || []).filter(w => !w.external);
function viewTransfers() {
  const whs = trWhs(), T = S.tr;
  if (!T.from && whs[0]) T.from = String(whs[0].id); if (!T.to && whs[1]) T.to = String(whs[1].id);
  const avail = S.items.filter(i => i.kind !== 'kit' && ((i.stock || {})[T.from] || 0) > 0 && !T.lines.some(l => l.item_id === i.id));
  const nm = id => S.items.find(i => i.id === id)?.name || '#' + id;
  return `<h1>Transferências</h1><p class="note">Mova material entre os seus armazéns, com guia de transporte. O stock sai da origem quando marca "Enviada" e entra no destino quando confirma a receção.</p>
  ${whs.length < 2 ? '<div class="card"><p>Precisa de pelo menos dois armazéns internos. Crie o segundo em Material → Inventário → Armazéns.</p></div>' : `
  <div class="card"><h2>Nova transferência</h2>
    <div class="grid2"><label>De<select id="tr-from">${whs.map(w => `<option value="${w.id}" ${String(w.id) === T.from ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label>
    <label>Para<select id="tr-to">${whs.map(w => `<option value="${w.id}" ${String(w.id) === T.to ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label>
    <label>Motorista<input id="tr-driver" maxlength="100" value="${esc(T.driver)}"></label><label>Viatura<input id="tr-vehicle" maxlength="100" value="${esc(T.vehicle)}"></label>
    <label class="span2">Nota<input id="tr-note" maxlength="300" value="${esc(T.note)}"></label></div>
    <div class="row" style="margin:10px 0;flex-wrap:wrap;gap:8px"><select id="tr-item" aria-label="Artigo">${avail.map(i => `<option value="${i.id}">${esc(i.name)} (${(i.stock || {})[T.from]} em stock)</option>`).join('') || '<option value="">Sem artigos neste armazém</option>'}</select>
      <input id="tr-qty" type="number" min="1" value="1" style="width:80px" aria-label="Quantidade"><button class="btn ghost" data-tr="addline" ${avail.length ? '' : 'disabled'}>Acrescentar</button></div>
    ${T.lines.length ? `<div class="tablewrap"><table><tbody>${T.lines.map(l => `<tr><td>${esc(nm(l.item_id))}</td><td class="n">${l.qty}</td><td><button class="btn ghost small danger" data-tr="rmline" data-id="${l.item_id}">Tirar</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Ainda sem artigos.</p>'}
    <button class="btn" data-tr="create" ${T.lines.length ? '' : 'disabled'}>Criar transferência</button></div>`}
  <div class="card"><h2>Histórico</h2>${S.transfers.length ? S.transfers.map(t => `<div class="card" style="margin:8px 0;background:var(--bg)"><div class="row" style="justify-content:space-between"><b>${esc(t.number)} · ${esc(t.from_name)} → ${esc(t.to_name)}</b>${trPill(t.status)}</div>
    <div class="note">Criada ${esc(String(t.created_at).slice(0, 10))} por ${esc(t.created_by)}${t.sent_at ? ' · enviada ' + esc(t.sent_at.slice(0, 10)) : ''}${t.received_at ? ' · recebida ' + esc(t.received_at.slice(0, 10)) : ''}${t.driver ? ' · ' + esc(t.driver) : ''}${t.vehicle ? ' · ' + esc(t.vehicle) : ''}</div>
    <div class="tablewrap"><table><tbody>${t.lines.map(l => `<tr><td>${esc(l.name)}</td><td class="n">${l.qty}</td>${t.status === 'em transporte' ? `<td class="n"><input type="number" class="num" min="0" max="${l.qty}" value="${l.qty}" data-recv="${t.id}:${l.item_id}" aria-label="Recebido de ${esc(l.name)}"></td>` : t.status === 'recebida' ? `<td class="n">${l.recv_qty}${l.recv_qty !== l.qty ? ' <span class="pill bad">diferença</span>' : ''}</td>` : '<td></td>'}</tr>`).join('')}</tbody></table></div>
    <div class="row" style="margin-top:8px"><a class="btn ghost small" href="/api/transfers/${t.id}/guia.pdf" target="_blank" rel="noopener">Guia de transporte (PDF)</a>
      ${t.status === 'preparada' ? `<button class="btn small" data-tr="send" data-id="${t.id}">Marcar como enviada</button>` : ''}${t.status === 'em transporte' ? `<button class="btn small" data-tr="recv" data-id="${t.id}">Confirmar receção</button>` : ''}
      ${['preparada', 'em transporte'].includes(t.status) ? `<button class="btn ghost small danger" data-tr="cancel" data-id="${t.id}">Cancelar</button>` : ''}</div></div>`).join('') : '<p class="note">Ainda não há transferências.</p>'}</div>`;
}
const trSync = () => { const T = S.tr; for (const [k, id] of [['from', 'tr-from'], ['to', 'tr-to'], ['driver', 'tr-driver'], ['vehicle', 'tr-vehicle'], ['note', 'tr-note']]) { const el = document.getElementById(id); if (el) T[k] = el.value; } };
document.addEventListener('change', e => {
  if (e.target.id === 'tr-from' || e.target.id === 'tr-to') { trSync(); if (e.target.id === 'tr-from') S.tr.lines = []; render(); }
  if (e.target.dataset?.ex === 'crewall') { S.crewAll = e.target.checked; render(); }
});
document.addEventListener('click', e => {
  const t = e.target.closest('[data-tr],[data-ex]'); if (!t) return;
  if (t.dataset.tr) {
    const a = t.dataset.tr, id = +t.dataset.id;
    trSync();
    if (a === 'addline') { const item = +$('#tr-item').value, qty = parseInt($('#tr-qty').value, 10); if (!item || !(qty > 0)) return toast('Escolha o artigo e a quantidade.'); const max = (S.items.find(i => i.id === item)?.stock || {})[S.tr.from] || 0; if (qty > max) return toast(`Só há ${max} neste armazém.`); S.tr.lines.push({ item_id: item, qty }); return render(); }
    if (a === 'rmline') { S.tr.lines = S.tr.lines.filter(l => l.item_id !== id); return render(); }
    if (a === 'create') return act(async () => { const r = await api('POST', '/api/transfers', { from: +S.tr.from, to: +S.tr.to, lines: S.tr.lines, driver: S.tr.driver, vehicle: S.tr.vehicle, note: S.tr.note }); S.tr = { from: S.tr.from, to: S.tr.to, lines: [], driver: '', vehicle: '', note: '' }; await loadTransfers(); toast('Criada ' + r.number + '.'); });
    if (a === 'send') return act(async () => { await api('POST', `/api/transfers/${id}/send`, {}); await loadTransfers(); toast('Enviada. O stock saiu do armazém de origem.'); });
    if (a === 'recv') return act(async () => { const received = {}; document.querySelectorAll(`[data-recv^="${id}:"]`).forEach(i => { received[i.dataset.recv.split(':')[1]] = parseInt(i.value, 10); }); await api('POST', `/api/transfers/${id}/receive`, { received }); await loadTransfers(); toast('Receção confirmada. O stock entrou no destino.'); });
    if (a === 'cancel') { if (confirm('Cancelar esta transferência? Se já saiu, o stock volta à origem.')) act(async () => { await api('POST', `/api/transfers/${id}/cancel`, {}); await loadTransfers(); }); return; }
  }
  const a = t.dataset.ex; if (!a) return;
  if (a === 'sync') return flushQ();
  if (a === 'pushon') return act(async () => { await pushOn(); S.pushSt = 'on'; toast('Notificações ativadas.'); });
  if (a === 'pushoff') return act(async () => { await pushOff(); S.pushSt = 'off'; });
  if (a === 'pushtest') return act(async () => { const r = await api('POST', '/api/push/test', {}); toast(r.sent ? 'Teste enviado.' : 'Não foi possível enviar o teste.'); });
  if (a === 'avadd') return act(async () => { S.avF = $('#av-from').value; S.avT = $('#av-to').value || $('#av-from').value; await api('POST', '/api/my-availability', { from_date: S.avF, to_date: S.avT, reason: $('#av-reason').value }); S.avT = ''; S.myAvail = await api('GET', '/api/my-availability'); toast('Dias marcados.'); });
  if (a === 'avdel') return act(async () => { await api('DELETE', '/api/my-availability/' + t.dataset.id); S.myAvail = await api('GET', '/api/my-availability'); });
  if (a === 'push') return act(async () => { const r = await api('POST', `/api/projects/${t.dataset.pid}/push`, { only_unconfirmed: !!t.dataset.unack }); toast(`${r.sent} notificação(ões) enviada(s)${r.without_app.length ? '. Sem a app instalada: ' + r.without_app.join(', ') : ''}.`); });
});

/* carregar dados extra depois do carregamento normal */
const load0 = load;
load = async function () {
  await load0();
  if (!S.me) return;
  if (S.me.role === 'funcionario') { S.myAvail = await api('GET', '/api/my-availability').catch(() => []); if (S.pushSt === undefined) { S.pushSt = 'check'; pushState().then(s => { S.pushSt = s; render(); }); } }
  else await loadTransfers();
};

/* ---------- Reportar problema (com captura de ecrã e informação técnica) ---------- */
window.__errs = [];
window.addEventListener('error', e => { window.__errs.push(`${String(e.message).slice(0, 160)} @${String(e.filename || '').split('/').pop()}:${e.lineno}`); window.__errs = window.__errs.slice(-8); });
window.addEventListener('unhandledrejection', e => { window.__errs.push('promise: ' + String(e.reason?.message || e.reason).slice(0, 160)); window.__errs = window.__errs.slice(-8); });
let rptShot = '';
const shrink = async (src, maxW = 1280) => {
  let img;
  if (typeof src === 'string') img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Não foi possível ler a imagem.')); i.src = src; });
  else { try { img = await createImageBitmap(src); } catch { throw new Error('Não foi possível ler a imagem.'); } }   // blob: não é permitido pela política de segurança
  const k = Math.min(1, maxW / img.width), c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  let q = .75, out = c.toDataURL('image/jpeg', q); while (out.length > 800e3 && q > .3) { q -= .1; out = c.toDataURL('image/jpeg', q); }
  if (out.length > 900e3) throw new Error('Imagem demasiado grande.'); return out;
};
function openReport() {
  if (document.getElementById('rpt')) return; rptShot = '';
  const ov = document.createElement('div'); ov.id = 'rpt'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-label', 'Reportar problema');
  ov.style.cssText = 'position:fixed;inset:0;z-index:100;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:16px';
  ov.innerHTML = `<div class="card" style="max-width:520px;width:100%;max-height:92vh;overflow:auto"><h2>Reportar um problema</h2><p class="note">Conte-nos o que aconteceu e o que esperava. Juntamos automaticamente o ecrã onde está e dados técnicos para o resolvermos mais depressa.</p>
    <label>O que se passou?<textarea id="rpt-msg" rows="5" maxlength="3000" placeholder="Ex.: Ao guardar o orçamento aparece um erro..."></textarea></label>
    <div class="row" style="margin:10px 0;flex-wrap:wrap"><label class="btn ghost small" style="cursor:pointer">Anexar imagem<input id="rpt-file" type="file" accept="image/*" hidden></label>${navigator.mediaDevices?.getDisplayMedia ? '<button class="btn ghost small" id="rpt-cap" type="button">Capturar o ecrã</button>' : ''}<span class="note" id="rpt-st">Sem imagem</span></div>
    <p class="note">No telemóvel: tire uma captura de ecrã (botões ligar + volume) e anexe-a aqui.</p>
    <div class="row"><button class="btn" id="rpt-send">Enviar</button><button class="btn ghost" id="rpt-x">Cancelar</button></div></div>`;
  document.body.appendChild(ov);
  const close = () => ov.remove(), st = ov.querySelector('#rpt-st');
  ov.querySelector('#rpt-x').onclick = close; ov.onclick = e => { if (e.target === ov) close(); };
  ov.querySelector('#rpt-file').onchange = async e => { const f = e.target.files[0]; if (!f) return; try { rptShot = await shrink(f); st.textContent = 'Imagem anexada ✓'; } catch (x) { toast(x.message); } };
  const cap = ov.querySelector('#rpt-cap'); if (cap) cap.onclick = async () => {
    try {
      ov.style.display = 'none'; const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }), v = document.createElement('video'); v.srcObject = stream; await v.play(); await new Promise(r => setTimeout(r, 400));
      const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0); stream.getTracks().forEach(t => t.stop());
      rptShot = await shrink(c.toDataURL('image/png')); st.textContent = 'Captura anexada ✓';
    } catch { toast('Não foi possível capturar o ecrã. Anexe uma imagem.'); } finally { ov.style.display = 'flex'; }
  };
  ov.querySelector('#rpt-send').onclick = async () => {
    const msg = ov.querySelector('#rpt-msg').value.trim(); if (msg.length < 5) return toast('Descreva o problema (pelo menos uma frase curta).');
    const meta = { ecrã: S.view, utilizador: S.me?.email, perfil: S.me?.role, plano: S.me?.plan, janela: `${innerWidth}x${innerHeight}`, navegador: navigator.userAgent.slice(0, 160), offline: !navigator.onLine || !!S.stale, 'ações por enviar': qGet().length, erros: window.__errs, quando: new Date().toISOString() };
    try { await api('POST', '/api/support', { subject: 'Problema: ' + msg.replace(/\s+/g, ' ').slice(0, 70), message: msg, meta, ...(rptShot ? { shot: rptShot } : {}) }); close(); toast('Enviado. Obrigado! Vamos analisar.'); }
    catch (x) { toast(x.message); }
  };
  ov.querySelector('#rpt-msg').focus();
}
document.addEventListener('click', e => { if (e.target.closest('[data-ex="report"]')) openReport(); });

/* ---------- Guias nos ecrãs vazios ---------- */
const guideOff = k => { try { return localStorage.getItem('guideOff_' + k) === '1'; } catch { return false; } };
const GUIDES = {
  projetos: { when: () => S.projects.length === 0 && !S.onb, title: 'Comece pelo seu primeiro projeto', intro: 'Um projeto é um evento ou aluguer: junta cliente, datas, material, equipa e orçamento.',
    steps: ['Registe os clientes e o material (por ordem, ou importe de Excel/CSV).', 'Crie o projeto e escolha o cliente e as datas.', 'Acrescente material e equipa: o preço e o lucro calculam-se sozinhos.', 'Envie o orçamento em PDF ou pelo portal, onde o cliente o aprova online.'],
    btns: [['Novo projeto', 'data-act="newProj"'], ['Ir para clientes', 'data-ex="goto" data-view="clientes"'], ['Ir para o inventário', 'data-ex="goto" data-view="inventario"']] },
  clientes: { when: () => S.clients.length === 0, title: 'Ainda não tem clientes', intro: 'Os dados do cliente (morada, NIF) aparecem no orçamento e no contrato.',
    steps: ['Carregue em "Novo cliente" e preencha o nome (o resto pode ficar para depois).', 'Ou importe uma lista de Excel/CSV: confirma-se antes de gravar.', 'Depois escolha o cliente em cada projeto.'],
    btns: [['Novo cliente', 'data-cact="new"'], ['Importar de Excel/CSV', 'data-act="goImport" data-kind="clientes"']] },
  inventario: { when: () => S.items.length === 0, title: 'O inventário está vazio', intro: 'Registe o material uma vez e use-o em todos os projetos, com stock por data.',
    steps: ['Crie as categorias (ex.: Som, Luz, Estruturas).', 'Acrescente os artigos com preço por dia e quantidade, ou importe de Excel/CSV.', 'Imprima as etiquetas com QR para dar saída e devolução com o telemóvel.'],
    btns: [['Novo material', 'data-iact="new"'], ['Importar de Excel/CSV', 'data-act="goImport" data-kind="inventario"']] },
  funcionarios: { when: () => S.employees.length === 0, title: 'Ainda não tem colaboradores', intro: 'Colaboradores entram nos projetos com o valor pago e o valor cobrado por dia.',
    steps: ['Acrescente cada colaborador com a função e os valores por dia.', 'Em Administração pode criar-lhe acesso à app da equipa (escala, confirmação e saídas por QR).', 'Depois adicione-os aos projetos.'],
    btns: [['Novo colaborador', 'data-eact="new"']] },
  fornecedores: { when: () => typeof extWh === 'function' && extWh().length === 0, title: 'Ainda não tem fornecedores', intro: 'Empresas a quem subalugamos material ou subcontratamos serviços. O custo entra na margem do projeto.',
    steps: ['Acrescente o fornecedor com o contacto e o NIF.', 'No projeto, escolha o material a pedir-lhe e envie-lhe o pedido.'], btns: [['Novo fornecedor', 'data-sact="new"']] },
  artistas: { when: () => S.artists.length === 0, title: 'Ainda não tem artistas', intro: 'Registe artistas com o cachet e acompanhe contratos e pagamentos.', steps: ['Acrescente o artista com o género e contacto.', 'Associe-o aos projetos onde atua.'], btns: [] },
};
function guideHtml(k) {
  const g = GUIDES[k]; if (!g || !S.me || S.me.role === 'funcionario' || guideOff(k) || !g.when()) return '';
  return `<div class="card" style="margin-bottom:16px;border-left:4px solid var(--accent,#f59e0b)"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${esc(g.title)}</h2><button class="btn ghost small" data-ex="guideoff" data-k="${k}">Esconder</button></div>
    <p class="note">${esc(g.intro)}</p><ol style="margin:8px 0 12px 18px">${g.steps.map(x => `<li>${esc(x)}</li>`).join('')}</ol>
    <div class="row" style="flex-wrap:wrap">${g.btns.map(([t, a]) => `<button class="btn ${a.startsWith('data-act="new') || a.startsWith('data-cact') || a.startsWith('data-iact') || a.startsWith('data-eact') || a.startsWith('data-sact') ? '' : 'ghost'}" ${a}>${esc(t)}</button>`).join('')}<button class="btn ghost" data-ex="report">Precisa de ajuda? Fale connosco</button></div></div>`;
}
for (const [fn, key] of [['viewProjects', 'projetos'], ['viewClients', 'clientes'], ['viewInventory', 'inventario'], ['viewEmployees', 'funcionarios'], ['viewSuppliers', 'fornecedores'], ['viewArtists', 'artistas']]) {
  const orig = window[fn];
  window[fn] = function (...a) {
    const h = orig.apply(this, a), g = guideHtml(key); if (!g) return h;
    const i = h.indexOf('<div class="head">'), j = i >= 0 ? h.indexOf('</div></div>', i) : -1;
    return j > 0 ? h.slice(0, j + 12) + g + h.slice(j + 12) : g + h;
  };
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-ex="goto"],[data-ex="guideoff"]'); if (!t) return;
  if (t.dataset.ex === 'goto') { S.view = t.dataset.view; S.sel = null; render(); }
  else { try { localStorage.setItem('guideOff_' + t.dataset.k, '1'); } catch { } render(); }
});

/* janela do projeto: mantém o scroll ao redesenhar, fecha com Esc ou clicando fora, bloqueia o scroll da página */
(function () {
  const r0 = render;
  render = function () {
    const old = document.querySelector('.pm-box'), top = old ? old.scrollTop : 0;
    r0();
    const box = document.querySelector('.pm-box');
    if (box) { box.scrollTop = top; document.body.style.overflow = 'hidden'; }
    else if (!document.getElementById('pos')) document.body.style.overflow = '';
  };
  document.addEventListener('mousedown', e => { if (e.target.classList?.contains('pmodal')) { S.pOpen = false; render(); } });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && S.pOpen && !S.pos && document.querySelector('.pmodal') && !document.querySelector('.modal,#rep-modal')) { S.pOpen = false; render(); } });
})();

/* Foto do artista: carregar do computador/telemóvel, colar endereço, pesquisar em bancos de imagens ou abrir o Google Imagens */
function artistPhotoDialog(a) { return photoDialog({ title: 'Foto de ' + a.name, name: a.name, extra: a.genre, has: a.has_image, ep: `/api/artists/${a.id}/image` }); }
function photoDialog(o) {
  const ov = document.createElement('div'); ov.className = 'overlay';
  const q0 = encodeURIComponent(o.name + (o.extra ? ' ' + o.extra : ''));
  ov.innerHTML = `<div class="card pick" role="dialog" aria-label="Foto do artista"><h2>${esc(o.title)}</h2>
    <div class="grid2"><label>Carregar do computador ou telemóvel<input id="ap-file" type="file" accept="image/jpeg,image/png,image/webp"></label>
    <label>Ou colar o endereço de uma imagem<input id="ap-url" type="url" placeholder="https://…"><button class="btn ghost small" id="ap-useurl" type="button" style="margin-top:6px">Usar este endereço</button></label></div>
    <div class="tools"><input id="ap-q" value="${esc(o.name)}" aria-label="Pesquisar imagem"><button class="btn" id="ap-go" type="button">Pesquisar</button><a class="btn ghost" id="ap-g" target="_blank" rel="noopener noreferrer" href="https://www.google.com/search?tbm=isch&q=${q0}">Abrir Google Imagens</a></div>
    <p class="note">No Google Imagens, abra a imagem, guarde-a no computador (botão direito → Guardar imagem) e carregue-a acima; ou copie o endereço da imagem e cole-o. A pesquisa aqui usa bancos de imagens livres.</p>
    <div id="ap-res" class="sugs"></div>
    <div class="row">${o.has ? '<button class="btn ghost danger" id="ap-rm" type="button">Remover foto</button>' : ''}<button class="btn ghost" id="ap-x" type="button">Fechar</button></div></div>`;
  document.body.appendChild(ov);
  let results = [];
  const done = async () => { S.aiv = Date.now(); S.iiv = S.aiv; ov.remove(); try { await load(); } catch { } render(); if (S.apos) aposDraw(); if (S.pos) posDraw(); };
  const put = async body => { try { await api('PUT', o.ep, body); toast('Foto guardada.'); await done(); } catch (e) { toast(e.message); } };
  const run = async () => { const box = ov.querySelector('#ap-res'); box.innerHTML = '<p class="note">A procurar…</p>'; try { results = await searchImg(ov.querySelector('#ap-q').value); box.innerHTML = results.length ? thumbStrip(results, '', 'data-pk') : '<p class="note">Sem resultados. Tente outro nome.</p>'; } catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; } };
  ov.addEventListener('click', ev => {
    if (ev.target === ov || ev.target.id === 'ap-x') return ov.remove();
    if (ev.target.id === 'ap-go') return run();
    if (ev.target.id === 'ap-useurl') { const u = ov.querySelector('#ap-url').value.trim(); return u ? put({ url: u }) : toast('Cole o endereço da imagem.'); }
    if (ev.target.id === 'ap-rm') return api('DELETE', o.ep).then(done).catch(e => toast(e.message));
    const b = ev.target.closest('[data-pk]'); if (b) return put({ url: results[+b.dataset.pk].url });
  });
  ov.querySelector('#ap-q').addEventListener('keydown', ev => { if (ev.key === 'Enter') run(); });
  ov.querySelector('#ap-file').onchange = async e => { const f = e.target.files[0]; if (!f) return; try { put({ data: await shrink(f, 640) }); } catch (x) { toast(x.message); } };
}
document.addEventListener('click', e => { const t = e.target.closest('[data-act="artPhoto"]'); if (!t) return; const a = S.artists.find(x => x.id === +t.dataset.id); if (a) artistPhotoDialog(a); });

document.addEventListener('click', e => { const t = e.target.closest('[data-img]'); if (!t || !S.items) return; const it = S.items.find(x => x.id === +t.dataset.img); if (!it) return; e.stopPropagation(); e.preventDefault(); photoDialog({ title: 'Foto de ' + it.name, name: it.name, has: it.has_image, ep: `/api/items/${it.id}/image` }); }, true);
