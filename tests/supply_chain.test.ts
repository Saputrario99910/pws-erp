import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { createDatabase } from '../src/db/schema';
import { FifoService } from '../src/services/fifo.service';
import { PurchaseService } from '../src/services/purchase.service';
import { SalesService } from '../src/services/sales.service';
import { InventoryService } from '../src/services/inventory.service';

describe('Supply Chain & FIFO Costing System', () => {
  let db: Database.Database;
  let fifo: FifoService;
  let purchase: PurchaseService;
  let sales: SalesService;
  let inventory: InventoryService;
  let itemId: number;
  let supplierId: number;
  let customerId: number;

  beforeEach(() => {
    db = createDatabase(':memory:');
    fifo = new FifoService(db);
    purchase = new PurchaseService(db);
    sales = new SalesService(db);
    inventory = new InventoryService(db);

    itemId = Number(
      db
        .prepare(`INSERT INTO items (sku, name, unit, business_type, is_taxable) VALUES (?, ?, ?, ?, ?)`)
        .run('SP-001', 'Kampas Rem Depan', 'PCS', 'trading', 1).lastInsertRowid
    );

    supplierId = Number(
      db
        .prepare(`INSERT INTO suppliers (code, name, npwp, address) VALUES (?, ?, ?, ?)`)
        .run('SUP-01', 'PT Sumber Part', '0123456789012345', 'Jl. Industri No. 1, Jakarta').lastInsertRowid
    );

    customerId = Number(
      db
        .prepare(`INSERT INTO customers (code, name, npwp, address) VALUES (?, ?, ?, ?)`)
        .run('CUST-01', 'Bengkel Maju Jaya', '9876543210987654', 'Jl. Sudirman No. 10, Bandung').lastInsertRowid
    );
  });

  it('handles Purchase -> Goods Receipt -> Purchase Invoice with PPN Masukan', () => {
    const poId = purchase.createPurchaseOrder({
      poNumber: 'PO-2026-001',
      supplierId,
      orderDate: '2026-12-01',
      lines: [{ itemId, qty: 10, unitPrice: 50000 }],
    });

    const grId = purchase.receiveGoods({
      receiptNumber: 'GR-2026-001',
      purchaseOrderId: poId,
      receivedAt: '2026-12-01T10:00:00Z',
      lines: [{ itemId, qtyReceived: 10, unitCost: 50000 }],
    });

    const inv = purchase.createPurchaseInvoice({
      invoiceNumber: 'PINV-2026-001',
      goodsReceiptId: grId,
      supplierId,
      invoiceDate: '2026-12-01',
      ppnRate: 0.11,
    });

    expect(inv.dpp).toBe(500000);
    expect(inv.ppnAmount).toBe(55000);
    expect(inv.totalAmount).toBe(555000);
    expect(fifo.getAvailableStock(itemId)).toBe(10);
  });

  it('handles multiple layer FIFO consumption accurately', () => {
    const po1 = purchase.createPurchaseOrder({
      poNumber: 'PO-001',
      supplierId,
      orderDate: '2026-12-01',
      lines: [{ itemId, qty: 10, unitPrice: 1000 }],
    });
    purchase.receiveGoods({
      receiptNumber: 'GR-001',
      purchaseOrderId: po1,
      receivedAt: '2026-12-01T08:00:00Z',
      lines: [{ itemId, qtyReceived: 10, unitCost: 1000 }],
    });

    const po2 = purchase.createPurchaseOrder({
      poNumber: 'PO-002',
      supplierId,
      orderDate: '2026-12-02',
      lines: [{ itemId, qty: 20, unitPrice: 1500 }],
    });
    purchase.receiveGoods({
      receiptNumber: 'GR-002',
      purchaseOrderId: po2,
      receivedAt: '2026-12-02T08:00:00Z',
      lines: [{ itemId, qtyReceived: 20, unitCost: 1500 }],
    });

    // Consume 15 pcs: 10 * 1000 + 5 * 1500 = 17500
    const soId = sales.createSalesOrder({
      soNumber: 'SO-001',
      customerId,
      orderDate: '2026-12-02',
      lines: [{ itemId, qty: 15, unitPrice: 2500 }],
    });

    const delivery = sales.deliverGoods({
      deliveryNumber: 'DEL-001',
      salesOrderId: soId,
      deliveredAt: '2026-12-02T10:00:00Z',
      lines: [{ itemId, qtyDelivered: 15, unitPrice: 2500 }],
    });

    expect(delivery.totalCogs).toBe(17500);
    expect(fifo.getAvailableStock(itemId)).toBe(15);

    const card = fifo.getStockCard(itemId);
    expect(card.layers).toHaveLength(2);
    expect(card.layers[0].status).toBe('exhausted');
    expect(card.layers[1].qty_remaining).toBe(15);
    expect(card.totalValue).toBe(22500);
  });

  it('handles partial purchase return and sales return recalculation', () => {
    const poId = purchase.createPurchaseOrder({
      poNumber: 'PO-RET-1',
      supplierId,
      orderDate: '2026-12-01',
      lines: [{ itemId, qty: 10, unitPrice: 2000 }],
    });
    const grId = purchase.receiveGoods({
      receiptNumber: 'GR-RET-1',
      purchaseOrderId: poId,
      receivedAt: '2026-12-01T08:00:00Z',
      lines: [{ itemId, qtyReceived: 10, unitCost: 2000 }],
    });

    // Partial purchase return: 2 pcs
    const pret = purchase.returnPurchase({
      returnNumber: 'PRET-001',
      goodsReceiptId: grId,
      itemId,
      qtyReturned: 2,
      returnedAt: '2026-12-01T09:00:00Z',
    });
    expect(pret.totalCost).toBe(4000);
    expect(fifo.getAvailableStock(itemId)).toBe(8);

    // Deliver 5 pcs
    const soId = sales.createSalesOrder({
      soNumber: 'SO-RET-1',
      customerId,
      orderDate: '2026-12-02',
      lines: [{ itemId, qty: 5, unitPrice: 3500 }],
    });
    const del = sales.deliverGoods({
      deliveryNumber: 'DEL-RET-1',
      salesOrderId: soId,
      deliveredAt: '2026-12-02T10:00:00Z',
      lines: [{ itemId, qtyDelivered: 5, unitPrice: 3500 }],
    });
    expect(del.totalCogs).toBe(10000);
    expect(fifo.getAvailableStock(itemId)).toBe(3);

    // Partial sales return: 2 pcs -> creates new FIFO layer at original COGS (2000)
    const sret = sales.returnSales({
      returnNumber: 'SRET-001',
      deliveryId: del.deliveryId,
      itemId,
      qtyReturned: 2,
      returnedAt: '2026-12-02T12:00:00Z',
    });
    expect(sret.unitCost).toBe(2000);
    expect(fifo.getAvailableStock(itemId)).toBe(5);
  });

  it('handles stock opname adjustments (in and out) and inventory report', () => {
    const poId = purchase.createPurchaseOrder({
      poNumber: 'PO-ADJ-1',
      supplierId,
      orderDate: '2026-12-01',
      lines: [{ itemId, qty: 10, unitPrice: 1000 }],
    });
    purchase.receiveGoods({
      receiptNumber: 'GR-ADJ-1',
      purchaseOrderId: poId,
      receivedAt: '2026-12-01T08:00:00Z',
      lines: [{ itemId, qtyReceived: 10, unitCost: 1000 }],
    });

    // Opname finds 12 pcs (+2 surplus)
    const adjIn = inventory.stockOpnameAdjustment({
      adjustmentNumber: 'ADJ-001',
      itemId,
      physicalQty: 12,
      unitCostIfIn: 1100,
      reason: 'Stock opname surplus',
      adjustedAt: '2026-12-01T15:00:00Z',
    });
    expect(adjIn.adjustmentType).toBe('in');
    expect(fifo.getAvailableStock(itemId)).toBe(12);

    // Opname finds 9 pcs (-3 shortage, consumes oldest FIFO first)
    const adjOut = inventory.stockOpnameAdjustment({
      adjustmentNumber: 'ADJ-002',
      itemId,
      physicalQty: 9,
      reason: 'Damaged items',
      adjustedAt: '2026-12-01T16:00:00Z',
    });
    expect(adjOut.adjustmentType).toBe('out');
    expect(adjOut.totalCost).toBe(3000); // 3 * 1000
    expect(fifo.getAvailableStock(itemId)).toBe(9);

    const report = fifo.getInventoryReport() as Array<{ sku: string; qty_on_hand: number; inventory_value: number }>;
    expect(report).toHaveLength(1);
    expect(report[0].sku).toBe('SP-001');
    expect(report[0].qty_on_hand).toBe(9);
    expect(report[0].inventory_value).toBe(7 * 1000 + 2 * 1100);
  });

  it('generates Sales Invoice with PPN Keluaran and exports e-Faktur CSV', () => {
    const poId = purchase.createPurchaseOrder({
      poNumber: 'PO-INV-1',
      supplierId,
      orderDate: '2026-12-01',
      lines: [{ itemId, qty: 10, unitPrice: 10000 }],
    });
    purchase.receiveGoods({
      receiptNumber: 'GR-INV-1',
      purchaseOrderId: poId,
      receivedAt: '2026-12-01T08:00:00Z',
      lines: [{ itemId, qtyReceived: 10, unitCost: 10000 }],
    });

    const soId = sales.createSalesOrder({
      soNumber: 'SO-INV-1',
      customerId,
      orderDate: '2026-12-02',
      lines: [{ itemId, qty: 4, unitPrice: 15000 }],
    });
    const del = sales.deliverGoods({
      deliveryNumber: 'DEL-INV-1',
      salesOrderId: soId,
      deliveredAt: '2026-12-02T10:00:00Z',
      lines: [{ itemId, qtyDelivered: 4, unitPrice: 15000 }],
    });

    const sinv = sales.createSalesInvoice({
      invoiceNumber: 'SINV-2026-001',
      fakturNumber: '010.001-26.00000001',
      kodeObjekPajak: '010',
      deliveryId: del.deliveryId,
      customerId,
      invoiceDate: '2026-12-02',
      ppnRate: 0.11,
    });

    expect(sinv.dpp).toBe(60000);
    expect(sinv.ppnAmount).toBe(6600);
    expect(sinv.totalAmount).toBe(66600);

    const csv = sales.exportEfakturCsv([sinv.id]);
    const lines = csv.split('\n');
    expect(lines[0]).toBe('NPWP,nama,alamat,nomor_faktur,DPP,PPN,kode_objek_pajak');
    expect(lines[1]).toBe(
      '9876543210987654,Bengkel Maju Jaya,"Jl. Sudirman No. 10, Bandung",010.001-26.00000001,60000,6600,010'
    );
  });
});
