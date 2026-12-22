import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { IJwtConfig } from '@/config';
import { UsersService } from '@/modules/users/users.service';
import { assertAccessTokenUserValid } from '@/common/utils';

interface IAuthenticatedSocket extends Socket {
  userId?: string;
  email?: string;
}

@WebSocketGateway({
  cors: {
    origin: process.env.CORS_ORIGINS?.split(',').map((o) => o.trim()) ?? ['http://localhost:3000'],
    credentials: true,
  },
  namespace: '/events',
})
export class EventsGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(EventsGateway.name);
  private readonly connectedClients = new Map<string, IAuthenticatedSocket>();

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
  ) {}

  afterInit(): void {
    this.logger.log('WebSocket Gateway initialized');
  }

  async handleConnection(client: IAuthenticatedSocket): Promise<void> {
    try {
      const token = this.extractTokenFromHandshake(client);

      // No anonymous connections: every socket joins exactly its own
      // `user:<id>` room below, so an unauthenticated client has nothing
      // legitimate to do here and previously sat connected indefinitely.
      if (!token) {
        this.logger.warn(`Client ${client.id} rejected: no auth token`);
        client.disconnect();
        return;
      }

      const jwtConfig = this.configService.get<IJwtConfig>('jwt');
      const payload = await this.jwtService.verifyAsync(token, {
        secret: jwtConfig?.secret,
      });

      // Dark launch: unless AUTH_ENFORCE_TOKEN_CUTOFF=true the handshake is
      // signature-only, exactly as before — no user lookup, so a database
      // outage cannot reject a websocket connection.
      if (jwtConfig?.enforceTokenCutoff === true) {
        const admitted = await this.checkAccount(client, payload);
        if (!admitted) {
          return;
        }
      }

      client.userId = payload.sub;
      client.email = payload.email;

      this.connectedClients.set(client.id, client);
      client.join(`user:${payload.sub}`);

      this.logger.log(`Client connected: ${client.id} (User: ${payload.email})`);
    } catch (error) {
      this.logger.warn(`Client connection failed: ${client.id} - Invalid token`);
      client.disconnect();
    }
  }

  /**
   * Enforced mode only: apply JwtStrategy's account checks (exists, verified,
   * ACTIVE, tokensValidAfter). Returns false when the socket must not be
   * registered. Throws (caught by handleConnection) on an invalid account.
   */
  private async checkAccount(
    client: IAuthenticatedSocket,
    payload: { sub: string; iat?: number },
  ): Promise<boolean> {
    let user: Awaited<ReturnType<UsersService['findById']>>;
    try {
      user = await this.usersService.findById(payload.sub);
    } catch (lookupError) {
      // Fail closed, but report an infrastructure failure as such instead
      // of as an invalid token. Clients can reconnect once reads recover.
      this.logger.error(
        `Client ${client.id} rejected: user lookup failed`,
        lookupError instanceof Error ? lookupError.stack : String(lookupError),
      );
      client.disconnect();
      return false;
    }
    assertAccessTokenUserValid(user, payload.iat, { enforceTokenCutoff: true });

    // The socket may have closed during the lookup; handleDisconnect has
    // already run, so registering it now would leak the entry and room.
    return client.connected;
  }

  handleDisconnect(client: IAuthenticatedSocket): void {
    this.connectedClients.delete(client.id);
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('ping')
  handlePing(@ConnectedSocket() _client: Socket): { event: string; data: string } {
    return { event: 'pong', data: 'pong' };
  }

  // `join-room`/`leave-room` were removed: any authenticated client could
  // join ANY room name, including another user's `user:<id>` room, and from
  // then on silently receive that user's private events. Nothing in the app
  // calls emitToRoom yet (plumbing only), so there is no legitimate room to
  // self-serve into today. If a feature needs shared rooms, add a handler
  // that checks the caller is actually a participant (e.g. of that service
  // request) before joining — never trust a client-supplied room name.

  emitToUser(userId: string, event: string, data: unknown): void {
    this.server.to(`user:${userId}`).emit(event, data);
  }

  emitToRoom(room: string, event: string, data: unknown): void {
    this.server.to(room).emit(event, data);
  }

  emitToAll(event: string, data: unknown): void {
    this.server.emit(event, data);
  }

  private extractTokenFromHandshake(client: Socket): string | undefined {
    const authHeader = client.handshake.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.substring(7);
    }

    return client.handshake.auth?.token;
  }
}
