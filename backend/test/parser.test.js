'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseYapeNotification, parseAmountToCents } = require('../src/parser');

test('montos', () => {
  assert.equal(parseAmountToCents('29.87'), 2987);
  assert.equal(parseAmountToCents('29.87.'), 2987);
  assert.equal(parseAmountToCents('29,87'), 2987);
  assert.equal(parseAmountToCents('29'), 2900);
  assert.equal(parseAmountToCents('29.9'), 2990);
  assert.equal(parseAmountToCents('1,250.50'), 125050);
  assert.equal(parseAmountToCents('1.250,50'), 125050);
  assert.equal(parseAmountToCents('1,250'), 125000);
  assert.equal(parseAmountToCents('abc'), null);
});

test('formato con código de seguridad', () => {
  const r = parseYapeNotification({
    title: 'Confirmación de Pago',
    text: 'Yape! JUAN PEREZ te envió un pago por S/ 29.87. El cód. de seguridad es: 427',
  });
  assert.deepEqual(r, { amountCents: 2987, senderName: 'JUAN PEREZ', securityCode: '427' });
});

test('formato antiguo sin código', () => {
  const r = parseYapeNotification({ title: 'Yape', text: 'Juan P. te envió un pago por S/ 10' });
  assert.deepEqual(r, { amountCents: 1000, senderName: 'Juan P.', securityCode: null });
});

test('código en bigText y variante "código de seguridad"', () => {
  const r = parseYapeNotification({
    title: 'Confirmación de Pago',
    text: 'Yape! María L. te envió un pago por S/ 45.88',
    bigText: 'Yape! María L. te envió un pago por S/ 45.88. Código de seguridad: 031',
  });
  assert.deepEqual(r, { amountCents: 4588, senderName: 'María L.', securityCode: '031' });
});

test('variante "te yapeó"', () => {
  const r = parseYapeNotification({ text: 'Ana R. te yapeó S/ 5.50' });
  assert.equal(r.amountCents, 550);
});

test('no es un pago recibido', () => {
  assert.equal(parseYapeNotification({ title: 'Yape', text: 'Yapeaste S/ 20 a Pedro' }), null);
  assert.equal(parseYapeNotification({ title: 'Promo', text: 'Gana premios con Yape' }), null);
});
