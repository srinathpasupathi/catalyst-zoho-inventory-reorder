'use strict';

// The page with the lists. It calls the same API as everybody else.
const { createHash } = require('crypto');

const css = `
:root { color-scheme: light dark; --bg: #fff; --fg: #1c1f23; --soft: #5a626b; --line: #8a929b; --accent: #1558b0; --on: #fff; --track: #dfe3e8; --warn: #8a3b00; }
@media (prefers-color-scheme: dark) { :root { --bg: #15181c; --fg: #eceff2; --soft: #a9b1ba; --line: #707a85; --accent: #8ab8f5; --on: #10151b; --track: #333a42; --warn: #ffb27a; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 46rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
h1 { font-size: 1.4rem; margin: 0 0 .25rem; }
h2 { font-size: 1.15rem; margin: 0; overflow-wrap: anywhere; }
p { margin: .25rem 0; color: var(--soft); }
label { display: block; font-weight: 600; margin: 1rem 0 .25rem; }
input { width: 100%; font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: .55rem .65rem; min-height: 44px; }
button { font: inherit; font-weight: 600; min-height: 44px; padding: 0 1.1rem; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: var(--on); margin: 1rem .5rem 0 0; }
button:disabled, input:disabled { opacity: .55; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
section { margin-top: 2rem; border-top: 1px solid var(--line); padding-top: 1rem; }
ul { list-style: none; padding: 0; margin: .5rem 0 0; }
li { display: flex; gap: 1rem; align-items: center; justify-content: space-between; border-top: 1px solid var(--track); padding: .7rem 0; overflow-wrap: anywhere; }
li b { font-weight: 600; }
li label { margin: 0; flex: 0 0 7rem; font-size: .85rem; font-weight: 400; color: var(--soft); }
.warn { color: var(--warn); font-weight: 600; }
[hidden] { display: none !important; }
`;

const js = `
const $ = (id) => document.getElementById(id);
const base = location.pathname.replace(/\\/*$/, '/');
const words = (text) => String(text).replace(/_/g, ' ');
const make = (tag, text, cls) => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; return e; };
const REASONS = {
  no_supplier: 'No supplier is set in Zoho Inventory.',
  no_stock_figure: 'Zoho Inventory gave no stock figure. Look there.',
  on_order: 'Enough is on order already.'
};
const PROBLEMS = {
  old_list: 'There is a newer list. Load again.',
  outdated: 'An order from an older list was created for this supplier after this list was begun. Wait for the next list.',
  off: 'Creating orders is turned off.', bad_lines: 'Check the quantities.', wrong_key: 'The key is not right.'
};
async function call(method, path, body) {
  const res = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { 'x-api-key': $('key').value.trim(), 'content-type': 'application/json' } });
  let data = {};
  try { data = await res.json(); } catch {}
  const ok = res.status === 200 && Object.keys(data).length > 0;
  return { ok, data, refused: res.status >= 400 && res.status < 500, problem: PROBLEMS[data.error] || (res.status === 429 ? 'Too many requests at once. Try again in a moment.' : words(data.error || 'error ' + res.status)) };
}
const about = (line, salesDays) => [
  line.sku, 'stock ' + (line.stock === null ? 'unknown' : line.stock) + (line.unit ? ' ' + line.unit : ''), 'reorder level ' + line.reorder_level,
  line.sold === null ? '' : 'sold in ' + salesDays + ' days: ' + line.sold, line.on_order === null ? '' : 'on order: ' + line.on_order
].filter(Boolean).join(', ');
function outcomeText(o) {
  if (o.status === 'created') return 'Purchase order ' + o.number + ' is in Zoho Inventory' + (o.note ? ', but not as a draft: ' + words(o.note) + '.' : ' as a draft. Check the prices there.');
  if (o.status === 'creating') return 'Purchase order ' + o.number + ' is being created. Look again in five minutes.';
  if (o.status === 'check') return 'It is not clear if ' + o.number + ' was created' + (o.note ? ' (' + words(o.note) + ')' : '') + '. It is not sent again.';
  return 'Not created: ' + words(o.status) + (o.note ? ', ' + words(o.note) : '') + '.';
}
function showList(list, data) {
  const box = make('section', '');
  const items = make('ul', '');
  const inputs = [];
  const open = data.can_create_orders && !list.order;
  for (const line of list.lines) {
    const li = make('li', '');
    const left = make('div', '');
    left.append(make('b', line.name || line.item_id), make('p', about(line, data.sales_days)));
    const label = make('label', 'Quantity');
    const input = make('input', '');
    Object.assign(input, { type: 'number', min: '0', step: 'any', value: line.quantity, disabled: !open });
    input.setAttribute('aria-label', 'Quantity of ' + (line.name || line.item_id));
    label.append(input);
    li.append(left, label);
    items.append(li);
    inputs.push([line.item_id, input]);
  }
  const say = make('p', '');
  say.setAttribute('role', 'status');
  const act = make('button', 'Create draft order');
  const look = make('button', 'Look in Zoho Inventory');
  act.type = look.type = 'button';
  const show = (o) => {
    say.textContent = outcomeText(o);
    act.hidden = o.status !== 'failed';
    look.hidden = !['creating', 'check'].includes(o.status);
    for (const [, input] of inputs) input.disabled = act.hidden;
  };
  const press = (button, path, body) => button.addEventListener('click', async () => {
    const content = body();
    if (!content) return;
    button.disabled = true;
    say.textContent = 'One moment.';
    try {
      const { ok, refused, data: o, problem } = await call('POST', path, content);
      if (ok) show(o);
      else say.textContent = (refused ? '' : 'That did not work, or it is not clear if it did. Load the list again. ') + problem;
    } catch { say.textContent = 'No connection. Load the list again to see how it stands. A second click cannot create a second order.'; }
    button.disabled = false;
  });
  const one = { run_id: data.run.id, list_no: list.no };
  press(act, 'orders', () => {
    if (inputs.some(([, input]) => !input.checkValidity() || input.value === '')) { say.textContent = 'Check the quantities. Use 0 to leave an item out.'; return null; }
    const lines = inputs.map(([item_id, input]) => ({ item_id, quantity: Number(input.value) })).filter((line) => line.quantity > 0);
    if (!lines.length) { say.textContent = 'All quantities are 0.'; return null; }
    if (!confirm('Create a draft purchase order for ' + list.supplier + ' with ' + lines.length + ' item(s)?')) return null;
    return { ...one, lines };
  });
  press(look, 'orders/look', () => one);
  act.hidden = !open;
  look.hidden = true;
  if (list.order) show(list.order);
  box.append(make('h2', list.supplier || 'Supplier ' + list.supplier_id), items, act, look, say);
  return box;
}
$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('status').textContent = 'Loading.';
  $('lists').replaceChildren();
  $('old').hidden = true;
  try {
    const { ok, data, problem } = await call('GET', 'list');
    if (!ok) { $('status').textContent = 'Not loaded: ' + problem; return; }
    if (!data.run) { $('status').textContent = 'There is no list yet. The daily job has not finished once.'; return; }
    $('old').hidden = data.run.day === data.today;
    $('old').textContent = 'This list is from ' + data.run.day + '. There is none for today, ' + data.today + '. If the daily job should have run, look at its log.';
    $('status').textContent = 'List of ' + data.run.day + ', begun ' + new Date(data.run.started_at).toLocaleTimeString() + '. ' + data.run.items_read + ' items read, ' +
      data.lists.length + ' supplier(s) to order from.' + (data.can_create_orders ? '' : ' Creating orders is turned off.');
    const sections = data.lists.map((list) => showList(list, data));
    for (const [reason, title] of [['no_supplier', 'Items without a supplier'], ['no_stock_figure', 'Items without a stock figure'], ['on_order', 'Low, but on order']]) {
      const lines = data.other.filter((line) => line.reason === reason);
      if (!lines.length) continue;
      const box = make('section', '');
      const items = make('ul', '');
      for (const line of lines) {
        const li = make('li', '');
        const left = make('div', '');
        left.append(make('b', line.name || line.item_id), make('p', about(line, data.sales_days) + (line.quantity ? ', suggested quantity ' + line.quantity : '')));
        li.append(left);
        items.append(li);
      }
      box.append(make('h2', title), make('p', REASONS[reason]), items);
      sections.push(box);
    }
    $('lists').replaceChildren(...sections);
  } catch { $('status').textContent = 'No connection.'; }
});`;

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Items to reorder</title><link rel="icon" href="data:,"><style>${css}</style></head>
<body><main>
<h1>Items to reorder</h1>
<p>Items from Zoho Inventory at or below their reorder level, one list for each supplier.</p>
<form id="form"><label for="key">Key</label><input id="key" type="password" autocomplete="off" required><button>Load the list</button></form>
<p class="warn" id="old" hidden></p>
<p role="status" id="status"></p>
<div id="lists"></div>
</main><script>${js}</script></body></html>`;

const hash = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': `default-src 'none'; style-src ${hash(css)}; script-src ${hash(js)}; connect-src 'self'; img-src data:; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};

module.exports = { html, headers };
