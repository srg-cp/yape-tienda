'use strict';
(async function () {
  const $ = (id) => document.getElementById(id);
  const token = location.pathname.split('/').pop();
  let cfg = {};
  let order = null;
  let clockOffset = 0;
  let waitingSince = null;

  try { cfg = await api('GET', '/api/config'); } catch (_) { /* */ }
  if (cfg.storeName) { $('storeName').textContent = cfg.storeName; document.title = `Pedido · ${cfg.storeName}`; }
  if (cfg.qrUrl) { $('qr').src = cfg.qrUrl; $('qr').hidden = false; }
  if (cfg.yapePhone) {
    $('yapeTo').innerHTML = `Yape al <b>${esc(cfg.yapePhone)}</b>${cfg.yapeHolder ? ` · ${esc(cfg.yapeHolder)}` : ''}`;
    $('copyPhone').hidden = false;
  }
  if (!cfg.yapePhone && !cfg.qrUrl) {
    $('yapeTo').innerHTML = '<span class="notice">La tienda aún no configuró su número de Yape. Contáctanos antes de pagar.</span>';
  }
  if (cfg.supportWhatsapp) {
    $('waLine').hidden = false;
    $('waLine').innerHTML = `También puedes escribirnos por <a target="_blank" rel="noopener" href="https://wa.me/${encodeURIComponent(cfg.supportWhatsapp)}?text=${encodeURIComponent('Hola, tengo un problema con mi pedido ' + location.href)}">WhatsApp</a>.`;
  }

  function copy(text, btn) {
    const done = () => { const t = btn.textContent; btn.textContent = '¡Copiado!'; setTimeout(() => (btn.textContent = t), 1500); };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done).catch(() => prompt('Copia:', text));
    else prompt('Copia:', text);
  }
  $('copyAmount').onclick = () => copy((order.amountCents / 100).toFixed(2), $('copyAmount'));
  $('copyPhone').onclick = () => copy(cfg.yapePhone, $('copyPhone'));
  $('toggleDiff').onclick = () => { $('diffBox').hidden = !$('diffBox').hidden; };
  $('openSupport').onclick = () => { $('supForm').hidden = !$('supForm').hidden; };

  function show(view) {
    for (const v of ['vPaid', 'vClosed', 'vPay']) $(v).hidden = v !== view;
  }

  function render() {
    const o = order;
    $('orderNo').textContent = `Pedido #${o.number}`;
    const now = Date.now() + clockOffset;
    const grace = new Date(o.graceUntil).getTime();

    if (o.status === 'paid' || o.status === 'delivered') {
      show('vPaid');
      $('vSupport').hidden = true;
      $('paidMsg').textContent = o.status === 'delivered'
        ? 'Tu pedido fue entregado. ¡Gracias por tu compra!'
        : `Recibimos ${soles(o.paidAmountCents)}. Tu pedido ya está en preparación.`;
      return;
    }
    $('vSupport').hidden = false;
    if (o.status === 'cancelled') {
      show('vClosed'); $('closedTitle').textContent = 'Pedido cancelado'; $('closedMsg').textContent = 'Si pagaste, contáctanos por soporte.';
    } else if (now > grace) {
      show('vClosed'); $('closedTitle').textContent = 'Pedido vencido';
      $('closedMsg').textContent = 'El plazo para confirmar terminó. Si ya pagaste, envía tu caso a soporte y lo revisaremos.';
      $('supForm').hidden = false;
    } else {
      show('vPay');
      const s = (o.amountCents / 100).toFixed(2);
      const [ent, dec] = s.split('.');
      $('amount').innerHTML = `S/ ${ent}.<span class="cents">${dec}</span>`;
      $('prodLine').textContent = `${o.product} × ${o.quantity}`;
      $('listPrice').textContent = soles(o.listPriceCents);
      $('discount').textContent = '− ' + soles(o.discountCents);
      $('total').textContent = soles(o.amountCents);
      if (o.codeSubmitted && !waitingSince) waitingSince = Date.now();
      if (o.attemptsLeft === 0) {
        $('codeBtn').disabled = true;
        $('codeMsg').textContent = 'Agotaste los intentos. Envía tu caso a soporte.';
        $('supForm').hidden = false;
      }
    }

    if (o.ticket) {
      const t = o.ticket;
      $('ticketState').hidden = false;
      $('ticketState').textContent = t.status === 'open'
        ? 'Tu solicitud está en revisión. Te confirmaremos apenas validemos el pago.'
        : t.status === 'rejected' ? `Solicitud revisada: ${t.resolution}` : 'Solicitud resuelta.';
    }
  }

  function tick() {
    if (!order) return;
    const now = Date.now() + clockOffset;
    const left = Math.max(0, new Date(order.expiresAt).getTime() - now);
    const m = Math.floor(left / 60000), s = Math.floor((left % 60000) / 1000);
    $('timer').textContent = left > 0 ? `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : 'vencido (si ya pagaste, igual ingresa tu código)';
    if (waitingSince && order.status !== 'paid') {
      const secs = Math.round((Date.now() - waitingSince) / 1000);
      $('codeMsg').textContent = secs < 90
        ? '⏳ Esperando la confirmación del pago… (normalmente unos segundos)'
        : 'Aún no recibimos un pago con ese código y monto. Revisa el código, o si pagaste otro monto, indícalo arriba. También puedes escribir a soporte.';
      if (secs >= 90) $('vSupport').hidden = false;
    }
  }

  async function load() {
    try {
      const o = await api('GET', `/api/orders/${token}`);
      clockOffset = new Date(o.serverTime).getTime() - Date.now();
      order = o;
      render();
    } catch (e) {
      if (e.status === 404) { document.querySelector('.order').innerHTML = '<div class="panel">Pedido no encontrado.</div>'; return false; }
    }
    return true;
  }

  $('codeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('codeErr').hidden = true;
    const body = { code: $('code').value.trim() };
    if (!$('diffBox').hidden && $('paidAmount').value.trim()) body.paidAmount = $('paidAmount').value.trim();
    $('codeBtn').disabled = true;
    try {
      const r = await api('POST', `/api/orders/${token}/code`, body);
      waitingSince = Date.now();
      if (r.result === 'locked') { $('codeErr').textContent = 'Agotaste los intentos. Envía tu caso a soporte.'; $('codeErr').hidden = false; $('supForm').hidden = false; }
      else if (r.result === 'too_late') { $('codeErr').textContent = 'El plazo terminó. Envía tu caso a soporte.'; $('codeErr').hidden = false; $('supForm').hidden = false; }
      else if (r.result === 'ambiguous') { $('codeErr').textContent = 'No pudimos confirmar tu pago con seguridad. Envía tu caso a soporte.'; $('codeErr').hidden = false; $('supForm').hidden = false; }
      await load();
    } catch (err) {
      $('codeErr').textContent = err.message; $('codeErr').hidden = false;
    } finally {
      if (order && order.attemptsLeft > 0) $('codeBtn').disabled = false;
      tick();
    }
  });

  $('supForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('supErr').hidden = true;
    $('supBtn').disabled = true;
    try {
      const r = await api('POST', `/api/orders/${token}/support`, {
        code: $('sCode').value.trim(), paidAmount: $('sAmount').value.trim(), payerName: $('sPayer').value,
        approxTime: $('sTime').value, contact: $('sContact').value, message: $('sMsg').value,
      });
      $('supForm').hidden = true;
      if (r.result !== 'paid') { $('ticketState').hidden = false; $('ticketState').textContent = 'Recibimos tu solicitud. Te confirmaremos apenas validemos el pago.'; }
      await load();
    } catch (err) {
      $('supErr').textContent = err.message; $('supErr').hidden = false;
    } finally { $('supBtn').disabled = false; }
  });

  if (await load()) {
    setInterval(tick, 1000);
    tick();
    setInterval(() => { if (order && !['paid', 'delivered', 'cancelled'].includes(order.status)) load(); }, 3000);
  }
})();
