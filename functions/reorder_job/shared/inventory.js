'use strict';

// All Zoho Inventory calls of this repo. Written from the public reference: https://www.zoho.com/inventory/api/v1/introduction/
//
// Reading is strict on purpose. An answer that does not look as documented, or a list that does not say whether it has
// more pages, is an error and never a short list.
const { OwnError } = require('./errors');

// 100 requests a minute for each organization: https://www.zoho.com/inventory/api/v1/introduction/#api-call-limit
const MIN_GAP_MS = 700;
const TIMEOUT_MS = 20 * 1000;
const PER_PAGE = 200; // the documented default
const MAX_PAGES = 100;
const DETAILS_AT_ONCE = 50; // our own choice, the reference names no maximum
const BUSY_TRIES = 3; // how often a question is asked when the answer is 429. Creating an order is never repeated
const DAY_LIMIT = 45; // the documented code for "no more requests today". Waiting does not help then

const NOT_SOLD = ['draft', 'void', 'pending_approval', 'drop_shipped'];
// Purchase orders that bring nothing more into stock. Any other status is looked at line by line.
const DONE_ORDERS = ['closed', 'received', 'billed', 'cancelled', 'drop_shipped'];

// kind says what is known about the call:
//   stop     not carried out, and every other call would fail as well
//   refused  not carried out, Zoho Inventory said no to this one
//   unclear  no clear answer. Zoho Inventory may have done it
class InventoryError extends OwnError {
  constructor(kind, reason, code) {
    super(reason);
    Object.assign(this, { kind, reason, code });
  }
}

const unexpected = (reason = 'inventory_bad_answer') => new InventoryError('unclear', reason);
const must = (ok, value, reason) => { if (!ok) throw unexpected(reason); return value; };
// An ID above 2^53 that arrives as a number has lost its last digits already. Text is always fine.
const id = (value) => must(typeof value === 'string' ? /^\d{1,30}$/.test(value) : Number.isSafeInteger(value) && value > 0, String(value));
const isNumber = (value) => value !== '' && value !== null && ['string', 'number'].includes(typeof value) && Number.isFinite(Number(value));
const number = (value) => must(isNumber(value), Number(value));
const day = (value) => must(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), value);
const status = (value) => must(typeof value === 'string' && value.trim() !== '', String(value).trim().toLowerCase().replace(/ /g, '_'));
// Line breaks, control characters and the marks that turn the reading direction around become a space: with them, a name
// could change how the number next to it looks.
const text = (value) => String(value ?? '').replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim();
const round = (value) => Math.round(value * 1e6) / 1e6; // 0.1 + 0.2 is 0.3 here

// The sum over all active locations, or the figure of the item itself if it has no locations. null if there is no number.
function stockOf(raw, field) {
  if (Array.isArray(raw.locations) && raw.locations.length) {
    const figures = raw.locations.filter((place) => place.status !== 'inactive').map((place) => place[`location_${field}`]);
    return figures.length && figures.every(isNumber) ? round(figures.reduce((sum, value) => sum + Number(value), 0)) : null;
  }
  return isNumber(raw[field]) ? Number(raw[field]) : null;
}

function makeInventory({ settings, authHeaders, fetch = globalThis.fetch, sleep, now = Date.now, gapMs = MIN_GAP_MS, timeoutMs = TIMEOUT_MS, busyWaitMs = 0 }) {
  let nextCallAt = 0;

  // busyWaitMs is for the daily job, which has time to wait. The page tells the person instead.
  async function call(method, path, options) {
    for (let n = 1; ; n++) {
      try { return await callOnce(method, path, options); } catch (err) {
        if (method !== 'GET' || !busyWaitMs || n === BUSY_TRIES || err.reason !== 'inventory_http_429' || err.code === DAY_LIMIT) throw err;
        await sleep(busyWaitMs);
      }
    }
  }

  async function callOnce(method, path, { query = {}, body } = {}) {
    const wait = nextCallAt - now();
    if (wait > 0) await sleep(wait);
    nextCallAt = now() + gapMs;
    const url = new URL(`${settings.apiUrl}/inventory/v1${path}`);
    for (const [name, value] of Object.entries({ organization_id: settings.organizationId, ...query })) url.searchParams.set(name, value);
    let http;
    let raw;
    try {
      const res = await fetch(url, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { ...authHeaders, ...(body && { 'content-type': 'application/json' }) },
        body: body && JSON.stringify(body)
      });
      http = res.status;
      raw = await res.text();
    } catch {
      throw unexpected('inventory_no_answer');
    }
    let json;
    try { json = JSON.parse(raw); } catch { /* handled below */ }
    const code = json && Number.isInteger(json.code) ? json.code : undefined;
    if ([401, 403, 429].includes(http)) throw new InventoryError('stop', `inventory_http_${http}`, code);
    if (http === 408 || http >= 500) throw unexpected(`inventory_http_${http}`);
    // Only the code is kept. The message can contain names.
    if (http >= 400 || (code !== undefined && code !== 0)) throw new InventoryError('refused', `inventory_refused_${http}_${code ?? 'none'}`, code);
    if (code !== 0) throw unexpected();
    return json;
  }

  // Goes through all pages. isEnough can stop it early, for a search.
  async function readAll(path, field, query, toRow, isEnough = () => false) {
    const rows = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const json = await call('GET', path, { query: { ...query, page, per_page: PER_PAGE } });
      must(Array.isArray(json[field]));
      rows.push(...json[field].map((raw) => toRow(must(raw && typeof raw === 'object', raw))));
      if (isEnough(rows)) return rows;
      const more = json.page_context?.has_more_page;
      // https://www.zoho.com/inventory/api/v1/pagination/ promises this for every list. Without it, nobody knows if this is all.
      must(typeof more === 'boolean', more, 'inventory_no_page_info');
      if (!more) return rows;
      must(json[field].length > 0);
    }
    throw unexpected('inventory_too_many_pages');
  }

  // If something moved between two pages, one row shows up twice, and another one may be missing.
  function eachOnce(rows) {
    must(new Set(rows.map((row) => row.id)).size === rows.length, rows, 'inventory_list_moved');
    return rows;
  }

  const orders = new Map(); // a purchase order can have many items: ask for it once
  function getOrder(orderId) {
    if (!orders.has(orderId)) {
      orders.set(orderId, call('GET', `/purchaseorders/${id(orderId)}`).then(({ purchaseorder }) => {
        must(purchaseorder && String(purchaseorder.purchaseorder_id) === orderId && Array.isArray(purchaseorder.line_items));
        return purchaseorder;
      }));
    }
    return orders.get(orderId);
  }

  return {
    // Every item, also the inactive ones: with a filter, an item that is switched off meanwhile would move the pages.
    async listItems() {
      return eachOnce(await readAll('/items', 'items', { filter_by: 'Status.All', sort_column: 'created_time', sort_order: 'A' }, (raw) => ({
        id: id(raw.item_id),
        active: status(raw.status) === 'active',
        tracked: raw.item_type === 'inventory',
        reorderLevel: isNumber(raw.reorder_level) ? Number(raw.reorder_level) : 0
      })));
    },

    // Stock and supplier. The documented list of items has neither.
    async itemDetails(itemIds) {
      const found = new Map();
      for (let i = 0; i < itemIds.length; i += DETAILS_AT_ONCE) {
        const part = itemIds.slice(i, i + DETAILS_AT_ONCE);
        const { items } = await call('GET', '/itemdetails', { query: { item_ids: part.join(',') } });
        must(Array.isArray(items));
        for (const raw of items) {
          const itemId = id(raw.item_id);
          found.set(itemId, {
            id: itemId, name: text(raw.name), sku: text(raw.sku), unit: text(raw.unit),
            reorderLevel: isNumber(raw.reorder_level) ? Number(raw.reorder_level) : 0,
            stock: stockOf(raw, settings.stockField),
            vendorId: raw.vendor_id ? id(raw.vendor_id) : '',
            vendorName: text(raw.vendor_name)
          });
        }
        must(part.every((itemId) => found.has(itemId)), found, 'inventory_items_missing');
      }
      return itemIds.map((itemId) => found.get(itemId));
    },

    // How many were sold from one day on.
    async soldSince(itemId, from) {
      const field = settings.salesFrom;
      const idField = field === 'invoices' ? 'invoice_id' : 'salesorder_id';
      const rows = await readAll(`/items/transactions/${field}`, field, { item_id: id(itemId), sort_column: 'date' }, (raw) => ({
        id: id(raw[idField]), date: day(raw.date), status: status(raw.order_status ?? raw.status), quantity: number(raw.item_quantity)
      }));
      return round(rows.filter((row) => row.date >= from && !NOT_SOLD.includes(row.status)).reduce((sum, row) => sum + row.quantity, 0));
    },

    // How many are ordered and not received, drafts included. So a draft from yesterday is not suggested again today.
    async onOrder(itemId) {
      const list = await readAll('/items/transactions/purchaseorders', 'purchaseorders', { item_id: id(itemId), sort_column: 'date' },
        (raw) => ({ id: id(raw.purchaseorder_id), status: status(raw.status) }));
      let open = 0;
      for (const orderId of new Set(list.filter((order) => !DONE_ORDERS.includes(order.status)).map((order) => order.id))) {
        const order = await getOrder(orderId);
        if (order.is_drop_shipment === true) continue; // goes to the customer, not into stock
        for (const line of order.line_items) {
          if (String(line.item_id) !== itemId) continue;
          open += Math.max(0, number(line.quantity) - number(line.quantity_received ?? 0));
        }
      }
      return round(open);
    },

    // Creates a purchase order. Zoho Inventory saves a new one as a draft. Never repeat this call by yourself.
    async createOrder({ number: orderNumber, vendorId, date, lines }) {
      const { purchaseorder } = await call('POST', '/purchaseorders', {
        query: { ignore_auto_number_generation: true },
        body: {
          purchaseorder_number: orderNumber, reference_number: orderNumber, vendor_id: id(vendorId), date,
          line_items: lines.map(({ itemId, quantity }) => ({ item_id: id(itemId), quantity }))
        }
      });
      must(purchaseorder && String(purchaseorder.purchaseorder_number) === orderNumber);
      return { id: id(purchaseorder.purchaseorder_id), status: status(purchaseorder.status) };
    },

    // Looks for an order by our number. undefined means: all pages were read, and it is not there.
    // The reference number counts too, because a person may change the order number of a draft. Without it, an order that
    // is there would be reported as missing, and somebody could create it a second time.
    async findOrder(orderNumber) {
      const isIt = (order) => order.number === orderNumber || order.reference === orderNumber;
      const rows = await readAll('/purchaseorders', 'purchaseorders', {}, (raw) => ({
        id: id(raw.purchaseorder_id), number: raw.purchaseorder_number, reference: raw.reference_number, status: status(raw.status)
      }), (found) => found.some(isIt));
      return rows.find(isIt);
    }
  };
}

module.exports = { makeInventory, InventoryError, round };
