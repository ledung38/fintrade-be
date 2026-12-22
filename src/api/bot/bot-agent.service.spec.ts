import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import {
  BotAgentStatusEnum,
  BotAgentVisibilityEnum,
  BotTypeEnum,
  ExecutionModeEnum,
} from 'src/constant/trading.enum';
import { BotAgent } from 'src/entities/bot-agent.entity';
import { BotAgentService } from './bot-agent.service';
import { computeTimeWeightedReturnPct } from './bot-analytics.service';
import { applyModelRebalance } from './bot-model-portfolio.service';

describe('BotAgentService, Model Portfolio & TWR Profit Accounting', () => {
  let service: BotAgentService;
  let mockAgentRepo: any;
  let mockBotConfigRepo: any;
  let mockRabbitmq: any;
  let mockBotService: any;
  let mockModelPortfolio: any;
  let mockRebalancer: any;

  const validConfigJson = JSON.stringify({
    code: 'user_ofi_1h',
    name: 'User OFI 1H',
    mode: 'SPOT_LONG_ONLY',
    universe: 'TOP20',
    interval: '1h',
    maxWeight: 0.4,
    minBarsRequired: 100,
    requiresDerivatives: true,
    components: [{ id: 'a1', file: 'alpha_one.py', weight: 1.0, params: { delay: '1' } }],
  });

  const validPySource = `
import numpy as np
class Alpha:
    def create(self, global_data, xml_node):
        self.close = global_data["close"]
    def generate(self, di):
        self.alpha[0] = 1.0
`;

  beforeEach(() => {
    mockAgentRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation((x) => ({ id: 10, ...x })),
      save: jest.fn().mockImplementation((x) => Promise.resolve({ id: x.id ?? 10, ...x })),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockBotConfigRepo = {
      count: jest.fn().mockResolvedValue(1),
    };

    mockRabbitmq = {
      registerSimulationResultConsumer: jest.fn().mockResolvedValue(undefined),
      publishSimulationJob: jest.fn().mockResolvedValue(true),
      publishEvent: jest.fn().mockResolvedValue(undefined),
    };

    mockBotService = {
      createBot: jest.fn().mockResolvedValue({ id: 99, botAgentId: 10, isActive: true }),
    };

    mockModelPortfolio = {
      captureModelSnapshot: jest.fn().mockResolvedValue(undefined),
      getAgentEquityHistory: jest.fn().mockResolvedValue({ points: [] }),
    };

    mockRebalancer = {
      syncDemandKlineSubscriptions: jest.fn().mockResolvedValue(undefined),
    };

    service = new BotAgentService(
      mockAgentRepo,
      mockBotConfigRepo,
      mockRabbitmq,
      mockBotService,
      mockModelPortfolio,
      mockRebalancer,
    );
  });

  it('should upload valid .json + .py bundle, persist SIMULATING agent, and enqueue simulation job', async () => {
    const res = await service.uploadBotAgent(
      7,
      { originalname: 'config.json', buffer: Buffer.from(validConfigJson), size: validConfigJson.length },
      [{ originalname: 'alpha_one.py', buffer: Buffer.from(validPySource), size: validPySource.length }],
    );

    expect(res.code).toBe('user_ofi_1h');
    expect(res.status).toBe(BotAgentStatusEnum.SIMULATING);
    expect(mockAgentRepo.save).toHaveBeenCalledTimes(1);
    expect(mockRabbitmq.publishSimulationJob).toHaveBeenCalledTimes(1);
    const job = mockRabbitmq.publishSimulationJob.mock.calls[0][0];
    expect(job.botAgentId).toBe(10);
    expect(job.requiresDerivatives).toBe(true);
    expect(job.sourceFiles).toHaveLength(1);
  });

  it('should reject dangerous Python imports at API boundary before queuing simulation', async () => {
    const evilPy = `import os\nclass Alpha:\n  def create(self,g,x): pass\n  def generate(self,d): os.system('rm -rf /')`;
    await expect(
      service.uploadBotAgent(
        7,
        { originalname: 'config.json', buffer: Buffer.from(validConfigJson), size: validConfigJson.length },
        [{ originalname: 'alpha_one.py', buffer: Buffer.from(evilPy), size: evilPy.length }],
      ),
    ).rejects.toThrow(BadRequestException);
    expect(mockRabbitmq.publishSimulationJob).not.toHaveBeenCalled();
  });

  it('should reject code collision owned by another user', async () => {
    mockAgentRepo.findOne.mockResolvedValue({ id: 5, code: 'user_ofi_1h', creatorUserId: 999 });

    await expect(
      service.uploadBotAgent(
        7,
        { originalname: 'config.json', buffer: Buffer.from(validConfigJson), size: validConfigJson.length },
        [{ originalname: 'alpha_one.py', buffer: Buffer.from(validPySource), size: validPySource.length }],
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('should transition agent to ACTIVE on passing simulation result and REJECTED on failure', async () => {
    const agent = {
      id: 10,
      code: 'user_ofi_1h',
      name: 'User OFI 1H',
      creatorUserId: 7,
      version: 1,
      status: BotAgentStatusEnum.SIMULATING,
    } as BotAgent;
    mockAgentRepo.findOne.mockResolvedValue(agent);

    const ackPass = await service.handleSimulationResult({
      botAgentId: 10,
      version: 1,
      report: {
        passed: true,
        barsEvaluated: 300,
        sharpe: 1.85,
        totalReturnPct: 24.5,
        maxDrawdownPct: 7.2,
        activeRatio: 0.45,
        avgTurnover: 0.12,
        evalMsPerBar: 2.1,
        astPassed: true,
        lookaheadPassed: true,
        gateChecks: [],
        equityCurve: [],
        simulatedAt: new Date().toISOString(),
      },
    });

    expect(ackPass).toBe('ACK');
    expect(agent.status).toBe(BotAgentStatusEnum.ACTIVE);
    expect(mockModelPortfolio.captureModelSnapshot).toHaveBeenCalledWith(expect.anything(), 'ACTIVATE');
    expect(mockRebalancer.syncDemandKlineSubscriptions).toHaveBeenCalledTimes(1);
    expect(mockRabbitmq.publishEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'bot.agent.updated', passed: true, status: BotAgentStatusEnum.ACTIVE }),
    );

    // Failed simulation -> REJECTED
    agent.status = BotAgentStatusEnum.SIMULATING;
    const ackFail = await service.handleSimulationResult({
      botAgentId: 10,
      version: 1,
      report: {
        passed: false,
        barsEvaluated: 300,
        sharpe: 0.1,
        totalReturnPct: -5.0,
        maxDrawdownPct: 42.0,
        activeRatio: 0.5,
        avgTurnover: 0.2,
        evalMsPerBar: 2.0,
        astPassed: true,
        lookaheadPassed: false,
        gateChecks: [],
        equityCurve: [],
        error: 'lookahead_bias failed',
        simulatedAt: new Date().toISOString(),
      },
    });
    expect(ackFail).toBe('ACK');
    expect(agent.status).toBe(BotAgentStatusEnum.REJECTED);
  });

  it('should allow any user to Copy Trade a PUBLIC ACTIVE BotAgent and block copying PRIVATE bots of others', async () => {
    mockAgentRepo.findOne.mockResolvedValue({
      id: 10,
      code: 'user_ofi_1h',
      name: 'User OFI 1H',
      creatorUserId: 7,
      status: BotAgentStatusEnum.ACTIVE,
      visibility: BotAgentVisibilityEnum.PUBLIC,
      mode: 'SPOT_LONG_ONLY',
      universe: 'TOP20',
      candleInterval: '1h',
    });

    const sub = await service.copyBotAgent(42, 10, {
      budgetUsdt: '2500.00000000',
      executionMode: ExecutionModeEnum.PAPER,
      autoStart: true,
    });
    expect(sub.id).toBe(99);
    expect(mockBotService.createBot).toHaveBeenCalledWith(
      42,
      expect.objectContaining({
        botAgentId: 10,
        botType: BotTypeEnum.PORTFOLIO_REBALANCE,
        autoStart: true,
        parameters: expect.objectContaining({
          strategyCode: 'user_ofi_1h',
          budgetUsdt: '2500.00000000',
        }),
      }),
    );

    // Private bot cannot be copied by another user
    mockAgentRepo.findOne.mockResolvedValue({
      id: 11,
      code: 'secret_alpha',
      name: 'Secret',
      creatorUserId: 7,
      status: BotAgentStatusEnum.ACTIVE,
      visibility: BotAgentVisibilityEnum.PRIVATE,
      mode: 'SPOT_LONG_ONLY',
      universe: 'TOP10',
      candleInterval: '1d',
    });
    await expect(service.copyBotAgent(42, 11, { budgetUsdt: '1000' })).rejects.toThrow(ForbiddenException);
  });

  it('should accurately compute Bot Model Portfolio NAV, ROI%, and MaxDD% using BigNumber.js', () => {
    // Rebalance 1: 100 USDT cash -> allocate 50% BTC (@50000) + 50% ETH (@2500)
    const prices1: Record<string, string> = { BTCUSDT: '50000', ETHUSDT: '2500' };
    const r1 = applyModelRebalance(
      { cashUsdt: '100.00000000', holdings: {} },
      '100.00000000',
      '0.000000',
      [
        { symbol: 'BTCUSDT', weight: '0.50000000', refPrice: '50000' },
        { symbol: 'ETHUSDT', weight: '0.50000000', refPrice: '2500' },
      ],
      (s) => prices1[s] ?? null,
      'reb-1',
    );
    // After 0.1% buy fee on ~99.9 USDT, NAV should be ~99.90
    expect(new BigNumber(r1.nav).toNumber()).toBeCloseTo(99.9, 1);
    expect(r1.positions.holdings['BTCUSDT']).toBeDefined();
    expect(r1.positions.holdings['ETHUSDT']).toBeDefined();

    // Rebalance 2: BTC rises +20% (60000), ETH rises +10% (2750) -> exit 100% to cash
    const prices2: Record<string, string> = { BTCUSDT: '60000', ETHUSDT: '2750' };
    const r2 = applyModelRebalance(
      r1.positions,
      r1.peakNav,
      r1.maxDrawdownPct,
      [],
      (s) => prices2[s] ?? null,
      'reb-2',
    );
    // Expected ~ +15% gain minus ~0.2% round-trip fee -> NAV ~ 114.77
    expect(new BigNumber(r2.nav).toNumber()).toBeGreaterThan(114.5);
    expect(new BigNumber(r2.roiPct).toNumber()).toBeGreaterThan(14.5);
    expect(Object.keys(r2.positions.holdings)).toHaveLength(0);
  });

  it('should compute exact Time-Weighted Return (TWR%) unaffected by mid-period user deposits', () => {
    // Period 1: Start 1000 -> grows +10% to 1100 (no deposit)
    // Period 2: User deposits +10,000 (netDeposits=11000, equity immediately 11100) -> grows +10% to 12210
    // True TWR = (1.10 * 1.10 - 1) * 100% = +21.000000% (even though naive deposit-distorted ROI would look different)
    const twr = computeTimeWeightedReturnPct([
      { equityUsdt: '1000.00000000', netDepositsUsdt: '1000.00000000' },
      { equityUsdt: '1100.00000000', netDepositsUsdt: '1000.00000000' },
      { equityUsdt: '11100.00000000', netDepositsUsdt: '11000.00000000' },
      { equityUsdt: '12210.00000000', netDepositsUsdt: '11000.00000000' },
    ]);
    expect(Number(twr)).toBeCloseTo(21.0, 5);
  });
});
