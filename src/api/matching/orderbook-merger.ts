import BigNumber from 'bignumber.js';
import { OrderBookDepth, OrderBookLevel } from './matching.interface';

export interface ExternalDepthLevel {
  price: string;
  quantity: string;
}

export interface ExternalDepthSnapshot {
  symbol: string;
  bids: ExternalDepthLevel[];
  asks: ExternalDepthLevel[];
  timestamp: number;
}

interface LevelAccumulator {
  priceBN: BigNumber;
  internalQty: BigNumber;
  externalQty: BigNumber;
  orderCount: number;
}

function accumulateSide(internalLevels: OrderBookLevel[], externalLevels: ExternalDepthLevel[]): LevelAccumulator[] {
  const byPrice = new Map<string, LevelAccumulator>();

  for (const lvl of externalLevels) {
    const priceBN = new BigNumber(lvl.price);
    const qtyBN = new BigNumber(lvl.quantity);
    if (!priceBN.isFinite() || !qtyBN.isFinite() || qtyBN.isLessThanOrEqualTo(0)) {
      continue;
    }
    const key = priceBN.toFixed(8);
    const existing = byPrice.get(key);
    if (existing) {
      existing.externalQty = existing.externalQty.plus(qtyBN);
    } else {
      byPrice.set(key, {
        priceBN,
        internalQty: new BigNumber(0),
        externalQty: qtyBN,
        orderCount: 0,
      });
    }
  }

  for (const lvl of internalLevels) {
    const priceBN = new BigNumber(lvl.price);
    const qtyBN = new BigNumber(lvl.quantity);
    if (!priceBN.isFinite() || !qtyBN.isFinite() || qtyBN.isLessThanOrEqualTo(0)) {
      continue;
    }
    const key = priceBN.toFixed(8);
    const existing = byPrice.get(key);
    if (existing) {
      existing.internalQty = existing.internalQty.plus(qtyBN);
      existing.orderCount += lvl.orderCount || 1;
    } else {
      byPrice.set(key, {
        priceBN,
        internalQty: qtyBN,
        externalQty: new BigNumber(0),
        orderCount: lvl.orderCount || 1,
      });
    }
  }

  return Array.from(byPrice.values());
}

function toOrderBookLevel(acc: LevelAccumulator): OrderBookLevel {
  const totalQty = acc.internalQty.plus(acc.externalQty);
  return {
    price: acc.priceBN.toFixed(8),
    quantity: totalQty.toFixed(8),
    orderCount: acc.orderCount,
    internalQuantity: acc.internalQty.toFixed(8),
    externalQuantity: acc.externalQty.toFixed(8),
  };
}

/**
 * Chuẩn hóa sổ lệnh Internal-only với đầy đủ field `internalQuantity` / `externalQuantity`
 */
export function formatInternalOrderBookDepth(internalDepth: OrderBookDepth): OrderBookDepth {
  return {
    symbol: internalDepth.symbol,
    bids: internalDepth.bids.map((lvl) => ({
      ...lvl,
      internalQuantity: new BigNumber(lvl.quantity).toFixed(8),
      externalQuantity: '0.00000000',
    })),
    asks: internalDepth.asks.map((lvl) => ({
      ...lvl,
      internalQuantity: new BigNumber(lvl.quantity).toFixed(8),
      externalQuantity: '0.00000000',
    })),
    timestamp: internalDepth.timestamp,
    source: 'internal',
  };
}

/**
 * Display-Layer OrderBook Merger (Binance L2 + FinTrade Internal):
 * - Gộp theo từng mức giá chính xác 8 chữ số thập phân bằng BigNumber.js.
 * - Lưu tường minh `internalQuantity`, `externalQuantity`, `orderCount` để FE highlight lệnh nội bộ
 *   và lọc tức thì sang chế độ `Internal` không cần đổi kênh WebSocket.
 * - Crossed-Book Guard: Nếu lệnh nội bộ + Binance bị chéo nhẹ vài ms, loại bỏ mức external-only
 *   vi phạm spread để sổ lệnh hiển thị luôn thỏa `bestBid < bestAsk`.
 */
export function mergeOrderBookDepth(
  internalDepth: OrderBookDepth,
  externalDepth: ExternalDepthSnapshot | null | undefined,
  limit = 20,
): OrderBookDepth {
  if (!externalDepth || (externalDepth.bids.length === 0 && externalDepth.asks.length === 0)) {
    return {
      ...formatInternalOrderBookDepth(internalDepth),
      source: 'merged',
    };
  }

  const bidsAcc = accumulateSide(internalDepth.bids, externalDepth.bids).sort(
    (a, b) => b.priceBN.comparedTo(a.priceBN) || 0,
  );
  const asksAcc = accumulateSide(internalDepth.asks, externalDepth.asks).sort(
    (a, b) => a.priceBN.comparedTo(b.priceBN) || 0,
  );

  // Crossed-Book Guard: bảo vệ spread hiển thị khi có độ trễ vài chục ms giữa @trade và @depth20
  const bestInternalAsk = asksAcc.find((a) => a.internalQty.isGreaterThan(0));
  const bestInternalBid = bidsAcc.find((b) => b.internalQty.isGreaterThan(0));

  const cleanBids = bidsAcc.filter((b) => {
    if (b.internalQty.isGreaterThan(0)) return true;
    if (bestInternalAsk && b.priceBN.isGreaterThanOrEqualTo(bestInternalAsk.priceBN)) {
      return false;
    }
    return true;
  });

  const cleanAsks = asksAcc.filter((a) => {
    if (a.internalQty.isGreaterThan(0)) return true;
    if (bestInternalBid && a.priceBN.isLessThanOrEqualTo(bestInternalBid.priceBN)) {
      return false;
    }
    return true;
  });

  const safeLimit = Math.min(Math.max(limit, 1), 100);

  return {
    symbol: internalDepth.symbol,
    bids: cleanBids.slice(0, safeLimit).map(toOrderBookLevel),
    asks: cleanAsks.slice(0, safeLimit).map(toOrderBookLevel),
    timestamp: Math.max(internalDepth.timestamp, externalDepth.timestamp),
    source: 'merged',
  };
}
