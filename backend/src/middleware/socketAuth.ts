import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { WebSocket } from 'ws';
import { getAuthUser, requireAdmin, type JwtPayload } from './auth.js';
import { sessionChanges, userQueries } from '../db/index.js';

type Channel = 'terminal' | 'system';
const tickets = new Map<string, { channel: Channel; user: JwtPayload; expires: number }>();
const connections = new Map<WebSocket, number>();
sessionChanges.on('revoke', (id: number) => {
  for (const [socket, owner] of connections) if (owner === id) socket.terminate();
});

export function registerTicket(app: FastifyInstance, channel: Channel) {
  app.post('/ticket', { preHandler: requireAdmin }, async (request, reply) => {
    const ticket = randomBytes(32).toString('hex');
    tickets.set(ticket, { channel, user: getAuthUser(request), expires: Date.now() + 15000 });
    setTimeout(() => tickets.delete(ticket), 15000).unref();
    return reply.header('Cache-Control', 'no-store').send({ ticket });
  });
}

export function checkTicket(channel: Channel) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const [protocol, ticket] = (request.headers['sec-websocket-protocol'] || '').split(',').map(value => value.trim());
    const grant = tickets.get(ticket);
    tickets.delete(ticket);
    if (protocol !== 'gamecube.v1' || grant?.channel !== channel || grant.expires <= Date.now()) return reply.code(401).send();
    const user = userQueries.getById(grant.user.id);
    if (user?.role !== 'admin' || user.session_version !== (grant.user.version ?? 0) || (grant.user.exp ?? 0) * 1000 <= Date.now()) {
      return reply.code(403).send();
    }
    request.user = grant.user;
  };
}

export function trackSocket(socket: WebSocket, request: FastifyRequest) {
  const user = getAuthUser(request);
  connections.set(socket, user.id);
  const expiry = setTimeout(() => socket.terminate(), (user.exp ?? 0) * 1000 - Date.now());
  socket.once('close', () => {
    clearTimeout(expiry);
    connections.delete(socket);
  });
}
