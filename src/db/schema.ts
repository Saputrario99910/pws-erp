import Database from 'better-sqlite3';

export function createDatabase(dbPath: string = ':memory:'): Database.Database {
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

export function runMigrations(db: Database.Database): void {
  db.exec(`
    -- 1. MASTER DATA
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      unit TEXT NOT NULL DEFAULT 'PCS',
      business_type TEXT NOT NULL CHECK(business_type IN ('trading', 'maklon', 'manufacture')),
      is_taxable INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      npwp TEXT,
      address TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      npwp TEXT NOT NULL DEFAULT '0000000000000000',
      address TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS maklon_partners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      npwp TEXT,
      address TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tax_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      rate REAL NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1
    );

    -- 2. FIFO CORE TABLES
    CREATE TABLE IF NOT EXISTS stock_layers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES items(id),
      source_type TEXT NOT NULL CHECK(source_type IN ('purchase_receipt', 'production_output', 'sales_return', 'adjustment_in')),
      source_id INTEGER NOT NULL,
      source_line_id INTEGER,
      received_at TEXT NOT NULL,
      qty_initial REAL NOT NULL CHECK(qty_initial > 0),
      qty_remaining REAL NOT NULL CHECK(qty_remaining >= 0),
      unit_cost REAL NOT NULL CHECK(unit_cost >= 0),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'exhausted', 'void'))
    );

    CREATE INDEX IF NOT EXISTS idx_stock_layers_fifo
      ON stock_layers(item_id, status, received_at, id);

    CREATE TABLE IF NOT EXISTS stock_layer_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stock_layer_id INTEGER NOT NULL REFERENCES stock_layers(id),
      usage_type TEXT NOT NULL CHECK(usage_type IN ('sales_delivery', 'production_consume', 'purchase_return', 'adjustment_out')),
      usage_id INTEGER NOT NULL,
      usage_line_id INTEGER,
      qty_used REAL NOT NULL CHECK(qty_used > 0),
      unit_cost REAL NOT NULL CHECK(unit_cost >= 0),
      total_cost REAL NOT NULL CHECK(total_cost >= 0),
      used_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_stock_layer_usage_ref
      ON stock_layer_usage(usage_type, usage_id);

    -- 3. PURCHASE MODULE
    CREATE TABLE IF NOT EXISTS purchase_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_number TEXT NOT NULL UNIQUE,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      order_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'partial', 'received', 'closed'))
    );

    CREATE TABLE IF NOT EXISTS purchase_order_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
      item_id INTEGER NOT NULL REFERENCES items(id),
      qty REAL NOT NULL CHECK(qty > 0),
      unit_price REAL NOT NULL CHECK(unit_price >= 0)
    );

    CREATE TABLE IF NOT EXISTS goods_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_number TEXT NOT NULL UNIQUE,
      purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
      received_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS goods_receipt_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      goods_receipt_id INTEGER NOT NULL REFERENCES goods_receipts(id),
      item_id INTEGER NOT NULL REFERENCES items(id),
      qty_received REAL NOT NULL CHECK(qty_received > 0),
      unit_cost REAL NOT NULL CHECK(unit_cost >= 0)
    );

    CREATE TABLE IF NOT EXISTS purchase_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_number TEXT NOT NULL UNIQUE,
      goods_receipt_id INTEGER NOT NULL REFERENCES goods_receipts(id),
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      invoice_date TEXT NOT NULL,
      dpp REAL NOT NULL,
      ppn_rate REAL NOT NULL,
      ppn_amount REAL NOT NULL,
      total_amount REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS purchase_returns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_number TEXT NOT NULL UNIQUE,
      goods_receipt_id INTEGER NOT NULL REFERENCES goods_receipts(id),
      item_id INTEGER NOT NULL REFERENCES items(id),
      qty_returned REAL NOT NULL CHECK(qty_returned > 0),
      total_cost REAL NOT NULL,
      returned_at TEXT NOT NULL
    );

    -- 4. SALES MODULE
    CREATE TABLE IF NOT EXISTS sales_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      so_number TEXT NOT NULL UNIQUE,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      order_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'partial', 'delivered', 'closed'))
    );

    CREATE TABLE IF NOT EXISTS sales_order_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sales_order_id INTEGER NOT NULL REFERENCES sales_orders(id),
      item_id INTEGER NOT NULL REFERENCES items(id),
      qty REAL NOT NULL CHECK(qty > 0),
      unit_price REAL NOT NULL CHECK(unit_price >= 0)
    );

    CREATE TABLE IF NOT EXISTS deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      delivery_number TEXT NOT NULL UNIQUE,
      sales_order_id INTEGER NOT NULL REFERENCES sales_orders(id),
      delivered_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS delivery_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      delivery_id INTEGER NOT NULL REFERENCES deliveries(id),
      item_id INTEGER NOT NULL REFERENCES items(id),
      qty_delivered REAL NOT NULL CHECK(qty_delivered > 0),
      unit_price REAL NOT NULL CHECK(unit_price >= 0),
      total_cogs REAL NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sales_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_number TEXT NOT NULL UNIQUE,
      faktur_number TEXT NOT NULL UNIQUE,
      kode_objek_pajak TEXT NOT NULL DEFAULT '010',
      delivery_id INTEGER NOT NULL REFERENCES deliveries(id),
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      invoice_date TEXT NOT NULL,
      dpp REAL NOT NULL,
      ppn_rate REAL NOT NULL,
      ppn_amount REAL NOT NULL,
      total_amount REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sales_returns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_number TEXT NOT NULL UNIQUE,
      delivery_id INTEGER NOT NULL REFERENCES deliveries(id),
      item_id INTEGER NOT NULL REFERENCES items(id),
      qty_returned REAL NOT NULL CHECK(qty_returned > 0),
      unit_cost REAL NOT NULL,
      returned_at TEXT NOT NULL
    );

    -- 5. STOCK OPNAME & ADJUSTMENTS
    CREATE TABLE IF NOT EXISTS stock_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      adjustment_number TEXT NOT NULL UNIQUE,
      item_id INTEGER NOT NULL REFERENCES items(id),
      adjustment_type TEXT NOT NULL CHECK(adjustment_type IN ('in', 'out')),
      qty REAL NOT NULL CHECK(qty > 0),
      unit_cost REAL NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      adjusted_at TEXT NOT NULL
    );

    -- 6. PRODUCTION & MAKLON MODULE
    CREATE TABLE IF NOT EXISTS boms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      finished_item_id INTEGER NOT NULL REFERENCES items(id),
      output_qty REAL NOT NULL DEFAULT 1 CHECK(output_qty > 0),
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS bom_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bom_id INTEGER NOT NULL REFERENCES boms(id),
      raw_item_id INTEGER NOT NULL REFERENCES items(id),
      qty_required REAL NOT NULL CHECK(qty_required > 0)
    );

    CREATE TABLE IF NOT EXISTS work_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wo_number TEXT NOT NULL UNIQUE,
      bom_id INTEGER NOT NULL REFERENCES boms(id),
      wo_type TEXT NOT NULL CHECK(wo_type IN ('internal_manufacture', 'maklon')),
      maklon_partner_id INTEGER REFERENCES maklon_partners(id),
      planned_qty REAL NOT NULL CHECK(planned_qty > 0),
      processing_cost REAL NOT NULL DEFAULT 0,
      overhead_cost REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'in_progress', 'completed')),
      created_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS work_order_consumptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      raw_item_id INTEGER NOT NULL REFERENCES items(id),
      qty_consumed REAL NOT NULL CHECK(qty_consumed > 0),
      total_cost REAL NOT NULL,
      consumed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS work_order_outputs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES work_orders(id),
      finished_item_id INTEGER NOT NULL REFERENCES items(id),
      qty_output REAL NOT NULL CHECK(qty_output > 0),
      total_material_cost REAL NOT NULL,
      processing_cost REAL NOT NULL,
      overhead_cost REAL NOT NULL,
      unit_cost REAL NOT NULL,
      stock_layer_id INTEGER NOT NULL REFERENCES stock_layers(id),
      output_at TEXT NOT NULL
    );
  `);
}
