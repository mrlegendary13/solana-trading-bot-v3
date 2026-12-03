import assert from 'assert';
import { consoleShows, consoleShowsLine, parseConsoleMode } from '../helpers/console-mode';

assert.strictEqual(parseConsoleMode(undefined), 'normal');
assert.strictEqual(parseConsoleMode(''), 'normal');
assert.strictEqual(parseConsoleMode('quiet'), 'quiet');
assert.strictEqual(parseConsoleMode('NORMAL'), 'normal');
assert.throws(() => parseConsoleMode('verbose'), /CONSOLE_MODE/);

const quiet = 'quiet' as const;
const info = 30;
const warn = 40;

assert.strictEqual(consoleShows(info, 'Skipping pump buy: mayhem mode is enabled', quiet), false);
assert.strictEqual(consoleShows(info, 'Pump -> progress 80 > 40', quiet), false);
assert.strictEqual(consoleShows(info, 'Pump -> market cap 10 < 35', quiet), false);
assert.strictEqual(consoleShows(info, 'bundled launch: 13 buys in the create slot', quiet), false);
assert.strictEqual(consoleShows(info, 'Skipping buy because one token at a time is on: pending entry confirm for mint', quiet), false);
assert.strictEqual(consoleShows(info, 'Skipping mint: rejected earlier this session (mayhem mode)', quiet), false);
assert.strictEqual(consoleShows(info, 'Skipping PumpSwap pool that is not a pump.fun graduation', quiet), false);
assert.strictEqual(consoleShows(info, 'Position PnL', quiet), false);
assert.strictEqual(consoleShows(info, 'Record cap is full. This mint was not tracked.', quiet), false);

assert.strictEqual(consoleShows(info, '------- CONFIGURATION START -------', quiet), true);
assert.strictEqual(consoleShows(info, 'Skip mayhem: true', quiet), true);
assert.strictEqual(consoleShows(info, 'Send buy transaction attempt: 1/3', quiet), true);
assert.strictEqual(consoleShows(info, 'Confirmed buy tx', quiet), true);
assert.strictEqual(consoleShows(info, 'Send sell transaction (1/4)', quiet), true);
assert.strictEqual(consoleShows(info, 'Sell route: Jupiter', quiet), true);
assert.strictEqual(consoleShows(info, 'Sold via Jupiter', quiet), true);
assert.strictEqual(consoleShows(info, 'Position opened', quiet), true);
assert.strictEqual(consoleShows(info, 'Position closed', quiet), true);
assert.strictEqual(consoleShows(info, 'Position not sold: unsimulatable', quiet), true);
assert.strictEqual(consoleShows(info, 'Stop loss triggered. Sending the sell.', quiet), true);
assert.strictEqual(consoleShows(info, 'Take profit triggered. Sending the sell.', quiet), true);
assert.strictEqual(consoleShows(info, 'Trailing stop triggered. Sending the sell.', quiet), true);
assert.strictEqual(consoleShows(info, 'Price check timed out. Sending the sell.', quiet), true);
assert.strictEqual(consoleShows(info, 'Session: 3 trades, 1 wins, pnl -0.010000 SOL. Skips: 4 mayhem', quiet), true);
assert.strictEqual(consoleShows(info, 'Record summary', quiet), true);
assert.strictEqual(consoleShows(warn, 'Skipping this warning still prints', quiet), true);
assert.strictEqual(consoleShows(info, 'Position PnL', 'normal'), true);
assert.strictEqual(
  consoleShowsLine(JSON.stringify({ level: 30, msg: 'Position PnL' }), quiet),
  false,
);
assert.strictEqual(
  consoleShowsLine(JSON.stringify({ level: 30, msg: 'Confirmed sell tx' }), quiet),
  true,
);

console.log('console mode tests passed');
