import { Application } from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { logger } from '../monitor/logger';

export const EXEUCTION_SCRIPT_EVENT = "executionScriptEvent";
export const DISCOVERY_SCRIPT_EVENT = "discoveryScriptEvent";
export const BINANCE_FUTURES_EVENT = "binanceFuturesEvent";

const CONNECT_EVENT = "connection";
const DISCONNECT_EVENT = "disconnect";

const _sockets = {};

export const startSocketServer = async (app: Application) => {
  const http = createServer(app);
  const io = new Server(http);

  io.on(CONNECT_EVENT, (socket: any) => {
    logger.info(`a new socket connected. ${socket.id}`);

    _sockets[socket.id] = socket;

    socket.on(DISCONNECT_EVENT, () => {
      logger.info(`socket disconnected. ${socket.id}`);
      
      if (!_sockets[socket.id])
        return;

      delete _sockets[socket.id];
    });
  });

  const server = http.listen(process.env.SOCKET_PORT, function() {
    logger.info(`socket server listening on ${process.env.SOCKET_PORT} port...`);
  });
};

export const broadcastDataToSocketClients = (eventName: string, data) => {
  for (const id in _sockets) {
    const socket = _sockets[id];
    
    if (!socket)
      return;

    socket.emit(eventName, JSON.stringify(data));
  }
}
