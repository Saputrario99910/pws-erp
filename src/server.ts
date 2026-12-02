import express from 'express';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createDatabase } from './db/schema';
import { FifoService } from './services/fifo.service';
import { PurchaseService } from './services/purchase.service';
import { SalesService } from './services/sales.service';
import { ProductionService } from './services/production.service';

const dataDir = path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = createDatabase(path.join(dataDir, 'pws.db'));
const fifo = new FifoService(db);
const purchase = new PurchaseService(db);
const sales = new SalesService(db);
const production = new ProductionService(db);

function seedIfEmpty() {
  const count = (db.prepare(`SELECT COUNT(*) as c FROM items`).get() as { c: number }).c;
  if (count > 0) return;

  const supId = Number(
    db
      .prepare(`INSERT INTO suppliers (code, name, npwp, address) VALUES (?, ?, ?, ?)`)
      .run('SUP-01', 'PT Sumber Part Indonesia', '0123456789012345', 'Jl. Industri No. 1, Jakarta').lastInsertRowid
  );
  const custId = Number(
    db
      .prepare(`INSERT INTO customers (code, name, npwp, address) VALUES (?, ?, ?, ?)`)
      .run('CUST-01', 'Bengkel Maju Jaya', '9876543210987654', 'Jl. Sudirman No. 10, Bandung').lastInsertRowid
  );
  db.prepare(`INSERT INTO maklon_partners (code, name, npwp, address) VALUES (?, ?, ?, ?)`).run(
    'MKL-01',
    'CV Presisi Bubut',
    '1122334455667788',
    'Jl. Raya Serpong, Tangerang'
  );

  const item1 = Number(
    db
      .prepare(`INSERT INTO items (sku, name, unit, business_type, is_taxable) VALUES (?, ?, ?, ?, ?)`)
      .run('SP-TRD-01', 'Kampas Rem Depan', 'PCS', 'trading', 1).lastInsertRowid
  );
  const item2 = Number(
    db
      .prepare(`INSERT INTO items (sku, name, unit, business_type, is_taxable) VALUES (?, ?, ?, ?, ?)`)
      .run('RAW-BJ-01', 'Baja Lembaran 3mm', 'KG', 'manufacture', 1).lastInsertRowid
  );
  db.prepare(`INSERT INTO items (sku, name, unit, business_type, is_taxable) VALUES (?, ?, ?, ?, ?)`).run(
    'FG-MKL-01',
    'Bracket Mesin CNC',
    'PCS',
    'maklon',
    1
  );

  // Seed 2 FIFO layers for Kampas Rem Depan
  const po1 = purchase.createPurchaseOrder({
    poNumber: 'PO-2026-001',
    supplierId: supId,
    orderDate: '2026-12-01',
    lines: [{ itemId: item1, qty: 20, unitPrice: 45000 }],
  });
  purchase.receiveGoods({
    receiptNumber: 'GR-2026-001',
    purchaseOrderId: po1,
    receivedAt: '2026-12-01T09:00:00Z',
    lines: [{ itemId: item1, qtyReceived: 20, unitCost: 45000 }],
  });

  const po2 = purchase.createPurchaseOrder({
    poNumber: 'PO-2026-002',
    supplierId: supId,
    orderDate: '2026-12-02',
    lines: [{ itemId: item1, qty: 15, unitPrice: 48000 }],
  });
  purchase.receiveGoods({
    receiptNumber: 'GR-2026-002',
    purchaseOrderId: po2,
    receivedAt: '2026-12-02T09:00:00Z',
    lines: [{ itemId: item1, qtyReceived: 15, unitCost: 48000 }],
  });

  // Seed raw material
  const po3 = purchase.createPurchaseOrder({
    poNumber: 'PO-2026-003',
    supplierId: supId,
    orderDate: '2026-12-02',
    lines: [{ itemId: item2, qty: 50, unitPrice: 15000 }],
  });
  purchase.receiveGoods({
    receiptNumber: 'GR-2026-003',
    purchaseOrderId: po3,
    receivedAt: '2026-12-02T10:00:00Z',
    lines: [{ itemId: item2, qtyReceived: 50, unitCost: 15000 }],
  });

  // Seed 1 Sales Order + Delivery + Invoice
  const so1 = sales.createSalesOrder({
    soNumber: 'SO-2026-001',
    customerId: custId,
    orderDate: '2026-12-02',
    lines: [{ itemId: item1, qty: 10, unitPrice: 65000 }],
  });
  const del1 = sales.deliverGoods({
    deliveryNumber: 'DEL-2026-001',
    salesOrderId: so1,
    deliveredAt: '2026-12-02T11:00:00Z',
    lines: [{ itemId: item1, qtyDelivered: 10, unitPrice: 65000 }],
  });
  sales.createSalesInvoice({
    invoiceNumber: 'SINV-2026-001',
    fakturNumber: '010.001-26.00000001',
    kodeObjekPajak: '010',
    deliveryId: del1.deliveryId,
    customerId: custId,
    invoiceDate: '2026-12-02',
    ppnRate: 0.11,
  });
}

seedIfEmpty();

const app = express();
app.use(express.json());
app.use(express.static(path.join(process.cwd(), 'public')));

app.get('/api/inventory', (_req, res) => {
  res.json(fifo.getInventoryReport());
});

app.get('/api/stock-card/:itemId', (req, res) => {
  res.json(fifo.getStockCard(Number(req.params.itemId)));
});

app.get('/api/partners', (_req, res) => {
  const suppliers = db.prepare(`SELECT * FROM suppliers`).all();
  const customers = db.prepare(`SELECT * FROM customers`).all();
  const maklonPartners = db.prepare(`SELECT * FROM maklon_partners`).all();
  res.json({ suppliers, customers, maklonPartners });
});

app.get('/api/invoices', (_req, res) => {
  const rows = db
    .prepare(
      `SELECT si.*, c.name as customer_name, c.npwp
       FROM sales_invoices si
       JOIN customers c ON c.id = si.customer_id
       ORDER BY si.id DESC`
    )
    .all();
  res.json(rows);
});

app.post('/api/purchase/receive', (req, res) => {
  try {
    const { supplierId, itemId, qty, unitCost } = req.body;
    const ts = Date.now();
    const poId = purchase.createPurchaseOrder({
      poNumber: `PO-${ts}`,
      supplierId: Number(supplierId),
      orderDate: new Date().toISOString().slice(0, 10),
      lines: [{ itemId: Number(itemId), qty: Number(qty), unitPrice: Number(unitCost) }],
    });
    const grId = purchase.receiveGoods({
      receiptNumber: `GR-${ts}`,
      purchaseOrderId: poId,
      receivedAt: new Date().toISOString(),
      lines: [{ itemId: Number(itemId), qtyReceived: Number(qty), unitCost: Number(unitCost) }],
    });
    res.json({ ok: true, poId, grId });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/sales/deliver', (req, res) => {
  try {
    const { customerId, itemId, qty, unitPrice } = req.body;
    const ts = Date.now();
    const soId = sales.createSalesOrder({
      soNumber: `SO-${ts}`,
      customerId: Number(customerId),
      orderDate: new Date().toISOString().slice(0, 10),
      lines: [{ itemId: Number(itemId), qty: Number(qty), unitPrice: Number(unitPrice) }],
    });
    const del = sales.deliverGoods({
      deliveryNumber: `DEL-${ts}`,
      salesOrderId: soId,
      deliveredAt: new Date().toISOString(),
      lines: [{ itemId: Number(itemId), qtyDelivered: Number(qty), unitPrice: Number(unitPrice) }],
    });
    const inv = sales.createSalesInvoice({
      invoiceNumber: `SINV-${ts}`,
      fakturNumber: `010.001-26.${String(ts).slice(-8)}`,
      kodeObjekPajak: '010',
      deliveryId: del.deliveryId,
      customerId: Number(customerId),
      invoiceDate: new Date().toISOString().slice(0, 10),
      ppnRate: 0.11,
    });
    res.json({ ok: true, delivery: del, invoice: inv });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get('/api/sales/efaktur-csv', (_req, res) => {
  const csv = sales.exportEfakturCsv();
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="efaktur_keluaran.csv"');
  res.send(csv);
});

const PORT = 3000;
app.listen(PORT, '0.0.0.0', () => {
  const nets = os.networkInterfaces();
  const lanIps: string[] = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] ?? []) {
      if (net.family === 'IPv4' && !net.internal) {
        lanIps.push(net.address);
      }
    }
  }
  console.log(`Server berjalan di http://localhost:${PORT}`);
  if (lanIps.length > 0) {
    console.log(`Akses dari jaringan Wi-Fi yang sama: http://${lanIps[0]}:${PORT}`);
  }
});
