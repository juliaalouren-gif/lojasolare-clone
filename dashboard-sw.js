// Service worker do app do Dashboard (instalável no celular).
// Registrado com scope "/dashboard" — só controla o dashboard, nunca as
// páginas da loja. Não guarda nada em cache: o painel sempre busca os dados
// ao vivo; sem internet, mostra um aviso em vez da tela de erro do navegador.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return; // dados e arquivos: direto da rede

  event.respondWith(
    fetch(event.request).catch(() => new Response(
      '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>Sem conexão</title></head>' +
      '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
      'background:#0d2118;color:#fff;font-family:-apple-system,sans-serif;text-align:center;padding:24px">' +
      '<div><div style="font-size:48px">☀</div><h2>Sem conexão com a internet</h2>' +
      '<p style="opacity:.8">Confira sua conexão e toque em tentar de novo.</p>' +
      '<button onclick="location.reload()" style="margin-top:12px;padding:12px 24px;border:0;' +
      'border-radius:10px;background:#16a34a;color:#fff;font-weight:700;font-size:15px">Tentar de novo</button>' +
      '</div></body></html>',
      { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    ))
  );
});
