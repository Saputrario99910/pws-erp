import Database from 'better-sqlite3';
import { FifoService } from './fifo.service';

export class PurchaseService {
  private fifo: FifoService;

  constructor(private db: Database.Database) {
    this.fifo = new FifoService(db);
  }

  createPurchaseOrder(params: {
    poNumber: string;
    supplierId: number;
    orderDate: string;
    lines: Array<{ itemId: number; qty: number; unitPrice: number }>;
  }): number {
    return this.db.transaction(() => {
      const poInfo = this.db
        .prepare(`INSERT INTO purchase_orders (po_number, supplier_id, order_date, status) VALUES (?, ?, ?, 'open')`)
        .run(params.poNumber, params.supplierId, params.orderDate);
      const poId = Number(poInfo.lastInsertRowid);

      const lineStmt = this.db.prepare(
        `INSERT INTO purchase_order_lines (purchase_order_id, item_id, qty, unit_price) VALUES (?, ?, ?, ?)`
      );
      for (const line of params.lines) {
        lineStmt.run(poId, line.itemId, line.qty, line.unitPrice);
      }
      return poId;
    })();
  }

  receiveGoods(params: {
    receiptNumber: string;
    purchaseOrderId: number;
    receivedAt: string;
    lines: Array<{ itemId: number; qtyReceived: number; unitCost: number }>;
  }): number {
    return this.db.transaction(() => {
      const grInfo = this.db
        .prepare(`INSERT INTO goods_receipts (receipt_number, purchase_order_id, received_at) VALUES (?, ?, ?)`)
        .run(params.receiptNumber, params.purchaseOrderId, params.receivedAt);
      const grId = Number(grInfo.lastInsertRowid);

      const lineStmt = this.db.prepare(
        `INSERT INTO goods_receipt_lines (goods_receipt_id, item_id, qty_received, unit_cost) VALUES (?, ?, ?, ?)`
      );

      for (const line of params.lines) {
        const lineInfo = lineStmt.run(grId, line.itemId, line.qtyReceived, line.unitCost);
        this.fifo.createLayer({
          itemId: line.itemId,
          sourceType: 'purchase_receipt',
          sourceId: grId,
          sourceLineId: Number(lineInfo.lastInsertRowid),
          receivedAt: params.receivedAt,
          qty: line.qtyReceived,
          unitCost: line.unitCost,
        });
      }

      this.db.prepare(`UPDATE purchase_orders SET status = 'received' WHERE id = ?`).run(params.purchaseOrderId);
      return grId;
    })();
  }

  createPurchaseInvoice(params: {
    invoiceNumber: string;
    goodsReceiptId: number;
    supplierId: number;
    invoiceDate: string;
    ppnRate: number; // e.g., 0.11 for 11%
  }) {
    return this.db.transaction(() => {
      const lines = this.db
        .prepare(
          `SELECT grl.qty_received, grl.unit_cost, i.is_taxable
           FROM goods_receipt_lines grl
           JOIN items i ON i.id = grl.item_id
           WHERE grl.goods_receipt_id = ?`
        )
        .all(params.goodsReceiptId) as Array<{ qty_received: number; unit_cost: number; is_taxable: number }>;

      let dpp = 0;
      let taxableDpp = 0;
      for (const l of lines) {
        const lineTotal = l.qty_received * l.unit_cost;
        dpp += lineTotal;
        if (l.is_taxable === 1) {
          taxableDpp += lineTotal;
        }
      }

      dpp = Number(dpp.toFixed(4));
      const ppnAmount = Number((taxableDpp * params.ppnRate).toFixed(4));
      const totalAmount = Number((dpp + ppnAmount).toFixed(4));

      const info = this.db
        .prepare(
          `INSERT INTO purchase_invoices (invoice_number, goods_receipt_id, supplier_id, invoice_date, dpp, ppn_rate, ppn_amount, total_amount)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.invoiceNumber,
          params.goodsReceiptId,
          params.supplierId,
          params.invoiceDate,
          dpp,
          params.ppnRate,
          ppnAmount,
          totalAmount
        );

      return {
        id: Number(info.lastInsertRowid),
        dpp,
        ppnAmount,
        totalAmount,
      };
    })();
  }

  returnPurchase(params: {
    returnNumber: string;
    goodsReceiptId: number;
    itemId: number;
    qtyReturned: number;
    returnedAt: string;
  }) {
    return this.db.transaction(() => {
      const prInfo = this.db
        .prepare(
          `INSERT INTO purchase_returns (return_number, goods_receipt_id, item_id, qty_returned, total_cost, returned_at)
           VALUES (?, ?, ?, ?, 0, ?)`
        )
        .run(params.returnNumber, params.goodsReceiptId, params.itemId, params.qtyReturned, params.returnedAt);
      const prId = Number(prInfo.lastInsertRowid);

      const result = this.fifo.consumeFromSpecificLayer({
        sourceType: 'purchase_receipt',
        sourceId: params.goodsReceiptId,
        itemId: params.itemId,
        usageType: 'purchase_return',
        usageId: prId,
        qty: params.qtyReturned,
        usedAt: params.returnedAt,
      });

      this.db.prepare(`UPDATE purchase_returns SET total_cost = ? WHERE id = ?`).run(result.totalCost, prId);
      return { id: prId, totalCost: result.totalCost };
    })();
  }
}
