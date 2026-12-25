# Test results

What happened when this version ran on a live Catalyst project. **Zoho Inventory was a stand-in**: a small function that answers like the documented API, with made-up items. No Zoho Inventory account and no connection was used, so nothing here proves how the real service answers.

## Setup

| | |
|---|---|
| Date | 25 December 2026 |
| Environment | Development, India data centre |
| Functions | `reorder_job` and `reorder_api` on the `node24` stack, 256 MB for a job |
| CLI | `zcatalyst-cli` 1.27.2 |
| Packages | `@zcatalyst/auth` 1.0.1, `@zcatalyst/connections` 1.0.0, `@zcatalyst/datastore` 1.0.0 |
| Settings | `INVENTORY_CONNECTION=none`, and `INVENTORY_API_URL` pointed at the stand-in |

The three tables had the columns from the README and no permissions for the App User role. The jobs were started by hand, not by a cron. The project was shared with other tests and the stand-in ran in the same project, so the number of 429 answers says little about your own project.

The code was changed once during the test, after the first round of confirmations. See below.

## Local tests

```sh
npm run setup
npm test
```

47 passed, 0 failed, on Node 24. Twelve rules were broken on purpose, one at a time. Two of them went unnoticed at first: looking for an order by its reference number, and the time zone of the daily job. Each got a test. After that, at least one test failed for each of the twelve.

## Tables

| Check | Result |
|---|---|
| Empty text in the optional Var Char columns | Accepted, and read back as empty text |
| 0 in a mandatory BigInt column | Accepted, and read back as `"0"` |
| A second row with the same `run_day` | Refused with `DUPLICATE_VALUE`, status 409 |
| Days inserted out of order, `ORDER BY run_day DESC` | Newest day first |

## The daily job

| Check | Result |
|---|---|
| 9 items, 7 low | 3 lists, 1 item without a supplier, 1 without a stock figure. 10 seconds |
| Two jobs at the same time, 3 rounds | Each time 1 run and 7 lines stayed, and both jobs ended as successful |
| 600 items, 440 low, 320 of them with sales and orders to read | 460 seconds. All 440 lines were shown |
| The same day again | 0.6 seconds, nothing changed |
| An order that is still unclear | The new list was made, and the job ended as failed so that somebody looks |

`GET /list` with these 440 lines took 0.14 to 0.16 seconds in four calls, and 0.65 seconds in the first one.

## Reads that go wrong

Each time the job ended as failed, no lines were left behind, and `GET /list` said that there is no list. After all of these, a normal job on the same day worked.

| What the stand-in did | List shown |
|---|---|
| The second page of the items answered 500 | none |
| The first page was cut off in the middle, with status 200 | none |
| The second page was cut off in the middle, with status 200 | none |
| An empty answer with status 200 for the orders of an item | none |
| Items without `page_context` | none |
| Sales without `page_context` | none |
| One item missing in the details | none |
| 401 for the sales | none |

## A day change at midnight

The time zone was set so that midnight was close. The job began five seconds before midnight and ended after it.

| Moment | Result |
|---|---|
| Right after the job | List of 2026-12-24, and `today` was 2026-12-25, so the page warns |
| One supplier of that list confirmed | `RO-20261224-1` was created |
| The next job | List of 2026-12-25. The item from the draft was shown as on order |
| Another supplier of the older list confirmed | 409 `old_list`, nothing created |

## Confirming

Without a change to the example config, `POST /orders` answered 409 `off`, and the stand-in got no order. The rest ran with `CREATE_ORDERS=draft`.

**20 confirmations of one list at once.** There were 10 rounds in which the stand-in accepted orders. In 8 of them, exactly one order was there afterwards. In the other 2, the stand-in itself was too busy and answered 429, so there was no order. In one of these, the list was confirmed once more, and one order was created. No round had two orders.

One of the last rounds:

```
12 x 200 creating, 1 x 200 created, 1 x 502 inventory_http_429, 6 x 429 from Catalyst
orders at the stand-in: 1
```

The first round showed a mistake: if the first confirmation was refused, some of the others got `not_found` or `internal_error`. They now get `failed` with the note `another_try_failed`, which means that no order was created and you can try again.

**An answer that gets lost.** After each case, the same list was confirmed five more times at once, and then looked up.

| What the stand-in did | First answer | Afterwards | Orders | Times sent |
|---|---|---|---|---|
| Created the order, answered after 18 seconds | `check` after 15 seconds | `created` | 1 | 1 |
| Created the order, broke the connection | `check` | `created` | 1 | 1 |
| Created the order, cut off its answer | `check` | `created` | 1 | 1 |
| Created the order under another number | `check` | `created`, found by the reference number | 1 | 1 |
| Answered 502 and created nothing | `check` | `check`, `not_found` | 0 | 1 |
| Refused the order with 400 | `failed` | `failed`, can be tried again | 0 | 2 |

## Keys and wrong input

```sh
curl YOUR_REORDER_API_URL/list -H "x-api-key: wrong"
```

| Request | Answer |
|---|---|
| Wrong key or no key, on `/list`, `/orders` and `/orders/look` | 401 `wrong_key` |
| Not JSON | 400 `not_json` |
| No list named | 400 `bad_input` |
| Quantity 0, quantity as text, an item twice, an item that is not on the list | 400 `bad_lines` |
| 300,000 bytes | 413 `body_too_large` |
| `GET /orders` | 405 |
| An unknown path | 404 |

## The page

The page that the live function sent was the same, byte for byte, as the local one. Loading a list, changing its state and the warning about an old list were looked at locally with the fakes, at 375 and 1280 pixels, light and dark. Nothing was cut off or wider than the screen.
