import Database from 'better-sqlite3';
import { FifoService } from './fifo.service';

export class SalesService {
  private fifo: FifoService;

  constructor(private db: Database.Database) {
    this.fifo = new FifoService(db);
  }

  createSalesOrder(params: {
    soNumber: string;
    customerId: number;
    orderDate: string;
    lines: Array<{ itemId: number; qty: number; unitPrice: number }>;
  }): number {
    return this.db.transaction(() => {
      const soInfo = this.db
        .prepare(`INSERT INTO sales_orders (so_number, customer_id, order_date, status) VALUES (?, ?, ?, 'open')`)
        .run(params.soNumber, params.customerId, params.orderDate);
      const soId = Number(soInfo.lastInsertRowid);

      const lineStmt = this.db.prepare(
        `INSERT INTO sales_order_lines (sales_order_id, item_id, qty, unit_price) VALUES (?, ?, ?, ?)`
      );
      for (const line of params.lines) {
        lineStmt.run(soId, line.itemId, line.qty, line.unitPrice);
      }
      return soId;
    })();
  }

  deliverGoods(params: {
    deliveryNumber: string;
    salesOrderId: number;
    deliveredAt: string;
    lines: Array<{ itemId: number; qtyDelivered: number; unitPrice: number }>;
  }) {
    return this.db.transaction(() => {
      const delInfo = this.db
        .prepare(`INSERT INTO deliveries (delivery_number, sales_order_id, delivered_at) VALUES (?, ?, ?)`)
        .run(params.deliveryNumber, params.salesOrderId, params.deliveredAt);
      const deliveryId = Number(delInfo.lastInsertRowid);

      const lineStmt = this.db.prepare(
        `INSERT INTO delivery_lines (delivery_id, item_id, qty_delivered, unit_price, total_cogs) VALUES (?, ?, ?, ?, ?)`
      );

      let totalDeliveryCogs = 0;
      for (const line of params.lines) {
        const lineInfo = lineStmt.run(deliveryId, line.itemId, line.qtyDelivered, line.unitPrice, 0);
        const lineId = Number(lineInfo.lastInsertRowid);

        const consumed = this.fifo.consume({
          itemId: line.itemId,
          usageType: 'sales_delivery',
          usageId: deliveryId,
          usageLineId: lineId,
          qty: line.qtyDelivered,
          usedAt: params.deliveredAt,
        });

        this.db.prepare(`UPDATE delivery_lines SET total_cogs = ? WHERE id = ?`).run(consumed.totalCost, lineId);
        totalDeliveryCogs = Number((totalDeliveryCogs + consumed.totalCost).toFixed(4));
      }

      this.db.prepare(`UPDATE sales_orders SET status = 'delivered' WHERE id = ?`).run(params.salesOrderId);
      return { deliveryId, totalCogs: totalDeliveryCogs };
    })();
  }

  createSalesInvoice(params: {
    invoiceNumber: string;
    fakturNumber: string;
    kodeObjekPajak?: string;
    deliveryId: number;
    customerId: number;
    invoiceDate: string;
    ppnRate: number; // e.g., 0.11
  }) {
    return this.db.transaction(() => {
      const lines = this.db
        .prepare(
          `SELECT dl.qty_delivered, dl.unit_price, i.is_taxable
           FROM delivery_lines dl
           JOIN items i ON i.id = dl.item_id
           WHERE dl.delivery_id = ?`
        )
        .all(params.deliveryId) as Array<{ qty_delivered: number; unit_price: number; is_taxable: number }>;

      let dpp = 0;
      let taxableDpp = 0;
      for (const l of lines) {
        const lineTotal = l.qty_delivered * l.unit_price;
        dpp += lineTotal;
        if (l.is_taxable === 1) {
          taxableDpp += lineTotal;
        }
      }

      dpp = Number(dpp.toFixed(4));
      const ppnAmount = Number((taxableDpp * params.ppnRate).toFixed(4));
      const totalAmount = Number((dpp + ppnAmount).toFixed(4));
      const kodeObjekPajak = params.kodeObjekPajak ?? '010';

      const info = this.db
        .prepare(
          `INSERT INTO sales_invoices (invoice_number, faktur_number, kode_objek_pajak, delivery_id, customer_id, invoice_date, dpp, ppn_rate, ppn_amount, total_amount)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.invoiceNumber,
          params.fakturNumber,
          kodeObjekPajak,
          params.deliveryId,
          params.customerId,
          params.invoiceDate,
          dpp,
          params.ppnRate,
          ppnAmount,
          totalAmount
        );

      return {
        id: Number(info.lastInsertRowid),
        fakturNumber: params.fakturNumber,
        dpp,
        ppnAmount,
        totalAmount,
      };
    })();
  }

  returnSales(params: {
    returnNumber: string;
    deliveryId: number;
    itemId: number;
    qtyReturned: number;
    returnedAt: string;
  }) {
    return this.db.transaction(() => {
      const dl = this.db
        .prepare(`SELECT qty_delivered, total_cogs FROM delivery_lines WHERE delivery_id = ? AND item_id = ? LIMIT 1`)
        .get(params.deliveryId, params.itemId) as { qty_delivered: number; total_cogs: number } | undefined;

      if (!dl || params.qtyReturned > dl.qty_delivered) {
        throw new Error('Invalid sales return quantity');
      }

      const originalUnitCost = Number((dl.total_cogs / dl.qty_delivered).toFixed(4));

      const srInfo = this.db
        .prepare(
          `INSERT INTO sales_returns (return_number, delivery_id, item_id, qty_returned, unit_cost, returned_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(params.returnNumber, params.deliveryId, params.itemId, params.qtyReturned, originalUnitCost, params.returnedAt);
      const srId = Number(srInfo.lastInsertRowid);

      const layerId = this.fifo.createLayer({
        itemId: params.itemId,
        sourceType: 'sales_return',
        sourceId: srId,
        receivedAt: params.returnedAt,
        qty: params.qtyReturned,
        unitCost: originalUnitCost,
      });

      return { id: srId, layerId, unitCost: originalUnitCost };
    })();
  }

  exportEfakturCsv(invoiceIds?: number[]): string {
    let query = `
      SELECT c.npwp, c.name, c.address, si.faktur_number, si.dpp, si.ppn_amount, si.kode_objek_pajak
      FROM sales_invoices si
      JOIN customers c ON c.id = si.customer_id
    `;
    const rows = (
      invoiceIds && invoiceIds.length > 0
        ? this.db.prepare(`${query} WHERE si.id IN (${invoiceIds.map(() => '?').join(',')}) ORDER BY si.id ASC`).all(...invoiceIds)
        : this.db.prepare(`${query} ORDER BY si.id ASC`).all()
    ) as Array<{
      npwp: string;
      name: string;
      address: string;
      faktur_number: string;
      dpp: number;
      ppn_amount: number;
      kode_objek_pajak: string;
    }>;

    const escapeCsv = (val: string | number) => {
      const str = String(val);
      if (str.includes(',') || str.includes('"') || str.includes('\n')) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    const header = 'NPWP,nama,alamat,nomor_faktur,DPP,PPN,kode_objek_pajak';
    const lines = rows.map((r) =>
      [
        escapeCsv(r.npwp),
        escapeCsv(r.name),
        escapeCsv(r.address),
        escapeCsv(r.faktur_number),
        escapeCsv(r.dpp),
        escapeCsv(r.ppn_amount),
        escapeCsv(r.kode_objek_pajak),
      ].join(',')
    );

    return [header, ...lines].join('\n');
  }
}
