'use strict';
(async function () {
  const $ = (id) => document.getElementById(id);
  let cfg = {};
  let current = null;

  try {
    cfg = await api('GET', '/api/config');
    document.title = cfg.storeName;
    $('storeName').textContent = cfg.storeName;
    const ps = $('payStatus');
    if (cfg.paymentsAvailable) { ps.className = 'pill ok'; ps.innerHTML = '<span class="dot"></span> Yape disponible'; }
    else { ps.className = 'pill bad'; ps.innerHTML = '<span class="dot"></span> Yape no disponible'; $('offline').hidden = false; }
  } catch (_) { /* sigue */ }

  const products = await api('GET', '/api/products');
  $('grid').innerHTML = products.map((p) => `
    <article class="product">
      <div class="img">${p.image_url ? `<img src="${esc(p.image_url)}" alt="">` : ''}</div>
      <div class="body">
        <h3>${esc(p.name)}</h3>
        <p>${esc(p.description)}</p>
        <div class="row"><span class="price">${soles(p.price_cents)}</span><span class="spacer"></span>
          <button data-id="${p.id}" ${cfg.paymentsAvailable === false ? 'disabled' : ''}>Pedir</button></div>
      </div>
    </article>`).join('') || '<p>No hay productos todavía.</p>';

  $('grid').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-id]');
    if (!b) return;
    current = products.find((p) => String(p.id) === b.dataset.id);
    $('dlgTitle').textContent = current.name;
    $('dlgPrice').textContent = soles(current.price_cents);
    $('formError').hidden = true;
    try { $('cname').value = localStorage.getItem('cname') || ''; $('cphone').value = localStorage.getItem('cphone') || ''; } catch (_) { /* */ }
    $('dlg').showModal();
  });
  $('cancel').addEventListener('click', () => $('dlg').close());

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('submit');
    btn.disabled = true;
    $('formError').hidden = true;
    try {
      const order = await api('POST', '/api/orders', {
        productId: current.id,
        quantity: parseInt($('qty').value, 10) || 1,
        customerName: $('cname').value,
        customerPhone: $('cphone').value,
        customerNote: $('cnote').value,
      });
      try { localStorage.setItem('cname', $('cname').value); localStorage.setItem('cphone', $('cphone').value); } catch (_) { /* */ }
      location.href = `/pedido/${order.token}`;
    } catch (err) {
      $('formError').textContent = err.message;
      $('formError').hidden = false;
      btn.disabled = false;
    }
  });
})();
