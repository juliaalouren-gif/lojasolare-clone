import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Serve a imagem do QR Code do Pix guardada no pedido. A Appmax manda a
// imagem em base64 (≈40 KB), grande demais pra ir no endereço da página de
// obrigado, então a página carrega daqui: /api/pix-qr?o=<id interno>.
export default async function handler(req, res) {
  const id = String(req.query?.o || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).end();
  const { data: order } = await supabase
    .from('orders')
    .select('pix_qr_code_base64, payment_method')
    .eq('id', id)
    .maybeSingle();
  const b64 = order?.payment_method === 'pix' ? order?.pix_qr_code_base64 : null;
  if (!b64) return res.status(404).end();
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  return res.status(200).send(Buffer.from(String(b64).replace(/^data:image\/\w+;base64,/, ''), 'base64'));
}
