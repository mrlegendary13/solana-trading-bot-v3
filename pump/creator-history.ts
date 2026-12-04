import fs from 'fs';
import path from 'path';

export interface CreatorRecord {
  launches: number;
  rugged: number;
  deadFast: number;
  devSoldEarly: number;
}

export interface DevHistoryConfig {
  enabled: boolean;
  file: string;
  maxRugged: number;
  maxDeadFast: number;
  maxSoldEarly: number;
  ruggedDropPct: number;
  deadDropPct: number;
  deadWindowMs: number;
  devSoldEarlyMs: number;
  soldCheck: boolean;
  soldPct: number;
}

export type CreatorOutcome = 'rugged' | 'dead-fast' | 'dev-sold-early';

export function devSoldReason(soldPct: number, config: Pick<DevHistoryConfig, 'soldCheck' | 'soldPct'>): string | null {
  if (!config.soldCheck || config.soldPct <= 0) {
    return null;
  }
  if (soldPct >= config.soldPct) {
    return `dev sold ${soldPct.toFixed(2)}% of the initial buy`;
  }
  return null;
}

export function creatorReject(record: CreatorRecord | undefined, config: DevHistoryConfig): string | null {
  if (!config.enabled || !record) {
    return null;
  }
  if (config.maxRugged > 0 && record.rugged >= config.maxRugged) {
    return `creator rugged ${record.rugged} coins`;
  }
  if (config.maxDeadFast > 0 && record.deadFast >= config.maxDeadFast) {
    return `creator dead-fast ${record.deadFast} coins`;
  }
  if (config.maxSoldEarly > 0 && record.devSoldEarly >= config.maxSoldEarly) {
    return `creator sold early on ${record.devSoldEarly} coins`;
  }
  return null;
}

/** What this coin's path should add to the creator's record. A rug is not also counted as dead-fast. */
export function classifyOutcomes(input: {
  peakSol: bigint;
  endSol: bigint;
  ageMs: number;
  devSold: boolean;
  devSoldAgeMs: number | null;
  ruggedDropPct: number;
  deadDropPct: number;
  deadWindowMs: number;
  devSoldEarlyMs: number;
}): CreatorOutcome[] {
  const found: CreatorOutcome[] = [];
  const dropped = (pct: number) =>
    pct > 0 && input.peakSol > 0n && input.ageMs <= input.deadWindowMs && input.endSol * 100n <= input.peakSol * BigInt(100 - pct);
  if (dropped(input.ruggedDropPct)) {
    found.push('rugged');
  } else if (dropped(input.deadDropPct)) {
    found.push('dead-fast');
  }
  if (
    input.devSold &&
    input.devSoldAgeMs !== null &&
    input.devSoldEarlyMs > 0 &&
    input.devSoldAgeMs <= input.devSoldEarlyMs
  ) {
    found.push('dev-sold-early');
  }
  return found;
}

/** Local creator outcomes. The recorder writes them. The trader reads them. Reload before each write. */
export class CreatorHistory {
  private records = new Map<string, CreatorRecord>();
  private mtime = -1;

  constructor(private readonly file: string) {}

  get(creator: string): CreatorRecord | undefined {
    this.reload();
    return this.records.get(creator);
  }

  noteLaunch(creator: string) {
    this.reload();
    const row = this.row(creator);
    row.launches += 1;
    this.save();
  }

  noteOutcomes(creator: string, outcomes: CreatorOutcome[]) {
    if (outcomes.length === 0) {
      return;
    }
    this.reload();
    const row = this.row(creator);
    for (const outcome of outcomes) {
      if (outcome === 'rugged') {
        row.rugged += 1;
      } else if (outcome === 'dead-fast') {
        row.deadFast += 1;
      } else {
        row.devSoldEarly += 1;
      }
    }
    this.save();
  }

  private row(creator: string): CreatorRecord {
    let row = this.records.get(creator);
    if (!row) {
      row = { launches: 0, rugged: 0, deadFast: 0, devSoldEarly: 0 };
      this.records.set(creator, row);
    }
    return row;
  }

  private reload() {
    try {
      const stat = fs.statSync(this.file);
      if (stat.mtimeMs === this.mtime) {
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, CreatorRecord>;
      this.records = new Map(Object.entries(parsed));
      this.mtime = stat.mtimeMs;
    } catch {
      this.records = new Map();
      this.mtime = -1;
    }
  }

  private save() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const body: Record<string, CreatorRecord> = {};
    for (const [creator, row] of this.records) {
      body[creator] = row;
    }
    fs.writeFileSync(this.file, `${JSON.stringify(body)}\n`);
    try {
      this.mtime = fs.statSync(this.file).mtimeMs;
    } catch {
      this.mtime = -1;
    }
  }
}
