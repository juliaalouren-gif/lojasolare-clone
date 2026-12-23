// Helpers da integração com a Appmax (API v1, OAuth client_credentials).
// Doc: https://docs.appmax.com.br
import { randomUUID } from 'crypto';

export const APPMAX_API  = process.env.APPMAX_API_URL  || 'https://api.appmax.com.br';
const APPMAX_AUTH = process.env.APPMAX_AUTH_URL || 'https://auth.appmax.com.br/oauth2/token';

// O token vale 1 hora e não tem refresh — guarda na memória da função e pede
// outro um pouco antes de vencer.
let _token = null;
let _tokenExp = 0;

export async function getAppmaxToken() {
  if (_token && Date.now() < _tokenExp) return _token;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: process.env.APPMAX_CLIENT_ID || '',
    client_secret: process.env.APPMAX_CLIENT_SECRET || '',
  });
  const r = await fetch(APPMAX_AUTH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) {
    throw new Error(`Appmax auth falhou (${r.status}): ${d.error_description || d.error || ''}`);
  }
  _token = d.access_token;
  _tokenExp = Date.now() + Math.max(60, (d.expires_in || 3600) - 300) * 1000;
  return _token;
}

// Chamada autenticada à API. Devolve { ok, status, data } sem lançar erro
// em resposta 4xx/5xx — quem chama decide o que fazer.
export async function appmaxRequest(method, path, body) {
  const token = await getAppmaxToken();
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = randomUUID();
  }
  const r = await fetch(`${APPMAX_API}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

// Status do pedido na Appmax -> status interno das "orders" no Supabase.
// "cancelado" no cartão é recusa do banco; no Pix é Pix expirado.
export function mapAppmaxStatus(status, isPix = false) {
  switch (String(status || '').toLowerCase()) {
    case 'aprovado':
    case 'autorizado':
    case 'integrado':
    case 'pendente_integracao':
    case 'pendente_integracao_em_analise':
      return 'approved';
    case 'recusado_por_risco':
      return 'rejected';
    case 'cancelado':
      return isPix ? 'cancelled' : 'rejected';
    case 'estornado':
    case 'chargeback_em_tratativa':
    case 'chargeback_em_disputa':
    case 'chargeback_perdido':
    case 'chargeback_vencido':
      return 'cancelled';
    default:
      return 'pending';
  }
}

// Consulta o status atual de um pedido (usado por webhook, crons e página
// de obrigado). Devolve o status interno, ou null se não conseguiu.
export async function getAppmaxOrderStatus(orderId, isPix = false) {
  try {
    const { ok, data } = await appmaxRequest('GET', `/v1/orders/${encodeURIComponent(orderId)}`);
    if (!ok) return null;
    const st = data?.data?.order?.status;
    return st ? mapAppmaxStatus(st, isPix) : null;
  } catch (e) {
    console.error('[Appmax] consulta de pedido falhou:', e?.message || e);
    return null;
  }
}

// Monta o cliente da Appmax a partir dos campos do nosso checkout.
export function buildAppmaxCustomer({ firstName, lastName, email, cpf, phone, address, ip }) {
  let phoneDigits = String(phone || '').replace(/\D/g, '');
  if (phoneDigits.length > 11 && phoneDigits.startsWith('55')) phoneDigits = phoneDigits.slice(2);
  const customer = {
    first_name: firstName,
    last_name: lastName,
    email,
    phone: phoneDigits.slice(0, 11),
    document_number: String(cpf || '').replace(/\D/g, ''),
    ip: ip || '0.0.0.0',
  };
  if (address?.cep) {
    customer.address = {
      postcode: String(address.cep).replace(/\D/g, ''),
      street: address.street || '',
      number: String(address.number || 'S/N'),
      complement: address.complement || '',
      district: address.neighborhood || '',
      city: address.city || '',
      state: address.state || '',
    };
  }
  return customer;
}

// Data/hora no fuso de São Paulo, formato "Y-m-d H:i:s" (expiração do Pix).
export function saoPauloDateTime(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(date).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}`;
}

// Mensagem de erro legível a partir de uma resposta de erro da Appmax.
export function appmaxErrorMessage(data, fallback = 'Pagamento não autorizado.') {
  const e = data?.errors ?? data?.error ?? data;
  if (typeof e === 'string') return e;
  if (e?.message) return String(e.message);
  if (e && typeof e === 'object') {
    const first = Object.values(e)[0];
    if (Array.isArray(first) && first[0]) return String(first[0]);
    if (typeof first === 'string') return first;
  }
  return data?.message || fallback;
}
