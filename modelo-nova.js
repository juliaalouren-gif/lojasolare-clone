// Fotos do modelo novo da luminária no checkout e nas ofertas pós-compra —
// SÓ para quem comprou pela página luminaria-solar-de-parede-nova.html.
//
// A página nova manda "model=nova" no link do checkout. Sem essa marca este
// arquivo não faz nada: o checkout e as ofertas continuam exatamente como
// sempre foram para o resto da loja.
(function () {
  try {
    var KEY = 'solare_modelo_nova';
    var VALIDADE = 3 * 24 * 60 * 60 * 1000; // ofertas pós-compra por e-mail chegam depois
    var modelo = new URLSearchParams(location.search).get('model');
    var noCheckout = /\/checkout(\.html)?$/.test(location.pathname);

    if (modelo === 'nova') {
      localStorage.setItem(KEY, String(Date.now()));
    } else if (noCheckout) {
      // Checkout sem a marca = compra pela página normal: esquece a marca antiga.
      localStorage.removeItem(KEY);
      return;
    }

    var marcadoEm = Number(localStorage.getItem(KEY) || 0);
    if (modelo !== 'nova' && !(marcadoEm && Date.now() - marcadoEm < VALIDADE)) return;

    var MAP = {
      'luminaria-warm': 'lum-nova-3',
      'luminaria-white': 'lum-nova-9',
      'luminaria-info': 'lum-nova-4',
      'luminaria-ip65': 'lum-nova-5',
      'luminaria-instalacao': 'lum-nova-2',
      'luminaria-escada': 'lum-nova-1',
      'luminaria-colagem': 'lum-nova-8',
      'luminaria-garden': 'lum-nova-7'
    };

    function corrigir(img) {
      var src = img.getAttribute('src');
      if (!src) return;
      var arquivo = src.split('/').pop().split('?')[0];
      var base = arquivo.replace(/(-thumb)?\.jpg$/, '');
      if (!MAP[base]) return;
      var novo = src.replace(base, MAP[base]);
      if (novo !== src) img.setAttribute('src', novo);
    }

    function varrer(raiz) {
      if (raiz.tagName === 'IMG') corrigir(raiz);
      if (raiz.querySelectorAll) raiz.querySelectorAll('img').forEach(corrigir);
    }

    varrer(document.body || document.documentElement);
    new MutationObserver(function (mudancas) {
      mudancas.forEach(function (m) {
        if (m.type === 'attributes') return corrigir(m.target);
        m.addedNodes.forEach(function (n) { if (n.nodeType === 1) varrer(n); });
      });
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
  } catch (e) {
    // Nunca pode atrapalhar o checkout: qualquer erro aqui é ignorado.
  }
})();
