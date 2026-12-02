import Database from 'better-sqlite3';
import { FifoService } from './fifo.service';

export class InventoryService {
  private fifo: FifoService;

  constructor(private db: Database.Database) {
    this.fifo = new FifoService(db);
  }

  stockOpnameAdjustment(params: {
    adjustmentNumber: string;
    itemId: number;
    physicalQty: number;
    unitCostIfIn?: number;
    reason: string;
    adjustedAt: string;
  }) {
    return this.db.transaction(() => {
      const systemQty = this.fifo.getAvailableStock(params.itemId);
      const diff = Number((params.physicalQty - systemQty).toFixed(4));

      if (diff === 0) {
        return { adjustmentType: 'none', diff: 0, totalCost: 0 };
      }

      if (diff > 0) {
        const unitCost = params.unitCostIfIn ?? 0;
        const info = this.db
          .prepare(
            `INSERT INTO stock_adjustments (adjustment_number, item_id, adjustment_type, qty, unit_cost, reason, adjusted_at)
             VALUES (?, ?, 'in', ?, ?, ?, ?)`
          )
          .run(params.adjustmentNumber, params.itemId, diff, unitCost, params.reason, params.adjustedAt);
        const adjId = Number(info.lastInsertRowid);

        this.fifo.createLayer({
          itemId: params.itemId,
          sourceType: 'adjustment_in',
          sourceId: adjId,
          receivedAt: params.adjustedAt,
          qty: diff,
          unitCost,
        });

        return { adjustmentType: 'in', diff, totalCost: Number((diff * unitCost).toFixed(4)) };
      } else {
        const qtyOut = Math.abs(diff);
        const info = this.db
          .prepare(
            `INSERT INTO stock_adjustments (adjustment_number, item_id, adjustment_type, qty, unit_cost, reason, adjusted_at)
             VALUES (?, ?, 'out', ?, 0, ?, ?)`
          )
          .run(params.adjustmentNumber, params.itemId, qtyOut, params.reason, params.adjustedAt);
        const adjId = Number(info.lastInsertRowid);

        const consumed = this.fifo.consume({
          itemId: params.itemId,
          usageType: 'adjustment_out',
          usageId: adjId,
          qty: qtyOut,
          usedAt: params.adjustedAt,
        });

        return { adjustmentType: 'out', diff: qtyOut, totalCost: consumed.totalCost };
      }
    })();
  }
}
