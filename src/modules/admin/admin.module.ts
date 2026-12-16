import { Module } from '@nestjs/common';
import { AdminVerificationController } from './admin-verification.controller';
import { AdminVerificationService } from './admin-verification.service';
import { AdminShopperVerificationController } from './admin-shopper-verification.controller';
import { AdminShopperVerificationService } from './admin-shopper-verification.service';
import { AdminShoppingConfigController } from './admin-shopping-config.controller';
import { AdminShoppingConfigService } from './admin-shopping-config.service';
import { AdminFeatureFlagsController } from './admin-feature-flags.controller';
import { AdminFeatureFlagsService } from './admin-feature-flags.service';
import { NotificationsModule } from '@modules/notifications/notifications.module';
import { AdminConsoleController } from './admin-console.controller';
import { AdminTeamController } from './admin-team.controller';
import { AdminUsersController } from './admin-users.controller';
import { AdminCatalogueService } from './admin-catalogue.service';
import { AdminOperationsService } from './admin-operations.service';
import { AdminOverviewService } from './admin-overview.service';
import { AdminRecordsService } from './admin-records.service';
import { AdminTeamService } from './admin-team.service';
import { AdminUsersService } from './admin-users.service';

@Module({
  imports: [NotificationsModule],
  controllers: [
    AdminVerificationController,
    AdminShopperVerificationController,
    AdminShoppingConfigController,
    AdminFeatureFlagsController,
    AdminTeamController,
    AdminUsersController,
    AdminConsoleController,
  ],
  providers: [
    AdminVerificationService,
    AdminShopperVerificationService,
    AdminShoppingConfigService,
    AdminFeatureFlagsService,
    AdminCatalogueService,
    AdminOperationsService,
    AdminOverviewService,
    AdminRecordsService,
    AdminTeamService,
    AdminUsersService,
  ],
  exports: [
    AdminVerificationService,
    AdminShopperVerificationService,
    AdminShoppingConfigService,
    AdminFeatureFlagsService,
  ],
})
export class AdminModule {}
