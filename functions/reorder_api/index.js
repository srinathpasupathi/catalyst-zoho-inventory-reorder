'use strict';

const { handle } = require('./api');
const { describe } = require('./shared/errors');
const { isBusy } = require('./shared/store');
const page = require('./page');

const MAX_BODY_BYTES = 256 * 1024;

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString('utf8');
}

function reply(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

module.exports = async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname.replace(/\/+$/, '');
    if (path === '' && req.method === 'GET') {
      res.writeHead(200, page.headers);
      return res.end(page.html);
    }
    const body = await readBody(req);
    if (body === null) return reply(res, 413, { error: 'body_too_large' });
    const { status, body: answer, headers } = await handle({ req, method: req.method, path, body, env: process.env, now: Date.now });
    return reply(res, status, answer, headers);
  } catch (err) {
    console.error('Request failed', describe(err));
    if (isBusy(err)) return reply(res, 503, { error: 'busy' }, { 'Retry-After': '2' });
    // Zoho Inventory did not answer as expected. No order was created, or the list is marked for another look.
    if (err && err.kind) return reply(res, 502, { error: err.reason });
    return reply(res, 500, { error: 'internal_error' });
  }
};
