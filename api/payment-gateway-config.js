// Diz pro checkout qual gateway de pagamento está ativo e devolve a chave
// pública correspondente — o checkout usa isso pra saber como tokenizar o
// cartão (SDK do Mercado Pago, API da Pagar.me/Stone ou Appmax).
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'public, max-age=300');
  const active = process.env.ACTIVE_PAYMENT_GATEWAY;
  const gateway = ['pagarme', 'appmax'].includes(active) ? active : 'mercadopago';
  res.status(200).json({
    gateway,
    mp_public_key: process.env.MP_PUBLIC_KEY || '',
    pagarme_public_key: process.env.PAGARME_PUBLIC_KEY || '',
    appmax_external_id: process.env.APPMAX_EXTERNAL_ID || '',
  });
}
