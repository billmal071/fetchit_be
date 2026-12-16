import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ApplicationStatus, Prisma, ServiceRequestStatus } from '@prisma/client';
import { PrismaService } from '@/database/prisma.service';
import { AUDIT_ACTIONS, EVENTS } from '@common/constants';
import { ServiceRequestCancelledEvent } from '@common/events';
import { ConflictException, NotFoundException } from '@common/exceptions/base.exception';
import { IPaginatedResult } from '@common/interfaces';
import { AuditService } from '@common/services/audit.service';
import { createPaginationMeta } from '@common/utils/pagination.util';
import { NotificationsService } from '@modules/notifications/notifications.service';
import {
  AdminJobsQueryDto,
  AdminShoppingOrdersQueryDto,
  AdminShoppingRequestsQueryDto,
} from './dto';

const PERSON = { id: true, username: true, email: true, phone: true } satisfies Prisma.UserSelect;
const HANDYMAN = {
  select: { id: true, user: { select: PERSON } },
} satisfies Prisma.HandymanProfileDefaultArgs;
const SHOPPER = {
  select: { id: true, displayName: true, user: { select: PERSON } },
} satisfies Prisma.ShopperProfileDefaultArgs;
const PLACE = {
  select: { id: true, name: true, city: true, state: true },
} satisfies Prisma.ShoppingLocationDefaultArgs;
const NEWEST = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

const JOB_INCLUDE = {
  customer: { select: PERSON },
  category: { select: { id: true, name: true } },
  assignedHandyman: HANDYMAN,
  _count: { select: { applications: true } },
} satisfies Prisma.ServiceRequestInclude;

const JOB_DETAIL_INCLUDE = {
  ...JOB_INCLUDE,
  applications: { include: { handymanProfile: HANDYMAN }, orderBy: { createdAt: 'desc' } },
} satisfies Prisma.ServiceRequestInclude;

const REQUEST_INCLUDE = {
  customer: { select: PERSON },
  shoppingLocation: PLACE,
  _count: { select: { items: true, offers: true } },
} satisfies Prisma.ShoppingRequestInclude;

const REQUEST_DETAIL_INCLUDE = {
  ...REQUEST_INCLUDE,
  items: {
    include: { category: { select: { id: true, name: true } } },
    orderBy: { position: 'asc' },
  },
  offers: { include: { shopperProfile: SHOPPER }, orderBy: { createdAt: 'desc' } },
  orders: {
    select: { id: true, reference: true, state: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  },
} satisfies Prisma.ShoppingRequestInclude;

const ORDER_INCLUDE = {
  customer: { select: PERSON },
  shopperProfile: SHOPPER,
  shoppingLocation: PLACE,
  request: { select: { id: true, reference: true } },
  _count: { select: { items: true } },
} satisfies Prisma.ShopperOrderInclude;

const ORDER_DETAIL_INCLUDE = {
  ...ORDER_INCLUDE,
  items: { orderBy: { position: 'asc' } },
  events: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.ShopperOrderInclude;

export type AdminJob = Prisma.ServiceRequestGetPayload<{ include: typeof JOB_INCLUDE }>;
export type AdminJobDetail = Prisma.ServiceRequestGetPayload<{
  include: typeof JOB_DETAIL_INCLUDE;
}>;
export type AdminShoppingRequest = Prisma.ShoppingRequestGetPayload<{
  include: typeof REQUEST_INCLUDE;
}>;
export type AdminShoppingRequestDetail = Prisma.ShoppingRequestGetPayload<{
  include: typeof REQUEST_DETAIL_INCLUDE;
}>;
export type AdminShoppingOrder = Prisma.ShopperOrderGetPayload<{ include: typeof ORDER_INCLUDE }>;
export type AdminShoppingOrderDetail = Prisma.ShopperOrderGetPayload<{
  include: typeof ORDER_DETAIL_INCLUDE;
}>;

const contains = (q: string): { contains: string; mode: 'insensitive' } => ({
  contains: q,
  mode: 'insensitive',
});

/**
 * Jobs, shopping requests and orders across every account. Statuses are the stored ones: these
 * reads never expire anything, so a shopping request past its deadline stays OPEN until one of
 * its own parties looks at it.
 */
@Injectable()
export class AdminOperationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly notifications: NotificationsService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async listJobs(query: AdminJobsQueryDto): Promise<IPaginatedResult<AdminJob>> {
    const { page = 1, limit = 10, q, status, userId } = query;
    const where: Prisma.ServiceRequestWhereInput = {
      ...(status && { status }),
      AND: [
        userId ? { OR: [{ customerId: userId }, { assignedHandyman: { userId } }] } : {},
        q
          ? {
              OR: [
                { title: contains(q) },
                { location: contains(q) },
                { category: { name: contains(q) } },
                { customer: { username: contains(q) } },
                { customer: { email: contains(q) } },
                { assignedHandyman: { user: { username: contains(q) } } },
              ],
            }
          : {},
      ],
    };
    const [data, total] = await Promise.all([
      this.prisma.serviceRequest.findMany({
        where,
        include: JOB_INCLUDE,
        orderBy: NEWEST,
        skip: query.skip,
        take: limit,
      }),
      this.prisma.serviceRequest.count({ where }),
    ]);
    return { data, meta: createPaginationMeta(page, limit, total) };
  }

  async getJob(id: string): Promise<AdminJobDetail> {
    const job = await this.prisma.serviceRequest.findUnique({
      where: { id },
      include: JOB_DETAIL_INCLUDE,
    });
    if (!job) throw new NotFoundException('Job');
    return job;
  }

  /**
   * Stops a job at any point before it is finished, unlike the customer, who can't once work has
   * started. Both sides are told why.
   */
  async cancelJob(adminId: string, id: string, reason: string): Promise<AdminJobDetail> {
    const job = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM service_requests WHERE id = ${id} FOR UPDATE`;
      const current = await tx.serviceRequest.findUnique({
        where: { id },
        include: { assignedHandyman: { select: { userId: true } } },
      });
      if (!current) throw new NotFoundException('Job');
      if (
        current.status === ServiceRequestStatus.COMPLETED ||
        current.status === ServiceRequestStatus.CANCELLED
      ) {
        throw new ConflictException(`This job is already ${current.status.toLowerCase()}`);
      }
      await tx.serviceRequest.update({
        where: { id },
        data: { status: ServiceRequestStatus.CANCELLED, cancelledAt: new Date() },
      });
      await tx.serviceRequestApplication.updateMany({
        where: {
          serviceRequestId: id,
          status: { in: [ApplicationStatus.PENDING, ApplicationStatus.ACCEPTED] },
        },
        data: { status: ApplicationStatus.REJECTED },
      });
      await this.auditService.log(
        {
          userId: adminId,
          action: AUDIT_ACTIONS.JOB_CANCELLED_BY_ADMIN,
          entity: 'ServiceRequest',
          entityId: id,
          details: { reason, from: current.status },
        },
        tx,
      );
      return current;
    });

    this.eventEmitter.emit(
      EVENTS.SERVICE_REQUEST_CANCELLED,
      new ServiceRequestCancelledEvent(id, job.customerId, job.assignedHandymanId),
    );
    const notice = {
      type: 'JOB_CANCELLED_BY_ADMIN',
      title: 'Fetchit cancelled a job',
      body: `“${job.title}” was cancelled. Reason: ${reason}`,
    };
    await this.notifications.create(job.customerId, {
      ...notice,
      href: `/customer/requests/${id}`,
    });
    if (job.assignedHandyman) {
      await this.notifications.create(job.assignedHandyman.userId, notice);
    }
    return this.getJob(id);
  }

  async listShoppingRequests(
    query: AdminShoppingRequestsQueryDto,
  ): Promise<IPaginatedResult<AdminShoppingRequest>> {
    const { page = 1, limit = 10, q, status, userId } = query;
    const where: Prisma.ShoppingRequestWhereInput = {
      ...(status && { status }),
      ...(userId && { customerId: userId }),
      ...(q && {
        OR: [
          { reference: contains(q) },
          { handoffArea: contains(q) },
          { shoppingLocation: { name: contains(q) } },
          { customer: { username: contains(q) } },
          { customer: { email: contains(q) } },
        ],
      }),
    };
    const [data, total] = await Promise.all([
      this.prisma.shoppingRequest.findMany({
        where,
        include: REQUEST_INCLUDE,
        orderBy: NEWEST,
        skip: query.skip,
        take: limit,
      }),
      this.prisma.shoppingRequest.count({ where }),
    ]);
    return { data, meta: createPaginationMeta(page, limit, total) };
  }

  async getShoppingRequest(id: string): Promise<AdminShoppingRequestDetail> {
    const request = await this.prisma.shoppingRequest.findUnique({
      where: { id },
      include: REQUEST_DETAIL_INCLUDE,
    });
    if (!request) throw new NotFoundException('Shopping request');
    return request;
  }

  async listShoppingOrders(
    query: AdminShoppingOrdersQueryDto,
  ): Promise<IPaginatedResult<AdminShoppingOrder>> {
    const { page = 1, limit = 10, q, state, userId } = query;
    const where: Prisma.ShopperOrderWhereInput = {
      ...(state && { state }),
      AND: [
        userId ? { OR: [{ customerId: userId }, { shopperProfile: { userId } }] } : {},
        q
          ? {
              OR: [
                { reference: contains(q) },
                { request: { reference: contains(q) } },
                { shoppingLocation: { name: contains(q) } },
                { customer: { username: contains(q) } },
                { customer: { email: contains(q) } },
                { shopperProfile: { displayName: contains(q) } },
                { shopperProfile: { user: { username: contains(q) } } },
              ],
            }
          : {},
      ],
    };
    const [data, total] = await Promise.all([
      this.prisma.shopperOrder.findMany({
        where,
        include: ORDER_INCLUDE,
        orderBy: NEWEST,
        skip: query.skip,
        take: limit,
      }),
      this.prisma.shopperOrder.count({ where }),
    ]);
    return { data, meta: createPaginationMeta(page, limit, total) };
  }

  async getShoppingOrder(id: string): Promise<AdminShoppingOrderDetail> {
    const order = await this.prisma.shopperOrder.findUnique({
      where: { id },
      include: ORDER_DETAIL_INCLUDE,
    });
    if (!order) throw new NotFoundException('Order');
    return order;
  }
}
