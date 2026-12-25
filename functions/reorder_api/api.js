'use strict';

const { createHash, timingSafeEqual } = require('crypto');
const { setTimeout: sleep } = require('timers/promises');
const { makeInventory } = require('./shared/inventory');
const { readList, confirmOrder, lookAgain } = require('./shared/reorder');
const { readSettings } = require('./shared/settings');
const { openStore } = require('./shared/store');

const answer = (status, body, headers) => ({ status, body, headers });
const STATUS = { not_found: 404, bad_lines: 400, old_list: 409, outdated: 409, off: 409 };

function isAllowed(key, wanted) {
  if (!/^[0-9a-f]{64}$/.test(wanted || '')) throw new Error('PAGE_KEY_HASH is not set correctly');
  return typeof key === 'string' && timingSafeEqual(createHash('sha256').update(key).digest(), Buffer.from(wanted, 'hex'));
}

const toJson = (line) => ({
  item_id: line.itemId, name: line.name, sku: line.sku, unit: line.unit, stock: line.stock, reorder_level: line.reorderLevel,
  sold: line.sold, on_order: line.onOrder, quantity: line.quantity, ...(line.reason && { reason: line.reason })
});

// The two calls about one list. Both name the run, so nobody confirms a list that is not the newest one any more.
const aboutOneList = (work) => async ({ json, settings, store, connectionHeaders, now }) => {
  const { run_id: runId, list_no: listNo, lines } = json;
  if (typeof runId !== 'string' || !Number.isSafeInteger(listNo) || listNo < 1) return answer(400, { error: 'bad_input' });
  const inventory = makeInventory({ settings, authHeaders: await connectionHeaders(settings.connection), sleep, gapMs: 0, timeoutMs: 15 * 1000 });
  const outcome = await work({ runId, listNo, lines }, { store, inventory, settings, now });
  return outcome.status in STATUS ? answer(STATUS[outcome.status], { error: outcome.status }) : answer(200, outcome);
};

const routes = {
  'GET /list': async ({ settings, store, now }) => {
    const list = await readList({ store, settings, now });
    return answer(200, {
      ...list, can_create_orders: settings.createOrders, sales_days: settings.salesDays, cover_days: settings.coverDays,
      lists: list.lists.map((one) => ({ ...one, lines: one.lines.map(toJson) })), other: list.other.map(toJson)
    });
  },
  'POST /orders': aboutOneList(confirmOrder),
  'POST /orders/look': aboutOneList(lookAgain)
};

async function handle({ req, method, path, body, env, now }) {
  const known = Object.keys(routes).filter((route) => route.endsWith(` ${path}`));
  if (!known.length) return answer(404, { error: 'not_found' });
  if (!known.includes(`${method} ${path}`)) return answer(405, { error: 'method_not_allowed' }, { Allow: known[0].split(' ')[0] });
  if (!isAllowed(req.headers['x-api-key'], env.PAGE_KEY_HASH)) return answer(401, { error: 'wrong_key' });
  let json = {};
  if (method === 'POST') { try { json = JSON.parse(body) ?? {}; } catch { return answer(400, { error: 'not_json' }); } }
  return routes[`${method} ${path}`]({ json, settings: readSettings(env), now, ...await openStore(req) });
}

module.exports = { handle };
