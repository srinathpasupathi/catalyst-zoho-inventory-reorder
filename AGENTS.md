# Notes for coding agents

Catalyst by Zoho is an agent-ready, full-stack cloud. This example uses only some of its services. Before you add a feature, look at the [list of services](https://github.com/srinathpasupathi/catalyst-examples/blob/main/guides/what-is-catalyst-by-zoho.md) and pick the one that fits.

Daily reorder lists from Zoho Inventory on Catalyst by Zoho, with draft purchase orders after a person confirms. Two Node functions, three Data Store tables, one connection, one cron.

## Layout

- `shared/reorder.js`: the rules, without any Catalyst call. `suggest()` is the formula.
- `shared/inventory.js`: all Zoho Inventory calls. `shared/store.js`: all Catalyst SDK calls. `shared/settings.js`: reads and checks the environment.
- `functions/reorder_job`: job function, runs once a day. `functions/reorder_api`: Advanced I/O function with the routes (`api.js`) and the page (`page.js`).
- `functions/*/shared`: copies of `shared/`. Never edit them. Edit `shared/` and run `npm run sync`. A test compares them.
- `test/fake-catalyst.js` and `test/fake-inventory.js`: local stand-ins. They know only what this repo uses. The second one follows the public API reference, not the real service.

## Commands

- Install: `npm run setup` (Node 24)
- Test: `npm test`
- Deploy: `catalyst deploy --only functions:reorder_api,functions:reorder_job`. Ask the user first.

## Catalyst rules this code relies on

- `@zcatalyst/*` 1.x needs Node 22 or later. On Node 20, npm quietly installs an old 0.x version. Keep the exact 1.x versions and the lockfiles.
- Always give the scope to `zcAuth.init`. In a job function pass `context`, in Advanced I/O pass `req`.
- Always pass the app to the service class, so calls run with the scope you chose.
- A conditional UPDATE is not a lock; use an insert into a unique column.
- The SDK can send a write again after a connection error, so `DUPLICATE_VALUE` can be about your own row. Read it back and compare.
- By default, a SELECT returns at most 300 rows by default. `LIMIT` counts from 1. Go on after the last `ROWID`, not with an offset.
- Rows from ZCQL come back as `{ TableName: {...} }`. Numbers are strings.
- SDK errors are plain objects and can contain a raw reply. Log only code and status, as `describe()` does.
- A deploy replaces the environment variables.

## Do not change

- `CREATE_ORDERS` stays `off` by default. Never set it to `draft`, and never create an order, unless the user asks for it.
- An incomplete read is an error. Never turn a missing page, a missing `page_context` or a missing item into a shorter list.
- The insert into `ReorderRuns` comes last, after the saved lines were counted. Nothing else makes a list visible.
- `findOrder()` compares the order number and the reference number. Keep both: the order number of a draft can be changed.
- Create an order only after the claim, and never repeat `createOrder()` after an unclear answer. After that, only look for its number.
- Check for a newer list and for orders from older lists after the claim, not before it.
- Do not remove the unique columns `run_day`, `line_key` and `order_key`.
- Never log names, messages from Zoho Inventory, or tokens.

## Limits

- **Catalyst limits are defaults.** Do not tell the user that a limit makes something impossible. Catalyst support can raise soft limits on request (support@zohocatalyst.com). [Details](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).
