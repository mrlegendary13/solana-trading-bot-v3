import { LIQUIDITY_STATE_LAYOUT_V4, MAINNET_PROGRAM_ID, MARKET_STATE_LAYOUT_V3, Token } from '@raydium-io/raydium-sdk';
import bs58 from 'bs58';
import { Connection, GetProgramAccountsFilter, PublicKey } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { EventEmitter } from 'events';
import { PUMP_AMM_PROGRAM_ID, PUMP_PROGRAM_ID, orientSolPair } from '../pump/constants';
import { decodeProgramDataLogs, parseCreateEvent, parseCreatePoolEvent, parsePumpAmmTrade, parseTradeEvent } from '../pump/events';
import { BuyerTracker } from '../pump/tracking';
import { logger } from '../helpers/logger';
import { reconnectWebsocket } from '../helpers/rpc-socket';

type ListenerConfig = {
  walletPublicKey: PublicKey;
  quoteToken: Token;
  autoSell: boolean;
  cacheNewMarkets: boolean;
  enableRaydium: boolean;
  enablePumpfun: boolean;
  enablePumpswap: boolean;
};

export class Listeners extends EventEmitter {
  private subscriptions: number[] = [];
  private startedConfig?: ListenerConfig;
  private lastEventMs = Date.now();
  private watchdog?: NodeJS.Timeout;
  private silenceMs = 180_000;
  private reconnecting = false;

  constructor(
    private readonly connection: Connection,
    private readonly buyers: BuyerTracker,
  ) {
    super();
  }

  public async start(config: ListenerConfig) {
    this.startedConfig = config;
    if (config.enableRaydium && config.cacheNewMarkets) {
      const openBookSubscription = await this.subscribeToOpenBookMarkets(config);
      this.subscriptions.push(openBookSubscription);
    }

    if (config.enableRaydium) {
      const raydiumSubscription = await this.subscribeToRaydiumPools(config);
      this.subscriptions.push(raydiumSubscription);
    }

    if (config.enablePumpfun) {
      const pumpSubscription = await this.subscribeToPumpCreates();
      this.subscriptions.push(pumpSubscription);
    }

    if (config.enablePumpswap) {
      const pumpSwapSubscription = await this.subscribeToPumpSwapPools();
      this.subscriptions.push(pumpSwapSubscription);
    }

    if (config.autoSell) {
      const walletSubscription = await this.subscribeToWalletChanges(config, TOKEN_PROGRAM_ID, true);
      this.subscriptions.push(walletSubscription);
      if (config.enablePumpfun || config.enablePumpswap) {
        const token2022Subscription = await this.subscribeToWalletChanges(config, TOKEN_2022_PROGRAM_ID, false);
        this.subscriptions.push(token2022Subscription);
      }
    }
  }

  private async subscribeToOpenBookMarkets(config: { quoteToken: Token }) {
    return this.connection.onProgramAccountChange(
      MAINNET_PROGRAM_ID.OPENBOOK_MARKET,
      async (updatedAccountInfo) => {
        this.markActivity();
        this.emit('market', updatedAccountInfo);
      },
      this.connection.commitment,
      [
        { dataSize: MARKET_STATE_LAYOUT_V3.span },
        {
          memcmp: {
            offset: MARKET_STATE_LAYOUT_V3.offsetOf('quoteMint'),
            bytes: config.quoteToken.mint.toBase58(),
          },
        },
      ],
    );
  }

  private async subscribeToRaydiumPools(config: { quoteToken: Token }) {
    return this.connection.onProgramAccountChange(
      MAINNET_PROGRAM_ID.AmmV4,
      async (updatedAccountInfo) => {
        this.markActivity();
        this.emit('pool', updatedAccountInfo);
      },
      this.connection.commitment,
      [
        { dataSize: LIQUIDITY_STATE_LAYOUT_V4.span },
        {
          memcmp: {
            offset: LIQUIDITY_STATE_LAYOUT_V4.offsetOf('quoteMint'),
            bytes: config.quoteToken.mint.toBase58(),
          },
        },
        {
          memcmp: {
            offset: LIQUIDITY_STATE_LAYOUT_V4.offsetOf('marketProgramId'),
            bytes: MAINNET_PROGRAM_ID.OPENBOOK_MARKET.toBase58(),
          },
        },
        {
          memcmp: {
            offset: LIQUIDITY_STATE_LAYOUT_V4.offsetOf('status'),
            bytes: bs58.encode([6, 0, 0, 0, 0, 0, 0, 0]),
          },
        },
      ],
    );
  }

  private async subscribeToPumpCreates() {
    return this.connection.onLogs(
      PUMP_PROGRAM_ID,
      (logs, ctx) => {
        this.markActivity();
        if (logs.err) {
          return;
        }
        try {
          const events = [...decodeProgramDataLogs(logs.logs)];
          for (const data of events) {
            const created = parseCreateEvent(data);
            if (created) {
              this.buyers.noteCreate(created.mint.toBase58(), created.creator.toBase58(), ctx.slot);
            }
          }
          for (const data of events) {
            const trade = parseTradeEvent(data);
            if (trade) {
              this.buyers.record(
                trade.mint.toBase58(),
                trade.user.toBase58(),
                trade.isBuy,
                ctx.slot,
                trade.solAmount,
                trade.tokenAmount,
              );
            }
            const created = parseCreateEvent(data);
            if (created) {
              this.emit('pumpCreate', created);
            }
          }
        } catch (error) {
          logger.debug({ error }, 'Failed to parse pump.fun logs');
        }
      },
      this.connection.commitment,
    );
  }

  private async subscribeToPumpSwapPools() {
    return this.connection.onLogs(
      PUMP_AMM_PROGRAM_ID,
      (logs, ctx) => {
        this.markActivity();
        if (logs.err) {
          return;
        }
        try {
          const parsed = decodeProgramDataLogs(logs.logs);
          for (const data of parsed) {
            const created = parseCreatePoolEvent(data);
            if (created) {
              const oriented = orientSolPair(created.baseMint, created.quoteMint);
              if (oriented) {
                this.buyers.noteSlot(oriented.tokenMint.toBase58(), ctx.slot);
                this.buyers.notePool(created.pool.toBase58(), oriented.tokenMint.toBase58());
              }
              this.emit('pumpPool', created);
            }
          }
          for (const data of parsed) {
            const trade = parsePumpAmmTrade(data);
            const mint = trade ? this.buyers.mintOfPool(trade.pool.toBase58()) : undefined;
            if (trade && mint) {
              this.buyers.record(mint, trade.user.toBase58(), trade.isBuy, ctx.slot, trade.solAmount, 0n);
            }
          }
        } catch (error) {
          logger.debug({ error }, 'Failed to parse PumpSwap logs');
        }
      },
      this.connection.commitment,
    );
  }

  private async subscribeToWalletChanges(
    config: { walletPublicKey: PublicKey },
    programId: PublicKey,
    fixedSize: boolean,
  ) {
    const filters: GetProgramAccountsFilter[] = [
      {
        memcmp: {
          offset: 32,
          bytes: config.walletPublicKey.toBase58(),
        },
      },
    ];
    if (fixedSize) {
      filters.unshift({ dataSize: 165 });
    }

    return this.connection.onProgramAccountChange(
      programId,
      async (updatedAccountInfo) => {
        this.markActivity();
        this.emit('wallet', updatedAccountInfo);
      },
      this.connection.commitment,
      filters,
    );
  }

  /** Warns and resubscribes when the socket stays quiet. Pump creates are frequent, so a long gap means the socket is dead. */
  armWatchdog(silenceMs: number) {
    this.silenceMs = Math.max(5_000, silenceMs);
    this.lastEventMs = Date.now();
    if (this.watchdog) {
      clearInterval(this.watchdog);
    }
    const every = Math.min(30_000, this.silenceMs);
    this.watchdog = setInterval(() => {
      const quietMs = Date.now() - this.lastEventMs;
      if (quietMs < this.silenceMs || !this.startedConfig || this.reconnecting) {
        return;
      }
      logger.warn({ quietMs }, 'No websocket events arrived. Reconnecting the subscriptions.');
      this.lastEventMs = Date.now();
      void this.reconnect();
    }, every);
    this.watchdog.unref?.();
  }

  private markActivity() {
    this.lastEventMs = Date.now();
  }

  private async reconnect() {
    if (this.reconnecting || !this.startedConfig) {
      return;
    }
    this.reconnecting = true;
    try {
      reconnectWebsocket(this.connection);
      const config = this.startedConfig;
      await this.stop();
      await this.start(config);
      logger.info('RPC websocket subscriptions restarted');
    } catch (error) {
      logger.error({ error }, 'Websocket reconnect failed. The watchdog will try again.');
    } finally {
      this.reconnecting = false;
    }
  }

  public async stop() {
    for (let i = this.subscriptions.length - 1; i >= 0; i--) {
      const subscription = this.subscriptions[i];
      try {
        await this.connection.removeOnLogsListener(subscription);
      } catch (error) {
        logger.trace({ error }, 'Failed to remove logs listener');
      }
      try {
        await this.connection.removeAccountChangeListener(subscription);
      } catch (error) {
        logger.trace({ error }, 'Failed to remove account listener');
      }
      this.subscriptions.splice(i, 1);
    }
  }
}
