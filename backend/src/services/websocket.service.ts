/**
 * @module services/websocket
 * @description Socket.io server singleton for real-time push events.
 *
 * Features:
 *  - JWT-authenticated connections (reuses existing auth logic)
 *  - Breaking news broadcast to all authenticated clients
 *  - Room-based targeted delivery (future: per-user feeds)
 *  - Connection count tracking
 *
 * Usage:
 *   // In server.ts bootstrap:
 *   wsService.initialize(httpServer);
 *
 *   // Anywhere in the app:
 *   wsService.broadcastBreakingNews(article);
 */

import { Server as SocketIOServer, Socket } from 'socket.io';
import type { Server as HttpServer } from 'http';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { createLogger } from '../utils/logger';
import { corsOptions } from '../middleware/cors.middleware';

const log = createLogger('WebSocketService');

// ─── Event type definitions ───────────────────────────────────────────────────
export interface BreakingNewsPayload {
  _id: string;
  title: string;
  source: string;
  url: string;
  publishedAt: string;
  summary?: string;
}

// ─── WebSocket Service Class ─────────────────────────────────────────────────
class WebSocketService {
  private io: SocketIOServer | null = null;
  private connectedClients = 0;

  initialize(httpServer: HttpServer): void {
    if (!env.ENABLE_WEBSOCKET) {
      log.info('WebSocket disabled (ENABLE_WEBSOCKET=false)');
      return;
    }

    this.io = new SocketIOServer(httpServer, {
      cors: {
        origin: corsOptions.origin as string | string[] | RegExp | RegExp[],
        credentials: true,
      },
      transports: ['websocket', 'polling'],
      pingTimeout: 60_000,
      pingInterval: 25_000,
    });

    // JWT authentication middleware
    this.io.use((socket: Socket, next) => {
      const token =
        socket.handshake.auth?.token as string | undefined ??
        (socket.handshake.headers?.authorization as string | undefined)?.replace('Bearer ', '');

      if (!token) {
        // Allow unauthenticated connections but don't join authenticated room
        next();
        return;
      }

      try {
        const decoded = jwt.verify(token, env.JWT_SECRET, {
          algorithms: ['HS256'],
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
        }) as { id: string; role: string };
        socket.data.userId = decoded.id;
        socket.data.role = decoded.role;
        next();
      } catch {
        // Non-fatal: treat as unauthenticated
        next();
      }
    });

    this.io.on('connection', (socket: Socket) => {
      this.connectedClients++;
      log.debug(`Client connected: ${socket.id} (total: ${this.connectedClients})`);

      // Authenticated clients join the authenticated room for targeted events
      if (socket.data.userId) {
        void socket.join('authenticated');
        void socket.join(`user:${socket.data.userId as string}`);
      }

      socket.on('disconnect', () => {
        this.connectedClients = Math.max(0, this.connectedClients - 1);
        log.debug(`Client disconnected: ${socket.id} (total: ${this.connectedClients})`);
      });

      // Acknowledge subscription to breaking news channel
      socket.on('subscribe:breaking', () => {
        void socket.join('breaking-news');
        socket.emit('subscribed', { channel: 'breaking-news' });
      });
    });

    log.info('✅ WebSocket server initialized');
  }

  /** Broadcast a breaking news article to all connected clients */
  broadcastBreakingNews(payload: BreakingNewsPayload): void {
    if (!this.io) return;
    this.io.emit('breaking:news', payload);
    log.debug(`Breaking news broadcast: "${payload.title.substring(0, 60)}..."`);
  }

  /** Send a notification to a specific user */
  notifyUser(userId: string, event: string, data: unknown): void {
    if (!this.io) return;
    this.io.to(`user:${userId}`).emit(event, data);
  }

  get connectedCount(): number { return this.connectedClients; }
  get isInitialized(): boolean { return this.io !== null; }
}

export const wsService = new WebSocketService();
