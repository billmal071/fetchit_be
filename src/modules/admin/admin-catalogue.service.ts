import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/database/prisma.service';
import { AUDIT_ACTIONS } from '@common/constants';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@common/exceptions/base.exception';
import { AuditService } from '@common/services/audit.service';
import { CreateCatalogueItemDto, UpdateCatalogueItemDto } from './dto';

export const CATALOGUE_KINDS = [
  'service-categories',
  'shopping-categories',
  'markets',
  'extra-services',
] as const;
export type CatalogueKind = (typeof CATALOGUE_KINDS)[number];

type CatalogueField = 'description' | 'icon' | 'city' | 'state' | 'fee';

export interface ICatalogueItem extends Partial<Record<CatalogueField, unknown>> {
  id: string;
  name: string;
  isActive: boolean;
  /** Handymen or shoppers who picked it. */
  providers: number;
  /** Jobs, list items or lists that used it. Null when the kind isn't tracked that way. */
  uses: number | null;
  updatedAt: Date;
}

type Data = Record<string, unknown>;
type Row = Data & { id: string; name: string; isActive: boolean; updatedAt: Date };

/** The four tables behave the same, so they share one small surface. */
interface IDelegate {
  findMany(args: Data): Promise<Array<Row & { _count: Record<string, number> }>>;
  findFirst(args: Data): Promise<Row | null>;
  create(args: Data): Promise<Row>;
  update(args: Data): Promise<Row>;
}

interface IKind {
  entity: string;
  label: string;
  fields: readonly CatalogueField[];
  hasSlug: boolean;
  delegate: (tx: Prisma.TransactionClient) => unknown;
  /** Relations counted for the list. */
  providers: string;
  uses?: string;
}

const KINDS: Record<CatalogueKind, IKind> = {
  'service-categories': {
    entity: 'ServiceCategory',
    label: 'Service category',
    fields: ['description', 'icon'],
    hasSlug: true,
    delegate: (tx) => tx.serviceCategory,
    providers: 'handymanProfiles',
    uses: 'serviceRequests',
  },
  'shopping-categories': {
    entity: 'ShoppingCategory',
    label: 'Shopping category',
    fields: ['icon'],
    hasSlug: true,
    delegate: (tx) => tx.shoppingCategory,
    providers: 'shopperProfiles',
    uses: 'requestItems',
  },
  markets: {
    entity: 'ShoppingLocation',
    label: 'Market',
    fields: ['city', 'state'],
    hasSlug: false,
    delegate: (tx) => tx.shoppingLocation,
    providers: 'shopperProfiles',
    uses: 'requests',
  },
  'extra-services': {
    entity: 'ExtraService',
    label: 'Extra service',
    fields: ['description', 'fee'],
    hasSlug: false,
    delegate: (tx) => tx.extraService,
    providers: 'shopperProfiles',
  },
};

/** The same rule as ServiceCategoriesService, so both routes give one name one slug. */
export const slugify = (name: string): string =>
  name
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '');

/**
 * The lists customers and providers pick from. Nothing is ever deleted: old jobs and orders point
 * at these rows, so an item is switched off instead.
 */
@Injectable()
export class AdminCatalogueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async list(kind: CatalogueKind): Promise<ICatalogueItem[]> {
    const { fields, providers, uses } = KINDS[kind];
    const rows = await this.delegate(kind, this.prisma).findMany({
      include: { _count: { select: { [providers]: true, ...(uses && { [uses]: true }) } } },
      orderBy: { name: 'asc' },
    });
    return rows.map((row) => ({
      ...Object.fromEntries(fields.map((field) => [field, row[field]])),
      id: row.id,
      name: row.name,
      isActive: row.isActive,
      providers: row._count[providers],
      uses: uses ? row._count[uses] : null,
      updatedAt: row.updatedAt,
    }));
  }

  async create(adminId: string, kind: CatalogueKind, dto: CreateCatalogueItemDto): Promise<void> {
    const data = this.toData(kind, dto);
    await this.prisma.$transaction(async (tx) => {
      const delegate = this.delegate(kind, tx);
      await this.refuseDuplicate(kind, delegate, dto.name);
      const row = await delegate.create({ data });
      await this.audit(tx, adminId, AUDIT_ACTIONS.CATALOGUE_ITEM_CREATED, kind, row.id, {
        name: row.name,
      });
    });
  }

  async update(
    adminId: string,
    kind: CatalogueKind,
    id: string,
    dto: UpdateCatalogueItemDto,
  ): Promise<void> {
    const data = this.toData(kind, dto);
    if (Object.keys(data).length === 0) {
      throw new BadRequestException('Send at least one field to change');
    }
    await this.prisma.$transaction(async (tx) => {
      const delegate = this.delegate(kind, tx);
      const before = await delegate.findFirst({ where: { id } });
      if (!before) throw new NotFoundException(KINDS[kind].label);
      if (dto.name !== undefined) await this.refuseDuplicate(kind, delegate, dto.name, id);

      const changed = Object.keys(data).filter((key) => data[key] !== before[key]);
      if (changed.length === 0) return;
      const after = await delegate.update({ where: { id }, data });
      const pick = (row: Row): Prisma.InputJsonObject =>
        Object.fromEntries(changed.map((key) => [key, row[key] as Prisma.InputJsonValue]));
      await this.audit(tx, adminId, AUDIT_ACTIONS.CATALOGUE_ITEM_UPDATED, kind, id, {
        name: before.name,
        before: pick(before),
        after: pick(after),
      });
    });
  }

  private delegate(kind: CatalogueKind, tx: Prisma.TransactionClient): IDelegate {
    return KINDS[kind].delegate(tx) as IDelegate;
  }

  /** Keeps only the fields this kind has; anything else sent is a mistake worth reporting. */
  private toData(kind: CatalogueKind, dto: UpdateCatalogueItemDto): Data {
    const { fields, hasSlug, label } = KINDS[kind];
    const allowed: readonly string[] = ['name', 'isActive', ...fields];
    const data: Data = {};
    for (const [key, value] of Object.entries(dto)) {
      if (value === undefined) continue;
      // Only the optional details can be blanked.
      if (value === null && (key === 'name' || key === 'isActive')) {
        throw new BadRequestException(`${key} can't be empty`);
      }
      if (!allowed.includes(key)) throw new BadRequestException(`${label} has no ${key}`);
      data[key] = value === '' ? null : value;
    }
    if (hasSlug && typeof data.name === 'string') data.slug = slugify(data.name);
    return data;
  }

  private async refuseDuplicate(
    kind: CatalogueKind,
    delegate: IDelegate,
    name: string,
    exceptId?: string,
  ): Promise<void> {
    const existing = await delegate.findFirst({
      where: {
        ...(exceptId && { id: { not: exceptId } }),
        OR: [
          { name: { equals: name, mode: 'insensitive' } },
          ...(KINDS[kind].hasSlug ? [{ slug: slugify(name) }] : []),
        ],
      },
    });
    if (existing) {
      throw new ConflictException(
        existing.isActive
          ? `“${existing.name}” already exists.`
          : `“${existing.name}” already exists but is switched off. Switch it back on instead.`,
      );
    }
  }

  private audit(
    tx: Prisma.TransactionClient,
    userId: string,
    action: string,
    kind: CatalogueKind,
    entityId: string,
    details: Prisma.InputJsonObject,
  ): Promise<void> {
    return this.auditService.log(
      { userId, action, entity: KINDS[kind].entity, entityId, details },
      tx,
    );
  }
}
