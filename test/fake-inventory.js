'use strict';

// A small local copy of the Zoho Inventory calls this repo makes, written from the public API reference:
// https://www.zoho.com/inventory/api/v1/items/ , /purchaseorders/ and /pagination/.
// It is a model of the documentation, not of the real service.
const http = require('http');

async function startInventory({ token, organizationId }) {
  const inv = { items: [], sales: [], orders: [], calls: [], before: null, after: null, pageSize: 200, token };
  const refuse = (status, code) => [status, { code, message: 'Refused by the fake for Example Person' }];
  let nextOrder = 4815000000900000;

  function pageOf(all, field, url) {
    const page = Number(url.searchParams.get('page') || 1);
    const size = Math.min(Number(url.searchParams.get('per_page') || 200), inv.pageSize);
    return [200, { code: 0, message: 'success', [field]: all.slice((page - 1) * size, page * size), page_context: { page, per_page: size, has_more_page: all.length > page * size } }];
  }

  function answer(method, url, headers, body) {
    if (inv.token && headers.authorization !== `Zoho-oauthtoken ${inv.token}`) return refuse(401, 57);
    if (url.searchParams.get('organization_id') !== organizationId) return refuse(400, 6041);
    const path = url.pathname.replace('/inventory/v1', '');
    const itemId = url.searchParams.get('item_id');
    if (method === 'GET' && path === '/items') {
      // The documented list has neither the stock nor the supplier.
      return pageOf(inv.items.map(({ vendor_id, vendor_name, locations, unit, ...rest }) => rest), 'items', url);
    }
    if (method === 'GET' && path === '/itemdetails') {
      const ids = url.searchParams.get('item_ids').split(',');
      return [200, { code: 0, message: 'success', items: inv.items.filter((item) => ids.includes(String(item.item_id))) }];
    }
    if (method === 'GET' && path === '/items/transactions/salesorders') return pageOf(inv.sales.filter((s) => s.item === itemId && s.salesorder_id), 'salesorders', url);
    if (method === 'GET' && path === '/items/transactions/invoices') return pageOf(inv.sales.filter((s) => s.item === itemId && s.invoice_id), 'invoices', url);
    if (method === 'GET' && path === '/items/transactions/purchaseorders') {
      return pageOf(inv.orders.filter((o) => o.line_items.some((l) => String(l.item_id) === itemId)).map(({ line_items, ...rest }) => rest), 'purchaseorders', url);
    }
    if (path === '/purchaseorders' && method === 'GET') return pageOf(inv.orders.map(({ line_items, ...rest }) => rest), 'purchaseorders', url);
    if (path === '/purchaseorders' && method === 'POST') {
      if (!body.purchaseorder_number || !body.vendor_id || !Array.isArray(body.line_items) || !body.line_items.length) return refuse(400, 4);
      if (url.searchParams.get('ignore_auto_number_generation') !== 'true') return refuse(400, 4);
      // Two orders with one number are accepted here, because the reference does not say that they are refused.
      const order = { ...body, purchaseorder_id: String(nextOrder++), status: 'draft', line_items: body.line_items.map((line) => ({ quantity_received: 0, ...line })) };
      inv.orders.push(order);
      return [201, { code: 0, message: 'success', purchaseorder: order }];
    }
    const [, id] = /^\/purchaseorders\/(\d+)$/.exec(path) || [];
    const order = method === 'GET' && inv.orders.find((o) => String(o.purchaseorder_id) === id);
    return order ? [200, { code: 0, message: 'success', purchaseorder: order }] : refuse(404, 1002);
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(req.url, 'http://x');
    const call = { method: req.method, path: url.pathname.replace('/inventory/v1', ''), url, headers: req.headers };
    inv.calls.push(call);
    let result = inv.before && await inv.before(call);
    result = Array.isArray(result) ? result : answer(req.method, url, req.headers, raw && JSON.parse(raw));
    if (inv.after) {
      result = structuredClone(result); // a test may change the answer, not the data
      const change = await inv.after(call, result);
      if (change === 'drop') return req.socket.destroy();
      if (Array.isArray(change)) result = change;
    }
    res.writeHead(result[0], { 'content-type': 'application/json' });
    res.end(typeof result[1] === 'string' ? result[1] : JSON.stringify(result[1]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  inv.url = `http://127.0.0.1:${server.address().port}`;
  inv.stop = () => { server.closeAllConnections(); server.close(); };
  return inv;
}

module.exports = { startInventory };
