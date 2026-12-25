'use strict';

const { setTimeout: sleep } = require('timers/promises');
const { describe } = require('./shared/errors');
const { makeInventory } = require('./shared/inventory');
const { runDaily } = require('./shared/reorder');
const { readSettings } = require('./shared/settings');
const { openStore } = require('./shared/store');

module.exports = async (jobRequest, context) => {
  try {
    const settings = readSettings(process.env);
    const { store, connectionHeaders } = await openStore(context);
    const inventory = makeInventory({ settings, authHeaders: await connectionHeaders(settings.connection), sleep, busyWaitMs: 20 * 1000 });
    const counts = await runDaily({ store, inventory, settings, now: Date.now, log: (text, err) => console.error(text, describe(err)) });
    console.log('Reorder list', JSON.stringify(counts));
    // A failed job is easy to spot in the console, so an order that needs a person counts as a failure too.
    if (counts.unclear) context.closeWithFailure(); else context.closeWithSuccess();
  } catch (err) {
    console.error('Job failed, no new list', describe(err));
    context.closeWithFailure();
  }
};
