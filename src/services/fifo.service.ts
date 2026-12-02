import Database from 'better-sqlite3';

export type LayerSourceType = 'purchase_receipt' | 'production_output' | 'sales_return' | 'adjustment_in';
export type LayerUsageType = 'sales_delivery' | 'production_consume' | 'purchase_return' | 'adjustment_out';

export interface StockLayer {
  id: number;
  item_id: number;
  source_type: LayerSourceType;
  source_id: number;
  source_line_id: number | null;
  received_at: string;
  qty_initial: number;
  qty_remaining: number;
  unit_cost: number;
  status: 'active' | 'exhausted' | 'void';
}

export interface ConsumeResult {
  totalCost: number;
  usages: Array<{
    stockLayerId: number;
    qtyUsed: number;
    unitCost: number;
    totalCost: number;
  }>;
}

export class FifoService {
  constructor(private db: Database.Database) {}

  createLayer(params: {
    itemId: number;
    sourceType: LayerSourceType;
    sourceId: number;
    sourceLineId?: number | null;
    receivedAt: string;
    qty: number;
    unitCost: number;
  }): number {
    if (params.qty <= 0) {
      throw new Error('Quantity for new FIFO layer must be greater than 0');
    }
    const stmt = this.db.prepare(`
      INSERT INTO stock_layers (item_id, source_type, source_id, source_line_id, received_at, qty_initial, qty_remaining, unit_cost, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')
    `);
    const info = stmt.run(
      params.itemId,
      params.sourceType,
      params.sourceId,
      params.sourceLineId ?? null,
      params.receivedAt,
      params.qty,
      params.qty,
      params.unitCost
    );
    return Number(info.lastInsertRowid);
  }

  consume(params: {
    itemId: number;
    usageType: LayerUsageType;
    usageId: number;
    usageLineId?: number | null;
    qty: number;
    usedAt: string;
  }): ConsumeResult {
    if (params.qty <= 0) {
      throw new Error('Consume quantity must be greater than 0');
    }

    const tx = this.db.transaction(() => {
      const layers = this.db
        .prepare(
          `SELECT * FROM stock_layers
           WHERE item_id = ? AND status = 'active' AND qty_remaining > 0
           ORDER BY received_at ASC, id ASC`
        )
        .all(params.itemId) as StockLayer[];

      const totalAvailable = layers.reduce((sum, l) => sum + l.qty_remaining, 0);
      if (totalAvailable < params.qty) {
        throw new Error(
          `Insufficient stock for item ${params.itemId}: requested ${params.qty}, available ${totalAvailable}`
        );
      }

      let remainingToConsume = params.qty;
      let totalCost = 0;
      const usages: ConsumeResult['usages'] = [];

      const updateLayerStmt = this.db.prepare(
        `UPDATE stock_layers SET qty_remaining = ?, status = ? WHERE id = ?`
      );
      const insertUsageStmt = this.db.prepare(`
        INSERT INTO stock_layer_usage (stock_layer_id, usage_type, usage_id, usage_line_id, qty_used, unit_cost, total_cost, used_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const layer of layers) {
        if (remainingToConsume <= 0) break;

        const qtyFromLayer = Math.min(layer.qty_remaining, remainingToConsume);
        const newRemaining = Number((layer.qty_remaining - qtyFromLayer).toFixed(4));
        const newStatus = newRemaining <= 0 ? 'exhausted' : 'active';
        const costFromLayer = Number((qtyFromLayer * layer.unit_cost).toFixed(4));

        updateLayerStmt.run(newRemaining, newStatus, layer.id);
        insertUsageStmt.run(
          layer.id,
          params.usageType,
          params.usageId,
          params.usageLineId ?? null,
          qtyFromLayer,
          layer.unit_cost,
          costFromLayer,
          params.usedAt
        );

        usages.push({
          stockLayerId: layer.id,
          qtyUsed: qtyFromLayer,
          unitCost: layer.unit_cost,
          totalCost: costFromLayer,
        });

        totalCost = Number((totalCost + costFromLayer).toFixed(4));
        remainingToConsume = Number((remainingToConsume - qtyFromLayer).toFixed(4));
      }

      return { totalCost, usages };
    });

    return tx();
  }

  consumeFromSpecificLayer(params: {
    sourceType: LayerSourceType;
    sourceId: number;
    itemId: number;
    usageType: LayerUsageType;
    usageId: number;
    qty: number;
    usedAt: string;
  }): ConsumeResult {
    const tx = this.db.transaction(() => {
      const layer = this.db
        .prepare(
          `SELECT * FROM stock_layers
           WHERE source_type = ? AND source_id = ? AND item_id = ? AND status = 'active'
           LIMIT 1`
        )
        .get(params.sourceType, params.sourceId, params.itemId) as StockLayer | undefined;

      if (!layer || layer.qty_remaining < params.qty) {
        throw new Error(
          `Insufficient remaining quantity in specific layer (${params.sourceType}#${params.sourceId}) for return`
        );
      }

      const newRemaining = Number((layer.qty_remaining - params.qty).toFixed(4));
      const newStatus = newRemaining <= 0 ? 'exhausted' : 'active';
      const totalCost = Number((params.qty * layer.unit_cost).toFixed(4));

      this.db
        .prepare(`UPDATE stock_layers SET qty_remaining = ?, status = ? WHERE id = ?`)
        .run(newRemaining, newStatus, layer.id);

      this.db
        .prepare(
          `INSERT INTO stock_layer_usage (stock_layer_id, usage_type, usage_id, usage_line_id, qty_used, unit_cost, total_cost, used_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`
        )
        .run(layer.id, params.usageType, params.usageId, params.qty, layer.unit_cost, totalCost, params.usedAt);

      return {
        totalCost,
        usages: [
          {
            stockLayerId: layer.id,
            qtyUsed: params.qty,
            unitCost: layer.unit_cost,
            totalCost,
          },
        ],
      };
    });

    return tx();
  }

  getAvailableStock(itemId: number): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(qty_remaining), 0) as total
         FROM stock_layers
         WHERE item_id = ? AND status = 'active'`
      )
      .get(itemId) as { total: number };
    return row.total;
  }

  getStockCard(itemId: number) {
    const layers = this.db
      .prepare(
        `SELECT id, source_type, source_id, received_at, qty_initial, qty_remaining, unit_cost, status
         FROM stock_layers
         WHERE item_id = ?
         ORDER BY received_at ASC, id ASC`
      )
      .all(itemId) as StockLayer[];

    const usages = this.db
      .prepare(
        `SELECT u.id, u.stock_layer_id, u.usage_type, u.usage_id, u.qty_used, u.unit_cost, u.total_cost, u.used_at
         FROM stock_layer_usage u
         JOIN stock_layers l ON l.id = u.stock_layer_id
         WHERE l.item_id = ?
         ORDER BY u.used_at ASC, u.id ASC`
      )
      .all(itemId);

    const totalQty = layers
      .filter((l) => l.status === 'active')
      .reduce((sum, l) => sum + l.qty_remaining, 0);
    const totalValue = layers
      .filter((l) => l.status === 'active')
      .reduce((sum, l) => sum + l.qty_remaining * l.unit_cost, 0);

    return {
      itemId,
      totalQty,
      totalValue: Number(totalValue.toFixed(4)),
      layers,
      usages,
    };
  }

  getInventoryReport() {
    return this.db
      .prepare(
        `SELECT
           i.id as item_id,
           i.sku,
           i.name,
           i.unit,
           i.business_type,
           COALESCE(SUM(CASE WHEN l.status = 'active' THEN l.qty_remaining ELSE 0 END), 0) as qty_on_hand,
           COALESCE(SUM(CASE WHEN l.status = 'active' THEN l.qty_remaining * l.unit_cost ELSE 0 END), 0) as inventory_value
         FROM items i
         LEFT JOIN stock_layers l ON l.item_id = i.id
         GROUP BY i.id
         ORDER BY i.sku ASC`
      )
      .all();
  }
}
