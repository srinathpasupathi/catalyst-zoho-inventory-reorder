'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const { inspect } = require('util');
const { setup } = require('./setup');
const job = require('../functions/reorder_job');
const { openStore } = require('../functions/reorder_job/shared/store');
const { makeInventory } = require('../functions/reorder_job/shared/inventory');
const { readSettings } = require('../functions/reorder_job/shared/settings');
const { runDaily, readList, confirmOrder, lookAgain, suggest, dayIn, LOST_MS, RUN_LIMIT_MS, KEEP_MS } = require('../functions/reorder_job/shared/reorder');

const MORNING = Date.parse('2027-01-20T06:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
let app, store, clock, logged;
before(async () => {
  console.log = () => {};
  console.error = (...args) => logged.push(args.map((arg) => inspect(arg, { depth: 9 })).join(' '));
  app = await setup();
  ({ store } = await openStore({ catalystHeaders: app.fake.catalystHeaders }));
});
after(() => app.stop());
beforeEach(() => {
  app.reset();
  logged = [];
  clock = MORNING;
});

const deps = (more = {}) => {
  const settings = readSettings(process.env);
  return {
    store, settings, now: () => clock, log: (...args) => logged.push(inspect(args, { depth: 9 })),
    inventory: makeInventory({ settings, authHeaders: {}, sleep, gapMs: 0, timeoutMs: 1000, ...more })
  };
};
const run = (more) => runDaily(deps(more));
const table = (name) => app.fake.tables[name];
const posts = () => app.inv.calls.filter((call) => call.method === 'POST');
const together = (count, work) => Promise.all(Array.from({ length: count }, (_, i) => work(i)));
const nothingShown = async () => {
  assert.equal(table('ReorderRuns').length, 0);
  assert.equal((await readList(deps())).run, null);
};
// What the page sends for a list as it is shown.
async function wish(no = 1) {
  const list = await readList(deps());
  return { runId: list.run.id, listNo: no, lines: list.lists[no - 1].lines.map((l) => ({ item_id: l.itemId, quantity: l.quantity })) };
}
const runJob = () => new Promise((resolve) => {
  job({}, { catalystHeaders: app.fake.catalystHeaders, closeWithSuccess: () => resolve('success'), closeWithFailure: () => resolve('failure') });
});

test('the suggestion covers the days ahead, and is always enough to be above the reorder level', () => {
  const at = (item) => suggest({ stock: 5, reorderLevel: 5, sold: 0, onOrder: 0, ...item }, { salesDays: 30, coverDays: 15 });
  assert.equal(at({}), 1);
  assert.equal(at({ sold: 60 }), 30);
  assert.equal(at({ sold: 60, stock: -3 }), 38);
  assert.equal(at({ sold: 60, onOrder: 12 }), 18);
  assert.equal(at({ sold: 60, onOrder: 30 }), 0);
  assert.equal(at({ sold: 61 }), 31); // 30.5 is rounded up
  assert.equal(at({ stock: 0.3, reorderLevel: 0.3, onOrder: 0.1, sold: 2.2 }), 1); // no extra piece from 0.1 + 0.2
});

test('items at or below the level are listed by supplier, and the others are not', async () => {
  const a = app.addItem({ stock: 5 });
  const b = app.addItem({ stock: 0, vendor_id: '4815000000055002', vendor_name: 'Another Supplier' });
  app.addItem({ stock: 5.01 });
  app.addItem({ stock: 0, status: 'inactive' });
  app.addItem({ stock: 0, item_type: 'sales' });
  app.addItem({ stock: 0, reorder_level: '' });
  app.addSale(a, 60);
  const counts = await run();
  assert.deepEqual([counts.items, counts.watched, counts.lines, counts.lists], [6, 3, 2, 2]);
  const { lists, other, run: shown, today } = await readList(deps());
  assert.deepEqual(lists.map((l) => [l.no, l.supplier, l.lines.map((line) => [line.itemId, line.stock, line.sold, line.quantity])]), [
    [1, 'Another Supplier', [[b.item_id, 0, 0, 6]]], [2, 'Example Supplies', [[a.item_id, 5, 60, 60]]]
  ]);
  assert.deepEqual([other, shown.day, today], [[], '2027-01-20', '2027-01-20']);
  assert.ok(app.inv.calls.every((call) => call.method === 'GET')); // the job never writes to Zoho Inventory
});

test('items without a supplier or a stock figure are shown on their own, and never ordered', async () => {
  const lonely = app.addItem({ vendor_id: '', vendor_name: '' });
  const odd = app.addItem({ locations: [{ location_id: '1', status: 'active', location_actual_available_stock: '' }] });
  await run();
  const { lists, other } = await readList(deps());
  assert.equal(lists.length, 0);
  assert.deepEqual(other.map((l) => [l.itemId, l.reason, l.quantity, l.stock]), [[lonely.item_id, 'no_supplier', 4, 2], [odd.item_id, 'no_stock_figure', 0, null]]);
});

test('stock is the sum of the active locations, or the figure of the item, in the field from the settings', async () => {
  const place = (stock, status = 'active') => ({ status, location_actual_available_stock: stock, location_stock_on_hand: 50 });
  app.addItem({ locations: [place('1.1'), place('2.2'), place('100', 'inactive')] });
  app.addItem({ locations: undefined, actual_available_stock: 4, stock_on_hand: 60 });
  await run();
  assert.deepEqual((await readList(deps())).lists[0].lines.map((l) => l.stock), [3.3, 4]);
  process.env.STOCK_FIELD = 'stock_on_hand';
  clock += DAY_MS;
  assert.equal((await run()).lines, 0);
});

test('only real sales in the window count, from orders or from invoices', async () => {
  const item = app.addItem();
  for (const order_status of ['draft', 'void', 'Pending Approval', 'drop_shipped']) app.addSale(item, 1000, { order_status });
  app.addSale(item, 1000, { date: '2026-12-20' });
  app.addSale(item, 3, { date: '2026-12-21' });
  app.addSale(item, 4, { order_status: 'invoiced' });
  app.addSale(item, 9, { salesorder_id: undefined, invoice_id: '4815000000099001', status: 'paid', order_status: undefined });
  await run();
  assert.equal((await readList(deps())).lists[0].lines[0].sold, 7);
  process.env.SALES_FROM = 'invoices';
  clock += DAY_MS;
  await run();
  assert.equal((await readList(deps())).lists[0].lines[0].sold, 9);
});

test('what is on order and not received is taken off', async () => {
  const item = app.addItem({ stock: 0 }); // 6 are missing
  app.addOrder(item, 10, { received: 8, status: 'Partially_Received' });
  app.addOrder(item, 1, { status: 'draft' });
  for (const status of ['closed', 'received', 'billed', 'cancelled']) app.addOrder(item, 100, { status });
  app.addOrder(item, 100, { is_drop_shipment: true });
  await run();
  const [line] = (await readList(deps())).lists[0].lines;
  assert.deepEqual([line.onOrder, line.quantity], [3, 3]);
  app.addOrder(item, 3);
  clock += DAY_MS;
  await run();
  assert.deepEqual((await readList(deps())).other.map((l) => [l.reason, l.onOrder, l.quantity]), [['on_order', 6, 0]]);
});

test('all pages are read, also of the sales, and saved lines are read back in full', async () => {
  app.inv.pageSize = 4;
  const items = Array.from({ length: 320 }, () => app.addItem());
  for (let i = 0; i < 7; i++) app.addSale(items[0], 1);
  const counts = await run();
  assert.deepEqual([counts.items, counts.lines], [320, 320]);
  const { lists } = await readList(deps());
  assert.equal(new Set(lists[0].lines.map((l) => l.itemId)).size, 320);
  assert.equal(lists[0].lines.find((l) => l.itemId === items[0].item_id).sold, 7);
});

test('an incomplete read makes no list at all', async (t) => {
  const breaks = {
    'the second page fails': (call) => (call.url.searchParams.get('page') === '2' ? [500, 'oops'] : undefined),
    'the second page is lost': (call) => (call.url.searchParams.get('page') === '2' ? 'drop' : undefined),
    'a list does not say if there is more': (call, [, json]) => { delete json.page_context; },
    'an empty page says there is more': (call, [, json]) => { if (call.path === '/items') Object.assign(json, { items: [], page_context: { has_more_page: true } }); },
    'items move between two pages': (call, [, json]) => { if (call.path === '/items' && call.url.searchParams.get('page') === '2') json.items = [app.inv.items[2]]; },
    'the details of one item are missing': (call, [, json]) => { if (call.path === '/itemdetails') json.items.pop(); },
    'a sale has no quantity': (call, [, json]) => { for (const sale of json.salesorders || []) delete sale.item_quantity; },
    'an ID has lost its last digits': (call, [, json]) => { if (call.path === '/items') json.items[0].item_id = 460000000028000123; },
    'an error comes with status 200': () => [200, { code: 1002, message: 'x' }],
    'the login is refused': (call) => (call.path.startsWith('/items/transactions') ? [401, { code: 57 }] : undefined),
    'the daily limit is reached': (call) => (call.path.startsWith('/items/transactions/purchase') ? [429, { code: 45 }] : undefined)
  };
  for (const [name, breakIt] of Object.entries(breaks)) {
    await t.test(name, async () => {
      app.reset();
      app.inv.pageSize = 3;
      for (let i = 0; i < 5; i++) app.addSale(app.addItem(), 1);
      app.inv.after = breakIt;
      await assert.rejects(run(), name.startsWith('items move') ? { reason: 'inventory_list_moved' } : undefined);
      await nothingShown();
      app.inv.after = null;
      assert.equal((await run()).lines, 5); // the same day can be tried again
    });
  }
});

test('a run that takes too long, or cannot save everything, shows nothing', async () => {
  for (let i = 0; i < 3; i++) app.addItem();
  app.inv.after = () => { clock += RUN_LIMIT_MS / 3; };
  await assert.rejects(run(), /No list was made/);
  await nothingShown();
  app.inv.after = null;
  clock = MORNING;
  app.fake.after = (call) => { if (call.method === 'POST' && call.path === '/table/ReorderLines/row') table('ReorderLines').pop(); };
  await assert.rejects(run(), /Not all lines were saved/);
  await nothingShown();
});

test('a saved list that has lost a line is not shown as complete', async () => {
  app.addItem();
  app.addItem();
  await run();
  const wanted = await wish();
  table('ReorderLines').pop();
  await assert.rejects(readList(deps()), /not complete/);
  await assert.rejects(confirmOrder(wanted, deps()), /not complete/);
  assert.equal(posts().length, 0);
});

test('a second run on the same day changes nothing, the next day makes a new list', async () => {
  app.addItem();
  assert.equal((await run()).made, true);
  const first = await readList(deps());
  app.addItem();
  clock += 60 * 60 * 1000;
  app.inv.calls.length = 0;
  assert.equal((await run()).made, false);
  assert.equal(app.inv.calls.length, 0);
  assert.deepEqual(await readList(deps()), first);
  clock = MORNING + DAY_MS;
  assert.equal((await run()).lines, 2);
  assert.equal((await readList(deps())).run.day, '2027-01-21');
});

test('jobs that overlap make one list, and the others clean up after themselves', async () => {
  app.addItem();
  app.addItem();
  const results = await together(8, () => run());
  assert.equal(results.filter((r) => r.made).length, 1);
  assert.equal(table('ReorderRuns').length, 1);
  assert.equal(table('ReorderLines').length, 2);
  assert.equal((await readList(deps())).lists[0].lines.length, 2);
});

test('answers that Catalyst loses do not double or break a list', async () => {
  app.addItem();
  const lostOnce = new Set();
  app.fake.after = (call) => {
    if (call.method !== 'POST' || !call.path.startsWith('/table/') || lostOnce.has(call.path)) return undefined;
    lostOnce.add(call.path);
    return 'drop';
  };
  assert.equal((await run()).made, true);
  const wanted = await wish();
  assert.equal((await confirmOrder(wanted, deps())).status, 'created');
  assert.equal(lostOnce.size, 3);
  assert.deepEqual([table('ReorderRuns').length, table('ReorderLines').length, app.inv.orders.length], [1, 1, 1]);
});

test('confirming creates one draft with the quantities of the person', async () => {
  const [a, b, c] = [app.addItem(), app.addItem(), app.addItem()];
  await run();
  const wanted = await wish();
  wanted.lines = [{ item_id: a.item_id, quantity: 12.5 }, { item_id: c.item_id, quantity: 1 }];
  assert.deepEqual(await confirmOrder(wanted, deps()), { status: 'created', note: '', number: 'RO-20270120-1' });
  const [order] = app.inv.orders;
  assert.deepEqual([order.vendor_id, order.date, order.reference_number, order.status], [a.vendor_id, '2027-01-20', 'RO-20270120-1', 'draft']);
  assert.deepEqual(order.line_items.map((l) => [l.item_id, l.quantity]), [[a.item_id, 12.5], [c.item_id, 1]]);
  assert.ok(!order.line_items.some((l) => l.item_id === b.item_id));
  assert.equal((await readList(deps())).lists[0].order.status, 'created');
  // The next morning the draft counts as on order.
  clock += DAY_MS;
  await run();
  assert.deepEqual((await readList(deps())).other.map((l) => [l.itemId, l.reason]), [[a.item_id, 'on_order']]);
});

test('confirming again, or 20 times at once, creates one order', async () => {
  app.addItem();
  await run();
  const wanted = await wish();
  const results = await together(20, () => confirmOrder(wanted, deps()));
  assert.equal(posts().length, 1);
  assert.ok(results.every((r) => ['created', 'creating'].includes(r.status)));
  assert.equal((await confirmOrder(wanted, deps())).status, 'created');
  assert.equal(posts().length, 1);
});

test('if the one with the claim is refused, the others hear that nothing was created', async () => {
  app.addItem();
  await run();
  const wanted = await wish();
  // The second one loses the claim, and the first one gives it back before the second one can look, at two places.
  for (const lookups of [0, 1]) {
    await store.claimOrder({ key: '20270120-1', token: 'other', run: wanted.runId, vendorId: '4815000000055001', now: clock });
    let seen = 0;
    app.fake.before = (call) => {
      if (call.path === '/query' && /FROM ReorderOrders WHERE order_key/.test(call.raw) && seen++ === lookups) table('ReorderOrders').length = 0;
    };
    assert.deepEqual(await confirmOrder(wanted, deps()), { status: 'failed', note: 'another_try_failed', number: 'RO-20270120-1' });
    app.fake.before = null;
  }
  assert.equal(posts().length, 0);
  assert.equal((await confirmOrder(wanted, deps())).status, 'created');
});

test('an order is also found by its reference number, if its order number was changed', async () => {
  app.addItem();
  await run();
  const wanted = await wish();
  // Zoho Inventory gave it the next number of its own series. The answer does not fit then, so it is looked up.
  app.inv.after = (call, [, json]) => {
    if (call.method !== 'POST') return;
    app.inv.orders[0].purchaseorder_number = 'PO-00077';
    json.purchaseorder.purchaseorder_number = 'PO-00077';
  };
  assert.equal((await confirmOrder(wanted, deps())).status, 'check');
  assert.equal((await confirmOrder(wanted, deps())).status, 'created');
  assert.equal(table('ReorderOrders')[0].zoho_order_id, app.inv.orders[0].purchaseorder_id);
  assert.equal(posts().length, 1);
});

test('when the answer is lost, the order is looked up and never sent again', async () => {
  app.addItem();
  await run();
  const wanted = await wish();
  app.inv.after = (call) => (call.method === 'POST' ? 'drop' : undefined);
  assert.deepEqual(await confirmOrder(wanted, deps()), { status: 'check', note: 'inventory_no_answer', number: 'RO-20270120-1' });
  assert.equal(app.inv.orders.length, 1);
  assert.equal((await confirmOrder(wanted, deps())).status, 'created'); // found by its number
  assert.equal(posts().length, 1);
  assert.equal(table('ReorderOrders')[0].status, 'created');
  assert.equal(table('ReorderOrders')[0].zoho_order_id, app.inv.orders[0].purchaseorder_id);
});

test('an order that did not arrive stays open for a person, and is found if it shows up later', async () => {
  app.addItem();
  await run();
  const wanted = await wish();
  app.inv.before = (call) => (call.method === 'POST' ? [502, 'bad gateway'] : undefined);
  assert.equal((await confirmOrder(wanted, deps())).status, 'check');
  app.inv.before = null;
  assert.deepEqual(await confirmOrder(wanted, deps()), { status: 'check', note: 'not_found', number: 'RO-20270120-1' });
  // An incomplete look must not say "not found".
  app.inv.after = (call, [, json]) => { if (call.path === '/purchaseorders') delete json.page_context; };
  table('ReorderOrders')[0].note = 'before';
  await assert.rejects(lookAgain(wanted, deps()), { reason: 'inventory_no_page_info' });
  assert.equal(table('ReorderOrders')[0].note, 'before');
  app.inv.after = null;
  app.inv.orders.push({ purchaseorder_id: '4815000000099999', purchaseorder_number: 'RO-20270120-1', status: 'draft', line_items: [] });
  assert.equal((await lookAgain(wanted, deps())).status, 'created');
  assert.equal(posts().length, 1);
});

test('a function that stops while creating is noticed after a while, by the job too', async () => {
  app.addItem();
  await run();
  const wanted = await wish();
  await store.claimOrder({ key: '20270120-1', token: 'gone', run: wanted.runId, vendorId: '4815000000055001', now: clock });
  assert.equal((await confirmOrder(wanted, deps())).status, 'creating');
  clock += LOST_MS;
  assert.equal((await run()).unclear, 1);
  assert.equal((await confirmOrder(wanted, deps())).status, 'check');
  assert.equal(posts().length, 0);
});

test('a refused order is not there, so it can be tried again', async () => {
  app.addItem();
  await run();
  const wanted = await wish();
  app.inv.before = (call) => (call.method === 'POST' ? [400, { code: 4, message: 'Example Person' }] : undefined);
  assert.deepEqual(await confirmOrder(wanted, deps()), { status: 'failed', note: 'inventory_refused_400_4', number: 'RO-20270120-1' });
  app.inv.before = (call) => (call.method === 'POST' ? [429, { code: 44 }] : undefined);
  await assert.rejects(confirmOrder(wanted, deps({ busyWaitMs: 1 })), { reason: 'inventory_http_429' });
  assert.equal(posts().length, 2);
  app.inv.before = null;
  assert.equal((await confirmOrder(wanted, deps())).status, 'created');
});

test('an order that is not a draft is pointed out', async () => {
  app.addItem();
  await run();
  app.inv.after = (call, [, json]) => { if (call.method === 'POST') json.purchaseorder.status = 'issued'; };
  assert.equal((await confirmOrder(await wish(), deps())).note, 'status_issued');
});

test('only the newest list can be confirmed, also when a new one appears in that moment', async () => {
  app.addItem();
  await run();
  const old = await wish();
  clock += DAY_MS;
  app.fake.after = async (call) => {
    if (call.method === 'POST' && call.path === '/table/ReorderOrders/row') { app.fake.after = null; await run(); }
  };
  assert.equal((await confirmOrder(old, deps())).status, 'old_list');
  assert.equal((await confirmOrder(old, deps())).status, 'old_list');
  assert.deepEqual([posts().length, table('ReorderOrders').length], [0, 0]);
  assert.equal((await confirmOrder(await wish(), deps())).status, 'created');
});

test('an order from an old list that the new run did not see blocks this supplier', async () => {
  app.addItem();
  app.addItem({ vendor_id: '4815000000055002', vendor_name: 'Another Supplier' });
  await run();
  const old = await wish(2);
  clock += DAY_MS;
  let pending;
  // Somebody confirms the old list when the new run has read the open orders already.
  app.fake.before = async (call) => {
    if (call.method === 'POST' && call.path === '/table/ReorderLines/row') { app.fake.before = null; clock += 1000; pending = await confirmOrder(old, deps()); }
  };
  await run();
  assert.equal(pending.status, 'created');
  assert.equal((await confirmOrder(await wish(2), deps())).status, 'outdated');
  assert.equal((await confirmOrder(await wish(1), deps())).status, 'created');
  assert.equal(posts().length, 2);
});

test('only what is on the list can be ordered', async () => {
  const item = app.addItem();
  const other = app.addItem({ vendor_id: '4815000000055002', vendor_name: 'Another Supplier' });
  const lonely = app.addItem({ vendor_id: '' });
  await run();
  const { runId } = await wish();
  const line = { item_id: item.item_id, quantity: 1 };
  for (const lines of [undefined, [], [{ item_id: other.item_id, quantity: 1 }], [{ item_id: lonely.item_id, quantity: 1 }], [line, line],
    [{ ...line, quantity: 0 }], [{ ...line, quantity: -1 }], [{ ...line, quantity: '5' }], [{ ...line, quantity: 1e10 }], [null]]) {
    assert.equal((await confirmOrder({ runId, listNo: 2, lines }, deps())).status, 'bad_lines');
  }
  assert.equal((await confirmOrder({ runId, listNo: 0, lines: [{ item_id: lonely.item_id, quantity: 1 }] }, deps())).status, 'not_found');
  process.env.CREATE_ORDERS = 'off';
  assert.equal((await confirmOrder({ runId, listNo: 2, lines: [line] }, deps())).status, 'off');
  assert.deepEqual([posts().length, table('ReorderOrders').length], [0, 0]);
});

test('a busy answer is waited out in the job, the daily limit is not', async () => {
  app.addItem();
  let busy = 2;
  app.inv.before = () => (busy-- > 0 ? [429, { code: 44 }] : undefined);
  assert.equal((await run({ busyWaitMs: 1 })).made, true);
  clock += DAY_MS;
  app.inv.calls.length = 0;
  app.inv.before = () => [429, { code: 45 }];
  await assert.rejects(run({ busyWaitMs: 1 }), { reason: 'inventory_http_429' });
  assert.equal(app.inv.calls.length, 1);
});

test('calls keep their distance, so that a minute has fewer than 100', async () => {
  let time = 0;
  const inventory = makeInventory({ settings: readSettings(process.env), authHeaders: {}, now: () => time, sleep: async (ms) => { time += ms; } });
  for (let i = 0; i < 5; i++) await inventory.listItems();
  assert.ok(time / 4 > 60 * 1000 / 100);
});

test('old lines are removed, the newest list stays', async () => {
  app.addItem();
  await run();
  clock += KEEP_MS + DAY_MS;
  await run();
  assert.equal(table('ReorderLines').length, 1);
  assert.equal((await readList(deps())).lists.length, 1);
});

test('settings: a missing or wrong one stops the function, and orders are off by default', () => {
  const { CREATE_ORDERS, ...env } = process.env;
  assert.equal(readSettings(env).createOrders, false);
  for (const wrong of [{ CREATE_ORDERS: 'yes' }, { STOCK_FIELD: 'stock' }, { SALES_DAYS: '0' }, { COVER_DAYS: '-1' }, { BUSINESS_TIME_ZONE: 'Berlin' }, { INVENTORY_ORGANIZATION_ID: 'replace-me' },
    { INVENTORY_CONNECTION: 'inventory' }, { INVENTORY_API_URL: 'https://www.zohoapis.eu' }, { INVENTORY_CONNECTION: 'inventory', INVENTORY_API_URL: 'https://www.zohoapis.eu.example.com' }]) {
    assert.throws(() => readSettings({ ...env, ...wrong }), inspect(wrong));
  }
  assert.equal(readSettings({ ...env, INVENTORY_API_URL: 'https://www.zohoapis.eu/', INVENTORY_CONNECTION: 'inventory' }).apiUrl, 'https://www.zohoapis.eu');
});

test('the day is the day of the business', () => {
  const ms = Date.parse('2027-01-19T23:30:00Z');
  assert.equal(dayIn('Europe/Berlin', ms), '2027-01-20');
  assert.equal(dayIn('America/New_York', ms), '2027-01-19');
});

test('a run around midnight belongs to the day on which it began, in the time zone of the business', async () => {
  app.addItem();
  clock = Date.parse('2027-01-20T22:59:59Z'); // one second before midnight in Berlin
  app.inv.before = () => { clock += 1000; };
  assert.equal((await run()).day, '20270120');
  const list = await readList(deps());
  assert.deepEqual([list.run.day, list.today], ['2027-01-20', '2027-01-21']);
  assert.deepEqual([(await run()).day, (await readList(deps())).run.day], ['20270121', '2027-01-21']); // in UTC it is still the 20th
});

test('the job function: success, a second run, and failure without a list', async () => {
  app.addItem();
  app.inv.before = () => [500, 'oops'];
  assert.equal(await runJob(), 'failure');
  await nothingShown();
  app.inv.before = null;
  assert.equal(await runJob(), 'success');
  assert.equal(await runJob(), 'success');
  assert.equal(table('ReorderRuns').length, 1);
});

test('the token of the connection goes to Zoho Inventory, and into no log and no answer', async () => {
  app.fake.connectionHeaders = { Authorization: 'Zoho-oauthtoken secret-token' };
  const { connectionHeaders } = await openStore({ catalystHeaders: app.fake.catalystHeaders });
  app.inv.token = 'secret-token';
  app.addItem();
  const inventory = makeInventory({ settings: readSettings(process.env), authHeaders: await connectionHeaders('inventory'), sleep, gapMs: 0 });
  assert.equal((await inventory.listItems()).length, 1);
  assert.equal(await runJob(), 'failure'); // without the token
  assert.doesNotMatch(logged.join(), /secret-token|Example Person/);
  app.fake.connectionHeaders = {};
  await assert.rejects(connectionHeaders('inventory'), /no headers/);
});

test('the API: key, list, order, look, and wrong input', async () => {
  const item = app.addItem();
  assert.equal((await app.call('GET', '/list', undefined, 'wrong')).status, 401);
  assert.equal((await app.call('POST', '/orders', {}, null)).status, 401);
  assert.equal(app.fake.calls.length, 0);
  assert.deepEqual((await app.call('GET', '/list')).body.run, null);
  assert.equal(await runJob(), 'success');
  const { body: list } = await app.call('GET', '/list');
  assert.equal(list.run.day, list.today);
  assert.deepEqual(list.lists[0].lines, [{ item_id: item.item_id, name: item.name, sku: item.sku, unit: 'pcs', stock: 2, reorder_level: 5, sold: 0, on_order: 0, quantity: 4 }]);
  const order = { run_id: list.run.id, list_no: 1, lines: [{ item_id: item.item_id, quantity: 4 }] };
  assert.equal((await app.call('POST', '/orders/look', order)).status, 404);
  assert.equal((await app.call('POST', '/orders', { ...order, run_id: 'x' })).body.error, 'old_list');
  assert.equal((await app.call('POST', '/orders', { ...order, list_no: '1' })).status, 400);
  assert.equal((await app.call('POST', '/orders', { ...order, lines: [] })).status, 400);
  app.inv.before = (call) => (call.method === 'POST' ? [403, { code: 57 }] : undefined);
  assert.deepEqual([(await app.call('POST', '/orders', order))].map((r) => [r.status, r.body.error]), [[502, 'inventory_http_403']]);
  app.inv.before = null;
  assert.equal((await app.call('POST', '/orders', order)).body.status, 'created');
  assert.equal((await app.call('POST', '/orders/look', order)).body.status, 'created');
  assert.equal((await app.call('POST', '/orders', 'x{')).status, 400);
  assert.equal((await app.call('POST', '/orders', 'x'.repeat(300 * 1024))).status, 413);
  assert.equal((await app.call('GET', '/orders')).status, 405);
  assert.equal((await app.call('GET', '/other')).status, 404);
  app.fake.before = () => 'busy';
  assert.equal((await app.call('GET', '/list')).status, 503);
});

test('the page has no inline handlers and a policy that fits its script', async () => {
  const { status, headers, body } = await app.call('GET', '/', undefined, null);
  assert.equal(status, 200);
  assert.match(headers.get('content-security-policy'), /default-src 'none'.*script-src 'sha256-/);
  assert.doesNotMatch(body, /innerHTML|onclick=/);
});

test('both functions carry the same shared code, and every service gets the app', () => {
  const root = path.join(__dirname, '..');
  for (const name of fs.readdirSync(path.join(root, 'shared'))) {
    const source = fs.readFileSync(path.join(root, 'shared', name), 'utf8');
    for (const fn of ['reorder_api', 'reorder_job']) assert.equal(fs.readFileSync(path.join(root, 'functions', fn, 'shared', name), 'utf8'), source, `${fn}/${name}: run npm run sync`);
  }
  const code = fs.readFileSync(path.join(root, 'shared', 'store.js'), 'utf8');
  for (const [, args] of code.matchAll(/new (?:Datastore|Connections)\((.*?)\)/g)) assert.equal(args, 'app');
  assert.match(code, /zcAuth\.init\(source, \{ scope: 'admin' \}\)/);
});
