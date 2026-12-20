import { formatInternalOrderBookDepth, mergeOrderBookDepth } from './orderbook-merger';

describe('OrderBook Merger (Binance L2 + FinTrade Internal)', () => {
  it('merges same price levels accurately using BigNumber and preserves internal/external breakdown', () => {
    const internal = {
      symbol: 'BTCUSDT',
      bids: [
        { price: '95000.00000000', quantity: '0.25000000', orderCount: 2 },
        { price: '94950.00000000', quantity: '0.50000000', orderCount: 1 },
      ],
      asks: [{ price: '95010.00000000', quantity: '0.10000000', orderCount: 1 }],
      timestamp: 1000,
    };

    const external = {
      symbol: 'BTCUSDT',
      bids: [
        { price: '95000.00', quantity: '1.75' },
        { price: '94990.00', quantity: '3.00' },
      ],
      asks: [
        { price: '95010.00', quantity: '2.40' },
        { price: '95020.00', quantity: '4.10' },
      ],
      timestamp: 2000,
    };

    const merged = mergeOrderBookDepth(internal, external, 20);

    expect(merged.source).toBe('merged');
    expect(merged.timestamp).toBe(2000);
    // Bids sorted descending: 95000 (0.25 + 1.75 = 2.00), 94990 (3.00), 94950 (0.50)
    expect(merged.bids.map((b) => b.price)).toEqual(['95000.00000000', '94990.00000000', '94950.00000000']);
    expect(merged.bids[0]).toEqual({
      price: '95000.00000000',
      quantity: '2.00000000',
      orderCount: 2,
      internalQuantity: '0.25000000',
      externalQuantity: '1.75000000',
    });
    expect(merged.bids[1].internalQuantity).toBe('0.00000000');
    expect(merged.bids[1].externalQuantity).toBe('3.00000000');

    // Asks sorted ascending: 95010 (0.10 + 2.40 = 2.50), 95020 (4.10)
    expect(merged.asks[0]).toEqual({
      price: '95010.00000000',
      quantity: '2.50000000',
      orderCount: 1,
      internalQuantity: '0.10000000',
      externalQuantity: '2.40000000',
    });
  });

  it('guards against crossed external levels when internal order sits inside spread', () => {
    const internal = {
      symbol: 'BTCUSDT',
      bids: [{ price: '95005.00000000', quantity: '0.10000000', orderCount: 1 }],
      asks: [],
      timestamp: 1000,
    };
    const external = {
      symbol: 'BTCUSDT',
      bids: [{ price: '95000.00', quantity: '1.00' }],
      asks: [
        { price: '95002.00', quantity: '2.00' }, // crossed against internal bid 95005 -> filtered out
        { price: '95010.00', quantity: '3.00' }, // valid ask > 95005
      ],
      timestamp: 1500,
    };

    const merged = mergeOrderBookDepth(internal, external, 20);
    expect(merged.asks.map((a) => a.price)).toEqual(['95010.00000000']);
    expect(merged.bids[0].price).toBe('95005.00000000');
  });

  it('formats internal-only depth cleanly with zero externalQuantity', () => {
    const formatted = formatInternalOrderBookDepth({
      symbol: 'ETHUSDT',
      bids: [{ price: '3200.00', quantity: '1.5', orderCount: 1 }],
      asks: [],
      timestamp: 5000,
    });

    expect(formatted.source).toBe('internal');
    expect(formatted.bids[0].internalQuantity).toBe('1.50000000');
    expect(formatted.bids[0].externalQuantity).toBe('0.00000000');
  });
});
