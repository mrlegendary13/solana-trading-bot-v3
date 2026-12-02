import dns from 'dns';
import { Agent, fetch as undiciFetch } from 'undici';
import { logger } from './logger';
import { describeRpcError, enrichRpcError, isTransientRpcError } from './rpc-error';

// Node 18+ tries IPv6 first and can sit on a dead AAAA record until the connect timeout.
dns.setDefaultResultOrder('ipv4first');

let outageWarnMs = 60_000;
let downSince = 0;
let outageAnnounced = false;

export function setRpcOutageWarnMs(ms: number) {
  outageWarnMs = Math.max(1_000, ms);
}

function noteRpcResult(error?: unknown) {
  if (!error || !isTransientRpcError(error)) {
    if (downSince !== 0) {
      if (outageAnnounced) {
        logger.info('RPC is reachable again. Price checks, including stop-loss, resume on the next read.');
      }
      downSince = 0;
      outageAnnounced = false;
    }
    return;
  }
  const now = Date.now();
  if (downSince === 0) {
    downSince = now;
    const details = describeRpcError(error);
    logger.warn(
      { code: details.code, errno: details.errno, hostname: details.hostname },
      'RPC request failed. Further failures stay quiet until the outage is long enough to warn once.',
    );
    return;
  }
  if (!outageAnnounced && now - downSince >= outageWarnMs) {
    outageAnnounced = true;
    const details = describeRpcError(error);
    logger.warn(
      { code: details.code, hostname: details.hostname, downMs: now - downSince },
      'RPC has been unreachable. Retries continue, and a stop-loss runs on the next successful price read.',
    );
  }
}

/**
 * One agent for every RPC call. web3.js passes a node `agent` option, which
 * Node's built-in fetch ignores, so each request was opening a new socket.
 */
export const rpcAgent = new Agent({
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
  connections: 32,
  pipelining: 1,
  connect: {
    timeout: 10_000,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 300,
  },
});

function hostnameOf(input: RequestInfo | URL): string {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return new URL(raw).hostname;
  } catch {
    return '';
  }
}

export async function rpcFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const hostname = hostnameOf(input);
  const rest = { ...(init ?? {}) } as RequestInit & { agent?: unknown };
  delete rest.agent;
  try {
    const response = (await undiciFetch(input as Parameters<typeof undiciFetch>[0], {
      ...(rest as object),
      dispatcher: rpcAgent,
    })) as unknown as Response;
    noteRpcResult();
    return response;
  } catch (error) {
    noteRpcResult(error);
    throw enrichRpcError(error, describeRpcError(error, hostname));
  }
}
