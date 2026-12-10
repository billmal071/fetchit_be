import { Controller, Get, Module, Req } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { Request } from 'express';
import { parseTrustProxy } from '@common/utils';

@Controller('probe')
class ProbeController {
  @Get()
  probe(@Req() req: Request): { ip: string } {
    return { ip: req.ip as string };
  }
}

/** The same guard AppModule registers globally, with a small limit. */
@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60000, limit: 2 }])],
  controllers: [ProbeController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
class ProbeModule {}

async function boot(trustProxy: string): Promise<{ app: NestExpressApplication; url: string }> {
  const app = await NestFactory.create<NestExpressApplication>(ProbeModule, { logger: false });
  // Mirrors main.ts. The test client connects from loopback, like nginx does.
  app.set('trust proxy', parseTrustProxy(trustProxy));
  await app.listen(0);
  const url = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  return { app, url };
}

const get = (url: string, forwardedFor: string): Promise<Response> =>
  fetch(`${url}/probe`, { headers: { 'X-Forwarded-For': forwardedFor } });

/**
 * Without `trust proxy`, every request behind nginx has req.ip = 127.0.0.1, so
 * one noisy client exhausts the shared bucket for everyone. This boots a real
 * app because the bug lives in wiring, not in any single class.
 */
describe('trust proxy + throttling over HTTP', () => {
  describe('TRUST_PROXY=loopback (default)', () => {
    let app: NestExpressApplication;
    let url: string;

    beforeAll(async () => ({ app, url } = await boot('loopback')));
    afterAll(async () => app.close());

    it('gives different X-Forwarded-For clients separate buckets and exposes the real IP', async () => {
      expect((await get(url, '203.0.113.1')).status).toBe(200);
      expect((await get(url, '203.0.113.1')).status).toBe(200);
      expect((await get(url, '203.0.113.1')).status).toBe(429);

      const other = await get(url, '203.0.113.2');
      expect(other.status).toBe(200);
      expect(await other.json()).toEqual({ ip: '203.0.113.2' });
    });
  });

  describe('TRUST_PROXY=false', () => {
    let app: NestExpressApplication;
    let url: string;

    beforeAll(async () => ({ app, url } = await boot('false')));
    afterAll(async () => app.close());

    it('ignores X-Forwarded-For, collapsing clients into one bucket', async () => {
      await get(url, '198.51.100.1');
      await get(url, '198.51.100.2');
      expect((await get(url, '198.51.100.3')).status).toBe(429);
    });
  });
});
