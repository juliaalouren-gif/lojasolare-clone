/**
 * Lembretes de Pix não pago (inicial / 2h / 4h).
 *
 * Diferente de agendar o envio de antemão (Brevo scheduledAt), este cron
 * confere o status ATUAL do pedido direto no gateway antes de cada envio —
 * então quem já pagou nunca recebe lembrete de "pagamento pendente", mesmo
 * que o cliente tenha fechado a aba antes do webhook confirmar.
 *
 * Disparado pelo Cron nativo da Vercel a cada 5 minutos (ver vercel.json).
 * A Vercel autentica a chamada automaticamente enviando
 * "Authorization: Bearer <CRON_SECRET>" — não precisa de cron externo.
 */

import { createClient } from '@supabase/supabase-js';
import { sendPixReminder, sendPixReminder2h, sendPixReminder4h, notifyPaymentApproved, notifyPixExpired, schedulePostPurchaseEmails, scheduleUpsellOfferEmail } from '../lib/send-notification.js';
import { sendWhatsApp } from '../lib/whatsapp.js';
import { PAGARME_BASE, pagarmeAuthHeader, mapChargeStatus } from '../lib/pagarme.js';
import { getAppmaxOrderStatus } from '../lib/appmax.js';
import { MP_BASE, mpAuthHeader, mapPaymentStatus } from '../lib/mercadopago.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const STAGES = [
  { flag: 'reminder4mSent',  minMs: 4 * 60 * 1000,        send: (o) => sendPixReminder({ customerName: o.customer_name, customerEmail: o.customer_email, pixCode: o.pix_qr_code }) },
  { flag: 'reminder2hSent',  minMs: 2 * 60 * 60 * 1000,   send: (o) => sendPixReminder2h({ customerName: o.customer_name, customerEmail: o.customer_email }) },
  { flag: 'reminder4hSent',  minMs: 4 * 60 * 60 * 1000,   send: (o) => sendPixReminder4h({ customerName: o.customer_name, customerEmail: o.customer_email }) },
];

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end();

  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    // Janela ampla (cobre o estágio de 4h + folga) — pedidos mais antigos
    // que isso não recebem mais nenhum lembrete.
    const since = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();

    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('payment_method', 'pix')
      .neq('status', 'approved')
      .gte('created_at', since);

    if (error) {
      console.error('[PixReminders] Supabase error:', error);
      return res.status(500).json({ error: error.message });
    }

    let sent = 0;
    const results = [];

    for (const order of orders || []) {
      const addr = order.customer_address || {};
      if (addr.upsell === true) continue; // só o Pix da compra principal
      if (!order.customer_email) continue;

      const ageMs = Date.now() - new Date(order.created_at).getTime();
      const dueStage = STAGES.find(s => !addr[s.flag] && ageMs >= s.minMs);
      // A Stone não avisa quando o Pix expira (a cobrança continua
      // "aguardando pagamento"), então é este cron que detecta a expiração e
      // manda o e-mail "Seu Pix expirou" — no Mercado Pago quem fazia isso
      // era o webhook de cancelamento.
      const needsExpiryCheck = order.payment_gateway === 'pagarme'
        && order.status === 'pending' && !addr.pixExpiredSent && ageMs >= 30 * 60 * 1000;
      if (!dueStage && !needsExpiryCheck) continue;

      try {
        // Confere o status real antes de mandar — webhook pode ainda não
        // ter chegado, mas o cliente já pode ter pago.
        const isPagarme = order.payment_gateway === 'pagarme';
        const isAppmax = order.payment_gateway === 'appmax';
        const appmaxStatus = isAppmax ? await getAppmaxOrderStatus(order.mp_payment_id, true) : null;
        const chargeRes = isAppmax
          ? { ok: !!appmaxStatus, json: async () => ({}) }
          : isPagarme
          ? await fetch(`${PAGARME_BASE}/charges/${order.mp_payment_id}`, { headers: pagarmeAuthHeader() })
          : await fetch(`${MP_BASE}/v1/payments/${order.mp_payment_id}`, { headers: mpAuthHeader() });
        if (chargeRes.ok) {
          const chargeData = await chargeRes.json();
          const liveStatus = isAppmax ? appmaxStatus : isPagarme ? mapChargeStatus(chargeData.status) : mapPaymentStatus(chargeData.status);
          let flippedToApproved = false;
          if (liveStatus === 'approved') {
            // Só notifica se for este cron que mudou o pedido para aprovado
            // (o webhook ou a página de obrigado podem ter confirmado antes).
            const { data: flipped } = await supabase.from('orders')
              .update({ status: 'approved' })
              .eq('id', order.id).neq('status', 'approved').select('id');
            flippedToApproved = !!flipped?.length;
            if (!flippedToApproved) {
              results.push({ id: order.id, skipped: 'already_paid', notified: false });
              continue;
            }
          } else if (liveStatus !== order.status) {
            await supabase.from('orders').update({ status: liveStatus }).eq('id', order.id).eq('status', order.status);
          }

          const expiresAt = Date.parse(chargeData?.last_transaction?.expires_at || '');
          if (needsExpiryCheck && liveStatus === 'pending' && expiresAt && Date.now() > expiresAt) {
            await notifyPixExpired({ customerName: order.customer_name, customerEmail: order.customer_email })
              .catch(e => console.error('[PixReminders] notifyPixExpired failed:', e));
            addr.pixExpiredSent = true;
            await supabase.from('orders')
              .update({ customer_address: { ...addr } })
              .eq('id', order.id);
            results.push({ id: order.id, stage: 'pixExpiredSent', sent: true });
            continue;
          }

          if (flippedToApproved) {
            // Esse cron pode ser o primeiro a notar que o pedido foi pago
            // (cliente fechou a aba antes do webhook/checagem do checkout
            // confirmarem) — sem isso, o pedido ficava marcado como aprovado
            // pra sempre sem ninguém nunca ter avisado o cliente. A busca
            // acima já garante que order.status não era "approved" ainda.
            const firstName = (order.customer_name || '').trim().split(' ')[0];
            await sendWhatsApp(order.customer_phone,
              `Olá ${firstName}, seu pedido foi confirmado e logo sairá para entrega, lembrando que nosso prazo de entrega é de 8 dias`
            ).catch(() => {});

            await notifyPaymentApproved({
              customerName: order.customer_name,
              customerEmail: order.customer_email,
              customerPhone: order.customer_phone,
              totalPrice: order.total_price,
              shippingMethod: order.shipping_method,
              orderId: order.id,
            }).catch(e => console.error('[PixReminders] notifyPaymentApproved failed:', e));

            schedulePostPurchaseEmails({
              customerName: order.customer_name,
              customerEmail: order.customer_email,
              orderId: order.id,
            }).catch(e => console.error('[PixReminders] schedulePostPurchaseEmails failed:', e));

            if ((addr.productType || 'solar') === 'solar') {
              scheduleUpsellOfferEmail({
                customerName: order.customer_name,
                customerEmail: order.customer_email,
                offerUrl: `${process.env.SITE_URL}/upsell-pix.html?orderId=${order.id}`,
                delayMs: 30 * 1000,
              }).catch(e => console.error('[PixReminders] scheduleUpsellOfferEmail failed:', e));
            }

            results.push({ id: order.id, skipped: 'already_paid', notified: true });
            continue;
          }
        }

        if (!dueStage) continue;
        await dueStage.send(order);

        await supabase
          .from('orders')
          .update({ customer_address: { ...addr, [dueStage.flag]: true } })
          .eq('id', order.id);

        sent++;
        results.push({ id: order.id, stage: dueStage.flag, sent: true });
      } catch (e) {
        console.error(`[PixReminders] Failed for order ${order.id}:`, e.message);
        results.push({ id: order.id, sent: false, error: e.message });
      }
    }

    return res.status(200).json({ checked: (orders || []).length, sent, results });

  } catch (err) {
    console.error('[PixReminders] Unexpected error:', err);
    return res.status(500).json({ error: 'Internal error' });
  }
}
