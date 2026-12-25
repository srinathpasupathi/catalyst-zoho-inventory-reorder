'use strict';

// A small local HTTP server that answers the Catalyst calls this repo makes, so the tests run the real @zcatalyst
// packages without a Catalyst project. It follows the rules that the code relies on: unique and mandatory columns,
// column lengths, 300 rows per SELECT (the default), and INVALID_ID for a missing table. = ignores upper and lower case, a unique
// column does not. It is not a full Data Store.
const http = require('http');

const MAX_SELECT = 300;

const matches = (row, where) => where.every(([column, op, value]) => {
  const [a, b] = typeof value === 'string' ? [String(row[column] ?? '').toLowerCase(), value.toLowerCase()] : [BigInt(row[column] ?? 0), value];
  return op === '=' ? a === b : op === '>' ? a > b : a < b;
});

function conditions(text) {
  return text.split(' AND ').map((part) => {
    const c = /^(\w+) (=|>|<) (?:'([^']*)'|(\d+))$/.exec(part);
    if (!c) throw new Error('The fake does not understand: ' + part);
    return [c[1], c[2], c[3] === undefined ? BigInt(c[4]) : c[3]];
  });
}

async function startFake(schema) {
  const tables = Object.fromEntries(Object.keys(schema).map((name) => [name, []]));
  let nextId = 17000000000001n;
  const fake = { tables, calls: [], connectionHeaders: {}, before: null, after: null };

  function problem(table, row, existing) {
    for (const [column, value] of Object.entries(row)) {
      if (column === 'ROWID') continue;
      const rule = schema[table][column];
      if (!rule || column === 'result') return [400, `No column ${column}`];
      if (rule.type === 'int' && !/^-?\d{1,19}$/.test(String(value))) return [400, `${column} must be a number`];
      if (rule.max && String(value).length > rule.max) return [400, `${column} is too long`];
      if (rule.unique && tables[table].some((other) => other !== existing && other[column] === String(value))) {
        return [409, `Duplicate value for ${column}`, 'DUPLICATE_VALUE'];
      }
    }
    if (!existing) for (const [column, rule] of Object.entries(schema[table])) {
      if (rule.mandatory && (row[column] === undefined || row[column] === '')) return [400, `${column} is mandatory`];
    }
    return null;
  }

  // Values come back as text, the way numbers do.
  const asText = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, String(v)]));

  const noTable = (name) => (tables[name] ? null : [404, `No such table ${name}`, 'INVALID_ID']);

  function query(sql) {
    const m = /^SELECT (.+?) FROM (\w+) WHERE (.+?)(?: ORDER BY (\w+) (ASC|DESC))?(?: LIMIT (\d+), (\d+))?$/.exec(sql);
    if (!m) throw new Error('The fake does not understand: ' + sql);
    const [, columns, table, where, order, direction, start = 1, limit = MAX_SELECT] = m;
    if (!tables[table]) return [400, 'No such table', 'ZCQL QUERY ERROR'];
    if (where.split(' AND ').length > 5) return [400, 'Too many conditions'];
    if (Number(limit) > MAX_SELECT) return [400, 'Too many rows asked for'];
    const rows = tables[table].filter((row) => matches(row, conditions(where)));
    if (order) rows.sort((a, b) => (BigInt(a[order]) < BigInt(b[order]) === (direction === 'ASC') ? -1 : 1));
    const from = Math.max(Number(start) - 1, 0); // LIMIT counts from 1
    return [200, rows.slice(from, from + Number(limit)).map((row) => ({
      [table]: Object.fromEntries(columns.split(', ').map((c) => [c, row[c] ?? null]))
    }))];
  }

  function answer(method, path, body) {
    if (path === '/query') return query(body.query);
    if (path.startsWith('/connection-details?')) return [200, { headers: fake.connectionHeaders, parameters: {} }];
    const [, table, id] = /^\/table\/(\w+)\/row(?:\?ids=([\d,%C]+))?$/.exec(path) || [];
    if (!table) throw new Error('The fake does not know: ' + path);
    if (noTable(table)) return noTable(table);
    if (method === 'DELETE') {
      const ids = decodeURIComponent(id).split(',');
      const gone = tables[table].filter((row) => ids.includes(row.ROWID));
      if (!gone.length) return [404, 'No such row', 'INVALID_ID'];
      tables[table] = tables[table].filter((row) => !gone.includes(row));
      return [200, gone];
    }
    const [input] = body;
    const existing = method === 'PATCH' ? tables[table].find((row) => row.ROWID === String(input.ROWID)) : undefined;
    if (method === 'PATCH' && !existing) return [200, []];
    const wrong = existing && problem(table, input, existing);
    if (wrong) return wrong;
    if (existing) return [200, [Object.assign(existing, asText(input))]];
    // Several rows in one call: all of them or none.
    const before = [...tables[table]];
    for (const input of body) {
      const bad = problem(table, input);
      if (bad) { tables[table] = before; return bad; }
      tables[table].push({ ...asText(input), ROWID: String(nextId++) });
    }
    return [201, tables[table].slice(before.length)];
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const path = req.url.replace('/baas/v1/project/1', '');
    const call = { method: req.method, path, headers: req.headers, raw };
    fake.calls.push(call);
    // Tests use these to break or delay a call before it is applied, or to lose the reply after it is.
    const verdict = fake.before && await fake.before(call);
    if (verdict === 'drop') return req.socket.destroy();
    let result;
    if (verdict === 'busy') result = [429, 'Concurrency limit reached', 'TOO_MANY_REQUESTS'];
    else try { result = await answer(req.method, path, raw && JSON.parse(raw)); } catch (err) { result = [400, err.message]; }
    if (fake.after && await fake.after(call) === 'drop') return req.socket.destroy();
    const [status, data, code = 'FAKE_ERROR'] = result;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status < 300 ? { status: 'success', data }
      : { status: 'failure', data: { error_code: code, message: data } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // The SDK reads this variable for its API address when the request does not carry one.
  process.env.X_ZOHO_CATALYST_CONSOLE_URL = `http://127.0.0.1:${server.address().port}`;
  fake.stop = () => { server.closeAllConnections(); server.close(); };
  // The headers Catalyst puts on a request or a job context for a caller who is not signed in.
  fake.catalystHeaders = {
    'x-zc-projectid': '1', 'x-zc-project-key': 'k', 'x-zc-environment': 'Development',
    'x-zc-admin-cred-type': 'token', 'x-zc-admin-cred-token': 'fake-admin-token', 'x-zc-user-type': 'user'
  };
  return fake;
}

module.exports = { startFake };
