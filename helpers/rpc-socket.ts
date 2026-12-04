import { Connection } from '@solana/web3.js';
import { logger } from './logger';

type SocketConnection = Connection & {
  _wsOnOpen: () => void;
  _wsOnClose: (code: number) => void;
  _wsOnError: (error: Error) => void;
  _rpcWebSocket: {
    removeAllListeners: (event: string) => void;
    on: (event: string, cb: (...args: never[]) => void) => void;
    close: () => void;
  };
};

/**
 * Logs connect, disconnect, and socket errors.
 * web3.js binds the handlers in the Connection constructor, so the socket
 * listeners are replaced with wrappers that call the logged methods.
 * Call this before any subscription.
 */
export function attachWebsocketLogs(connection: Connection): void {
  const raw = connection as SocketConnection;
  const open = raw._wsOnOpen.bind(raw);
  const close = raw._wsOnClose.bind(raw);
  const fail = raw._wsOnError.bind(raw);
  raw._wsOnOpen = () => {
    logger.info('RPC websocket connected');
    open();
  };
  raw._wsOnClose = (code: number) => {
    logger.warn({ code }, 'RPC websocket disconnected');
    close(code);
  };
  raw._wsOnError = (error: Error) => {
    logger.warn({ error: error?.message }, 'RPC websocket error');
    fail(error);
  };
  const socket = raw._rpcWebSocket;
  socket.removeAllListeners('open');
  socket.removeAllListeners('close');
  socket.removeAllListeners('error');
  socket.on('open', () => raw._wsOnOpen());
  socket.on('close', ((code: number) => raw._wsOnClose(code)) as (...args: never[]) => void);
  socket.on('error', ((error: Error) => raw._wsOnError(error)) as (...args: never[]) => void);
}

/** Closes the underlying socket so web3.js opens a new one and resubscribes. */
export function reconnectWebsocket(connection: Connection): void {
  const raw = connection as Connection & { _rpcWebSocket?: { close: () => void } };
  try {
    raw._rpcWebSocket?.close();
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'RPC websocket close failed');
  }
}
