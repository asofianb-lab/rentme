/* Ligação ao Moloni (API v1): cria orçamentos no Moloni a partir dos projetos.
   Autenticação OAuth2 (grant password uma vez; depois só refresh token: a palavra-passe do Moloni nunca fica guardada).
   O endereço da API pode ser trocado com MOLONI_API_BASE (útil para testes). */
const BASE = () => (process.env.MOLONI_API_BASE || 'https://api.moloni.pt/v1').replace(/\/+$/, '');
const KEYS = ['moloni_client_id', 'moloni_client_secret', 'moloni_access_token', 'moloni_token_exp', 'moloni_refresh_token', 'moloni_company_id', 'moloni_company_name',
  'moloni_set_id', 'moloni_set_name', 'moloni_tax_id', 'moloni_tax_value', 'moloni_unit_id', 'moloni_cat_id', 'moloni_prod_equip', 'moloni_prod_artist', 'moloni_prod_crew', 'moloni_prod_trip', 'moloni_prod_expense'];

class MoloniError extends Error {}

/* {a:[{b:1}]} -> a[0][b]=1 (formato que o Moloni espera em application/x-www-form-urlencoded) */
function flatten(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') flatten(v, key, out); else out.push([key, String(v)]);
  }
  return out;
}
const form = obj => flatten(obj).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');

/* Procura mensagens de erro nas várias formas em que o Moloni as devolve. */
function errorOf(j) {
  if (!j) return 'Resposta vazia do Moloni.';
  if (j.error) return String(j.error_description || j.error);
  if (j.valid === 0 || j.valid === '0') return 'O Moloni recusou os dados' + (j.errors ? ': ' + JSON.stringify(j.errors).slice(0, 300) : '.');
  if (Array.isArray(j) && j.length && j.every(x => x && typeof x === 'object' && 'code' in x && 'description' in x && !('company_id' in x))) return j.map(x => `${x.description}${x.field ? ' (' + x.field + ')' : ''}`).join('; ');
  return null;
}

function moloni({ sget, sset }) {
  const get = k => sget(k) || '';
  const clear = () => { for (const k of KEYS) sset(k, ''); };
  const connected = () => !!(get('moloni_refresh_token') && get('moloni_company_id'));

  async function http(url, opts) {
    let r;
    try { r = await fetch(url, { ...opts, signal: AbortSignal.timeout(25000) }); }
    catch { throw new MoloniError('Não foi possível contactar o Moloni. Tente novamente daqui a pouco.'); }
    let j; try { j = await r.json(); } catch { throw new MoloniError(`Resposta inesperada do Moloni (HTTP ${r.status}).`); }
    const e = errorOf(j); if (e) throw new MoloniError(e);
    return j;
  }
  async function grant(params) {
    const j = await http(`${BASE()}/grant/?${form(params)}`, { method: 'GET' });
    if (!j.access_token || !j.refresh_token) throw new MoloniError('O Moloni não devolveu a autorização. Confirme o Client ID, o Client Secret e os dados de acesso.');
    sset('moloni_access_token', j.access_token); sset('moloni_refresh_token', j.refresh_token);
    sset('moloni_token_exp', String(Date.now() + (Number(j.expires_in) || 3600) * 1000));
    return j.access_token;
  }
  async function token() {
    if (get('moloni_access_token') && Number(get('moloni_token_exp')) - 60000 > Date.now()) return get('moloni_access_token');
    if (!get('moloni_refresh_token')) throw new MoloniError('Sem ligação ao Moloni. Ligue em Administração.');
    try { return await grant({ grant_type: 'refresh_token', client_id: get('moloni_client_id'), client_secret: get('moloni_client_secret'), refresh_token: get('moloni_refresh_token') }); }
    catch (e) { throw new MoloniError('A ligação ao Moloni expirou. Volte a ligar em Administração. (' + e.message + ')'); }
  }
  async function call(path, params = {}) {
    const t = await token();
    return http(`${BASE()}/${path}/?access_token=${encodeURIComponent(t)}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form(params) });
  }

  /* Liga com utilizador e palavra-passe do Moloni (usados só neste pedido) e devolve as empresas disponíveis. */
  async function connect({ client_id, client_secret, username, password }) {
    clear();
    sset('moloni_client_id', client_id); sset('moloni_client_secret', client_secret);
    await grant({ grant_type: 'password', client_id, client_secret, username, password });
    const list = await call('companies/getAll');
    return (Array.isArray(list) ? list : []).map(c => ({ company_id: Number(c.company_id), name: c.name || String(c.company_id) }));
  }
  /* Escolhe a empresa e procura a série de documentos, o IVA normal (23%), a unidade e a categoria de produtos. */
  async function configure(companyId, companyName) {
    const company_id = Number(companyId);
    sset('moloni_company_id', String(company_id)); sset('moloni_company_name', companyName || '');
    const sets = await call('documentSets/getAll', { company_id });
    const set = (Array.isArray(sets) ? sets : [])[0];
    if (!set) throw new MoloniError('Esta empresa do Moloni não tem séries de documentos.');
    sset('moloni_set_id', String(set.document_set_id)); sset('moloni_set_name', set.name || '');
    const taxes = await call('taxes/getAll', { company_id });
    const list = Array.isArray(taxes) ? taxes : [];
    const tax = list.find(x => Number(x.value) === 23 && (!x.fiscal_zone || x.fiscal_zone === 'PT')) || list.find(x => Number(x.value) === 23);
    if (!tax) throw new MoloniError('Não encontrei a taxa de IVA de 23% no Moloni.');
    sset('moloni_tax_id', String(tax.tax_id)); sset('moloni_tax_value', String(Number(tax.value)));
    const units = await call('measurementUnits/getAll', { company_id });
    const unit = (Array.isArray(units) ? units : [])[0];
    if (!unit) throw new MoloniError('Não encontrei unidades de medida no Moloni.');
    sset('moloni_unit_id', String(unit.unit_id));
    const cats = await call('productCategories/getAll', { company_id, parent_id: 0 });
    let cat = (Array.isArray(cats) ? cats : []).find(c => ['Rentcase','Roadcase','RentMe'].includes(c.name));
    if (!cat) { const r = await call('productCategories/insert', { company_id, parent_id: 0, name: 'Rentcase', description: 'Criada pela Rentcase', pos: 0 }); cat = { category_id: r.category_id }; }
    sset('moloni_cat_id', String(cat.category_id));
    for (const k of ['equip', 'artist', 'crew', 'trip', 'expense']) sset('moloni_prod_' + k, '');
  }

  const PRODUCTS = { equip: ['RENTME-EQUIP', 'Aluguer de equipamento'], artist: ['RENTME-ARTISTA', 'Artistas'], crew: ['RENTME-EQUIPA', 'Equipa técnica'], trip: ['RENTME-DESLOC', 'Deslocações'], expense: ['RENTME-DESPESAS', 'Despesas'] };
  async function productId(kind) {
    if (get('moloni_prod_' + kind)) return Number(get('moloni_prod_' + kind));
    const company_id = Number(get('moloni_company_id')), [reference, name] = PRODUCTS[kind];
    const found = await call('products/getByReference', { company_id, reference, qty: 5 });
    let hit = (Array.isArray(found) ? found : []).find(p => p.reference === reference);
    let id = hit?.product_id;
    if (!id) {
      const r = await call('products/insert', { company_id, category_id: Number(get('moloni_cat_id')), type: 2, name, summary: '', reference, ean: '', price: 0, unit_id: Number(get('moloni_unit_id')),
        has_stock: 0, stock: 0, minimum_stock: 0, pos_favorite: 0, at_product_category: 0, exemption_reason: '',
        taxes: [{ tax_id: Number(get('moloni_tax_id')), value: Number(get('moloni_tax_value')), order: 0, cumulative: 0 }] });
      id = r.product_id;
    }
    if (!id) throw new MoloniError('Não consegui criar o produto genérico no Moloni.');
    sset('moloni_prod_' + kind, String(id));
    return Number(id);
  }

  /* Devolve o customer_id do Moloni (procura por NIF; cria se não existir). `c` = ficha do cliente na Rentcase. */
  async function customerId(c) {
    const company_id = Number(get('moloni_company_id'));
    if (c.moloni_id) return { id: Number(c.moloni_id), created: false };
    const vat = (c.vat || '').replace(/\s+/g, '') || '999999990';
    if (c.vat) {
      const found = await call('customers/getByVat', { company_id, vat });
      const hit = (Array.isArray(found) ? found : [])[0];
      if (hit?.customer_id) return { id: Number(hit.customer_id), created: false };
    }
    const nn = await call('customers/getNextNumber', { company_id });
    const r = await call('customers/insert', {
      company_id, vat, number: String(nn.number ?? nn), name: c.name, language_id: 1, address: c.address || 'Desconhecido', zip_code: c.zip || '0000-000', city: c.city || 'Desconhecido',
      country_id: 1, email: c.email || '', website: '', phone: c.phone || '', fax: '', contact_name: c.contact || '', contact_email: '', contact_phone: '', notes: c.notes || '',
      salesman_id: 0, payment_day: 0, discount: 0, credit_limit: 0, maturity_date_id: 0, payment_method_id: 0, delivery_method_id: 0 });
    if (!r.customer_id) throw new MoloniError('Não consegui criar o cliente no Moloni.');
    return { id: Number(r.customer_id), created: true };
  }

  /* Cria o orçamento. `doc` = { customer, lines:[{kind,name,summary,qty,price,discount}], notes, reference, expires } */
  async function createEstimate(doc) {
    const company_id = Number(get('moloni_company_id'));
    const ids = {}; for (const k of new Set(doc.lines.map(l => l.kind))) ids[k] = await productId(k);
    const tax = { tax_id: Number(get('moloni_tax_id')), value: Number(get('moloni_tax_value')), order: 0, cumulative: 0 };
    const today = new Date().toISOString().slice(0, 10);
    const r = await call('estimates/insert', {
      company_id, date: today, expiration_date: doc.expires, document_set_id: Number(get('moloni_set_id')), customer_id: doc.customerId,
      your_reference: String(doc.reference || '').slice(0, 50), notes: String(doc.notes || '').slice(0, 1000), status: 0,
      products: doc.lines.map((l, i) => ({ product_id: ids[l.kind], name: String(l.name).slice(0, 200), summary: String(l.summary || '').slice(0, 1000), qty: l.qty, price: l.price, discount: l.discount || 0, order: i, exemption_reason: '', taxes: [tax] })) });
    if (!r.document_id) throw new MoloniError('O Moloni não devolveu o número do orçamento.');
    let info = {};
    try { const o = await call('estimates/getOne', { company_id, document_id: r.document_id }); info = { number: o.number, net: o.net_value, total: o.gross_value ?? o.total_value }; } catch {}
    return { document_id: Number(r.document_id), ...info };
  }

  const status = () => ({ connected: connected(), company_id: Number(get('moloni_company_id')) || null, company_name: get('moloni_company_name'), set_name: get('moloni_set_name'),
    tax_value: Number(get('moloni_tax_value')) || null, client_id: get('moloni_client_id'), has_secret: !!get('moloni_client_secret') });
  return { status, connect, configure, clear, createEstimate, customerId, connected, call };
}
module.exports = { moloni, MoloniError, flatten, form };
