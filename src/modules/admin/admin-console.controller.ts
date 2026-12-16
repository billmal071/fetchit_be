import { Body, Controller, Get, Param, ParseEnumPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { UserRole, Waitlist } from '@prisma/client';
import { AdminPermission, ApiErrorResponses, CurrentUser, Roles } from '@/common/decorators';
import { IPaginatedResult, IRequestUser } from '@common/interfaces';
import { ParseUUIDPipe } from '@common/pipes';
import {
  AdminCatalogueService,
  CATALOGUE_KINDS,
  CatalogueKind,
  ICatalogueItem,
} from './admin-catalogue.service';
import {
  AdminJob,
  AdminJobDetail,
  AdminOperationsService,
  AdminShoppingOrder,
  AdminShoppingOrderDetail,
  AdminShoppingRequest,
  AdminShoppingRequestDetail,
} from './admin-operations.service';
import { AdminOverviewService, IAdminOverview } from './admin-overview.service';
import { AdminAuditEntry, AdminRecordsService } from './admin-records.service';
import {
  AdminAuditQueryDto,
  AdminJobsQueryDto,
  AdminOverviewQueryDto,
  AdminReasonDto,
  AdminShoppingOrdersQueryDto,
  AdminShoppingRequestsQueryDto,
  AdminWaitlistQueryDto,
  CreateCatalogueItemDto,
  UpdateCatalogueItemDto,
} from './dto';

const KIND_PIPE = new ParseEnumPipe(Object.fromEntries(CATALOGUE_KINDS.map((k) => [k, k])));

/** Every list is newest first and paginated; the catalogue lists are short and come whole. */
@ApiTags('Admin - Console')
@Controller('admin')
@Roles(UserRole.ADMIN)
@ApiBearerAuth()
@ApiErrorResponses()
export class AdminConsoleController {
  constructor(
    private readonly overview: AdminOverviewService,
    private readonly operations: AdminOperationsService,
    private readonly catalogue: AdminCatalogueService,
    private readonly records: AdminRecordsService,
  ) {}

  @Get('overview')
  @AdminPermission('overview.view')
  @ApiOperation({ summary: 'Headline numbers and daily activity for the last 7, 30 or 90 days' })
  async getOverview(@Query() query: AdminOverviewQueryDto): Promise<{ data: IAdminOverview }> {
    return { data: await this.overview.get(query.days ?? 30) };
  }

  @Get('jobs')
  @AdminPermission('operations.view')
  @ApiOperation({ summary: 'Handyman jobs from every customer' })
  listJobs(@Query() query: AdminJobsQueryDto): Promise<IPaginatedResult<AdminJob>> {
    return this.operations.listJobs(query);
  }

  @Get('jobs/:id')
  @AdminPermission('operations.view')
  @ApiOperation({ summary: 'One job with everyone who applied' })
  async getJob(@Param('id', ParseUUIDPipe) id: string): Promise<{ data: AdminJobDetail }> {
    return { data: await this.operations.getJob(id) };
  }

  @Patch('jobs/:id/cancel')
  @AdminPermission('operations.manage')
  @ApiOperation({
    summary: 'Cancel a job that is not finished',
    description:
      'Works after the job has started too. The customer and the hired handyman are notified.',
  })
  async cancelJob(
    @CurrentUser() user: IRequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminReasonDto,
  ): Promise<{ data: AdminJobDetail; message: string }> {
    const data = await this.operations.cancelJob(user.id, id, dto.reason);
    return { data, message: 'Job cancelled' };
  }

  @Get('shopping-requests')
  @AdminPermission('operations.view')
  @ApiOperation({ summary: 'Shopping lists from every customer' })
  listShoppingRequests(
    @Query() query: AdminShoppingRequestsQueryDto,
  ): Promise<IPaginatedResult<AdminShoppingRequest>> {
    return this.operations.listShoppingRequests(query);
  }

  @Get('shopping-requests/:id')
  @AdminPermission('operations.view')
  @ApiOperation({ summary: 'One shopping list with its items, offers and orders' })
  async getShoppingRequest(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: AdminShoppingRequestDetail }> {
    return { data: await this.operations.getShoppingRequest(id) };
  }

  @Get('shopping-orders')
  @AdminPermission('operations.view')
  @ApiOperation({ summary: 'Shopping orders from every customer' })
  listShoppingOrders(
    @Query() query: AdminShoppingOrdersQueryDto,
  ): Promise<IPaginatedResult<AdminShoppingOrder>> {
    return this.operations.listShoppingOrders(query);
  }

  @Get('shopping-orders/:id')
  @AdminPermission('operations.view')
  @ApiOperation({ summary: 'One order with its items, price breakdown and history' })
  async getShoppingOrder(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: AdminShoppingOrderDetail }> {
    return { data: await this.operations.getShoppingOrder(id) };
  }

  @Get('catalogue/:kind')
  @AdminPermission('catalogue.manage')
  @ApiParam({ name: 'kind', enum: CATALOGUE_KINDS })
  @ApiOperation({ summary: 'Every item of one kind, switched off ones included' })
  async listCatalogue(
    @Param('kind', KIND_PIPE) kind: CatalogueKind,
  ): Promise<{ data: ICatalogueItem[] }> {
    return { data: await this.catalogue.list(kind) };
  }

  @Post('catalogue/:kind')
  @AdminPermission('catalogue.manage')
  @ApiParam({ name: 'kind', enum: CATALOGUE_KINDS })
  @ApiOperation({ summary: 'Add an item' })
  async createCatalogueItem(
    @CurrentUser() user: IRequestUser,
    @Param('kind', KIND_PIPE) kind: CatalogueKind,
    @Body() dto: CreateCatalogueItemDto,
  ): Promise<{ data: null; message: string }> {
    await this.catalogue.create(user.id, kind, dto);
    return { data: null, message: 'Added' };
  }

  @Patch('catalogue/:kind/:id')
  @AdminPermission('catalogue.manage')
  @ApiParam({ name: 'kind', enum: CATALOGUE_KINDS })
  @ApiOperation({ summary: 'Edit an item, or switch it on or off' })
  async updateCatalogueItem(
    @CurrentUser() user: IRequestUser,
    @Param('kind', KIND_PIPE) kind: CatalogueKind,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCatalogueItemDto,
  ): Promise<{ data: null; message: string }> {
    await this.catalogue.update(user.id, kind, id, dto);
    return { data: null, message: 'Saved' };
  }

  @Get('waitlist')
  @AdminPermission('waitlist.view')
  @ApiOperation({ summary: 'Search the waitlist' })
  listWaitlist(@Query() query: AdminWaitlistQueryDto): Promise<IPaginatedResult<Waitlist>> {
    return this.records.listWaitlist(query);
  }

  @Get('audit-logs')
  @AdminPermission('audit.view')
  @ApiOperation({ summary: 'Who did what' })
  listAudit(@Query() query: AdminAuditQueryDto): Promise<IPaginatedResult<AdminAuditEntry>> {
    return this.records.listAudit(query);
  }

  @Get('audit-logs/actions')
  @AdminPermission('audit.view')
  @ApiOperation({ summary: 'The recorded action names, for filtering' })
  async listAuditActions(): Promise<{ data: string[] }> {
    return { data: await this.records.listAuditActions() };
  }
}
