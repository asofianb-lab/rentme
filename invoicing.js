/* Programas de faturação alternativos ao Moloni: InvoiceXpress e Vendus.
   Todos expõem o mesmo contrato usado pela app: status(), connect(), clear(), connected() e createEstimate(doc), onde
   doc = { client:{name,vat,address,zip,city,email,phone,contact,notes,id}, reference, expires:'AAAA-MM-DD', notes, lines:[{kind,name,summary,qty,price:'0.00' (sem IVA),discount}] }
   e o resultado é { document_id, number, total (com IVA, em euros) }.
   Os endereços da API podem ser trocados com INVOICEXPRESS_API_BASE e VENDUS_API_BASE (útil para testes). */
class InvoicingError extends Error {}

const ddmmyyyy = iso => iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4);
const today = () => new Date().toISOString().slice(0, 10);

async function http(url, opts, label) {
  let r;
  try { r = await fetch(url, { ...opts, signal: AbortSignal.timeout(25000) }); }
  catch { throw new InvoicingError(`Não foi possível contactar o ${label}. Tente novamente daqui a pouco.`); }
  const text = await r.text(); let j = null; try { j = text ? JSON.parse(text) : null; } catch {}
  if (r.status === 401 || r.status === 403) throw new InvoicingError(`O ${label} recusou a chave de API. Confirme-a e volte a ligar.`);
  if (!r.ok) {
    const errs = j && (j.errors || j.error || j.message);
    const msg = Array.isArray(errs) ? errs.map(e => (typeof e === 'string' ? e : e.message || e.error || JSON.stringify(e))).join('; ') : typeof errs === 'string' ? errs : errs ? JSON.stringify(errs) : '';
    throw new InvoicingError(`O ${label} recusou o pedido (HTTP ${r.status})${msg ? ': ' + msg.slice(0, 300) : '.'}`);
  }
  return j;
}

/* ---------- InvoiceXpress (API v2: https://docs.invoicexpress.com) ---------- */
function invoicexpress({ sget, sset }) {
  const get = k => sget(k) || '';
  const KEYS = ['ix_account', 'ix_api_key', 'ix_tax'];
  const base = () => process.env.INVOICEXPRESS_API_BASE ? process.env.INVOICEXPRESS_API_BASE.replace(/\/+$/, '') : `https://${get('ix_account')}.app.invoicexpress.com`;
  const connected = () => !!(get('ix_account') && get('ix_api_key'));
  const call = (path, method = 'GET', body) => http(`${base()}${path}${path.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(get('ix_api_key'))}`,
    { method, headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }, 'InvoiceXpress');
  const clear = () => { for (const k of KEYS) sset(k, ''); };
  async function connect({ account, api_key }) {
    const acc = String(account || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\.app\.invoicexpress\.com.*$/, '');
    if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(acc)) throw new InvoicingError('Indique o nome da conta do InvoiceXpress (a parte antes de .app.invoicexpress.com).');
    if (!String(api_key || '').trim()) throw new InvoicingError('Indique a chave de API do InvoiceXpress.');
    clear(); sset('ix_account', acc); sset('ix_api_key', String(api_key).trim());
    try {
      const j = await call('/taxes.json');
      const list = Array.isArray(j?.taxes) ? j.taxes : [];
      const t = list.find(x => Number(x.value) === 23 && (!x.region || x.region === 'PT')) || list.find(x => Number(x.value) === 23);
      sset('ix_tax', t?.name || 'IVA23');
    } catch (e) { clear(); throw e; }
  }
  async function createEstimate(doc) {
    const c = doc.client, tax = get('ix_tax') || 'IVA23';
    const quote = { date: ddmmyyyy(today()), due_date: ddmmyyyy(doc.expires), reference: String(doc.reference || '').slice(0, 50), observations: String(doc.notes || '').slice(0, 1000),
      client: { name: c.name, code: c.vat || `RC-${c.id}`, email: c.email || undefined, address: c.address || undefined, city: c.city || undefined, postal_code: c.zip || undefined, fiscal_id: c.vat || undefined, country: 'Portugal', phone: c.phone || undefined },
      items: doc.lines.map(l => ({ name: String(l.name).slice(0, 60), description: [l.name.length > 60 ? l.name : '', l.summary].filter(Boolean).join(' · ').slice(0, 500), unit_price: l.price, quantity: String(l.qty), unit: 'unit', discount: String(l.discount || 0), tax: { name: tax } })) };
    const j = await call('/quotes.json', 'POST', { quote });
    const q = j?.quote || j; if (!q?.id) throw new InvoicingError('O InvoiceXpress não devolveu o número do orçamento.');
    return { document_id: Number(q.id), number: q.sequence_number || q.inverted_sequence_number || '', total: q.total !== undefined ? q.total : undefined };
  }
  const status = () => ({ connected: connected(), account: get('ix_account'), tax: get('ix_tax') });
  return { status, connect, clear, connected, createEstimate };
}

/* ---------- Vendus (API v1.1: https://www.vendus.pt/ws/v1.1/) ---------- */
function vendus({ sget, sset }) {
  const get = k => sget(k) || '';
  const KEYS = ['vd_api_key', 'vd_register', 'vd_register_name'];
  const base = () => (process.env.VENDUS_API_BASE || 'https://www.vendus.pt/ws/v1.1').replace(/\/+$/, '');
  const connected = () => !!(get('vd_api_key') && get('vd_register'));
  const call = (path, method = 'GET', body) => http(`${base()}${path}`, { method, headers: { Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(get('vd_api_key') + ':').toString('base64'), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }, 'Vendus');
  const clear = () => { for (const k of KEYS) sset(k, ''); };
  async function connect({ api_key, register_id }) {
    if (!String(api_key || '').trim()) throw new InvoicingError('Indique a chave de API do Vendus.');
    clear(); sset('vd_api_key', String(api_key).trim());
    try {
      const j = await call('/registers/?per_page=50');
      const list = Array.isArray(j) ? j : Array.isArray(j?.registers) ? j.registers : [];
      const pick = (register_id && list.find(r => String(r.id) === String(register_id))) || (register_id ? { id: register_id, title: '' } : list.find(r => !r.status || r.status === 'on' || r.status === 'A') || list[0]);
      if (!pick?.id) throw new InvoicingError('Não encontrei nenhuma caixa (registo) no Vendus. Crie uma caixa no Vendus ou indique o ID.');
      sset('vd_register', String(pick.id)); sset('vd_register_name', pick.title || pick.name || '');
    } catch (e) { clear(); throw e; }
  }
  async function createEstimate(doc) {
    const c = doc.client, vat = (c.vat || '').replace(/\s+/g, '');
    const items = doc.lines.map(l => ({ reference: 'RENTCASE-' + String(l.kind || 'item').toUpperCase(), title: (l.summary ? `${l.name} (${l.summary})` : l.name).slice(0, 200), qty: l.qty,
      gross_price: Math.round(Number(l.price) * 1.23 * 10000) / 10000, tax_id: 'NOR', discount_percentage: l.discount || 0 }));
    const body = { register_id: Number(get('vd_register')), type: 'OT', date: today(), notes: String(doc.notes || '').slice(0, 1000), external_reference: String(doc.reference || '').slice(0, 50), items,
      client: { name: c.name, ...(vat && vat !== '999999990' ? { fiscal_id: vat } : {}), address: c.address || undefined, postalcode: c.zip || undefined, city: c.city || undefined, country: 'PT', email: c.email || undefined, phone: c.phone || undefined } };
    const j = await call('/documents/', 'POST', body);
    if (!j?.id) throw new InvoicingError('O Vendus não devolveu o número do orçamento.');
    return { document_id: Number(j.id), number: j.number || '', total: j.amount_gross !== undefined ? j.amount_gross : undefined };
  }
  const status = () => ({ connected: connected(), register: get('vd_register'), register_name: get('vd_register_name') });
  return { status, connect, clear, connected, createEstimate };
}

module.exports = { invoicexpress, vendus, InvoicingError };
