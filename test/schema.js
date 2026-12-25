'use strict';

// The three tables from the README.
const text = (max, more) => ({ max, ...more });
const int = (more) => ({ type: 'int', ...more });
const mandatory = { mandatory: true };
const unique = { mandatory: true, unique: true };

module.exports = {
  ReorderRuns: {
    run_day: int(unique), run_id: text(36, mandatory), started_at: int(mandatory), line_count: int(mandatory), items_read: int(mandatory)
  },
  ReorderLines: {
    line_key: text(70, unique), run_id: text(36, mandatory), item_id: text(30, mandatory), item_name: text(200), sku: text(100), unit: text(30),
    vendor_id: text(30), vendor_name: text(200), list_no: int(mandatory), stock: text(30), reorder_level: text(30, mandatory), sold: text(30),
    on_order: text(30), quantity: text(30, mandatory), reason: text(20), created_at: int(mandatory)
  },
  ReorderOrders: {
    order_key: text(20, unique), token: text(36, mandatory), run_id: text(36, mandatory), vendor_id: text(30, mandatory), status: text(10, mandatory),
    note: text(60), zoho_order_id: text(30), created_at: int(mandatory)
  }
};
