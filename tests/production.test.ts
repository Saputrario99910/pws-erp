import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { createDatabase } from '../src/db/schema';
import { FifoService } from '../src/services/fifo.service';
import { PurchaseService } from '../src/services/purchase.service';
import { SalesService } from '../src/services/sales.service';
import { ProductionService } from '../src/services/production.service';

describe('Production & Maklon FIFO Costing', () => {
  let db: Database.Database;
  let fifo: FifoService;
  let purchase: PurchaseService;
  let sales: SalesService;
  let production: ProductionService;

  let rawSteelId: number;
  let finishedBracketId: number;
  let supplierId: number;
  let customerId: number;
  let maklonPartnerId: number;

  beforeEach(() => {
    db = createDatabase(':memory:');
    fifo = new FifoService(db);
    purchase = new PurchaseService(db);
    sales = new SalesService(db);
    production = new ProductionService(db);

    rawSteelId = Number(
      db
        .prepare(`INSERT INTO items (sku, name, unit, business_type, is_taxable) VALUES (?, ?, ?, ?, ?)`)
        .run('RAW-001', 'Baja Lembaran', 'KG', 'trading', 1).lastInsertRowid
    );
    finishedBracketId = Number(
      db
        .prepare(`INSERT INTO items (sku, name, unit, business_type, is_taxable) VALUES (?, ?, ?, ?, ?)`)
        .run('FG-MKL-01', 'Bracket Mesin CNC', 'PCS', 'maklon', 1).lastInsertRowid
    );

    supplierId = Number(
      db
        .prepare(`INSERT INTO suppliers (code, name, npwp, address) VALUES (?, ?, ?, ?)`)
        .run('SUP-01', 'PT Baja Utama', '0123456789012345', 'Jakarta').lastInsertRowid
    );
    customerId = Number(
      db
        .prepare(`INSERT INTO customers (code, name, npwp, address) VALUES (?, ?, ?, ?)`)
        .run('CUST-01', 'PT Otomotif Nusantara', '9876543210987654', 'Bekasi').lastInsertRowid
    );
    maklonPartnerId = Number(
      db
        .prepare(`INSERT INTO maklon_partners (code, name, npwp, address) VALUES (?, ?, ?, ?)`)
        .run('MKL-01', 'CV Presisi Bubut', '1122334455667788', 'Tangerang').lastInsertRowid
    );
  });

  it('includes maklon processing cost in finished goods FIFO layer and COGS', () => {
    // 1. Purchase raw material: 20 KG @ Rp 10.000
    const poId = purchase.createPurchaseOrder({
      poNumber: 'PO-RAW-1',
      supplierId,
      orderDate: '2026-12-01',
      lines: [{ itemId: rawSteelId, qty: 20, unitPrice: 10000 }],
    });
    purchase.receiveGoods({
      receiptNumber: 'GR-RAW-1',
      purchaseOrderId: poId,
      receivedAt: '2026-12-01T08:00:00Z',
      lines: [{ itemId: rawSteelId, qtyReceived: 20, unitCost: 10000 }],
    });

    // 2. Create BOM: 2 KG Baja -> 1 PCS Bracket
    const bomId = production.createBom({
      code: 'BOM-BRK-01',
      name: 'BOM Bracket Mesin CNC',
      finishedItemId: finishedBracketId,
      outputQty: 1,
      lines: [{ rawItemId: rawSteelId, qtyRequired: 2 }],
    });

    // 3. Create Maklon Work Order for 5 PCS Bracket, processing cost Rp 25.000 total
    const woId = production.createWorkOrder({
      woNumber: 'WO-MKL-001',
      bomId,
      woType: 'maklon',
      maklonPartnerId,
      plannedQty: 5,
      processingCost: 25000,
      overheadCost: 0,
      createdAt: '2026-12-02T08:00:00Z',
    });

    // 4. Consume raw materials (5 * 2 KG = 10 KG @ 10.000 = 100.000)
    const consumeRes = production.consumeMaterials({
      workOrderId: woId,
      consumedAt: '2026-12-02T09:00:00Z',
    });
    expect(consumeRes.totalMaterialCost).toBe(100000);
    expect(fifo.getAvailableStock(rawSteelId)).toBe(10);

    // 5. Complete Work Order: 5 PCS output
    // HPP = 100.000 (material) + 25.000 (maklon processing) = 125.000 -> unit_cost = 25.000/PCS
    const outputRes = production.completeWorkOrder({
      workOrderId: woId,
      qtyOutput: 5,
      completedAt: '2026-12-02T14:00:00Z',
    });

    expect(outputRes.totalMaterialCost).toBe(100000);
    expect(outputRes.processingCost).toBe(25000);
    expect(outputRes.totalHpp).toBe(125000);
    expect(outputRes.unitCost).toBe(25000);
    expect(fifo.getAvailableStock(finishedBracketId)).toBe(5);

    const card = fifo.getStockCard(finishedBracketId);
    expect(card.layers).toHaveLength(1);
    expect(card.layers[0].source_type).toBe('production_output');
    expect(card.layers[0].unit_cost).toBe(25000);

    // 6. Sell 3 PCS Bracket -> COGS must be 3 * 25.000 = 75.000
    const soId = sales.createSalesOrder({
      soNumber: 'SO-FG-001',
      customerId,
      orderDate: '2026-12-02',
      lines: [{ itemId: finishedBracketId, qty: 3, unitPrice: 40000 }],
    });
    const del = sales.deliverGoods({
      deliveryNumber: 'DEL-FG-001',
      salesOrderId: soId,
      deliveredAt: '2026-12-02T16:00:00Z',
      lines: [{ itemId: finishedBracketId, qtyDelivered: 3, unitPrice: 40000 }],
    });
    expect(del.totalCogs).toBe(75000);
    expect(fifo.getAvailableStock(finishedBracketId)).toBe(2);
  });
});
