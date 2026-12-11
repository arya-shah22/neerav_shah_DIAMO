// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Quality Service
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AccountStatus, MovementType, StockCategory, StockOwnership, StockStatus, UqcType, VoucherType } from '@prisma/client';
import {
  HSN_CODES,
  JOB_WORK_SAC,
  JOB_WORK_SERVICE_QUALITIES,
  LEGACY_JOB_WORK_SAC,
} from '../../../shared/constants/seed-data';
import { resolveGstPct } from '../../../shared/utils/invoice-calc';

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/** Movement tag that links a quality's opening balance to its stock packet (QLT-01). */
const OPENING_SOURCE_TYPE = VoucherType.OPENING;

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The Quality table has no gstPct column; the rate lives in gstHistory. Every
 * quality returned to the UI carries the rate in force today as a top-level
 * gstPct / cessPct (QLT-02) -- the invoice form reads quality.gstPct and got
 * nothing, so it showed 0% while the server charged the history rate (INV-01).
 */
function withCurrentGst<T extends { gstHistory?: Array<{ applyDate: Date; gstPct: unknown; cessPct?: unknown }> } | null>(q: T) {
  if (!q) return q;
  const history = q.gstHistory || [];
  const today = new Date();
  const gstPct = resolveGstPct(history, today);
  const sorted = [...history].sort((a, b) => new Date(a.applyDate).getTime() - new Date(b.applyDate).getTime());
  let current = sorted[0];
  for (const h of sorted) if (new Date(h.applyDate).getTime() <= today.getTime()) current = h;
  return { ...q, gstPct, cessPct: current ? Number(current.cessPct ?? 0) : 0 };
}

@Injectable()
export class QualityService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  async list(companyId: number, search?: string) {
    await this.prisma.hsnCode.upsert({
      where: { hsnCode: JOB_WORK_SAC.code },
      update: {},
      create: { hsnCode: JOB_WORK_SAC.code, description: JOB_WORK_SAC.description, gstPct: JOB_WORK_SAC.gstPct },
    }).catch(() => {});

    // Only auto-seed default service qualities if the company has zero
    // non-deleted qualities AND no existing rows with the same names.
    const activeCount = await this.prisma.quality.count({
      where: { companyId, isDeleted: false },
    });
    if (activeCount === 0) {
      for (const s of JOB_WORK_SERVICE_QUALITIES) {
        try {
          // Check if a row with this name already exists (including soft-deleted)
          const existing = await this.prisma.quality.findFirst({
            where: { companyId, qualityName: s.name },
          });
          if (existing) {
            // If it was soft-deleted, restore it
            if (existing.isDeleted) {
              await this.prisma.quality.update({
                where: { id: existing.id },
                data: { isDeleted: false, status: AccountStatus.ACTIVE },
              });
            }
            continue;
          }
          await this.prisma.$transaction(async (tx) => {
            const q = await tx.quality.create({
              data: {
                companyId,
                qualityName: s.name,
                hsnNumber: s.hsn,
                uqc: UqcType.CTS,
                isService: true,
                status: AccountStatus.ACTIVE,
              }
            });
            await tx.qualityGstHistory.create({
              data: {
                qualityId: q.id,
                applyDate: new Date(),
                gstPct: s.gstPct,
                cessPct: 0
              }
            });
          });
        } catch {
          // Ignore any remaining edge cases
        }
      }
    } else {
      for (const s of JOB_WORK_SERVICE_QUALITIES) {
        const existing = await this.prisma.quality.findFirst({
          where: { companyId, qualityName: s.name, isDeleted: false },
        });
        if (existing && existing.isService && existing.hsnNumber === LEGACY_JOB_WORK_SAC) {
          // Correct the earlier seed (SAC 9986 @ 18%). The 1.5% rate is added as a
          // new history entry from today, so invoices already issued keep the rate
          // they were billed at.
          try {
            await this.prisma.$transaction(async (tx) => {
              await tx.quality.update({ where: { id: existing.id }, data: { hsnNumber: s.hsn } });
              await tx.qualityGstHistory.create({
                data: { qualityId: existing.id, applyDate: new Date(), gstPct: s.gstPct, cessPct: 0, remarks: `SAC corrected ${LEGACY_JOB_WORK_SAC} -> ${s.hsn}` },
              });
            });
          } catch {
            // Another request may have corrected it concurrently
          }
        }
      }
    }

    const rows = await this.prisma.quality.findMany({
      where: {
        companyId,
        isDeleted: false,
        ...(search ? { qualityName: { contains: search } } : {}),
      },
      orderBy: { qualityName: 'asc' },
      include: {
        gstHistory: { orderBy: { applyDate: 'desc' } },
      },
    });
    return rows.map((q) => withCurrentGst(q));
  }

  async get(id: number, companyId: number) {
    const quality = await this.prisma.quality.findFirst({
      where: { id, companyId, isDeleted: false },
      include: {
        gstHistory: { orderBy: { applyDate: 'desc' } },
      },
    });
    if (!quality) throw new BadRequestException('Quality not found');
    return withCurrentGst(quality)!;
  }

  async create(companyId: number, data: Record<string, unknown>) {
    await this.validateUnique(companyId, data.qualityName as string);

    return this.prisma.$transaction(async (tx) => {
      const quality = await tx.quality.create({
        data: {
          companyId,
          qualityName: data.qualityName as string,
          hsnNumber: data.hsnNumber as string,
          uqc: (data.uqc as UqcType) || UqcType.CTS,
          purchaseRate: Number(data.purchaseRate) || 0,
          saleRate: Number(data.saleRate) || 0,
          mrp: Number(data.mrp) || 0,
          minLevel: Number(data.minLevel) || 0,
          maxLevel: Number(data.maxLevel) || 0,
          openingBalanceCarats: Number(data.openingBalanceCarats) || 0,
          openingBalancePcs: Number(data.openingBalancePcs) || 0,
          openingBalanceRate: Number(data.openingBalanceRate) || 0,
          isService: Boolean(data.isService),
          status: (data.status as AccountStatus) || AccountStatus.ACTIVE,
          declarationText: data.declarationText ? (data.declarationText as string).trim() : null,
          termsConditions: data.termsConditions ? (data.termsConditions as string).trim() : null,
        },
      });

      if (data.hsnNumber && typeof data.hsnNumber === 'string' && (data.hsnNumber as string).trim()) {
        const cleanHsn = (data.hsnNumber as string).trim();
        await tx.hsnCode.upsert({
          where: { hsnCode: cleanHsn },
          update: {},
          create: {
            hsnCode: cleanHsn,
            description: cleanHsn,
            gstPct: Number(data.gstPct) || 1.50,
            cessPct: Number(data.cessPct) || 0,
          },
        });
      }

      // Always record a GST rate: the one entered, else the HSN master's rate.
      let gstPct: number | null = data.gstPct != null && data.gstPct !== '' && !isNaN(Number(data.gstPct))
        ? Number(data.gstPct)
        : null;
      if (gstPct == null && typeof data.hsnNumber === 'string' && data.hsnNumber.trim()) {
        const hsn = await tx.hsnCode.findUnique({ where: { hsnCode: data.hsnNumber.trim() } });
        if (hsn) gstPct = Number(hsn.gstPct);
      }
      if (gstPct != null) {
        await tx.qualityGstHistory.create({
          data: {
            qualityId: quality.id,
            applyDate: data.gstApplyDate ? new Date(data.gstApplyDate as string) : new Date(),
            gstPct,
            cessPct: Number(data.cessPct) || 0,
          },
        });
      }

      await this.syncOpeningStock(tx, companyId, quality.id);

      const saved = await tx.quality.findUnique({
        where: { id: quality.id },
        include: { gstHistory: { orderBy: { applyDate: 'desc' } } },
      });
      return withCurrentGst(saved);
    });
  }

  async update(id: number, companyId: number, data: Record<string, unknown>) {
    const existing = await this.get(id, companyId);

    if (data.qualityName && data.qualityName !== existing.qualityName) {
      await this.validateUnique(
        companyId,
        (data.qualityName as string) || existing.qualityName,
        id,
      );
    }

    const minLevel = data.minLevel != null ? Number(data.minLevel) : Number(existing.minLevel);
    const maxLevel = data.maxLevel != null ? Number(data.maxLevel) : Number(existing.maxLevel);
    if (minLevel > maxLevel && maxLevel > 0) {
      throw new BadRequestException('Min level cannot exceed max level');
    }

    return this.prisma.$transaction(async (tx) => {
      if (data.hsnNumber && typeof data.hsnNumber === 'string' && (data.hsnNumber as string).trim()) {
        const cleanHsn = (data.hsnNumber as string).trim();
        await tx.hsnCode.upsert({
          where: { hsnCode: cleanHsn },
          update: {
            ...(data.gstPct != null ? { gstPct: Number(data.gstPct) } : {}),
            ...(data.cessPct != null ? { cessPct: Number(data.cessPct) } : {}),
          },
          create: {
            hsnCode: cleanHsn,
            description: cleanHsn,
            gstPct: Number(data.gstPct) || Number(existing.gstHistory?.[0]?.gstPct) || 1.50,
            cessPct: Number(data.cessPct) || Number(existing.gstHistory?.[0]?.cessPct) || 0,
          },
        }).catch(() => {});
      }

      // Handle GST rate update in QualityGstHistory
      if (data.gstPct != null) {
        const newGstPct = Number(data.gstPct);
        const newCessPct = data.cessPct != null ? Number(data.cessPct) : 0;
        const latestGst = existing.gstHistory?.[0];

        if (latestGst) {
          if (Number(latestGst.gstPct) !== newGstPct || Number(latestGst.cessPct) !== newCessPct) {
            await tx.qualityGstHistory.update({
              where: { id: latestGst.id },
              data: {
                gstPct: newGstPct,
                cessPct: newCessPct,
                applyDate: data.gstApplyDate ? new Date(data.gstApplyDate as string) : new Date(),
              },
            });
          }
        } else {
          await tx.qualityGstHistory.create({
            data: {
              qualityId: id,
              applyDate: data.gstApplyDate ? new Date(data.gstApplyDate as string) : new Date(),
              gstPct: newGstPct,
              cessPct: newCessPct,
            },
          });
        }
      }

      const updated = await tx.quality.update({
        where: { id },
        data: {
          qualityName: data.qualityName != null ? (data.qualityName as string) : undefined,
          hsnNumber: data.hsnNumber != null ? (data.hsnNumber as string) : undefined,
          uqc: data.uqc != null ? (data.uqc as UqcType) : undefined,
          purchaseRate: data.purchaseRate != null ? Number(data.purchaseRate) : undefined,
          saleRate: data.saleRate != null ? Number(data.saleRate) : undefined,
          mrp: data.mrp != null ? Number(data.mrp) : undefined,
          minLevel: data.minLevel != null ? Number(data.minLevel) : undefined,
          maxLevel: data.maxLevel != null ? Number(data.maxLevel) : undefined,
          openingBalanceCarats: data.openingBalanceCarats != null ? Number(data.openingBalanceCarats) : undefined,
          openingBalancePcs: data.openingBalancePcs != null ? parseInt(String(data.openingBalancePcs), 10) : undefined,
          openingBalanceRate: data.openingBalanceRate != null ? Number(data.openingBalanceRate) : undefined,
          isService: data.isService != null ? Boolean(data.isService) : undefined,
          status: data.status != null ? (data.status as AccountStatus) : undefined,
          declarationText: data.declarationText !== undefined ? (data.declarationText ? (data.declarationText as string).trim() : null) : undefined,
          termsConditions: data.termsConditions !== undefined ? (data.termsConditions ? (data.termsConditions as string).trim() : null) : undefined,
          version: { increment: 1 },
        },
        include: { gstHistory: { orderBy: { applyDate: 'desc' } } },
      });

      const openingChanged =
        (data.openingBalanceCarats != null && Number(data.openingBalanceCarats) !== Number(existing.openingBalanceCarats)) ||
        (data.openingBalancePcs != null && parseInt(String(data.openingBalancePcs), 10) !== Number(existing.openingBalancePcs)) ||
        (data.openingBalanceRate != null && Number(data.openingBalanceRate) !== Number(existing.openingBalanceRate));
      if (openingChanged) {
        await this.syncOpeningStock(tx, companyId, id);
      }

      return withCurrentGst(updated);
    });
  }

  /**
   * Keep a quality's opening balance (carats / pcs / rate in INR) in stock as
   * one opening-stock packet, so it shows in Stock, the Stock Report and
   * valuation instead of living only on the master (QLT-01). The packet is
   * linked through its STOCK_CREATION movement (sourceVoucherType
   * QUALITY_OPENING, sourceVoucherId = quality id). Once that packet has been
   * sold / converted / otherwise moved, the master's opening balance can no
   * longer be changed here.
   */
  private async syncOpeningStock(tx: Tx, companyId: number, qualityId: number) {
    const quality = await tx.quality.findUnique({ where: { id: qualityId } });
    if (!quality || quality.isService) return;

    const carats = Number(quality.openingBalanceCarats) || 0;
    const pcs = Number(quality.openingBalancePcs) || 0;
    const rate = Number(quality.openingBalanceRate) || 0;
    const totalCost = round2(carats * rate);

    const link = await tx.stockMovement.findFirst({
      where: { sourceVoucherType: OPENING_SOURCE_TYPE, sourceVoucherId: qualityId, stockPacket: { companyId } },
      select: { stockPacketId: true },
    });
    const packet = link
      ? await tx.stockPacket.findFirst({ where: { id: link.stockPacketId, companyId } })
      : null;

    if (packet && !packet.isDeleted) {
      const movementCount = await tx.stockMovement.count({ where: { stockPacketId: packet.id } });
      if (packet.currentStatus !== StockStatus.AVAILABLE || movementCount > 1) {
        throw new BadRequestException(
          `Opening stock packet ${packet.stockIdNumber} has already moved; adjust it from Stock instead of the quality's opening balance`,
        );
      }
      if (carats <= 0) {
        await tx.stockPacket.update({
          where: { id: packet.id },
          data: { isDeleted: true, deletedAt: new Date(), currentStatus: StockStatus.ARCHIVED },
        });
        return;
      }
      await tx.stockPacket.update({
        where: { id: packet.id },
        data: {
          qualityId,
          caratWeight: carats,
          pieceCount: pcs,
          costCurrency: 'INR' as any,
          costExchangeRate: 1,
          costPerCarat: rate,
          totalCost,
          costPerCaratInr: rate,
          totalCostInr: totalCost,
        },
      });
      await tx.stockMovement.updateMany({
        where: { stockPacketId: packet.id, sourceVoucherType: OPENING_SOURCE_TYPE },
        data: { carats, pieces: pcs },
      });
      return;
    }

    if (carats <= 0) return;

    // Opening stock is dated at the start of the company's books.
    const firstFy = await tx.financialYear.findFirst({ where: { companyId }, orderBy: { fromDate: 'asc' } });
    const now = new Date();
    const registrationDate = firstFy?.fromDate ?? new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));

    let stockIdNumber = `OB-Q${qualityId}`;
    for (let n = 2; await tx.stockPacket.findFirst({ where: { companyId, stockIdNumber }, select: { id: true } }); n++) {
      stockIdNumber = `OB-Q${qualityId}-${n}`;
    }

    const created = await tx.stockPacket.create({
      data: {
        companyId,
        qualityId,
        stockIdNumber,
        category: StockCategory.NON_CERTIFIED,
        registrationDate,
        caratWeight: carats,
        pieceCount: pcs,
        costCurrency: 'INR' as any,
        costExchangeRate: 1,
        costPerCarat: rate,
        totalCost,
        costPerCaratInr: rate,
        totalCostInr: totalCost,
        currentStatus: StockStatus.AVAILABLE,
        currentOwnership: StockOwnership.COMPANY,
        currentLocation: 'OPENING STOCK',
      },
    });
    await tx.stockMovement.create({
      data: {
        stockPacketId: created.id,
        movementDate: registrationDate,
        movementType: MovementType.STOCK_CREATION,
        previousStatus: StockStatus.CREATED,
        newStatus: StockStatus.AVAILABLE,
        carats,
        pieces: pcs,
        sourceVoucherType: OPENING_SOURCE_TYPE,
        sourceVoucherId: qualityId,
        remarks: `Opening balance of quality ${quality.qualityName}`,
      },
    });
  }

  async delete(id: number, companyId: number) {
    await this.get(id, companyId);

    return this.prisma.$transaction(async (tx) => {
      // 1. Find all stock packets (active and archived) belonging to this quality
      const packets = await tx.stockPacket.findMany({
        where: { qualityId: id },
        select: { id: true },
      });
      const packetIds = packets.map((p) => p.id);

      if (packetIds.length > 0) {
        // Unlink references to these stock packets in transaction lines
        await tx.saleInvoiceItem.updateMany({ where: { stockPacketId: { in: packetIds } }, data: { stockPacketId: null } });
        await tx.purchaseInvoiceItem.updateMany({ where: { stockPacketId: { in: packetIds } }, data: { stockPacketId: null } });
        await tx.challanItem.updateMany({ where: { stockPacketId: { in: packetIds } }, data: { stockPacketId: null } });
        await tx.jobVoucherItem.updateMany({ where: { stockPacketId: { in: packetIds } }, data: { stockPacketId: null } });
        await tx.stockConversionOutput.deleteMany({ where: { outputPacketId: { in: packetIds } } });
        await tx.stockConversion.deleteMany({ where: { sourcePacketId: { in: packetIds } } });

        // Delete movements, reservations, media, and packets
        await tx.stockMovement.deleteMany({ where: { stockPacketId: { in: packetIds } } });
        await tx.stockReservation.deleteMany({ where: { stockPacketId: { in: packetIds } } });
        await tx.stockMedia.deleteMany({ where: { stockPacketId: { in: packetIds } } });
        await tx.stockPacket.deleteMany({ where: { id: { in: packetIds } } });
      }

      // Ensure all packets of this quality are removed
      await tx.stockPacket.deleteMany({ where: { qualityId: id } });

      // 2. Remove transaction line items directly referencing this quality
      await tx.saleInvoiceItem.deleteMany({ where: { qualityId: id } });
      await tx.purchaseInvoiceItem.deleteMany({ where: { qualityId: id } });
      await tx.challanItem.deleteMany({ where: { qualityId: id } });
      await tx.jobVoucherItem.deleteMany({ where: { qualityId: id } });

      // 3. Delete quality conversions
      await tx.stockConversionOutput.deleteMany({ where: { outputQualityId: id } });
      await tx.stockConversion.deleteMany({ where: { sourceQualityId: id } });

      // 4. Delete quality GST history
      await tx.qualityGstHistory.deleteMany({ where: { qualityId: id } });

      // 5. Delete the quality record
      return tx.quality.delete({ where: { id } });
    });
  }

  async listHsnCodes() {
    try {
      for (const hsn of HSN_CODES) {
        const existing = await this.prisma.hsnCode.findUnique({ where: { hsnCode: hsn.code } });
        if (existing) {
          if (existing.description !== hsn.description || Number(existing.gstPct) !== hsn.gstPct) {
            await this.prisma.hsnCode.update({
              where: { id: existing.id },
              data: { description: hsn.description, gstPct: hsn.gstPct },
            }).catch(() => {});
          }
        } else {
          await this.prisma.hsnCode.create({
            data: { hsnCode: hsn.code, description: hsn.description, gstPct: hsn.gstPct },
          }).catch(() => {});
        }
      }

      const defaultCodeSet = new Set(HSN_CODES.map((h) => h.code));
      const legacySeedCodes = ['71023920', '71023930', '71042000', '71042010', '71031000', '71039100', '71131110', '71131120', '71131910', '7113'];
      for (const oldCode of legacySeedCodes) {
        if (!defaultCodeSet.has(oldCode)) {
          const isUsed = await this.prisma.quality.findFirst({ where: { hsnNumber: oldCode, isDeleted: false } });
          if (!isUsed) {
            await this.prisma.hsnCode.deleteMany({ where: { hsnCode: oldCode } }).catch(() => {});
          }
        }
      }
    } catch (_err) {}

    return this.prisma.hsnCode.findMany({ orderBy: { hsnCode: 'asc' } });
  }

  private async validateUnique(
    companyId: number,
    name: string,
    excludeId?: number,
  ) {
    const dup = await this.prisma.quality.findFirst({
      where: {
        companyId,
        qualityName: name,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
    });
    if (dup) {
      if (dup.isDeleted) {
        await this.prisma.qualityGstHistory.deleteMany({ where: { qualityId: dup.id } });
        await this.prisma.quality.delete({ where: { id: dup.id } });
        return;
      }
      throw new BadRequestException('Quality name already exists');
    }
  }
}
