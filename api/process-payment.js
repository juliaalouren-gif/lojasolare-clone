import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import { notifyPaymentApproved, schedulePostPurchaseEmails, scheduleUpsellOfferEmail } from '../lib/send-notification.js';
import { sendMetaEvent } from '../lib/meta-capi.js';
import { sendWhatsApp } from '../lib/whatsapp.js';
import { isValidOrderTotal } from '../lib/order-pricing.js';
import { MP_BASE, mpAuthHeader, mapPaymentStatus, buildMpPayer, getMpProductInfo, buildMpAdditionalInfo, getClientIp } from '../lib/mercadopago.js';
import { PAGARME_BASE, pagarmeAuthHeader, mapChargeStatus, buildPagarmeCustomer } from '../lib/pagarme.js';
import { appmaxRequest, mapAppmaxStatus, buildAppmaxCustomer, saoPauloDateTime, appmaxErrorMessage } from '../lib/appmax.js';
import { upsertBrevoContact, BREVO_LISTS } from '../lib/brevo.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Chave de configuração: qual gateway processa os pagamentos agora.
// 'mercadopago' (padrão) ou 'pagarme'. Trocar isso é a "virada de chave" —
// nenhum outro código muda quando se testa/ativa a Stone.
const ACTIVE_GATEWAY = ['pagarme', 'appmax'].includes(process.env.ACTIVE_PAYMENT_GATEWAY)
  ? process.env.ACTIVE_PAYMENT_GATEWAY : 'mercadopago';

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // TEMP: cronometragem pra diagnosticar delay relatado no Pix — remover
  // depois de confirmado onde está o gargalo.
  const __t0 = Date.now();
  const __lap = (label) => console.log(`[TIMING] ${label}: ${Date.now() - __t0}ms`);

  try {
    const {
      customerName,
      customerEmail,
      customerCpf,
      customerPhone,
      customerAddress,
      quantity,
      lightColor,
      totalPrice,
      paymentMethodId,
      cardToken,
      saveCardToken,
      cardPaymentMethodId,
      installments,
      shippingMethod,
      shippingPrice,
      orderBumps,
      productName,
      productType,
      deviceId,
    } = req.body;

    // Server-side bump price map — luminaria price varies by product.
    // "cart2" é a oferta separada do carrinho (cart-drawer.js, +2/R$49,90),
    // independente do order bump "luminaria" do checkout — os dois podem
    // ser somados na mesma compra.
    const luminariaPrice = productType === 'led' ? 59.90 : 29.90;
    const BUMP_PRICES_SERVER = { luminaria: luminariaPrice, cart2: 49.90, envio: 9.90, garantia: 5.90, refletor4: 127.90, ultra2: 74.90, fita: 12.90, pulafila: 7.40, guia: 29.90 };
    const serverBumpTotal = (bumps) => {
      if (!bumps || typeof bumps !== 'object') return 0;
      return Object.entries(BUMP_PRICES_SERVER)
        .filter(([k]) => bumps[k] === true)
        .reduce((sum, [, v]) => sum + v, 0);
    };
    const bumpTotal = serverBumpTotal(orderBumps);

    // ── Validação ──────────────────────────────────────────
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const cpfDigits  = String(customerCpf || '').replace(/\D/g, '');
    const parsedTotal = Math.round(parseFloat(totalPrice) * 100) / 100;
    const parsedQty   = parseInt(quantity);

    if (!customerName || String(customerName).trim().split(/\s+/).length < 2)
      return res.status(400).json({ error: 'Nome completo obrigatório.' });
    if (!emailRegex.test(String(customerEmail || '')))
      return res.status(400).json({ error: 'E-mail inválido.' });
    if (cpfDigits.length !== 11)
      return res.status(400).json({ error: 'CPF inválido.' });
    if (isNaN(parsedTotal) || parsedTotal <= 0 || parsedTotal > 50000)
      return res.status(400).json({ error: 'Valor inválido.' });
    if (isNaN(parsedQty) || parsedQty < 1 || parsedQty > 100)
      return res.status(400).json({ error: 'Quantidade inválida.' });
    // O valor vem do navegador, então é conferido contra a tabela de preços do servidor
    // (o cliente pode comprar o mesmo kit várias vezes via "Quantos kits?")
    const priceCheck = {
      productType:   productType || 'solar',
      quantity:      parsedQty,
      shippingPrice: shippingPrice,
      bumpTotal,
      isPix:         paymentMethodId === 'pix',
      totalPrice:    parsedTotal,
    };
    // A premiummm.html vende a mesma luminária ("solar") com o Pague 1 Leve 2 mais barato
    const validTotal = isValidOrderTotal(priceCheck)
      || ((productType || 'solar') === 'solar' && isValidOrderTotal({ ...priceCheck, productType: 'premiummm' }));
    if (!validTotal) {
      console.warn('[Preço] Pedido recusado por divergência', {
        productType, quantity: parsedQty, shippingPrice, paymentMethodId, orderBumps, enviado: parsedTotal,
      });
      return res.status(400).json({ error: 'Valor do pedido inválido. Atualize a página e tente novamente.' });
    }
    if (!customerAddress?.cep || String(customerAddress.cep).replace(/\D/g, '').length !== 8)
      return res.status(400).json({ error: 'CEP inválido.' });
    if (!['pix', 'credit_card'].includes(String(paymentMethodId)))
      return res.status(400).json({ error: 'Método de pagamento inválido.' });

    const isPix = paymentMethodId === 'pix';

    // ── Proteção contra teste de cartões roubados (card testing) ──────
    // Robôs disparam dezenas de compras no cartão por minuto, cada uma com
    // nome/CPF diferente. Duas travas, só para cartão (Pix segue normal):
    //  1. no máximo CARD_MAX_PER_IP tentativas por IP a cada 60 min;
    //  2. "disjuntor": 3 recusas seguidas de cartão na loja toda pausam o
    //     cartão por 20 min; o cliente é orientado a pagar com Pix.
    // Tentativas bloqueadas não chegam na Stone nem viram pedido.
    const clientIpGuard = getClientIp(req) || '';
    if (!isPix) {
      const CARD_MAX_PER_IP = 3;
      const CARD_BREAKER_STREAK = 3;   // recusas seguidas
      const CARD_PAUSE_MIN = 20;       // minutos de pausa
      const now = Date.now();
      try {
        if (clientIpGuard) {
          const { count: ipCount } = await supabase
            .from('orders')
            .select('id', { count: 'exact', head: true })
            .eq('payment_method', 'credit_card')
            .gte('created_at', new Date(now - 60 * 60 * 1000).toISOString())
            .eq('customer_address->>ip', clientIpGuard);
          if ((ipCount || 0) >= CARD_MAX_PER_IP) {
            console.warn('[Antifraude] Cartão bloqueado por excesso de tentativas no IP', { ip: clientIpGuard, ipCount });
            return res.status(429).json({ error: 'Muitas tentativas no cartão. Para concluir sua compra agora, escolha pagar com Pix (aprovação na hora e 5% de desconto).' });
          }
        }
        // Disjuntor: 3 recusas seguidas no cartão (na loja toda) pausam o
        // cartão por CARD_PAUSE_MIN minutos, contados da última recusa.
        // Depois disso volta sozinho; novas 3 recusas seguidas pausam de novo.
        const { data: lastCard } = await supabase
          .from('orders')
          .select('status, created_at')
          .eq('payment_method', 'credit_card')
          .order('created_at', { ascending: false })
          .limit(CARD_BREAKER_STREAK);
        const streak = (lastCard || []).length === CARD_BREAKER_STREAK
          && lastCard.every(o => o.status === 'rejected');
        const lastAt = lastCard?.[0]?.created_at ? new Date(lastCard[0].created_at).getTime() : 0;
        if (streak && now - lastAt < CARD_PAUSE_MIN * 60 * 1000) {
          console.warn('[Antifraude] Cartão pausado após recusas seguidas', { ip: clientIpGuard, ultimaRecusa: lastCard[0].created_at });
          return res.status(429).json({ error: 'Pagamento com cartão temporariamente indisponível. Conclua sua compra com Pix: aprovação na hora e 5% de desconto.' });
        }
      } catch (e) {
        console.error('[Antifraude] Falha ao checar tentativas:', e?.message || e);
      }
    }

    const nameParts = customerName.trim().split(/\s+/);
    const firstName  = nameParts[0];
    const lastName   = nameParts.slice(1).join(' ') || firstName;
    const internalOrderId = randomUUID();

    // Item, descrição e foto reais do produto comprado (não um texto
    // genérico) — usado nos dois gateways, ajuda a análise de risco a
    // aprovar a compra com mais confiança.
    const productInfo = getMpProductInfo(productType);

    let gatewayPaymentId, paymentStatus, rejectionReason = null;
    let qrCode = null, qrCodeBase64 = null, qrCodeUrl = null;

    if (ACTIVE_GATEWAY === 'appmax') {
      // ── Appmax: cliente → pedido → pagamento (cartão ou Pix) ─────
      // Valores em centavos. O pedido leva o total final (kit + frete +
      // extras) num único item, igual era na Stone.
      const totalCents = Math.round(parsedTotal * 100);
      const custRes = await appmaxRequest('POST', '/v1/customers', buildAppmaxCustomer({
        firstName, lastName, email: customerEmail, cpf: cpfDigits,
        phone: customerPhone, address: customerAddress, ip: clientIpGuard,
      }));
      const appmaxCustomerId = custRes.data?.data?.customer?.id;
      if (!custRes.ok || !appmaxCustomerId) {
        console.error('[Appmax] Erro ao criar cliente', custRes.status, JSON.stringify(custRes.data));
        return res.status(400).json({ error: 'Não foi possível processar seus dados. Confira nome, e-mail, telefone e CPF e tente novamente.' });
      }

      const ordRes = await appmaxRequest('POST', '/v1/orders', {
        customer_id: appmaxCustomerId,
        products: [{
          sku: productInfo.id,
          name: `${productName || productInfo.title} — Kit ${parsedQty} unidades`,
          quantity: 1,
          unit_value: totalCents,
          type: 'physical',
        }],
        shipping_value: 0, // o frete já está somado no valor do item
        discount_value: 0,
        metadata: { internal_order_id: internalOrderId },
      });
      const appmaxOrderId = ordRes.data?.data?.order?.id;
      if (!ordRes.ok || !appmaxOrderId) {
        console.error('[Appmax] Erro ao criar pedido', ordRes.status, JSON.stringify(ordRes.data));
        return res.status(400).json({ error: 'Não foi possível criar o pedido. Tente novamente em instantes.' });
      }
      gatewayPaymentId = String(appmaxOrderId);

      if (isPix) {
        const pixRes = await appmaxRequest('POST', '/v1/payments/pix', {
          order_id: appmaxOrderId,
          payment_data: { pix: {
            document_number: cpfDigits,
            expiration_date: saoPauloDateTime(new Date(Date.now() + 30 * 60 * 1000)), // 30 minutos
          } },
        });
        const pay = pixRes.data?.data?.payment;
        if (!pixRes.ok || !pay?.pix_emv) {
          console.error('[Appmax] Erro ao gerar Pix', pixRes.status, JSON.stringify(pixRes.data));
          return res.status(400).json({ error: 'Não foi possível gerar o Pix no momento. Tente novamente em instantes ou use o cartão.' });
        }
        paymentStatus = 'pending';
        qrCode = pay.pix_emv;
        qrCodeBase64 = pay.pix_qrcode || null;
        // A imagem é grande demais pra ir na URL da página de obrigado:
        // a página carrega de /api/pix-qr (ver resposta abaixo).
        if (qrCodeBase64) qrCodeUrl = `/api/pix-qr?o=${internalOrderId}`;
      } else {
        const cardRes = await appmaxRequest('POST', '/v1/payments/credit-card', {
          order_id: appmaxOrderId,
          customer_id: appmaxCustomerId,
          payment_data: { credit_card: {
            token: cardToken,
            holder_document_number: cpfDigits,
            holder_name: String(customerName).trim(),
            installments: parseInt(installments) || 1,
            soft_descriptor: 'SOLARE',
          } },
        });
        if (cardRes.ok) {
          paymentStatus = mapAppmaxStatus(cardRes.data?.data?.order?.status, false);
          if (paymentStatus === 'pending' && cardRes.data?.data?.outcome?.type === 'authorized') paymentStatus = 'approved';
        } else {
          paymentStatus = 'rejected';
        }
        if (paymentStatus === 'rejected') {
          const technicalReason = appmaxErrorMessage(cardRes.data, 'Pagamento não autorizado.');
          console.warn('[Appmax] Cartão recusado', { orderId: appmaxOrderId, http: cardRes.status, technicalReason });
          rejectionReason = technicalReason;
        }
      }

    } else if (ACTIVE_GATEWAY === 'pagarme') {
      // ── Montar e chamar pedido na Pagar.me/Stone (API v5) ────────
      const orderBody = {
        items: [{
          amount: Math.round(parsedTotal * 100),
          description: `${productName || productInfo.title} — Kit ${quantity} unidades`,
          quantity: 1,
          code: productInfo.id,
        }],
        customer: buildPagarmeCustomer({
          name: customerName, email: customerEmail, cpf: cpfDigits,
          phone: customerPhone, address: customerAddress,
        }),
        metadata: { internal_order_id: internalOrderId },
      };

      // IP do comprador e endereço de entrega: dados que a análise de risco
      // da Stone usa para confiar na compra (o Mercado Pago já recebia).
      const clientIp = getClientIp(req);
      if (clientIp) orderBody.ip = clientIp;
      const pagarmeAddress = orderBody.customer.address;
      if (pagarmeAddress) {
        orderBody.shipping = {
          amount: 0, // o frete já está somado no valor do item
          description: shippingMethod || 'Entrega',
          recipient_name: customerName,
          recipient_phone: String(customerPhone || '').replace(/\D/g, ''),
          address: pagarmeAddress,
        };
      }

      if (isPix) {
        orderBody.payments = [{
          payment_method: 'pix',
          pix: {
            expires_in: 1800, // 30 minutos, igual ao Mercado Pago
            // Aparece no app do banco do cliente na hora de pagar.
            additional_information: [
              { name: 'Loja', value: 'Solare - solarelojas.com.br' },
              { name: 'Pedido', value: internalOrderId.slice(0, 8).toUpperCase() },
            ],
          },
        }];
      } else {
        const creditCard = {
          installments: parseInt(installments) || 1,
          statement_descriptor: 'SOLARE',
          card_token: cardToken,
        };
        if (pagarmeAddress) creditCard.card = { billing_address: pagarmeAddress };
        orderBody.payments = [{ payment_method: 'credit_card', credit_card: creditCard }];
      }

      __lap('antes do fetch Pagar.me');
      const pagarmeResponse = await fetch(`${PAGARME_BASE}/orders`, {
        method:  'POST',
        headers: { ...pagarmeAuthHeader(), 'Content-Type': 'application/json', 'Idempotency-Key': `solare-${internalOrderId}` },
        body: JSON.stringify(orderBody),
      });
      __lap('depois do fetch Pagar.me (response recebida)');

      const pagarmeResult = await pagarmeResponse.json();
      __lap('depois do .json() da Pagar.me');

      if (!pagarmeResponse.ok) {
        console.error('[Pagar.me Error]', JSON.stringify(pagarmeResult));
        const rawMsg = pagarmeResult?.message
          || pagarmeResult?.errors?.[Object.keys(pagarmeResult?.errors || {})[0]]?.[0]
          || 'Erro no processamento.';
        return res.status(400).json({ error: String(rawMsg).replace(/null$/i, '').trim(), details: pagarmeResult });
      }

      const charge = pagarmeResult.charges?.[0];
      gatewayPaymentId = String(charge?.id || pagarmeResult.id);
      paymentStatus = mapChargeStatus(charge?.status);

      if (paymentStatus === 'rejected') {
        const technicalReason = charge?.last_transaction?.acquirer_message || charge?.last_transaction?.status || 'Pagamento recusado.';
        console.warn('[Pagar.me] Cobrança recusada', { chargeId: gatewayPaymentId, status: charge?.status, technicalReason });
        rejectionReason = isPix
          ? 'Não foi possível gerar o Pix no momento. Tente novamente em instantes ou use o cartão.'
          : technicalReason;
      }

      if (isPix) {
        const txData = charge?.last_transaction;
        qrCode    = txData?.qr_code     ?? null;
        qrCodeUrl = txData?.qr_code_url ?? null;
      }

    } else {
      // ── Montar e chamar pagamento no Mercado Pago ────────────────
      // Dados completos do comprador (telefone, endereço de entrega, IP)
      // também ajudam a análise de risco do Mercado Pago a confiar na compra.
      const paymentBody = {
        transaction_amount: parsedTotal,
        description: `${productName || productInfo.title} — Kit ${quantity} unidades`,
        notification_url: `${process.env.SITE_URL}/api/mp-webhook`,
        external_reference: internalOrderId,
        statement_descriptor: 'SOLARE',
        additional_info: {
          items: [{
            id: productInfo.id,
            title: `${productName || productInfo.title} — Kit ${parsedQty} unidades`,
            description: productInfo.description,
            category_id: 'home',
            picture_url: `${process.env.SITE_URL}/${productInfo.picture}`,
            quantity: 1,
            unit_price: parsedTotal,
          }],
          ...buildMpAdditionalInfo({
            firstName, lastName,
            phone: customerPhone,
            address: customerAddress,
            ipAddress: getClientIp(req),
          }),
        },
        payer: buildMpPayer({
          email: customerEmail, cpf: cpfDigits,
          firstName, lastName, address: customerAddress,
        }),
      };

      if (isPix) {
        paymentBody.payment_method_id = 'pix';
        paymentBody.date_of_expiration = new Date(Date.now() + 30 * 60 * 1000).toISOString(); // 30 minutos, igual ao fluxo anterior
      } else {
        paymentBody.token             = cardToken;
        paymentBody.payment_method_id = cardPaymentMethodId || 'visa';
        paymentBody.installments      = parseInt(installments) || 1;
        paymentBody.capture           = true;
      }

      const mpHeaders = {
        ...mpAuthHeader(),
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `solare-${internalOrderId}`,
      };
      // ID de dispositivo do script antifraude do MP (security.js) — ajuda a
      // reduzir recusa por "alto risco". Opcional: se não vier (script ainda
      // não carregou, bloqueador de script, etc.), segue sem ele normalmente.
      if (typeof deviceId === 'string' && deviceId.trim()) {
        mpHeaders['X-meli-session-id'] = deviceId.trim();
      }
      __lap('antes do fetch Mercado Pago');
      const mpResponse = await fetch(`${MP_BASE}/v1/payments`, {
        method:  'POST',
        headers: mpHeaders,
        body: JSON.stringify(paymentBody),
      });
      __lap('depois do fetch Mercado Pago (response recebida)');

      const mpResult = await mpResponse.json();
      __lap('depois do .json() do Mercado Pago');

      if (!mpResponse.ok) {
        console.error('[Mercado Pago Error]', JSON.stringify(mpResult));
        const rawMsg = mpResult?.message || mpResult?.cause?.[0]?.description || 'Erro no processamento.';
        return res.status(400).json({ error: String(rawMsg).replace(/null$/i, '').trim(), details: mpResult });
      }

      gatewayPaymentId = String(mpResult.id);
      paymentStatus = mapPaymentStatus(mpResult.status);

      // Mesmo com HTTP 200, a cobrança em si pode ter sido recusada (cartão
      // negado, chave Pix ausente/errada na conta, etc.). O motivo técnico
      // sempre vai pro log do servidor; pro cliente só expomos o motivo cru em
      // cartão (ele já espera ver "cartão recusado" e pode tentar outro) — no
      // Pix, que o cliente não controla, mostramos uma mensagem genérica.
      if (paymentStatus === 'rejected') {
        const technicalReason = mpResult.status_detail || 'Pagamento recusado.';
        console.warn('[Mercado Pago] Cobrança recusada', { paymentId: mpResult.id, status: mpResult.status, technicalReason });
        rejectionReason = isPix
          ? 'Não foi possível gerar o Pix no momento. Tente novamente em instantes ou use o cartão.'
          : technicalReason;
      }

      if (isPix) {
        const txData = mpResult.point_of_interaction?.transaction_data;
        qrCode       = txData?.qr_code        ?? null;
        qrCodeBase64 = txData?.qr_code_base64 ?? null;
      }
    }

    // ── Salvar no Supabase ────────────────────────────────
    const orderData = {
      id:                  internalOrderId,
      customer_name:       customerName,
      customer_email:      customerEmail,
      customer_cpf:        customerCpf,
      customer_phone:      customerPhone,
      customer_address:    { ...customerAddress, orderBumps: orderBumps || {}, productType: productType || 'solar', ip: clientIpGuard || null },
      product_quantity:    quantity,
      product_light_color: lightColor,
      total_price:         totalPrice,
      payment_method:      paymentMethodId,
      payment_gateway:     ACTIVE_GATEWAY,
      mp_payment_id:       gatewayPaymentId,
      status:              paymentStatus,
      shipping_method:     shippingMethod,
      shipping_price:      shippingPrice,
    };

    if (isPix) {
      orderData.pix_qr_code = qrCode;
      // Mercado Pago manda a imagem em base64; Pagar.me manda uma URL
      // hospedada — guarda cada um na coluna certa (obrigado.html já sabe
      // usar qr_code_url quando qr_code_base64 vier vazio).
      orderData.pix_qr_code_base64 = qrCodeBase64;
    }

    const { data: order, error: dbError } = await supabase
      .from('orders')
      .insert(orderData)
      .select()
      .single();
    __lap('depois do insert no Supabase');

    if (dbError) console.error('Supabase Error:', dbError);

    // Lembretes de Pix não pago agora são tratados pelo cron
    // api/send-pix-reminders.js, que confere o status direto no Mercado Pago
    // antes de enviar — evita mandar lembrete pra quem já pagou.

    // ── Salvar cartão no Mercado Pago (habilita o upsell 1-click) ──
    // Só depois da venda aprovada e com um token separado: nada aqui pode
    // afetar a cobrança principal, então qualquer falha é apenas registrada.
    // Fase 1 da Pagar.me: upsell 1-click fica só no Mercado Pago por enquanto
    // (api/process-upsell.js não tem o equivalente pra Pagar.me ainda).
    if (ACTIVE_GATEWAY === 'mercadopago' && !isPix && paymentStatus === 'approved' && productType === 'solar' && saveCardToken && order?.id) {
      try {
        const normalizedEmail = customerEmail.trim().toLowerCase();
        const searchRes = await fetch(`${MP_BASE}/v1/customers/search?email=${encodeURIComponent(normalizedEmail)}`, {
          headers: mpAuthHeader(),
        });
        const searchData = await searchRes.json();
        let customerId = searchData?.results?.[0]?.id;

        if (!customerId) {
          const createCustomerRes = await fetch(`${MP_BASE}/v1/customers`, {
            method:  'POST',
            headers: { ...mpAuthHeader(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: normalizedEmail, first_name: firstName, last_name: lastName }),
          });
          const createCustomerData = await createCustomerRes.json();
          if (!createCustomerRes.ok) throw new Error(createCustomerData?.message || 'Falha ao criar customer');
          customerId = createCustomerData.id;
        }

        const cardRes = await fetch(`${MP_BASE}/v1/customers/${customerId}/cards`, {
          method:  'POST',
          headers: { ...mpAuthHeader(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: saveCardToken }),
        });
        const cardData = await cardRes.json();
        if (!cardRes.ok) throw new Error(cardData?.message || 'Falha ao salvar cartão');

        await supabase
          .from('orders')
          .update({ mp_customer_id: customerId, mp_card_id: cardData.id })
          .eq('id', order.id);
      } catch (saveCardErr) {
        console.error('Salvar cartão para upsell falhou (não fatal):', saveCardErr);
      }
    }

    // ── Meta CAPI: Pix → dispara na geração; Cartão → dispara na aprovação ──
    if (isPix || paymentStatus === 'approved') {
      sendMetaEvent({
        eventName:      'Purchase',
        eventSourceUrl: `${process.env.SITE_URL}/obrigado.html`,
        userData: {
          email:     customerEmail,
          phone:     customerPhone,
          firstName, lastName,
          cpf:   customerCpf,
          city:  customerAddress?.city,
          state: customerAddress?.state,
          zip:   customerAddress?.cep,
        },
        customData: {
          value:        parsedTotal,
          currency:     'BRL',
          content_ids:  ['solare-luminaria'],
          content_type: 'product',
          num_items:    quantity,
        },
        eventId: `purchase-${gatewayPaymentId}`,
      }).catch(e => console.error('Meta CAPI failed (non-fatal):', e));
    }

    // ── Brevo: sincroniza contato pra automação de e-mail marketing ──
    const brevoAttrs = {
      VALOR_PEDIDO: parsedTotal,
      QUANTIDADE: parsedQty,
      PRODUTO: productName || 'Luminária Solar Solare',
      STATUS_PEDIDO: paymentStatus,
      METODO_PAGAMENTO: isPix ? 'Pix' : 'Cartão',
    };
    const brevoListId = paymentStatus === 'approved'
      ? BREVO_LISTS.CLIENTES_APROVADOS
      : (isPix ? BREVO_LISTS.PIX_PENDENTE : null); // cartão recusado: só atualiza dados, sem entrar em lista
    // Não bloqueia a resposta do pagamento — o pedido já foi criado no
    // Mercado Pago e salvo no Supabase antes daqui, isso é só CRM de e-mail
    // marketing rodando em paralelo (sincroniza de novo, com status
    // "approved", quando o pagamento confirma — ver mp-webhook.js).
    upsertBrevoContact({
      email: customerEmail,
      name: customerName,
      phone: customerPhone,
      attributes: brevoAttrs,
      listIds: brevoListId ? [brevoListId] : [],
    }).catch(e => console.error('[Brevo] process-payment sync failed:', e));

    // Mark lead converted immediately on card approval so abandonment cron never fires
    if (!isPix && paymentStatus === 'approved' && customerPhone) {
      supabase.from('leads')
        .update({ converted: true })
        .eq('phone', String(customerPhone).replace(/\D/g, ''));
    }

    // ── Emails pós-compra: apenas cartão aprovado
    if (!isPix && paymentStatus === 'approved') {
      await sendWhatsApp(customerPhone,
        `Olá ${firstName}, seu pedido foi confirmado e logo sairá para entrega, lembrando que nosso prazo de entrega é de 8 dias`
      ).catch(() => {});

      await notifyPaymentApproved({
        customerName, customerEmail, customerPhone,
        totalPrice, shippingMethod,
        orderId: order?.id || gatewayPaymentId,
      });
      schedulePostPurchaseEmails({
        customerName, customerEmail,
        orderId: order?.id || gatewayPaymentId,
      }).catch(e => console.error('Post-purchase emails failed (non-fatal):', e));

      // Upsell é exclusivo do produto da home (Luminária Solar) — mesma regra do redirect em tempo real
      if ((productType || 'solar') === 'solar' && order?.id) {
        await scheduleUpsellOfferEmail({
          customerName,
          customerEmail,
          offerUrl: `${process.env.SITE_URL}/upsell-v2.html?orderId=${order.id}`,
          delayMs: 30 * 1000,
        }).catch(e => console.error('[Email] scheduleUpsellOfferEmail failed:', e));
      }
    }

    __lap('TOTAL antes de responder');
    return res.status(200).json({
      success:         true,
      status:          paymentStatus,
      error:           rejectionReason,
      id:              gatewayPaymentId,
      orderId:         order?.id || null,
      qr_code:         isPix ? qrCode : null,
      qr_code_base64:  isPix && ACTIVE_GATEWAY !== 'appmax' ? qrCodeBase64 : null,
      qr_code_url:     isPix ? qrCodeUrl : null,
    });

  } catch (err) {
    console.error('Server error:', err);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
}
