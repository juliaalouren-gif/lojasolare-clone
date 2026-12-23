import { createClient } from '@supabase/supabase-js';
import { notifyPaymentApproved, notifyPixExpired, schedulePostPurchaseEmails, scheduleUpsellOfferEmail, scheduleDownsellOfferEmail } from '../lib/send-notification.js';
import { sendMetaEvent } from '../lib/meta-capi.js';
import { sendWhatsApp } from '../lib/whatsapp.js';
import { getAppmaxOrderStatus, mapAppmaxStatus } from '../lib/appmax.js';
import { upsertBrevoContact, BREVO_LISTS } from '../lib/brevo.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Webhook da Appmax (cadastrado no painel: API → Webhooks).
// URL: .../api/appmax-webhook?secret=XXXX
// O aviso só diz QUAL pedido mudou: o status verdadeiro é sempre consultado
// na API da Appmax antes de mudar qualquer coisa, então um aviso falso não
// consegue aprovar pedido nenhum.
export default async function handler(req, res) {
  if (req.method === 'OPTIONS' || req.method === 'GET' || req.method === 'HEAD') return res.status(200).json({ ok: true });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const expectedSecrets = (process.env.APPMAX_WEBHOOK_SECRET || '')
      .split(',').map(s => s.trim()).filter(Boolean);
    if (expectedSecrets.length && !expectedSecrets.includes(req.query?.secret)) {
      console.warn('[Appmax Webhook] Segredo inválido na URL — ignorando');
      return res.status(401).json({ error: 'Unauthorized' });
    }

    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    const event = String(body?.event || body?.event_type || '');
    const data = body?.data || {};
    const appmaxOrderId = data?.id ?? data?.order_id ?? data?.order?.id;
    console.log('[Appmax Webhook] evento', event, 'pedido', appmaxOrderId, 'status', data?.status);
    if (!appmaxOrderId) return res.status(200).json({ message: 'Ignored', event });

    const { data: order } = await supabase
      .from('orders')
      .select('*')
      .eq('mp_payment_id', String(appmaxOrderId))
      .eq('payment_gateway', 'appmax')
      .maybeSingle();
    if (!order) return res.status(200).json({ message: 'Order not found', event });

    const isPix = order.payment_method === 'pix';
    let newStatus = await getAppmaxOrderStatus(appmaxOrderId, isPix);
    if (!newStatus) newStatus = data?.status ? mapAppmaxStatus(data.status, isPix) : null;
    if (!newStatus) return res.status(200).json({ message: 'Status unavailable' });

    const previousStatus = order.status;
    if (newStatus === previousStatus) return res.status(200).json({ updated: false, reason: 'same_status' });

    if (newStatus === 'approved') {
      // Só quem efetivamente muda o pedido para "approved" envia as
      // notificações (reenvio do aviso, cartão aprovado na hora, etc.).
      const { data: flipped, error: flipError } = await supabase
        .from('orders')
        .update({ status: 'approved' })
        .eq('id', order.id)
        .neq('status', 'approved')
        .select('id');
      if (flipError) {
        console.error('[Appmax Webhook] DB update error:', flipError);
        return res.status(500).json({ status: 'db_error' });
      }
      if (!flipped?.length) return res.status(200).json({ updated: false, reason: 'already_approved' });
    } else {
      // Pedido pago só volta atrás por estorno/chargeback/recusa do antifraude.
      if (previousStatus === 'approved' && newStatus === 'pending') {
        return res.status(200).json({ updated: false, reason: 'already_approved' });
      }
      const { error: updateError } = await supabase
        .from('orders')
        .update({ status: newStatus })
        .eq('id', order.id);
      if (updateError) {
        console.error('[Appmax Webhook] DB update error:', updateError);
        return res.status(500).json({ status: 'db_error' });
      }
    }

    if (order.customer_phone) {
      await supabase.from('leads')
        .update({ converted: true })
        .eq('phone', String(order.customer_phone).replace(/\D/g, ''));
    }

    const isUpsellOrder = order.customer_address?.upsell === true;
    if (newStatus === 'approved') {
      const firstName = (order.customer_name || '').trim().split(' ')[0];
      if (!isUpsellOrder) await sendWhatsApp(order.customer_phone,
        `Olá ${firstName}, seu pedido foi confirmado e logo sairá para entrega, lembrando que nosso prazo de entrega é de 8 dias`
      ).catch(() => {});

      await notifyPaymentApproved({
        customerName: order.customer_name,
        customerEmail: order.customer_email,
        customerPhone: order.customer_phone,
        totalPrice: order.total_price,
        shippingMethod: order.shipping_method,
        orderId: order.id,
      });

      if (!isUpsellOrder) schedulePostPurchaseEmails({
        customerName: order.customer_name,
        customerEmail: order.customer_email,
        orderId: order.id,
      }).catch(e => console.error('Post-purchase emails (appmax webhook) failed:', e));

      if (!isUpsellOrder && isPix && (order.customer_address?.productType || 'solar') === 'solar') {
        await scheduleUpsellOfferEmail({
          customerName: order.customer_name,
          customerEmail: order.customer_email,
          offerUrl: `${process.env.SITE_URL}/upsell-pix.html?orderId=${order.id}`,
          delayMs: 30 * 1000,
        }).catch(e => console.error('[Email] scheduleUpsellOfferEmail (appmax webhook) failed:', e));
      }

      if (isUpsellOrder && order.customer_address?.offer === 'upsell') {
        await scheduleDownsellOfferEmail({
          customerName: order.customer_name,
          customerEmail: order.customer_email,
          offerUrl: `${process.env.SITE_URL}/upsell-pix.html?orderId=${order.customer_address?.upsell_of}`,
          delayMs: 5 * 60 * 1000,
        }).catch(e => console.error('[Email] scheduleDownsellOfferEmail (appmax webhook) failed:', e));
      }

      const nameParts = (order.customer_name || '').trim().split(/\s+/);
      const addr = order.customer_address || {};
      sendMetaEvent({
        eventName: 'Purchase',
        eventSourceUrl: `${process.env.SITE_URL}/obrigado.html`,
        userData: {
          email: order.customer_email,
          phone: order.customer_phone,
          firstName: nameParts[0],
          lastName: nameParts.slice(1).join(' ') || nameParts[0],
          cpf: order.customer_cpf,
          city: addr.city,
          state: addr.state,
          zip: addr.cep,
        },
        customData: {
          value: parseFloat(order.total_price) || 0,
          currency: 'BRL',
          content_ids: ['solare-luminaria'],
          content_type: 'product',
          num_items: order.product_quantity || 1,
        },
        eventId: `purchase-${appmaxOrderId}`,
      }).catch(e => console.error('Meta CAPI Purchase (appmax webhook) failed:', e));

      await upsertBrevoContact({
        email: order.customer_email,
        name: order.customer_name,
        phone: order.customer_phone,
        attributes: {
          VALOR_PEDIDO: parseFloat(order.total_price) || 0,
          QUANTIDADE: order.product_quantity || 1,
          STATUS_PEDIDO: 'approved',
          METODO_PAGAMENTO: isPix ? 'Pix' : 'Cartão',
        },
        listIds: [BREVO_LISTS.CLIENTES_APROVADOS],
      }).catch(e => console.error('[Brevo] appmax webhook sync failed:', e));
    } else if (newStatus === 'cancelled' && isPix && previousStatus === 'pending' && !isUpsellOrder && !order.customer_address?.pixExpiredSent) {
      await supabase.from('orders')
        .update({ customer_address: { ...(order.customer_address || {}), pixExpiredSent: true } })
        .eq('id', order.id);
      await notifyPixExpired({
        customerName: order.customer_name,
        customerEmail: order.customer_email,
      });
    }

    return res.status(200).json({ updated: true, status: newStatus });
  } catch (err) {
    console.error('[Appmax Webhook] Unhandled error:', err);
    return res.status(500).json({ status: 'internal_error' });
  }
}
