// Diz pro checkout qual gateway de pagamento está ativo e devolve a chave
// pública correspondente — o checkout usa isso pra saber se tokeniza o
// cartão pelo SDK do Mercado Pago ou direto na API da Pagar.me/Stone.
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'public, max-age=300');
  const gateway = process.env.ACTIVE_PAYMENT_GATEWAY === 'pagarme' ? 'pagarme' : 'mercadopago';
  res.status(200).json({
    gateway,
    mp_public_key: process.env.MP_PUBLIC_KEY || '',
    pagarme_public_key: process.env.PAGARME_PUBLIC_KEY || '',
  });
}
