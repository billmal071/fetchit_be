import { Injectable } from '@nestjs/common';
import { Prisma, UserRole, Waitlist } from '@prisma/client';
import { PrismaService } from '@/database/prisma.service';
import { IPaginatedResult } from '@common/interfaces';
import { createPaginationMeta } from '@common/utils/pagination.util';
import { AdminAuditQueryDto, AdminWaitlistQueryDto } from './dto';

const AUDIT_INCLUDE = {
  user: { select: { id: true, username: true, email: true, role: true } },
} satisfies Prisma.AuditLogInclude;

export type AdminAuditEntry = Prisma.AuditLogGetPayload<{ include: typeof AUDIT_INCLUDE }>;

/** The read-only records: who did what, and who joined the waitlist. */
@Injectable()
export class AdminRecordsService {
  constructor(private readonly prisma: PrismaService) {}

  /** q matches who did it (username, email) or the exact id of what it was done to. */
  async listAudit(query: AdminAuditQueryDto): Promise<IPaginatedResult<AdminAuditEntry>> {
    const { page = 1, limit = 10, q, action, actor } = query;
    const where: Prisma.AuditLogWhereInput = {
      ...(action && { action }),
      ...(actor && {
        user: { role: actor === 'ADMIN' ? UserRole.ADMIN : { not: UserRole.ADMIN } },
      }),
      ...(q && {
        OR: [
          { entityId: q },
          { user: { username: { contains: q, mode: 'insensitive' } } },
          { user: { email: { contains: q, mode: 'insensitive' } } },
        ],
      }),
    };
    const [data, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        include: AUDIT_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: query.skip,
        take: limit,
      }),
      this.prisma.auditLog.count({ where }),
    ]);
    return { data, meta: createPaginationMeta(page, limit, total) };
  }

  /** The actions that have been recorded at least once, for the filter. */
  async listAuditActions(): Promise<string[]> {
    const rows = await this.prisma.auditLog.groupBy({ by: ['action'], orderBy: { action: 'asc' } });
    return rows.map((row) => row.action);
  }

  async listWaitlist(query: AdminWaitlistQueryDto): Promise<IPaginatedResult<Waitlist>> {
    const { page = 1, limit = 10, q, role } = query;
    const where: Prisma.WaitlistWhereInput = {
      ...(role && { role }),
      ...(q && {
        OR: [
          { fullName: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
          { city: { contains: q, mode: 'insensitive' } },
          { mainSkill: { contains: q, mode: 'insensitive' } },
        ],
      }),
    };
    const [data, total] = await Promise.all([
      this.prisma.waitlist.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: query.skip,
        take: limit,
      }),
      this.prisma.waitlist.count({ where }),
    ]);
    return { data, meta: createPaginationMeta(page, limit, total) };
  }
}
