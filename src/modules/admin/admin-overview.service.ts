import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/database/prisma.service';

/**
 * Days are cut at midnight in Lagos, so "today" means the same as it does to the team. Lagos has
 * no daylight saving, so a fixed offset is exact.
 */
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface IAdminOverview {
  days: number;
  users: {
    total: number;
    new: number;
    /** Signed in during the period. */
    active: number;
    suspended: number;
    byRole: Record<string, number>;
  };
  supply: {
    handymenVerified: number;
    handymenPending: number;
    shoppersApproved: number;
    shoppersPending: number;
    shoppersOnline: number;
  };
  jobs: {
    created: number;
    /** Of `created`, how many have a handyman hired. */
    hired: number;
    /** Finished during the period, whenever they were posted. */
    completed: number;
    /** Open now, with nobody applied. */
    openWithoutApplications: number;
    byStatus: Record<string, number>;
  };
  shopping: {
    created: number;
    /** Of `created`, how many got at least one offer. */
    withOffers: number;
    orders: number;
    /** Quoted totals of the orders in the period, cancelled ones left out. Not money received. */
    orderValue: number;
    serviceCharge: number;
    requestsByStatus: Record<string, number>;
    ordersByState: Record<string, number>;
  };
  /** Customers who posted in the period, and how many of them posted more than once. */
  customers: { posting: number; repeat: number };
  waitlist: { total: number; new: number };
  daily: Array<{ date: string; signups: number; jobs: number; shoppingRequests: number }>;
}

type DayCount = { date: string; count: number };

const toMap = <T extends { _count: number }>(
  rows: T[],
  key: (row: T) => string,
): Record<string, number> => Object.fromEntries(rows.map((row) => [key(row), row._count]));

/** Midnight in Lagos at the start of the first day of a period that ends today. */
export const periodStart = (days: number, now = new Date()): Date => {
  const today = Math.floor((now.getTime() + LAGOS_OFFSET_MS) / DAY_MS);
  return new Date((today - days + 1) * DAY_MS - LAGOS_OFFSET_MS);
};

/** The numbers on the admin home page. Read-only; every figure comes straight from the tables. */
@Injectable()
export class AdminOverviewService {
  constructor(private readonly prisma: PrismaService) {}

  async get(days: number): Promise<IAdminOverview> {
    const p = this.prisma;
    const since = periodStart(days);
    const sinceSql = this.utc(since);
    const inPeriod = { gte: since };
    const live = { deletedAt: null };

    const [usersByRole, newUsers, activeUsers, suspended, handymen, shoppers, shoppersOnline] =
      await Promise.all([
        p.user.groupBy({ by: ['role'], where: live, _count: true }),
        p.user.count({ where: { ...live, createdAt: inPeriod } }),
        p.user.count({ where: { ...live, lastLoginAt: inPeriod } }),
        p.user.count({ where: { ...live, status: 'SUSPENDED' } }),
        p.handymanProfile.groupBy({
          by: ['verificationStatus'],
          where: { user: live },
          _count: true,
        }),
        p.shopperProfile.groupBy({ by: ['accountState'], where: { user: live }, _count: true }),
        p.shopperProfile.count({ where: { user: live, isOnline: true } }),
      ]);

    const [jobsByStatus, jobsCreated, jobsHired, jobsCompleted, openWithoutApplications] =
      await Promise.all([
        p.serviceRequest.groupBy({ by: ['status'], _count: true }),
        p.serviceRequest.count({ where: { createdAt: inPeriod } }),
        p.serviceRequest.count({
          where: { createdAt: inPeriod, applications: { some: { status: 'ACCEPTED' } } },
        }),
        p.serviceRequest.count({ where: { status: 'COMPLETED', completedAt: inPeriod } }),
        p.serviceRequest.count({ where: { status: 'OPEN', applications: { none: {} } } }),
      ]);

    const [requestsByStatus, listsCreated, withOffers, ordersByState, orders, value, customers] =
      await Promise.all([
        p.shoppingRequest.groupBy({ by: ['status'], _count: true }),
        p.shoppingRequest.count({ where: { createdAt: inPeriod } }),
        p.shoppingRequest.count({ where: { createdAt: inPeriod, offers: { some: {} } } }),
        p.shopperOrder.groupBy({ by: ['state'], _count: true }),
        p.shopperOrder.count({ where: { createdAt: inPeriod } }),
        p.$queryRaw<Array<{ total: number; charge: number }>>`
          SELECT COALESCE(SUM((financials->>'customerTotal')::numeric), 0)::float8 AS total,
                 COALESCE(SUM((financials->>'platformFee')::numeric), 0)::float8 AS charge
          FROM shopper_orders
          WHERE state <> 'CANCELLED' AND created_at >= ${sinceSql}`,
        p.$queryRaw<Array<{ posting: number; repeat: number }>>`
          SELECT COUNT(*)::int AS posting, COUNT(*) FILTER (WHERE n > 1)::int AS repeat
          FROM (
            SELECT customer_id, COUNT(*) AS n FROM (
              SELECT customer_id FROM service_requests WHERE created_at >= ${sinceSql}
              UNION ALL
              SELECT customer_id FROM shopping_requests WHERE created_at >= ${sinceSql}
            ) posts GROUP BY customer_id
          ) per_customer`,
      ]);

    const [waitlistTotal, waitlistNew, daily] = await Promise.all([
      p.waitlist.count(),
      p.waitlist.count({ where: { createdAt: inPeriod } }),
      this.daily(since, days),
    ]);

    const byRole = toMap(usersByRole, (row) => row.role);
    const handymenBy = toMap(handymen, (row) => row.verificationStatus);
    const shoppersBy = toMap(shoppers, (row) => row.accountState);

    return {
      days,
      users: {
        total: Object.values(byRole).reduce((sum, count) => sum + count, 0),
        new: newUsers,
        active: activeUsers,
        suspended,
        byRole,
      },
      supply: {
        handymenVerified: handymenBy.VERIFIED ?? 0,
        handymenPending: handymenBy.DOCUMENTS_SUBMITTED ?? 0,
        shoppersApproved: shoppersBy.APPROVED ?? 0,
        shoppersPending: shoppersBy.VERIFICATION_PENDING ?? 0,
        shoppersOnline,
      },
      jobs: {
        created: jobsCreated,
        hired: jobsHired,
        completed: jobsCompleted,
        openWithoutApplications,
        byStatus: toMap(jobsByStatus, (row) => row.status),
      },
      shopping: {
        created: listsCreated,
        withOffers,
        orders,
        orderValue: value[0]?.total ?? 0,
        serviceCharge: value[0]?.charge ?? 0,
        requestsByStatus: toMap(requestsByStatus, (row) => row.status),
        ordersByState: toMap(ordersByState, (row) => row.state),
      },
      customers: customers[0] ?? { posting: 0, repeat: 0 },
      waitlist: { total: waitlistTotal, new: waitlistNew },
      daily,
    };
  }

  /** The columns hold UTC without a time zone, so compare against a plain UTC timestamp. */
  private utc(date: Date): Prisma.Sql {
    return Prisma.sql`${date.toISOString().replace('Z', '')}::timestamp`;
  }

  private async daily(since: Date, days: number): Promise<IAdminOverview['daily']> {
    // Fixed table names, never input. Closed accounts still count as sign-ups on their day.
    const perDay = async (table: string): Promise<Map<string, number>> => {
      const rows = await this.prisma.$queryRaw<DayCount[]>`
        SELECT to_char(created_at + interval '1 hour', 'YYYY-MM-DD') AS date, COUNT(*)::int AS count
        FROM ${Prisma.raw(table)}
        WHERE created_at >= ${this.utc(since)}
        GROUP BY 1`;
      return new Map(rows.map((row) => [row.date, row.count]));
    };
    const [signups, jobs, lists] = await Promise.all([
      perDay('users'),
      perDay('service_requests'),
      perDay('shopping_requests'),
    ]);

    return Array.from({ length: days }, (_, index) => {
      const date = new Date(since.getTime() + LAGOS_OFFSET_MS + index * DAY_MS)
        .toISOString()
        .slice(0, 10);
      return {
        date,
        signups: signups.get(date) ?? 0,
        jobs: jobs.get(date) ?? 0,
        shoppingRequests: lists.get(date) ?? 0,
      };
    });
  }
}
