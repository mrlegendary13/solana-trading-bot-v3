import { entryGrid, exitGrid, expandRecordArgs, formatResults, loadRecordFiles, rankRules } from '../pump/backtest';

const latency = Number(process.env.BACKTEST_LATENCY_MS || 3000);
const files = expandRecordArgs(process.argv.slice(2));
if (files.length === 0) {
  console.error('Usage: npm run backtest -- records/*.jsonl');
  process.exit(1);
}
const mints = loadRecordFiles(files);
const ranked = rankRules(mints, entryGrid(), exitGrid(), Number.isFinite(latency) ? latency : 3000);
console.log(formatResults(ranked));
console.log(`\n${mints.length} mints, ${ranked.length} rule sets. Ranked by test-half net SOL. Latency ${latency} ms.`);
