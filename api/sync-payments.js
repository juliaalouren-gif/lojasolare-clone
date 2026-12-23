import { createClient } from '@supabase/supabase-js';
import { notifyPaymentApproved, schedulePostPurchaseEmails } from '../lib/send-notification.js';
import { PAGARME_BASE, pagarmeAuthHeader, mapChargeStatus } from '../lib/pagarme.js';
import { getAppmaxOrderStatus } from '../lib/appmax.js';
import { MP_BASE, mpAuthHeader, mapPaymentStatus } from '../lib/mercadopago.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'solare@2024';

const PB_STATUS_MAP = {
  PAID:        'approved',
  DECLINED:    'rejected',
  CANCELED:    'cancelled',
  IN_ANALYSIS: 'pending',
  WAITING:     'pending',
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  const { password } = req.body || {};
  if (password !== DASHBOARD_PASSWORD) return res.status(401).json({ error: 'Senha incorreta.' });

  try {
    // Busca todos os pedidos pendentes com payment ID
    const { data: pending, error } = await supabase
      .from('orders')
      .select('id, mp_payment_id, payment_method, payment_gateway, status')
      .eq('status', 'pending')
      .not('mp_payment_id', 'is', null);

    if (error) throw error;
    if (!pending.length) return res.status(200).json({ updated: 0, results: [] });

    const results = [];

    for (const order of pending) {
      const pid = order.mp_payment_id;
      let newStatus = null;

      try {
        // PagBank orders/charges — identificável sem ambiguidade pelo prefixo do id
        if (pid?.startsWith('ORDE_') || pid?.startsWith('CHAR_')) {
          const endpoint = pid.startsWith('ORDE_')
            ? `https://api.pagseguro.com/orders/${pid}`
            : `https://api.pagseguro.com/charges/${pid}`;
          const r = await fetch(endpoint, {
            headers: { 'Authorization': `Bearer ${process.env.PAGBANK_TOKEN}`, 'Accept': 'application/json' },
          });
          if (r.ok) {
            const d = await r.json();
            const pbStatus = d.charges?.[0]?.status || d.qr_codes?.[0]?.status || d.status;
            newStatus = PB_STATUS_MAP[pbStatus] || null;
          }
        } else if (order.payment_gateway === 'appmax') {
          newStatus = await getAppmaxOrderStatus(pid, order.payment_method === 'pix');
        } else if (order.payment_gateway === 'pagarme' || (!order.payment_gateway && !/^\d+$/.test(String(pid)))) {
          // Pagar.me/Stone — coluna explícita nos pedidos novos; fallback por
          // formato do id (ch_...) só pra pedidos bem antigos sem a coluna.
          const r = await fetch(`${PAGARME_BASE}/charges/${pid}`, {
            headers: pagarmeAuthHeader(),
          });
          if (r.ok) {
            const d = await r.json();
            newStatus = mapChargeStatus(d.status);
          }
        } else {
          // Mercado Pago (payment IDs são só dígitos)
          const r = await fetch(`${MP_BASE}/v1/payments/${pid}`, {
            headers: mpAuthHeader(),
          });
          if (r.ok) {
            const d = await r.json();
            newStatus = mapPaymentStatus(d.status);
          }
        }

        if (newStatus && newStatus !== 'pending') {
          // Busca dados completos do pedido para enviar email
          const { data: fullOrder } = await supabase
            .from('orders')
            .select('*')
            .eq('id', order.id)
            .single();

          // Só altera se o pedido ainda estiver pendente: se o webhook ou a
          // página de obrigado já mudaram o status, não reenvia notificações
          // nem rebaixa um pedido já aprovado.
          const { data: flipped, error: upErr } = await supabase
            .from('orders')
            .update({ status: newStatus })
            .eq('id', order.id)
            .eq('status', 'pending')
            .select('id');

          // Envia email de confirmação para pedidos aprovados
          if (newStatus === 'approved' && fullOrder && flipped?.length) {
            notifyPaymentApproved({
              customerName:   fullOrder.customer_name,
              customerEmail:  fullOrder.customer_email,
              customerPhone:  fullOrder.customer_phone,
              totalPrice:     fullOrder.total_price,
              shippingMethod: fullOrder.shipping_method,
              orderId:        fullOrder.id,
            }).catch(e => console.error('[Sync] Email confirmação falhou:', e));

            if (fullOrder.customer_address?.upsell !== true) schedulePostPurchaseEmails({
              customerName:  fullOrder.customer_name,
              customerEmail: fullOrder.customer_email,
              orderId:       fullOrder.id,
            }).catch(e => console.error('[Sync] Emails pós-compra falharam:', e));
          }

          results.push({ id: order.id, mp_payment_id: pid, old: 'pending', new: newStatus, error: upErr?.message || null });
        } else {
          results.push({ id: order.id, mp_payment_id: pid, old: 'pending', new: newStatus || 'pending', changed: false });
        }
      } catch (e) {
        results.push({ id: order.id, mp_payment_id: pid, error: e.message });
      }
    }

    const updated = results.filter(r => r.new && r.new !== 'pending' && !r.error).length;
    return res.status(200).json({ updated, total: pending.length, results });

  } catch (err) {
    console.error('Sync error:', err);
    return res.status(500).json({ error: 'Erro interno.' });
  }
}
