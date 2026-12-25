'use strict';

// The rules. Nothing here knows Catalyst.
//
// A run reads everything, saves its lines, and becomes visible with one insert into ReorderRuns at the very end. So a run
// that breaks off leaves nothing on the page, and a second run on the same day changes nothing.
// List 3 of 20 January 2027 has the key 20270120-3. Whoever inserts this key into ReorderOrders may create the order.
const { randomUUID } = require('crypto');
const { OwnError } = require('./errors');
const { round } = require('./inventory');

const DAY_MS = 24 * 60 * 60 * 1000;
const RUN_LIMIT_MS = 10 * 60 * 1000; // by default, Catalyst stops a job function after 15 minutes
const LOST_MS = 5 * 60 * 1000; // an order without a result after this long is lost
const KEEP_MS = 90 * DAY_MS; // how long the lines of old lists are kept
const MAX_QUANTITY = 1e9;

// Which day is it for the business?
function dayIn(timeZone, ms) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(ms);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
const addDays = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const withDashes = (day) => day.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
const orderNumber = (key) => `RO-${key}`;

// Enough to be back at the reorder level after coverDays at the recent speed, and always at least one above it.
function suggest({ stock, reorderLevel, sold, onOrder }, { salesDays, coverDays }) {
  const target = reorderLevel + Math.max(1, (sold / salesDays) * coverDays);
  return Math.max(0, Math.ceil(round(target - stock - onOrder)));
}

async function buildLines(details, { inventory, settings, today, checkTime }) {
  const lines = [];
  for (const item of details) {
    if (item.reorderLevel <= 0 || (item.stock !== null && item.stock > item.reorderLevel)) continue;
    checkTime();
    const line = { ...item, listNo: 0, sold: null, onOrder: null, quantity: 0, reason: 'no_stock_figure' };
    lines.push(line);
    if (item.stock === null) continue;
    line.sold = await inventory.soldSince(item.id, addDays(today, -settings.salesDays));
    line.onOrder = await inventory.onOrder(item.id);
    line.quantity = suggest(line, settings);
    line.reason = !line.quantity ? 'on_order' : !line.vendorId ? 'no_supplier' : '';
  }
  // One list for each supplier. The number is part of the order key, so it is stored with the line and never counted again.
  const suppliers = new Map(lines.filter((line) => !line.reason).map((line) => [line.vendorId, line.vendorName]));
  const sorted = [...suppliers].sort(([idA, a], [idB, b]) => (a === b ? (idA < idB ? -1 : 1) : a < b ? -1 : 1)).map(([id]) => id);
  for (const line of lines) if (!line.reason) line.listNo = sorted.indexOf(line.vendorId) + 1;
  return lines.map(({ id, ...line }) => ({ itemId: id, ...line }));
}

// The daily job.
async function runDaily({ store, inventory, settings, now, log }) {
  const startedAt = now();
  const today = dayIn(settings.timeZone, startedAt);
  const day = today.replaceAll('-', '');
  const checkTime = () => { if (now() - startedAt >= RUN_LIMIT_MS) throw new OwnError('Too many items for one run. No list was made'); };

  let unclear = 0;
  for (const order of await store.unclearOrders()) {
    if ((await settle(order, { store, inventory, now })).status === 'check') unclear++;
  }
  if (await store.getRun(day)) return { day, made: false, unclear };

  const items = await inventory.listItems();
  const watched = items.filter((item) => item.active && item.tracked && item.reorderLevel > 0);
  const lines = await buildLines(await inventory.itemDetails(watched.map((item) => item.id)), { inventory, settings, today, checkTime });
  const id = randomUUID();
  await store.saveLines(id, lines, now());
  const run = await store.publishRun({ day, id, startedAt, lineCount: lines.length, itemsRead: items.length });
  try {
    if (run.id !== id) await store.removeLines(id); // another job was faster, its list counts
    await store.removeLinesBefore(startedAt - KEEP_MS);
  } catch (err) { log('Could not remove old lines', err); }
  return { day, made: run.id === id, unclear, items: items.length, watched: watched.length, lines: lines.length, lists: Math.max(0, ...lines.map((line) => line.listNo)) };
}

async function completeLines(run, store) {
  const lines = await store.linesOf(run.id);
  if (lines.length !== run.lineCount) throw new OwnError('The list is not complete');
  return lines;
}

// What the page shows: the newest list, and if it is from today.
async function readList({ store, settings, now }) {
  const run = await store.latestRun();
  const today = dayIn(settings.timeZone, now());
  if (!run) return { today, run: null, lists: [], other: [] };
  const lines = await completeLines(run, store);
  const orders = new Map((await store.ordersOf(run.id)).map((order) => [order.key, order]));
  const lists = new Map();
  for (const line of lines.filter((l) => l.listNo)) {
    const order = orders.get(`${run.day}-${line.listNo}`);
    if (!lists.has(line.listNo)) {
      lists.set(line.listNo, {
        no: line.listNo, supplier: line.vendorName, supplier_id: line.vendorId, lines: [],
        order: order ? { status: order.status, note: order.note, number: orderNumber(order.key) } : null
      });
    }
    lists.get(line.listNo).lines.push(line);
  }
  return {
    today,
    run: { id: run.id, day: withDashes(run.day), started_at: new Date(run.startedAt).toISOString(), items_read: run.itemsRead },
    lists: [...lists.values()].sort((a, b) => a.no - b.no),
    other: lines.filter((line) => !line.listNo)
  };
}

// What a person confirmed has to be a part of the list: known items, each once, with a quantity.
function chosenLines(wanted, list) {
  const known = new Set(list.map((line) => line.itemId));
  if (!Array.isArray(wanted) || !wanted.length) return null;
  const chosen = wanted.map((line) => ({ itemId: String(line?.item_id), quantity: line?.quantity }));
  const good = chosen.every(({ itemId, quantity }) => known.delete(itemId) && typeof quantity === 'number' && quantity > 0 && quantity <= MAX_QUANTITY);
  return good ? chosen : null;
}

// Creates one purchase order as a draft, after a person confirmed it.
// Returns { status, note, number }: created, creating, check, failed, old_list, outdated, not_found, bad_lines or off.
async function confirmOrder({ runId, listNo, lines: wanted }, deps) {
  const { store, inventory, settings, now } = deps;
  if (!settings.createOrders) return { status: 'off' };
  const run = await store.latestRun();
  if (!run || run.id !== runId) return { status: 'old_list' };
  const list = (await completeLines(run, store)).filter((line) => line.listNo && line.listNo === listNo);
  if (!list.length) return { status: 'not_found' };
  const chosen = chosenLines(wanted, list);
  if (!chosen) return { status: 'bad_lines' };

  const key = `${run.day}-${listNo}`;
  const number = orderNumber(key);
  const { vendorId } = list[0];
  // From here on it is ours, or somebody else's.
  const claim = await store.claimOrder({ key, token: randomUUID(), run: run.id, vendorId, now: now() });
  if (!claim) {
    const other = await lookAgain({ runId, listNo }, deps);
    // Its row is gone, so its order was not created, and neither was ours. The person can try again.
    return other.status === 'not_found' ? { status: 'failed', note: 'another_try_failed', number } : other;
  }

  let problem;
  try {
    // Only now, after the claim. An order from an older list that this run did not see would be ordered twice.
    if ((await store.latestRun()).id !== run.id) problem = 'old_list';
    else if ((await store.ordersSince(run.startedAt - LOST_MS)).some((order) => order.vendorId === vendorId && order.runId !== run.id)) problem = 'outdated';
  } catch (err) {
    await store.dropOrder(claim);
    throw err;
  }
  if (problem) {
    await store.dropOrder(claim);
    return { status: problem };
  }

  let order;
  try {
    order = await inventory.createOrder({ number, vendorId, date: dayIn(settings.timeZone, now()), lines: chosen });
  } catch (err) {
    if (err.kind === 'stop' || err.kind === 'refused') {
      // It was not created, so it may be tried again.
      await store.dropOrder(claim);
      if (err.kind === 'stop') throw err;
      return { status: 'failed', note: err.reason, number };
    }
    // Nobody knows if it is there. It is not sent again. From now on we only look for its number.
    await store.updateOrder(claim, { status: 'check', note: err.reason || 'unknown_error' });
    return { status: 'check', note: err.reason || 'unknown_error', number };
  }
  return created(claim, order, number, store);
}

async function created(row, order, number, store) {
  const note = order.status === 'draft' ? '' : `status_${order.status}`; // the page says so if it is not a draft
  await store.updateOrder(row, { status: 'created', note, zohoOrderId: order.id });
  return { status: 'created', note, number };
}

// How does an order stand that somebody confirmed before? Never creates one.
async function settle(order, { store, inventory, now }) {
  const number = orderNumber(order.key);
  if (order.status === 'created') return { status: 'created', note: order.note, number };
  if (order.status === 'creating' && now() - order.createdAt < LOST_MS) return { status: 'creating', note: '', number };
  const found = await inventory.findOrder(number);
  if (found) return created(order.rowId, found, number, store);
  await store.updateOrder(order.rowId, { status: 'check', note: 'not_found' });
  return { status: 'check', note: 'not_found', number };
}

async function lookAgain({ runId, listNo }, deps) {
  const run = await deps.store.latestRun();
  if (!run || run.id !== runId) return { status: 'old_list' };
  const order = await deps.store.getOrder(`${run.day}-${listNo}`);
  return order ? settle(order, deps) : { status: 'not_found' };
}

module.exports = { runDaily, readList, confirmOrder, lookAgain, suggest, dayIn, LOST_MS, RUN_LIMIT_MS, KEEP_MS };
