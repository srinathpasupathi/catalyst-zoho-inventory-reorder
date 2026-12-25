# Reorder lists for Zoho Inventory on Catalyst by Zoho

A daily job on Catalyst by Zoho that finds the items in Zoho Inventory at or below their reorder level, suggests a quantity from recent sales, and prepares one purchase list for each supplier. A person checks the lists on a page and can turn each one into a draft purchase order.

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

**About Catalyst by Zoho:** it is an [agent-ready, full-stack cloud](https://catalyst.zoho.com/). One project brings front-end hosting, functions, app hosting, databases, file storage, sign-in, jobs, events and AI services. Coding agents can work with it through [agent skills](https://catalyst.zoho.com/catalyst-agent-skills.html), an [MCP server](https://docs.catalyst.zoho.com/en/ai-toolkit/catalyst-mcp-server/overview/) and a [CLI mode without prompts](https://docs.catalyst.zoho.com/en/ai-toolkit/ni-cli/motivation/).

What it does:

- Reads all items, their stock, their sales of the last 30 days and what is on order already.
- Shows a list only if everything was read. If anything is missing, there is no new list, and the page says that the old one is old.
- Makes one set of lists a day, also when the job runs twice.
- Shows items without a supplier on their own.
- Creates a purchase order only after a person confirmed it, only as a draft, and only once. This part is off until you turn it on.

**No real Zoho Inventory account was used.** The live test ran against a stand-in, a small function that answers as the public API reference describes. No Catalyst connection was used either. The reference leaves four points open, so check them with a test organization first:

1. **Page information.** The [pagination page](https://www.zoho.com/inventory/api/v1/pagination/) promises `page_context` for lists, but the samples of the lists used here do not show it. Without it the job stops with `inventory_no_page_info`, and there is no list.
2. **Stock figure.** The samples of an item show stock only inside `locations`. If there are no locations, the code looks for the same field on the item itself. If it finds no number, the item is shown as "without a stock figure".
3. **Received quantity.** The reference describes `quantity_received` as "Quantity invoiced of the line item". The code reads it as the quantity received, as the name says.
4. **Draft with its own number.** A new order is a draft according to the [help page](https://www.zoho.com/us/inventory/help/purchase-orders/purchase-order-creation.html), but the sample answer in the reference has the status `Partially_Received` next to the text "Draft". The page warns you if the answer has a status other than `draft`. Nobody has checked yet that Zoho Inventory takes the order number that this app sends.

## Check first if you need this

**Zoho Inventory can do most of this by itself.** Look at these before you use any code:

| Built in or made by Zoho | What it does |
|---|---|
| [Low stock alert](https://www.zoho.com/us/inventory/kb/items/item-reorder-notification.html) | An email when an item drops below its reorder level |
| [Order Now for a vendor](https://www.zoho.com/us/inventory/help/items/item-managing.html) | Lists vendors with low items and opens a purchase order with these items. It can help with the quantity |
| [Replenishments](https://www.zoho.com/us/inventory/help/items/replenishments.html) | Checks items on a schedule and lists what to reorder, with preferred vendor, maximum stock, minimum order and pack size. You create the orders from there, also in bulk |
| [Automated item reorders](https://marketplace.zoho.com/app/inventory/automated-item-reorders-for-zoho-inventory) | A free Marketplace extension by Zoho that creates draft purchase orders for low items on a schedule |

If you want to be told about low stock, or want draft orders from fixed reorder levels, these are enough. They also know things this example does not, such as pack sizes and separate levels for each location.

Your own code can be worth it if you need something they do not describe, for example:

- a suggestion that follows recent sales, with your own formula
- a page for a buyer who has no login for Zoho Inventory
- a place to add your own rules, such as seasons, budgets, or data from another system

Do not run this and the extension for the same items, or you can get two drafts.

## Status

Last checked on 25 December 2026.

- **Run live** on a Catalyst project in the Development environment, with a stand-in for Zoho Inventory and made-up items: the daily job, two jobs at the same time, a list of 440 lines, eight kinds of failed or incomplete answers, 20 confirmations at once, orders whose answer got lost, a day change at midnight, and wrong keys. Numbers are in [RESULTS.md](RESULTS.md).
- **Tested locally:** 47 automated tests pass on Node 24. They run the real `@zcatalyst` packages over HTTP against small fakes of the Data Store and of Zoho Inventory. The page was looked at with these fakes at 375 and 1280 pixels, light and dark.
- **Not tested:** a real Zoho Inventory organization, the Catalyst connection, if the scopes below are enough, the cron (the jobs were started by hand), and invoices as the source of sales on the live project.

Start with a test organization and compare the first lists with what you see in Zoho Inventory.

## How it fits together

```
Cron, every morning --> Job function reorder_job --> Zoho Inventory: items, stock, sales, open orders
                             |
                             +--> Data Store: ReorderLines, then one row in ReorderRuns makes them visible

Person with the key --> Advanced I/O function reorder_api --> the newest complete list
                             |
                             +--> claim in ReorderOrders --> Zoho Inventory: one draft purchase order
```

## How the quantity is made

```
target   = reorder level + the larger of: 1, or sold / SALES_DAYS x COVER_DAYS
quantity = target - stock - on order, rounded up to a whole number
```

Example: stock 2, reorder level 5, 42 sold in 30 days, nothing on order, `COVER_DAYS` 30. The target is 47, so the suggestion is 45.

- **Stock** is the sum over all active locations. `STOCK_FIELD` says which figure of Zoho Inventory is used. Pick the one that fits [how you track stock](https://www.zoho.com/us/inventory/help/settings/preferences.html), and compare it with the screen.
- **Sold** comes from sales orders, or from invoices if you set `SALES_FROM` to `invoices`. Drafts, void ones, drop shipments and those waiting for approval do not count. Returns are not taken off.
- **On order** is what open purchase orders still have to bring, drafts included. So an item from a draft of yesterday is not suggested again today. Orders with the status `billed` count as received.
- **Reorder level** 0 or empty means that the item is not watched.

It is a simple average. It knows no seasons, delivery times or pack sizes. The person can change each quantity, and 0 leaves an item out.

## What cannot happen, and what can

| Case | What stops it |
|---|---|
| A page of items is missing, or an answer is not as documented | The run ends as failed before anything is visible. The page shows the last complete list with its date and a warning |
| Not all lines were saved | The lines are counted before the list becomes visible, and again each time it is shown |
| The job runs twice or overlaps | `run_day` is unique in `ReorderRuns`. The first complete run counts, the other one removes its lines |
| Two people confirm at once, or one confirms twice | `order_key` is unique in `ReorderOrders`. Only the one that inserts the row sends the order |
| Zoho Inventory created the order, but its answer got lost | It is not sent again. "Look in Zoho Inventory" and the next daily job search for the number, such as `RO-20270120-1` |
| Somebody confirms an older list, and there is a newer one | Refused. If it was confirmed while today's list was being made, today's list for this supplier is refused |

If today's job failed, the last list can still be confirmed, once. The page warns that it is old.

A list with an unclear order that is really not in Zoho Inventory stays closed, and the daily job ends as failed so that you notice. If you are sure that the order is not there, delete its row in `ReorderOrders` and confirm again. Deleting that row is the one way to get a second order.

Not covered:

- An order that somebody creates directly in Zoho Inventory after the list was made. Look at the time of the list.
- An item that is deleted, or a sale or an order that is added, at the very moment its list is read over several pages.

## Quickest way

Clone this repo, open it in Claude Code, Codex or Cursor, and paste the prompt from [PROMPT.md](PROMPT.md).

## Doing it yourself

You need a Catalyst project, a Zoho Inventory organization, Node 24 and the Catalyst CLI (`npm install -g zcatalyst-cli`, then `catalyst login`).

1. In the Catalyst console, open [Connections](https://docs.catalyst.zoho.com/en/cloud-scale/help/connections/introduction/) and create a connection to Zoho Inventory with these scopes:

   | Scope | Used for |
   |---|---|
   | `ZohoInventory.items.READ` | [Items](https://www.zoho.com/inventory/api/v1/items/), stock and suppliers |
   | `ZohoInventory.salesorders.READ` | Sales of an item. With `SALES_FROM` set to `invoices`, take `ZohoInventory.invoices.READ` instead |
   | `ZohoInventory.purchaseorders.READ` | [Open orders](https://www.zoho.com/inventory/api/v1/purchaseorders/), and looking for an order whose answer got lost |
   | `ZohoInventory.purchaseorders.CREATE` | Creating drafts. Leave it out if you only want the lists |

2. In the console, open Data Store and create three tables. The names have to match exactly.

   `ReorderRuns`

   | Column | Type | Settings |
   |---|---|---|
   | `run_day` | BigInt | Is Mandatory, **Is Unique** |
   | `run_id` | Var Char, 36 | Is Mandatory |
   | `started_at` | BigInt | Is Mandatory |
   | `line_count` | BigInt | Is Mandatory |
   | `items_read` | BigInt | Is Mandatory |

   `ReorderLines`

   | Column | Type | Settings |
   |---|---|---|
   | `line_key` | Var Char, 70 | Is Mandatory, **Is Unique** |
   | `run_id` | Var Char, 36 | Is Mandatory |
   | `item_id` | Var Char, 30 | Is Mandatory |
   | `item_name` | Var Char, 200 | |
   | `sku` | Var Char, 100 | |
   | `unit` | Var Char, 30 | |
   | `vendor_id` | Var Char, 30 | |
   | `vendor_name` | Var Char, 200 | |
   | `list_no` | BigInt | Is Mandatory |
   | `stock` | Var Char, 30 | |
   | `reorder_level` | Var Char, 30 | Is Mandatory |
   | `sold` | Var Char, 30 | |
   | `on_order` | Var Char, 30 | |
   | `quantity` | Var Char, 30 | Is Mandatory |
   | `reason` | Var Char, 20 | |
   | `created_at` | BigInt | Is Mandatory |

   `ReorderOrders`

   | Column | Type | Settings |
   |---|---|---|
   | `order_key` | Var Char, 20 | Is Mandatory, **Is Unique** |
   | `token` | Var Char, 36 | Is Mandatory |
   | `run_id` | Var Char, 36 | Is Mandatory |
   | `vendor_id` | Var Char, 30 | Is Mandatory |
   | `status` | Var Char, 10 | Is Mandatory |
   | `note` | Var Char, 60 | |
   | `zoho_order_id` | Var Char, 30 | |
   | `created_at` | BigInt | Is Mandatory |

   If `order_key` is not unique, one list can become two purchase orders. If `run_day` is not unique, a day can have two sets of lists. Give the App User role no permissions on these tables.

3. Link the folder to your project. Check afterwards that the content of `catalyst.json` is unchanged. The project ID is in the [General settings](https://docs.catalyst.zoho.com/en/getting-started/set-up-a-catalyst-project/general-settings/) of your project, and the org ID is part of the [console URL](https://docs.catalyst.zoho.com/en/getting-started/catalyst-organizations/).

   ```sh
   catalyst init --org YOUR_ORG_ID -p YOUR_PROJECT_ID -ni
   ```

4. Install, test, and make a key for the page.

   ```sh
   npm run setup
   npm test
   npm run new-key
   ```

5. Copy the two configs and fill them in. Both copies are in `.gitignore`.

   ```sh
   cp functions/reorder_api/catalyst-config.example.json functions/reorder_api/catalyst-config.json
   cp functions/reorder_job/catalyst-config.example.json functions/reorder_job/catalyst-config.json
   ```

   Use the same values in both functions.

   | Variable | Meaning |
   |---|---|
   | `BUSINESS_TIME_ZONE` | Such as `Europe/Berlin`. It decides which day it is |
   | `INVENTORY_API_URL` | The [API address](https://www.zoho.com/inventory/api/v1/introduction/) of your data centre, without a path, such as `https://www.zohoapis.eu` |
   | `INVENTORY_ORGANIZATION_ID` | From Manage Organizations in Zoho Inventory |
   | `INVENTORY_CONNECTION` | The link name of the connection |
   | `STOCK_FIELD` | `actual_available_stock` (default), `available_stock` or `stock_on_hand` |
   | `SALES_FROM` | `salesorders` (default) or `invoices` |
   | `SALES_DAYS` | How many days back sales are counted. Default 30 |
   | `COVER_DAYS` | How many days the order should last. Default 30 |
   | `CREATE_ORDERS` | `off` (default) or `draft` |
   | `PAGE_KEY_HASH` | Only in `reorder_api`. The hash from `npm run new-key`, not the key |

6. Deploy.

   ```sh
   catalyst deploy --only functions:reorder_api,functions:reorder_job
   ```

   A deploy replaces the environment variables with the ones from `catalyst-config.json`.

7. In the console, open Job Scheduling. Use a [job pool](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/create-jobpool/) of type Function that you have, or create one. Then create a [pre-defined cron](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/submit-job-predefined-cron/) that submits a job for `reorder_job` every morning. It needs no parameters. A second cron an hour later is a cheap safety net: it does nothing if the first one worked.

8. Open the URL of `reorder_api` and load the lists with your key. Compare them with Zoho Inventory for a few days before you set `CREATE_ORDERS` to `draft`.

## API

The page uses the same API. Every call needs the key in the header `x-api-key`.

| Call | Body | Answer |
|---|---|---|
| `GET /list` | | `today`, the newest `run` with its day, `lists` by supplier, and `other` items with a `reason` |
| `POST /orders` | `{ "run_id": "...", "list_no": 1, "lines": [{ "item_id": "4815000000044208", "quantity": 45 }] }` | `status`: `created`, `creating`, `check` or `failed`, a `note`, and the `number`. `failed` means that no order was created, and you can try again |
| `POST /orders/look` | `{ "run_id": "...", "list_no": 1 }` | How that order stands. Never creates one |

```sh
curl YOUR_REORDER_API_URL/list -H "x-api-key: YOUR_KEY"
```

Compare `run.day` with `today` before you use a list. `reason` is `no_supplier`, `no_stock_figure` or `on_order`. A 409 says `old_list`, `outdated` or `off`. A 429 comes from Catalyst when too many requests arrive at once: nothing was done, so try again. A 502 with `inventory_http_401`, `inventory_http_403` or `inventory_http_429` means that Zoho Inventory did not accept the call, and no order was created.

## Good to know

- **Order numbers.** The reference lists `purchaseorder_number` as required, so the drafts get their own numbers, such as `RO-20270120-1`, and not the next number of your series. The same text is in the reference number. You can change the order number in the draft, but keep the reference until the page shows the order as created.
- **Prices.** The order is sent without prices, because the purchase rate of an item may not be in the currency of the supplier. Check the prices in the draft before you issue it.
- **Requests.** Zoho Inventory allows [100 requests a minute and a number a day that depends on your plan](https://www.zoho.com/inventory/api/v1/introduction/), from 1,000 on the free plan. A run needs one request for 200 items, one for 50 items with a reorder level, two for each low item, and one for each open order of these items. It waits 700 ms between two requests. After a 429 it waits 20 seconds and asks again, up to three times.
- **Many low items.** The job stops itself after 10 minutes, a value of this example, and then there is no list. In the live test, 440 lines needed about 7.7 minutes, at about 0.75 seconds for each request. So 10 minutes are enough for up to about 750 requests, or fewer if Zoho Inventory answers slowly.
- **Composite items** are treated like any other item. If you build them from parts yourself, leave their preferred vendor empty.
- **The key is shared.** Everybody who has it can see stock, sales and suppliers and can create drafts. The app does not record who confirmed. For a team, use [Catalyst Authentication](https://docs.catalyst.zoho.com/en/cloud-scale/help/authentication/introduction/) instead.
- **Old lists.** Lines are removed after 90 days. Rows in `ReorderRuns` and `ReorderOrders` stay.
- **Node version.** `@zcatalyst/*` 1.x needs Node 22 or later. On Node 20 a plain `npm install @zcatalyst/auth` quietly takes an old version. The versions here are pinned.
- **Trying it without Zoho Inventory.** Set `INVENTORY_CONNECTION` to `none` and `INVENTORY_API_URL` to your own stand-in. Then no token is used. With a real connection, the code accepts only the API addresses of Zoho.

## Limits

Limits of Catalyst itself that this repo mentions are defaults or what one test project showed, not fixed ceilings. Catalyst support can raise soft limits on request: write to support@zohocatalyst.com with your project, the limit and the number you need. See [Catalyst limits and how to raise them](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).

## Related examples

- [catalyst-stripe-to-zoho-books](https://github.com/srinathpasupathi/catalyst-stripe-to-zoho-books): record Stripe payments and refunds once in Zoho Books
- [catalyst-zoho-books-payment-reminders](https://github.com/srinathpasupathi/catalyst-zoho-books-payment-reminders): remind customers of open Zoho Books invoices, once for each step
- [catalyst-zoho-crm-backup](https://github.com/srinathpasupathi/catalyst-zoho-crm-backup): copy Zoho CRM modules to file storage every night
- [catalyst-zoho-crm-web-leads](https://github.com/srinathpasupathi/catalyst-zoho-crm-web-leads): send website forms to Zoho CRM as leads, without losing or doubling any

All examples, sorted by what you want to build: [catalyst-examples](https://github.com/srinathpasupathi/catalyst-examples).

## License

MIT
