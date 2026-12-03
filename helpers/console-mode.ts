export type ConsoleMode = 'quiet' | 'normal';

/** Unset stays normal so an older .env keeps every console line. */
export function parseConsoleMode(value: string | undefined): ConsoleMode {
  const text = (value ?? '').trim().toLowerCase();
  if (text === '' || text === 'normal') {
    return 'normal';
  }
  if (text === 'quiet') {
    return 'quiet';
  }
  throw new Error(`CONSOLE_MODE must be quiet or normal, got "${value}"`);
}

const HIDDEN =
  /Skipping|Position PnL|one token at a time|pending entry confirm|rejected earlier|not a pump\.fun graduation|Entry quote confirmed|could not read the entry|could not re-quote|Record cap is full|Dry-run sell requoted/i;

const SHOWN =
  /CONFIGURATION|WARP DRIVE|Made with|Version:|Bot is starting|Bot is running|Process lock|Wallet:|^- |^Using |^Compute |^Single token|^Pre load|^Cache new|^Log level|^Dry run:|^Raydium:|^pump\.fun:|^PumpSwap:|^Close empty|^Retry backoff|^Buy amount|^Auto |^Max |^Sell slippage|^Websocket |^Price check|^Take profit|^Stop loss|^Trailing stop|^Timeout extends|^Entry confirm|^Re-entry|^Sell compute|^Min |^Quality |^Sellability|^Curve progress|^Market cap|^Dev buy|^Skip mayhem|^Pump check|^Allow non|^Creator |^RugCheck|^RPC spacing|^Send RPC|^Filters |^Check |^Snipe |^Consecutive|^No WSOL|^Leftover WSOL|RECORD_MODE is on|Record summary|Send buy|Confirmed buy|buy attempt failed|Pump buy transaction confirmed|PumpSwap buy transaction confirmed|DRY_RUN simulated Raydium|Send sell|Confirmed sell|sell attempt failed|Sell route|Sold via Jupiter|DRY_RUN sell simulated|DRY_RUN Jupiter|Position opened|Position closed|Position not sold|Position sold|Recovered open position|Take profit triggered|Stop loss triggered|Trailing stop triggered|Watchdog triggered|Price check timed out|Pool drain triggered|LP removed|Session:|Momentum watch:|Bundle check:|Dev history:|Dev sold check:|Pool drain:/;

/** Quiet console keeps trades, the banner, the session line, and every warning or error. */
export function consoleShows(level: number, message: string, mode: ConsoleMode): boolean {
  if (mode === 'normal') {
    return true;
  }
  if (level >= 40) {
    return true;
  }
  if (level < 30) {
    return false;
  }
  if (HIDDEN.test(message)) {
    return false;
  }
  return SHOWN.test(message);
}

export function consoleShowsLine(line: string, mode: ConsoleMode): boolean {
  if (mode === 'normal') {
    return true;
  }
  let level = 30;
  let message = line;
  try {
    const parsed = JSON.parse(line) as { level?: number; msg?: string };
    if (typeof parsed.level === 'number') {
      level = parsed.level;
    }
    if (typeof parsed.msg === 'string') {
      message = parsed.msg;
    }
  } catch {
    message = line;
  }
  return consoleShows(level, message, mode);
}
