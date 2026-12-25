'use strict';

const http = require('http');
const { createHash } = require('crypto');
const { startFake } = require('./fake-catalyst');
const { startInventory } = require('./fake-inventory');
const schema = require('./schema');

const PAGE_KEY = 'page-test-key';

// The real functions behind a local server, with fakes behind the real SDK and behind Zoho Inventory.
async function setup() {
  const fake = await startFake(schema);
  const inv = await startInventory({ organizationId: '10234695' });
  const api = require('../functions/reorder_api');
  const server = http.createServer((req, res) => { Object.assign(req.headers, fake.catalystHeaders); api(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  let nextId = 0;
  return {
    fake, inv, url,
    async call(method, path, body, key = PAGE_KEY) {
      const res = await fetch(url + path, { method, headers: key ? { 'x-api-key': key } : {}, body: body && (typeof body === 'string' ? body : JSON.stringify(body)) });
      const text = await res.text();
      return { status: res.status, headers: res.headers, body: res.headers.get('content-type').includes('json') ? JSON.parse(text) : text };
    },
    addItem({ stock = 2, ...changes } = {}) {
      const n = ++nextId;
      const item = {
        item_id: String(4815000000044000 + n), name: `Item ${n}`, sku: `SKU-${n}`, unit: 'pcs', status: 'active', item_type: 'inventory', reorder_level: 5,
        vendor_id: '4815000000055001', vendor_name: 'Example Supplies',
        locations: [{ location_id: '1', status: 'active', location_actual_available_stock: String(stock), location_available_stock: '100', location_stock_on_hand: '200' }], ...changes
      };
      inv.items.push(item);
      return item;
    },
    addSale(item, quantity, changes = {}) {
      inv.sales.push({ item: item.item_id, salesorder_id: String(4815000000077000 + ++nextId), date: '2027-01-10', order_status: 'confirmed', item_quantity: quantity, ...changes });
    },
    addOrder(item, quantity, { received = 0, ...changes } = {}) {
      inv.orders.push({
        purchaseorder_id: String(4815000000088000 + ++nextId), purchaseorder_number: `PO-${nextId}`, reference_number: '', vendor_id: item.vendor_id, status: 'issued', date: '2027-01-05',
        line_items: [{ item_id: item.item_id, quantity, quantity_received: received }], ...changes
      });
    },
    reset() {
      for (const name of Object.keys(fake.tables)) fake.tables[name] = [];
      fake.before = fake.after = inv.before = inv.after = null;
      fake.connectionHeaders = {};
      for (const list of [inv.items, inv.sales, inv.orders, inv.calls, fake.calls]) list.length = 0;
      inv.pageSize = 200;
      inv.token = undefined;
      for (const name of ['STOCK_FIELD', 'SALES_FROM', 'SALES_DAYS', 'COVER_DAYS']) delete process.env[name];
      Object.assign(process.env, {
        PAGE_KEY_HASH: createHash('sha256').update(PAGE_KEY).digest('hex'), BUSINESS_TIME_ZONE: 'Europe/Berlin', CREATE_ORDERS: 'draft',
        INVENTORY_API_URL: inv.url, INVENTORY_ORGANIZATION_ID: '10234695', INVENTORY_CONNECTION: 'none'
      });
    },
    stop() { fake.stop(); inv.stop(); server.closeAllConnections(); server.close(); }
  };
}

module.exports = { setup, PAGE_KEY };
