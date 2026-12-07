'use strict';
// Recompra: un cliente con el pedido anterior terminado vuelve a querer comprar
// y el chat pasa a "recomprando" para que el negocio lo vea.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stageForRepurchase } = require('../src/stageRules');
const { STAGES } = require('../src/classifier');

const chat = (stage, text) => ({ stage, history: [{ role: 'assistant', content: 'hola' }, { role: 'user', content: text }] });

test('recomprando existe como etapa', () => {
  assert.ok(STAGES.includes('recomprando'));
});

test('entregado + la IA ve intencion de compra -> recomprando', () => {
  assert.equal(stageForRepurchase(chat('entregado', 'hola'), 'negociando'), 'recomprando');
  assert.equal(stageForRepurchase(chat('devolucion', 'hola'), 'interesado'), 'recomprando');
});

test('entregado + el cliente pide otro aunque la IA no lo note -> recomprando', () => {
  assert.equal(stageForRepurchase(chat('entregado', 'Quiero otro frasco por favor'), 'entregado'), 'recomprando');
  assert.equal(stageForRepurchase(chat('entregado', 'quisiera volver a comprar'), 'entregado'), 'recomprando');
  assert.equal(stageForRepurchase(chat('entregado', 'Me lo pueden enviar otra vez? quiero pedir'), 'entregado'), 'recomprando');
});

test('un gracias o una duda de uso no es recompra', () => {
  assert.equal(stageForRepurchase(chat('entregado', 'Gracias, ya lo retire'), 'entregado'), null);
  assert.equal(stageForRepurchase(chat('entregado', 'como se toma?'), 'entregado'), null);
});

test('solo aplica si el pedido anterior termino', () => {
  assert.equal(stageForRepurchase(chat('en_camino', 'quiero otro frasco'), 'negociando'), null);
  assert.equal(stageForRepurchase(chat('negociando', 'quiero otro frasco'), 'negociando'), null);
});

test('DroPanas: un estado del pedido anterior no saca al chat de recomprando', async () => {
  const auto = require('../src/dropanasAuto');
  const updates = [];
  const session = { phone: '584120000077', stage: 'recomprando', orderClosed: true, card: { guia: 'ABC77', dropanasId: '77' } };
  const result = await auto.processChanges(
    [{ key: 'k77', order: { dropanasId: '77', guia: 'ABC77', telefono: '04120000077', estadoPedido: 'Entregado', carrier: 'tealca' } }],
    {
      env: { DROPANAS_AUTO_SEND_ENABLED: 'true' },
      matchRows: (rows) => rows,
      listSessions: () => [session],
      getSession: () => session,
      updateSession: (_p, patch) => { updates.push(patch); },
      maybeNotifyDelivered: async () => ({ sent: true }),
    }
  );
  assert.equal(result.results[0].reason, 'ya_finalizado');
  assert.equal(updates.filter((u) => u.stage).length, 0);
});
