import fs from 'fs';
import path from 'path';
import { Transform } from 'stream';
import dotenv from 'dotenv';
import pino from 'pino';
import pretty from 'pino-pretty';
import { describeRpcError } from './rpc-error';
import { logFileName } from './log-path';
import { consoleShowsLine, parseConsoleMode } from './console-mode';

dotenv.config({ override: false });

const logDir = path.join(process.cwd(), 'logs');
fs.mkdirSync(logDir, { recursive: true });

const recordMode = (process.env.RECORD_MODE || '').trim().toLowerCase() === 'true';
const consoleMode = parseConsoleMode(process.env.CONSOLE_MODE);
const logFile = path.join(logDir, logFileName(recordMode, new Date().toISOString().slice(0, 10)));

const fileStream = pino.destination({ dest: logFile, mkdir: true, append: true, sync: false });
const prettyStream = pretty({ colorize: true, destination: process.stdout });
const consoleStream = new Transform({
  transform(chunk, _encoding, callback) {
    const text = chunk.toString();
    for (const line of text.split('\n')) {
      if (line && consoleShowsLine(line, consoleMode)) {
        prettyStream.write(`${line}\n`);
      }
    }
    callback();
  },
});

const transport = pino.multistream([
  { level: 'trace', stream: fileStream },
  { level: 'trace', stream: consoleStream },
]);

export const logger = pino(
  {
    level: 'info',
    redact: ['poolKeys', 'privateKey', 'secretKey', 'mnemonic', 'seed', 'PRIVATE_KEY'],
    serializers: {
      error(error: unknown) {
        return serializeLogError(error);
      },
    },
    base: undefined,
  },
  transport,
);

export const logFilePath = logFile;

/** Strings must stay strings. Pino's error serializer otherwise copies each character as a field. */
export function serializeLogError(error: unknown): Record<string, unknown> {
  if (typeof error === 'string') {
    return { message: error };
  }
  if (!(error instanceof Error)) {
    return { message: describeRpcError(error).message || String(error) };
  }
  const details = describeRpcError(error);
  return {
    ...pino.stdSerializers.err(error),
    code: details.code,
    errno: details.errno,
    hostname: details.hostname,
  };
}
