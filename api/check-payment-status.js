import { createClient } from '@supabase/supabase-js';
import { notifyPaymentApproved, schedulePostPurchaseEmails } from '../lib/send-notification.js';
import { sendMetaEvent } from '../lib/meta-capi.js';
import { MP_BASE, mpAuthHeader, mapPaymentStatus } from '../lib/mercadopago.js';
import { PAGARME_BASE, pagarmeAuthHeader, mapChargeStatus } from '../lib/pagarme.js';
import { getAppmaxOrderStatus } from '../lib/appmax.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end();

  const { payment_id } = req.query;
  if (!payment_id) return res.status(400).json({ error: 'Missing payment_id' });
  if (!/^[\w-]{1,64}$/.test(String(payment_id))) {
    return res.status(400).json({ error: 'Invalid payment_id' });
  }

  try {
    // 1. Verificar status no Supabase
    const { data: order } = await supabase
      .from('orders')
      .select('*')
      .eq('mp_payment_id', String(payment_id))
      .single();

    if (order?.status === 'approved') {
      return res.status(200).json({ status: 'approved' });
    }

    // 2. Consultar diretamente na API do gateway que processou esse pedido
    let mpStatus;
    if (order?.payment_gateway === 'appmax') {
      mpStatus = await getAppmaxOrderStatus(payment_id, order.payment_method === 'pix');
      if (!mpStatus) return res.status(200).json({ status: order?.status || 'pending' });
    } else {
    const isPagarme = order?.payment_gateway === 'pagarme';
    const gatewayRes = isPagarme
      ? await fetch(`${PAGARME_BASE}/charges/${payment_id}`, { headers: pagarmeAuthHeader() })
      : await fetch(`${MP_BASE}/v1/payments/${payment_id}`, { headers: mpAuthHeader() });

    if (!gatewayRes.ok) {
      return res.status(200).json({ status: order?.status || 'pending' });
    }

    const paymentData = await gatewayRes.json();
    mpStatus = isPagarme ? mapChargeStatus(paymentData.status) : mapPaymentStatus(paymentData.status);
    }

    if (mpStatus === 'approved') {
      // Atualizar Supabase — só quem efetivamente muda para "approved" envia
      // as notificações (o webhook pode ter confirmado ao mesmo tempo).
      const { data: flipped } = await supabase
        .from('orders')
        .update({ status: 'approved' })
        .eq('mp_payment_id', String(payment_id))
        .neq('status', 'approved')
        .select('id');

      // Enviar email + notificações (só se ainda não estava aprovado)
      if (order && flipped?.length) {
        const nameParts = (order.customer_name || '').trim().split(/\s+/);
        const addr = order.customer_address || {};

        notifyPaymentApproved({
          customerName:  order.customer_name,
          customerEmail: order.customer_email,
          customerPhone: order.customer_phone,
          totalPrice:    order.total_price,
          shippingMethod: order.shipping_method,
          orderId:       order.id,
        }).catch(e => console.error('Email notification failed:', e));

        // Agendar emails pós-compra (3h e 2 dias) — não repete para venda adicional (upsell)
        if (order.customer_address?.upsell !== true) schedulePostPurchaseEmails({
          customerName:  order.customer_name,
          customerEmail: order.customer_email,
          orderId:       order.id,
        }).catch(e => console.error('Post-purchase emails failed:', e));
      }

      return res.status(200).json({ status: 'approved' });
    }

    return res.status(200).json({ status: mpStatus || order?.status || 'pending' });
  } catch (err) {
    console.error('check-payment-status error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
}
