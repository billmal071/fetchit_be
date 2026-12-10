import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { assertAccessTokenUserValid } from '@/common/utils';
import { IJwtPayload, IRequestUser } from '@/common/interfaces';
import { IJwtConfig } from '@/config';
import { UsersService } from '@/modules/users/users.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
  ) {
    const jwtConfig = configService.get<IJwtConfig>('jwt');
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: jwtConfig?.secret,
    });
  }

  async validate(payload: IJwtPayload): Promise<IRequestUser> {
    const user = await this.usersService.findById(payload.sub);
    assertAccessTokenUserValid(user, payload.iat);

    return {
      id: user.id,
      email: user.email,
      role: user.role,
    };
  }
}
