import {
  Prisma,
  Role,
  SurplusListingKind,
  SurplusListingStatus,
  SurplusPricingType,
} from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
import { logger } from "@/config/logger";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/shared/errors/AppError";
import { buildPaginationMeta } from "@/shared/http/apiResponse";
import { toPrismaPagination } from "@/shared/http/pagination";
import { serializeProfile } from "@/shared/serializers/user.serializer";
import {
  daysUntilBrusselsExpiry,
  endOfBrusselsDay,
  EXPIRING_SOON_DAYS,
  expiryLabelFor,
  isExpiringSoon,
  isPastBrusselsExpiry,
  parseExpiresAtInput,
} from "./surplus.expiry";
import type {
  CreateSurplusInput,
  SurplusListQuery,
  UpdateSurplusInput,
} from "./surplus.validators";
import {
  buildSurplusImportTemplateCsv,
  importSurplusRows,
  parseSurplusImportBuffer,
} from "./surplus.import";

const listingInclude = {
  owner: { include: { profile: true } },
  _count: { select: { savedBy: true } },
} satisfies Prisma.SurplusListingInclude;

type ListingPayload = Prisma.SurplusListingGetPayload<{
  include: typeof listingInclude;
}>;

const eurosToCents = (euros: number) => Math.round(euros * 100);

const normalizePricing = (
  pricingType: SurplusPricingType,
  priceEuros: number | null | undefined,
): { pricingType: SurplusPricingType; price: number | null } => {
  if (pricingType === SurplusPricingType.FREE) {
    return { pricingType, price: null };
  }
  if (priceEuros == null || priceEuros <= 0) {
    throw new BadRequestError("Paid listings require a price greater than zero");
  }
  return { pricingType, price: eurosToCents(priceEuros) };
};

const normalizeExpiresAt = (
  kind: SurplusListingKind,
  expiresAt: Date | string | null | undefined,
): Date | null => {
  if (kind === SurplusListingKind.LOOKING_FOR && (expiresAt == null || expiresAt === "")) {
    return null;
  }
  if (expiresAt == null || expiresAt === "") {
    throw new BadRequestError("Offering listings require an expiry date");
  }
  const parsed = parseExpiresAtInput(expiresAt);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestError("Invalid expiry date");
  }
  if (isPastBrusselsExpiry(parsed)) {
    throw new BadRequestError("Expiry date cannot be in the past");
  }
  return parsed;
};

const serializeListing = (
  listing: ListingPayload,
  savedIds?: Set<string>,
  { showContact = false }: { showContact?: boolean } = {},
) => {
  const daysUntilExpiry = daysUntilBrusselsExpiry(listing.expiresAt);
  return {
    id: listing.id,
    supplierReference: listing.supplierReference,
    kind: listing.kind,
    title: listing.title,
    description: listing.description,
    quantity: listing.quantity,
    expiresAt: listing.expiresAt,
    daysUntilExpiry,
    expiryLabel: expiryLabelFor(daysUntilExpiry),
    isExpiringSoon: isExpiringSoon(daysUntilExpiry),
    pricingType: listing.pricingType,
    price: listing.price != null ? listing.price / 100 : null,
    status: listing.status,
    listedAt: listing.createdAt,
    createdAt: listing.createdAt,
    updatedAt: listing.updatedAt,
    savedCount: listing._count.savedBy,
    isSaved: savedIds ? savedIds.has(listing.id) : undefined,
    owner: {
      id: listing.owner.id,
      ...(listing.owner.profile ? serializeProfile(listing.owner.profile) : {}),
      phone: showContact ? (listing.owner.profile?.phone ?? null) : undefined,
      email: showContact ? listing.owner.email : undefined,
      contactVisible: showContact,
    },
  };
};

/** Idempotent: ACTIVE offerings past end-of-Brussels-day → EXPIRED. */
async function expireStaleSurplusListings() {
  try {
    const candidates = await prisma.surplusListing.findMany({
      where: {
        status: SurplusListingStatus.ACTIVE,
        expiresAt: { not: null, lt: new Date() },
      },
      select: { id: true, expiresAt: true },
    });
    const now = new Date();
    const ids = candidates
      .filter((row) => row.expiresAt && isPastBrusselsExpiry(row.expiresAt, now))
      .map((row) => row.id);
    if (ids.length === 0) return { count: 0 };
    const result = await prisma.surplusListing.updateMany({
      where: { id: { in: ids }, status: SurplusListingStatus.ACTIVE },
      data: { status: SurplusListingStatus.EXPIRED },
    });
    return { count: result.count };
  } catch (err) {
    logger.warn({ err }, "Failed to expire stale surplus listings");
    return { count: 0 };
  }
}

const assertCanWrite = (ownerId: string, userId: string, role: string) => {
  if (ownerId !== userId && role !== Role.ADMIN) {
    throw new ForbiddenError("You can only manage your own surplus listings");
  }
};

const assertUniqueSupplierReference = async (
  ownerId: string,
  supplierReference: string,
  excludeId?: string,
) => {
  const existing = await prisma.surplusListing.findFirst({
    where: {
      ownerId,
      supplierReference,
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true },
  });
  if (existing) {
    throw new ConflictError(
      "A surplus listing with this supplier reference already exists",
      { supplierReference },
    );
  }
};

export const surplusService = {
  expireStaleSurplusListings,

  async list(userId: string, role: string, query: SurplusListQuery) {
    await expireStaleSurplusListings();
    const { skip, take } = toPrismaPagination(query.page, query.pageSize);
    const isAdmin = role === Role.ADMIN;
    const mine = Boolean(query.mine);

    const where: Prisma.SurplusListingWhereInput = {};

    if (mine) {
      where.ownerId = userId;
      if (query.status) {
        where.status = query.status;
      } else {
        // Main "My listings" hides soft-deleted rows; open trash with status=REMOVED.
        where.status = { not: SurplusListingStatus.REMOVED };
      }
    } else if (isAdmin) {
      if (query.status) where.status = query.status;
    } else {
      where.status = SurplusListingStatus.ACTIVE;
    }

    if (query.kind) where.kind = query.kind;
    if (query.pricingType) where.pricingType = query.pricingType;
    if (query.saved) where.savedBy = { some: { userId } };
    if (query.expiringSoon) {
      where.expiresAt = {
        not: null,
        lte: endOfBrusselsDay(
          new Date(Date.now() + EXPIRING_SOON_DAYS * 86_400_000),
        ),
        gte: new Date(Date.now() - 86_400_000),
      };
    }
    if (query.search) {
      where.OR = [
        { title: { contains: query.search, mode: "insensitive" } },
        { description: { contains: query.search, mode: "insensitive" } },
        {
          owner: {
            profile: {
              company: { contains: query.search, mode: "insensitive" },
            },
          },
        },
      ];
    }

    const [rows, total, saved] = await prisma.$transaction([
      prisma.surplusListing.findMany({
        where,
        include: listingInclude,
        orderBy: [
          { expiresAt: { sort: "asc", nulls: "last" } },
          { createdAt: "desc" },
        ],
        skip,
        take,
      }),
      prisma.surplusListing.count({ where }),
      prisma.savedSurplusListing.findMany({
        where: { userId },
        select: { listingId: true },
      }),
    ]);

    const savedIds = new Set(saved.map((s) => s.listingId));
    return {
      data: rows.map((r) => serializeListing(r, savedIds)),
      meta: buildPaginationMeta(query.page, query.pageSize, total),
    };
  },

  async getById(userId: string, id: string) {
    await expireStaleSurplusListings();
    const listing = await prisma.surplusListing.findUnique({
      where: { id },
      include: listingInclude,
    });
    if (!listing) throw new NotFoundError("Surplus listing not found");
    const saved = await prisma.savedSurplusListing.findUnique({
      where: { userId_listingId: { userId, listingId: id } },
    });
    return serializeListing(listing, new Set(saved ? [id] : []), {
      showContact: true,
    });
  },

  async create(ownerId: string, input: CreateSurplusInput) {
    const supplierReference = input.supplierReference.trim();
    await assertUniqueSupplierReference(ownerId, supplierReference);
    const pricing = normalizePricing(input.pricingType, input.price ?? null);
    const expiresAt = normalizeExpiresAt(input.kind, input.expiresAt ?? null);

    const listing = await prisma.surplusListing.create({
      data: {
        ownerId,
        supplierReference,
        kind: input.kind,
        title: input.title,
        description: input.description?.trim() || null,
        quantity: input.quantity,
        expiresAt,
        pricingType: pricing.pricingType,
        price: pricing.price,
      },
      include: listingInclude,
    });
    return serializeListing(listing);
  },

  async update(
    userId: string,
    role: string,
    id: string,
    input: UpdateSurplusInput,
  ) {
    const existing = await prisma.surplusListing.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError("Surplus listing not found");
    assertCanWrite(existing.ownerId, userId, role);

    if (
      existing.status === SurplusListingStatus.EXPIRED ||
      existing.status === SurplusListingStatus.REMOVED
    ) {
      const patchKeys = Object.entries(input)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key);
      const softRemoveOnly =
        patchKeys.length === 1 &&
        patchKeys[0] === "status" &&
        input.status === SurplusListingStatus.REMOVED;
      const restoreOnly =
        existing.status === SurplusListingStatus.REMOVED &&
        patchKeys.length === 1 &&
        patchKeys[0] === "status" &&
        input.status === SurplusListingStatus.ACTIVE;
      if (restoreOnly) {
        if (
          existing.kind === SurplusListingKind.OFFERING &&
          existing.expiresAt &&
          isPastBrusselsExpiry(existing.expiresAt)
        ) {
          throw new BadRequestError(
            "Cannot restore: expiry date is in the past. Create a new listing instead.",
          );
        }
      } else if (!softRemoveOnly) {
        throw new BadRequestError("This listing can no longer be edited");
      }
    }

    const kind = (input.kind ?? existing.kind) as SurplusListingKind;
    const pricingType = (input.pricingType ??
      existing.pricingType) as SurplusPricingType;

    let price = existing.price;
    if (input.pricingType !== undefined || input.price !== undefined) {
      const euros =
        input.price !== undefined
          ? input.price
          : existing.price != null
            ? existing.price / 100
            : null;
      price = normalizePricing(pricingType, euros).price;
    }

    let expiresAt = existing.expiresAt;
    if (input.expiresAt !== undefined || input.kind !== undefined) {
      expiresAt = normalizeExpiresAt(
        kind,
        input.expiresAt !== undefined ? input.expiresAt : existing.expiresAt,
      );
    }

    if (input.status === SurplusListingStatus.FULFILLED && existing.ownerId !== userId) {
      throw new ForbiddenError("Only the owner can mark a listing as fulfilled");
    }

    let supplierReference = existing.supplierReference;
    if (input.supplierReference !== undefined) {
      supplierReference = input.supplierReference.trim();
      await assertUniqueSupplierReference(existing.ownerId, supplierReference, id);
    }

    const data: Prisma.SurplusListingUpdateInput = {
      ...(input.supplierReference !== undefined ? { supplierReference } : {}),
      ...(input.kind !== undefined ? { kind } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined
        ? { description: input.description?.trim() || null }
        : {}),
      ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
      ...(input.expiresAt !== undefined || input.kind !== undefined
        ? { expiresAt }
        : {}),
      ...(input.pricingType !== undefined || input.price !== undefined
        ? { pricingType, price }
        : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    };

    const updated = await prisma.surplusListing.update({
      where: { id },
      data,
      include: listingInclude,
    });
    return serializeListing(updated);
  },

  async remove(userId: string, role: string, id: string) {
    const listing = await prisma.surplusListing.findUnique({ where: { id } });
    if (!listing) throw new NotFoundError("Surplus listing not found");
    assertCanWrite(listing.ownerId, userId, role);
    await prisma.surplusListing.update({
      where: { id },
      data: { status: SurplusListingStatus.REMOVED },
    });
    return { message: "Listing removed" };
  },

  /** Hard-delete only soft-deleted (REMOVED) rows. Saves cascade; enquiry messages unlink. */
  async purge(userId: string, role: string, id: string) {
    const listing = await prisma.surplusListing.findUnique({ where: { id } });
    if (!listing) throw new NotFoundError("Surplus listing not found");
    assertCanWrite(listing.ownerId, userId, role);
    if (listing.status !== SurplusListingStatus.REMOVED) {
      throw new BadRequestError(
        "Only trashed listings can be permanently deleted",
      );
    }
    await prisma.surplusListing.delete({ where: { id } });
    return { message: "Listing permanently deleted" };
  },

  async toggleSave(userId: string, listingId: string) {
    const listing = await prisma.surplusListing.findUnique({
      where: { id: listingId },
    });
    if (!listing) throw new NotFoundError("Surplus listing not found");

    const existing = await prisma.savedSurplusListing.findUnique({
      where: { userId_listingId: { userId, listingId } },
    });
    if (existing) {
      await prisma.savedSurplusListing.delete({ where: { id: existing.id } });
      return { saved: false };
    }
    await prisma.savedSurplusListing.create({ data: { userId, listingId } });
    return { saved: true };
  },

  async importFromFile(
    ownerId: string,
    file: { buffer: Buffer; originalname: string } | undefined,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestError("Import file is required");
    }
    const rows = parseSurplusImportBuffer(file.buffer, file.originalname);
    if (rows.length === 0) {
      throw new BadRequestError("Import file has no data rows");
    }
    return importSurplusRows(ownerId, rows);
  },

  importTemplateCsv() {
    return buildSurplusImportTemplateCsv();
  },

  async enquire(userId: string, listingId: string, message: string) {
    const listing = await prisma.surplusListing.findUnique({
      where: { id: listingId },
      include: listingInclude,
    });
    if (!listing || listing.status !== SurplusListingStatus.ACTIVE) {
      throw new NotFoundError("Surplus listing not found");
    }
    if (listing.ownerId === userId) {
      throw new BadRequestError("You cannot enquire about your own listing");
    }

    await prisma.notification.create({
      data: {
        userId: listing.ownerId,
        type: "SURPLUS_ENQUIRY",
        title: "Surplus listing enquiry",
        subtitle: message.slice(0, 200),
        link: `/surplus/${listingId}`,
      },
    });

    return {
      listingId,
      ownerId: listing.ownerId,
      message: "Enquiry sent",
    };
  },
};
