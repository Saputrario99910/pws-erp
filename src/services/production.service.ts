import Database from 'better-sqlite3';
import { FifoService } from './fifo.service';

export class ProductionService {
  private fifo: FifoService;

  constructor(private db: Database.Database) {
    this.fifo = new FifoService(db);
  }

  createBom(params: {
    code: string;
    name: string;
    finishedItemId: number;
    outputQty?: number;
    lines: Array<{ rawItemId: number; qtyRequired: number }>;
  }): number {
    return this.db.transaction(() => {
      const info = this.db
        .prepare(`INSERT INTO boms (code, name, finished_item_id, output_qty) VALUES (?, ?, ?, ?)`)
        .run(params.code, params.name, params.finishedItemId, params.outputQty ?? 1);
      const bomId = Number(info.lastInsertRowid);

      const lineStmt = this.db.prepare(
        `INSERT INTO bom_lines (bom_id, raw_item_id, qty_required) VALUES (?, ?, ?)`
      );
      for (const line of params.lines) {
        lineStmt.run(bomId, line.rawItemId, line.qtyRequired);
      }
      return bomId;
    })();
  }

  createWorkOrder(params: {
    woNumber: string;
    bomId: number;
    woType: 'internal_manufacture' | 'maklon';
    maklonPartnerId?: number | null;
    plannedQty: number;
    processingCost?: number;
    overheadCost?: number;
    createdAt: string;
  }): number {
    if (params.woType === 'maklon' && !params.maklonPartnerId) {
      throw new Error('maklonPartnerId is required for maklon work order');
    }

    const info = this.db
      .prepare(
        `INSERT INTO work_orders (wo_number, bom_id, wo_type, maklon_partner_id, planned_qty, processing_cost, overhead_cost, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`
      )
      .run(
        params.woNumber,
        params.bomId,
        params.woType,
        params.maklonPartnerId ?? null,
        params.plannedQty,
        params.processingCost ?? 0,
        params.overheadCost ?? 0,
        params.createdAt
      );

    return Number(info.lastInsertRowid);
  }

  consumeMaterials(params: { workOrderId: number; consumedAt: string }) {
    return this.db.transaction(() => {
      const wo = this.db
        .prepare(`SELECT * FROM work_orders WHERE id = ?`)
        .get(params.workOrderId) as {
          id: number;
          bom_id: number;
          planned_qty: number;
          status: string;
        };

      if (!wo) throw new Error(`Work order ${params.workOrderId} not found`);
      if (wo.status === 'completed') throw new Error('Work order already completed');

      const bom = this.db.prepare(`SELECT output_qty FROM boms WHERE id = ?`).get(wo.bom_id) as { output_qty: number };
      const bomLines = this.db
        .prepare(`SELECT raw_item_id, qty_required FROM bom_lines WHERE bom_id = ?`)
        .all(wo.bom_id) as Array<{ raw_item_id: number; qty_required: number }>;

      const scaleFactor = wo.planned_qty / bom.output_qty;
      let totalMaterialCost = 0;

      const insertConsume = this.db.prepare(
        `INSERT INTO work_order_consumptions (work_order_id, raw_item_id, qty_consumed, total_cost, consumed_at)
         VALUES (?, ?, ?, ?, ?)`
      );

      for (const line of bomLines) {
        const qtyToConsume = Number((line.qty_required * scaleFactor).toFixed(4));
        const consumed = this.fifo.consume({
          itemId: line.raw_item_id,
          usageType: 'production_consume',
          usageId: wo.id,
          qty: qtyToConsume,
          usedAt: params.consumedAt,
        });

        insertConsume.run(wo.id, line.raw_item_id, qtyToConsume, consumed.totalCost, params.consumedAt);
        totalMaterialCost = Number((totalMaterialCost + consumed.totalCost).toFixed(4));
      }

      this.db.prepare(`UPDATE work_orders SET status = 'in_progress' WHERE id = ?`).run(wo.id);
      return { totalMaterialCost };
    })();
  }

  completeWorkOrder(params: {
    workOrderId: number;
    qtyOutput: number;
    completedAt: string;
    processingCostOverride?: number;
    overheadCostOverride?: number;
  }) {
    return this.db.transaction(() => {
      const wo = this.db
        .prepare(`SELECT * FROM work_orders WHERE id = ?`)
        .get(params.workOrderId) as {
          id: number;
          bom_id: number;
          processing_cost: number;
          overhead_cost: number;
          status: string;
        };

      if (!wo) throw new Error(`Work order ${params.workOrderId} not found`);
      if (wo.status === 'completed') throw new Error('Work order already completed');

      const bom = this.db
        .prepare(`SELECT finished_item_id FROM boms WHERE id = ?`)
        .get(wo.bom_id) as { finished_item_id: number };

      const matRow = this.db
        .prepare(`SELECT COALESCE(SUM(total_cost), 0) as total FROM work_order_consumptions WHERE work_order_id = ?`)
        .get(wo.id) as { total: number };

      const totalMaterialCost = Number(matRow.total.toFixed(4));
      const processingCost = params.processingCostOverride ?? wo.processing_cost;
      const overheadCost = params.overheadCostOverride ?? wo.overhead_cost;
      const totalHpp = Number((totalMaterialCost + processingCost + overheadCost).toFixed(4));
      const unitCost = Number((totalHpp / params.qtyOutput).toFixed(4));

      const layerId = this.fifo.createLayer({
        itemId: bom.finished_item_id,
        sourceType: 'production_output',
        sourceId: wo.id,
        receivedAt: params.completedAt,
        qty: params.qtyOutput,
        unitCost,
      });

      this.db
        .prepare(
          `INSERT INTO work_order_outputs (work_order_id, finished_item_id, qty_output, total_material_cost, processing_cost, overhead_cost, unit_cost, stock_layer_id, output_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          wo.id,
          bom.finished_item_id,
          params.qtyOutput,
          totalMaterialCost,
          processingCost,
          overheadCost,
          unitCost,
          layerId,
          params.completedAt
        );

      this.db
        .prepare(`UPDATE work_orders SET status = 'completed', completed_at = ? WHERE id = ?`)
        .run(params.completedAt, wo.id);

      return {
        layerId,
        totalMaterialCost,
        processingCost,
        overheadCost,
        totalHpp,
        unitCost,
      };
    })();
  }
}
