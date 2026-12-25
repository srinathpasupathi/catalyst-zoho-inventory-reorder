'use strict';

// The only file that talks to Catalyst.
const { setTimeout: sleep } = require('timers/promises');
const { zcAuth } = require('@zcatalyst/auth');
const { Connections } = require('@zcatalyst/connections');
const { Datastore } = require('@zcatalyst/datastore');
const { OwnError } = require('./errors');

const RUNS = 'ReorderRuns';
const LINES = 'ReorderLines';
const ORDERS = 'ReorderOrders';
const PAGE = 300; // by default, the most rows that one SELECT returns
const BATCH = 100;

// Everything that goes into a query passes one of these.
const checked = (pattern, what) => (value) => {
  if (!pattern.test(String(value))) throw new OwnError(`Unexpected ${what}`);
  return String(value);
};
const runDay = checked(/^\d{8}$/, 'day');
const runId = checked(/^[0-9a-f-]{36}$/, 'run ID');
const orderKey = checked(/^\d{8}-\d{1,6}$/, 'order key');
const rowId = checked(/^\d{1,19}$/, 'ROWID');
const wholeNumber = checked(/^\d{1,16}$/, 'number');
const cut = (text, max) => text.slice(0, max).toWellFormed();

const isBusy = (err) => Boolean(err) && (Number(err.statusCode) === 429 || /TOO_MANY_REQUESTS/.test(String(err.code)));

// By default, Catalyst answers 429 when too many calls run at once. Such a call was not carried out, so it is safe to repeat.
async function patiently(call, tries = 4) {
  for (let n = 1; ; n++) {
    try { return await call(); } catch (err) {
      if (!isBusy(err) || n === tries) throw err;
      await sleep(100 * 2 ** n * (0.5 + Math.random()));
    }
  }
}

// Quantities are kept as text, so they come back exactly as they were.
const LINE_COLUMNS = 'ROWID, item_id, item_name, sku, unit, vendor_id, vendor_name, list_no, stock, reorder_level, sold, on_order, quantity, reason';
const toLine = (row) => ({
  itemId: row.item_id, name: row.item_name || '', sku: row.sku || '', unit: row.unit || '',
  vendorId: row.vendor_id || '', vendorName: row.vendor_name || '', listNo: Number(row.list_no),
  stock: row.stock ? Number(row.stock) : null, reorderLevel: Number(row.reorder_level),
  sold: row.sold ? Number(row.sold) : null, onOrder: row.on_order ? Number(row.on_order) : null,
  quantity: Number(row.quantity), reason: row.reason || ''
});
const toRun = (row) => ({
  day: String(row.run_day), id: row.run_id, startedAt: Number(row.started_at), lineCount: Number(row.line_count), itemsRead: Number(row.items_read)
});
const ORDER_COLUMNS = 'ROWID, order_key, token, run_id, vendor_id, status, note, zoho_order_id, created_at';
const toOrder = (row) => ({
  rowId: row.ROWID, key: row.order_key, token: row.token, runId: row.run_id, vendorId: row.vendor_id, status: row.status,
  note: row.note || '', zohoOrderId: row.zoho_order_id || '', createdAt: Number(row.created_at)
});

// source is the request of an Advanced I/O function, or the context of a job function.
async function openStore(source) {
  // Admin scope, because neither a job nor the holder of the page key is a signed-in Catalyst user.
  // Always pass the app to the service class, so calls run with the scope you chose.
  const app = await zcAuth.init(source, { scope: 'admin' });
  const db = new Datastore(app);
  const connections = new Connections(app);
  const select = async (table, sql) => (await patiently(() => db.executeZCQLQuery(sql))).map((row) => row[table]);

  // Goes on after the last ROWID and does not count rows, so that other rows cannot shift the pages.
  async function selectAll(table, columns, where) {
    const found = [];
    for (let after = '0'; ;) {
      const page = await select(table, `SELECT ${columns} FROM ${table} WHERE ${where} AND ROWID > ${rowId(after)} ORDER BY ROWID ASC LIMIT 1, ${PAGE}`);
      found.push(...page);
      if (page.length < PAGE) return found;
      after = page.at(-1).ROWID;
    }
  }
  async function removeRows(table, ids) {
    for (let i = 0; i < ids.length; i += BATCH) {
      try { await patiently(() => db.table(table).deleteRows(ids.slice(i, i + BATCH).map(rowId))); } catch (err) {
        if (!err || err.code !== 'INVALID_ID') throw err; // already gone
      }
    }
  }

  const store = {
    async latestRun() {
      const [row] = await select(RUNS, `SELECT run_day, run_id, started_at, line_count, items_read FROM ${RUNS} WHERE run_day > 0 ORDER BY run_day DESC LIMIT 1, 1`);
      return row && toRun(row);
    },
    async getRun(day) {
      const [row] = await select(RUNS, `SELECT run_day, run_id, started_at, line_count, items_read FROM ${RUNS} WHERE run_day = ${runDay(day)}`);
      return row && toRun(row);
    },

    // Nobody sees these lines before publishRun().
    async saveLines(run, lines, now) {
      const rows = lines.map((line) => ({
        line_key: `${runId(run)}-${line.itemId}`, run_id: run, item_id: line.itemId, item_name: cut(line.name, 200), sku: cut(line.sku, 100),
        unit: cut(line.unit, 30), vendor_id: line.vendorId, vendor_name: cut(line.vendorName, 200), list_no: line.listNo,
        stock: line.stock === null ? '' : String(line.stock), reorder_level: String(line.reorderLevel),
        sold: line.sold === null ? '' : String(line.sold), on_order: line.onOrder === null ? '' : String(line.onOrder),
        quantity: String(line.quantity), reason: line.reason, created_at: now
      }));
      for (let i = 0; i < rows.length; i += BATCH) {
        try { await patiently(() => db.table(LINES).insertRows(rows.slice(i, i + BATCH))); } catch (err) {
          // Our own rows: the insert went through, its answer got lost, and the SDK sent it again. The count below decides.
          if (!err || err.code !== 'DUPLICATE_VALUE') throw err;
        }
      }
      if ((await store.linesOf(run)).length !== lines.length) throw new OwnError('Not all lines were saved');
    },
    async linesOf(run) {
      return (await selectAll(LINES, LINE_COLUMNS, `run_id = '${runId(run)}'`)).map(toLine);
    },

    // The one insert that makes a list visible. run_day is unique, so a day has one list, however many jobs run.
    // Returns the run that counts for this day: ours, or the one another job was faster with.
    async publishRun({ day, id, startedAt, lineCount, itemsRead }) {
      try {
        await patiently(() => db.table(RUNS).insertRow({ run_day: Number(runDay(day)), run_id: runId(id), started_at: startedAt, line_count: lineCount, items_read: itemsRead }));
      } catch (err) {
        const run = await store.getRun(day);
        if (!run) throw err;
        return run;
      }
      return { day, id, startedAt, lineCount, itemsRead };
    },
    async removeLines(run) {
      await removeRows(LINES, (await selectAll(LINES, 'ROWID', `run_id = '${runId(run)}'`)).map((row) => row.ROWID));
    },
    async removeLinesBefore(time) {
      await removeRows(LINES, (await selectAll(LINES, 'ROWID', `created_at < ${wholeNumber(time)}`)).map((row) => row.ROWID));
    },

    // One winner for each list, however many try at once: order_key is unique.
    // A conditional UPDATE is not a lock; use an insert into a unique column.
    async claimOrder({ key, token, run, vendorId, now }) {
      try {
        const { ROWID } = await patiently(() => db.table(ORDERS).insertRow({
          order_key: orderKey(key), token, run_id: runId(run), vendor_id: vendorId, status: 'creating', created_at: now
        }));
        return ROWID;
      } catch (err) {
        const order = await store.getOrder(key);
        if (!order) {
          // The other one could not create the order, and has removed its row meanwhile.
          if (err && err.code === 'DUPLICATE_VALUE') return null;
          throw err;
        }
        // Our own row: the insert went through, its answer got lost, and the SDK sent it again.
        return order.token === token ? order.rowId : null;
      }
    },
    async getOrder(key) {
      const [row] = await select(ORDERS, `SELECT ${ORDER_COLUMNS} FROM ${ORDERS} WHERE order_key = '${orderKey(key)}'`);
      return row && toOrder(row);
    },
    ordersOf: async (run) => (await selectAll(ORDERS, ORDER_COLUMNS, `run_id = '${runId(run)}'`)).map(toOrder),
    ordersSince: async (time) => (await selectAll(ORDERS, ORDER_COLUMNS, `created_at > ${wholeNumber(time)}`)).map(toOrder),
    async unclearOrders() {
      const found = [];
      for (const status of ['creating', 'check']) found.push(...await selectAll(ORDERS, ORDER_COLUMNS, `status = '${status}'`));
      return found.map(toOrder);
    },
    updateOrder: (row, { status, note = '', zohoOrderId }) => patiently(() => db.table(ORDERS).updateRow({
      ROWID: rowId(row), status, note: cut(note, 60), ...(zohoOrderId && { zoho_order_id: zohoOrderId })
    })),
    dropOrder: (row) => removeRows(ORDERS, [row])
  };

  // The headers that carry the access token of a Catalyst connection. Ask for them in every run and store them nowhere.
  async function connectionHeaders(name) {
    if (name === 'none') return {}; // tests with a stand-in for Zoho Inventory
    const { headers } = await connections.getConnectionCredentials(name);
    if (!headers || !Object.keys(headers).length) throw new OwnError('The connection gave no headers');
    return headers;
  }

  return { store, connectionHeaders };
}

module.exports = { openStore, isBusy };
