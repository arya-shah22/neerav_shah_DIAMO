// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Challan Service (Stage 6)
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { ChallanPurpose, ChallanStatus, StockStatus, VoucherType } from '@prisma/client';
import { formatVoucherNumber, nextVoucherSequenceNumber } from '../../utils/voucher-number-formatter';
import { assertDateOpenForPosting, assertExistingVoucherOpen } from '../../utils/fy-guard';

export interface ChallanListFilters {
  purpose?: ChallanPurpose;
  search?: string;
  status?: ChallanStatus;
}

function purposeToVoucherType(purpose: ChallanPurpose): VoucherType {
  switch (purpose) {
    case 'TRADING_JHANGHAD':
      return 'MEMO_TRADING';
    case 'JOB_WORK':
      return 'MEMO_JOB_WORK';
    case 'SALE_ORDER':
      return 'MEMO_SALE_ORDER';
    case 'PURCHASE_ORDER':
      return 'MEMO_PURCHASE_ORDER';
    default:
      return 'MEMO_TRADING';
  }
}

/**
 * Default prefix when no numbering rule has been saved for this voucher type.
 * Must match the defaults shown in Settings -> Voucher Numbering (SettingsPage
 * VOUCHER_TYPES), otherwise the screen shows MM-T while vouchers come out CH-T (SET-01).
 */
function defaultPrefixFor(purpose: ChallanPurpose): string {
  switch (purpose) {
    case 'JOB_WORK':
      return 'MM-JW';
    case 'SALE_ORDER':
      return 'MM-SO';
    case 'PURCHASE_ORDER':
      return 'MM-PO';
    case 'TRADING_JHANGHAD':
    default:
      return 'MM-T';
  }
}

const VALID_STATUSES = new Set<string>(Object.values(ChallanStatus));

/** Accept only real Prisma enum values; map the label older UI builds sent. */
function normalizeStatus(raw: unknown): ChallanStatus {
  const value = String(raw || '').toUpperCase();
  const mapped = value === 'PARTIALLY_RETURNED' ? 'PARTIAL_RETURN' : value;
  if (!VALID_STATUSES.has(mapped)) {
    throw new BadRequestException(`Invalid challan status "${String(raw)}"`);
  }
  return mapped as ChallanStatus;
}

/** A challan line may issue part of a packet (CH-04), never more than the packet holds. */
function assertWithinPacket(packet: { stockIdNumber: string; caratWeight: unknown; pieceCount: number }, carats: number, pieces: number) {
  const pktCarats = Number(packet.caratWeight) || 0;
  if (carats <= 0) {
    throw new BadRequestException(`Carats for packet ${packet.stockIdNumber} must be greater than 0`);
  }
  if (carats - pktCarats > 0.0005) {
    throw new BadRequestException(`Packet ${packet.stockIdNumber} has only ${pktCarats.toFixed(3)} ct; cannot issue ${carats.toFixed(3)} ct`);
  }
  if (pieces > (packet.pieceCount || 1)) {
    throw new BadRequestException(`Packet ${packet.stockIdNumber} has only ${packet.pieceCount} pcs; cannot issue ${pieces} pcs`);
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** INR equivalent for USD vouchers, USD equivalent for INR vouchers; 0 when no rate is known. */
function computeAltAmount(totalAmount: number, currency: string, rate: number): number {
  if (!(rate > 0)) return 0;
  if (currency === 'USD') return round2(totalAmount * rate);
  return rate > 1 ? round2(totalAmount / rate) : 0;
}

@Injectable()
export class ChallanService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  async list(companyId: number, filters: ChallanListFilters) {
    const where: any = { companyId, isDeleted: false };
    if (filters.purpose) {
      where.purpose = filters.purpose;
    }
    if (filters.status) {
      where.status = filters.status;
    }
    if (filters.search) {
      where.OR = [
        { voucherNumber: { contains: filters.search } },
        { partyName: { contains: filters.search } },
        { party: { accountName: { contains: filters.search } } },
      ];
    }

    const challans = await this.prisma.challanVoucher.findMany({
      where,
      orderBy: [
        { challanDate: 'desc' },
        { id: 'desc' }
      ],
      include: {
        party: { select: { id: true, accountName: true, mobile: true, city: true, gstinNumber: true, stateCode: true, addressLine1: true, addressLine2: true } },
        items: { include: { quality: true } },
      },
    });

    const packetIds = challans
      .flatMap(c => c.items.map(it => it.stockPacketId))
      .filter((id): id is number => id !== null);

    if (packetIds.length > 0) {
      const packets = await this.prisma.stockPacket.findMany({
        where: { id: { in: packetIds } },
        select: { id: true, stockIdNumber: true },
      });
      const packetMap = new Map(packets.map(p => [p.id, p.stockIdNumber]));
      challans.forEach(c => {
        c.items = c.items.map(it => ({
          ...it,
          stockPacketIdNumber: it.stockPacketId ? packetMap.get(it.stockPacketId) : null,
        })) as any;
      });
    }

    return challans;
  }

  async get(id: number, companyId: number) {
    const challan = await this.prisma.challanVoucher.findFirst({
      where: { id, companyId, isDeleted: false },
      include: {
        party: { select: { id: true, accountName: true, mobile: true, city: true, gstinNumber: true, stateCode: true, addressLine1: true, addressLine2: true } },
        items: { include: { quality: true } },
      },
    });
    if (!challan) throw new BadRequestException('Challan not found');

    const packetIds = challan.items.map(it => it.stockPacketId).filter((id): id is number => id !== null);
    if (packetIds.length > 0) {
      const packets = await this.prisma.stockPacket.findMany({
        where: { id: { in: packetIds } },
        select: { id: true, stockIdNumber: true },
      });
      const packetMap = new Map(packets.map(p => [p.id, p.stockIdNumber]));
      challan.items = challan.items.map(it => ({
        ...it,
        stockPacketIdNumber: it.stockPacketId ? packetMap.get(it.stockPacketId) : null,
      })) as any;
    }

    return challan;
  }

  async previewVoucherNumber(companyId: number, financialYearId: number, purpose: ChallanPurpose, date: Date = new Date()): Promise<string> {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const fy = await this.prisma.financialYear.findUnique({ where: { id: financialYearId } });
    if (!company || !fy) throw new BadRequestException('Company or Financial Year not found');

    const vType = purposeToVoucherType(purpose);

    const config = await this.prisma.voucherNumberConfig.findFirst({
      where: { companyId, financialYearId, voucherType: vType },
    });
    const sequence = await this.prisma.voucherNumberSequence.findFirst({
      where: { companyId, financialYearId, voucherType: vType },
    });

    const nextNum = (sequence?.currentNumber || 0) + 1;


    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;

    const typeAbbr = defaultPrefixFor(purpose);

    const activeConfig = config || {
      prefix: typeAbbr,
      separator: '-',
      suffix: '',
      digitLength: 6,
      includeYear: true,
      includeMonth: false,
    };

    return formatVoucherNumber(nextNum, activeConfig, yearSuffix, typeAbbr, company.companyCode, date);
  }

  async create(companyId: number, financialYearId: number, data: Record<string, any>, userId?: number) {
    financialYearId = (await assertDateOpenForPosting(this.prisma, companyId, data.challanDate || new Date())).id; // FY-01/FY-02
    const purpose = data.purpose as ChallanPurpose;
    if (!purpose) throw new BadRequestException('Challan purpose is required');
    const partyId = Number(data.partyId);
    if (!partyId) throw new BadRequestException('Party is required');

    const vType = purposeToVoucherType(purpose);

    const currency = (data.transactionCurrency === 'USD' || data.transactionCurrency === 'INR') ? data.transactionCurrency : 'INR';
    const exchangeRate = Number(data.exchangeRate) > 0 ? Number(data.exchangeRate) : 0;
    if (currency === 'USD' && !exchangeRate) {
      throw new BadRequestException('Exchange rate is required for a USD voucher');
    }

    return this.prisma.$transaction(async (tx) => {
      // Update party account details if provided
      if (partyId) {
        await tx.account.update({
          where: { id: partyId },
          data: {
            mobile: data.mobile || null,
            city: data.city || null,
            gstinNumber: data.gstin || null,
          },
        });
      }

      // 1. Increment sequence atomically inside transaction (race-safe via LAST_INSERT_ID)
      const nextNum = await nextVoucherSequenceNumber(tx, companyId, financialYearId, vType);

      // Format voucher number using sequence inside transaction
      const company = await tx.company.findUnique({ where: { id: companyId } });
      const fy = await tx.financialYear.findUnique({ where: { id: financialYearId } });
      const config = await tx.voucherNumberConfig.findFirst({
        where: { companyId, financialYearId, voucherType: vType },
      });
      const startYear = fy ? fy.fromDate.getFullYear() : new Date().getFullYear();
      const endYear = fy ? fy.toDate.getFullYear() : new Date().getFullYear();
      const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;

      const typeAbbr = defaultPrefixFor(purpose);

      const activeConfig = config || {
        prefix: typeAbbr,
        separator: '-',
        suffix: '',
        digitLength: 6,
        includeYear: true,
        includeMonth: false,
      };

      const docDate = new Date(data.challanDate || new Date());
      const voucherNumber = formatVoucherNumber(nextNum, activeConfig, yearSuffix, typeAbbr, company?.companyCode || '', docDate);

      // 2. Validate items and lock packets
      const itemsList = Array.isArray(data.items) ? data.items : [];
      let totalCarats = 0;
      let totalPieces = 0;
      let totalAmount = 0;

      const createdItems: any[] = [];

      for (let i = 0; i < itemsList.length; i++) {
        const item = itemsList[i];
        const qualityId = Number(item.qualityId);
        const carats = Number(item.carats) || 0;
        const pieces = Number(item.pieces) || 1;
        const rate = Number(item.rate) || 0;
        const amount = carats * rate;

        totalCarats += carats;
        totalPieces += pieces;
        totalAmount += amount;

        const stockPacketId = item.stockPacketId ? Number(item.stockPacketId) : null;

        if (stockPacketId) {
          const packet = await tx.stockPacket.findFirst({
            where: { id: stockPacketId, companyId, isDeleted: false },
          });
          if (!packet) throw new BadRequestException(`Stock packet ID ${stockPacketId} not found`);

          if (packet.currentStatus !== StockStatus.AVAILABLE) {
            throw new BadRequestException(`Stock packet ${packet.stockIdNumber} is not AVAILABLE (Current status: ${packet.currentStatus})`);
          }
          assertWithinPacket(packet, carats, pieces);

          // Update stock status based on purpose
          let newStatus: StockStatus = StockStatus.AVAILABLE;
          if (purpose === 'TRADING_JHANGHAD') {
            newStatus = StockStatus.HOLD;
          } else if (purpose === 'JOB_WORK') {
            newStatus = StockStatus.JOB_WORK;
          }

          await tx.stockPacket.update({
            where: { id: stockPacketId },
            data: { currentStatus: newStatus },
          });

          // Log movement
          await tx.stockMovement.create({
            data: {
              stockPacketId,
              movementDate: new Date(),
              movementType: purpose === 'JOB_WORK' ? 'JOB_WORK_ISSUE' : 'TRADING_MEMO',
              previousStatus: packet.currentStatus,
              newStatus,
              carats,
              pieces,
              remarks: `Issued on Challan ${voucherNumber}`,
              userId: userId ?? null,
            },
          });
        }

        createdItems.push({
          rowNumber: i + 1,
          qualityId,
          carats,
          pieces,
          rate,
          amount,
          stockPacketId,
          remarks: item.remarks || null,
        });
      }

      // 3. Create ChallanVoucher
      return tx.challanVoucher.create({
        data: {
          companyId,
          financialYearId,
          purpose,
          voucherNumber,
          challanNumber: data.challanNumber ? String(data.challanNumber) : voucherNumber,
          challanDate: data.challanDate ? new Date(data.challanDate) : new Date(),
          partyId,
          partyName: data.partyName || null,
          expectedReturnDate: data.expectedReturnDate ? new Date(data.expectedReturnDate) : null,
          totalCarats,
          totalPieces,
          totalAmount,
          transactionCurrency: currency,
          exchangeRate: exchangeRate || 1,
          totalAmountAlt: computeAltAmount(totalAmount, currency, exchangeRate),
          narration: data.narration || null,
          status: 'ISSUED',
          createdBy: userId ?? null,
          items: {
            create: createdItems,
          },
        },
        include: {
          items: { include: { quality: true } },
        },
      });
    });
  }

  async update(id: number, companyId: number, data: Record<string, any>, userId?: number) {
    await assertExistingVoucherOpen(this.prisma, companyId, 'challan', id, data.challanDate); // FY-02
    const challan = await this.get(id, companyId);

    const updCurrency = (data.transactionCurrency === 'USD' || data.transactionCurrency === 'INR') ? data.transactionCurrency : challan.transactionCurrency;
    const updRate = Number(data.exchangeRate) > 0 ? Number(data.exchangeRate) : Number(challan.exchangeRate) || 0;
    if (updCurrency === 'USD' && !(updRate > 0)) {
      throw new BadRequestException('Exchange rate is required for a USD voucher');
    }

    return this.prisma.$transaction(async (tx) => {
      // Update party account details if provided
      if (challan.partyId) {
        await tx.account.update({
          where: { id: challan.partyId },
          data: {
            mobile: data.mobile || null,
            city: data.city || null,
            gstinNumber: data.gstin || null,
          },
        });
      }

      // Revert status of existing stock packets first
      for (const item of challan.items) {
        if (item.stockPacketId) {
          const packet = await tx.stockPacket.findFirst({
            where: { id: item.stockPacketId },
          });
          // Only packets this challan still holds; a returned or sold packet keeps its status.
          if (packet && (packet.currentStatus === StockStatus.HOLD || packet.currentStatus === StockStatus.JOB_WORK)) {
            await tx.stockPacket.update({
              where: { id: item.stockPacketId },
              data: { currentStatus: StockStatus.AVAILABLE },
            });
            await tx.stockMovement.create({
              data: {
                stockPacketId: item.stockPacketId,
                movementDate: new Date(),
                movementType: 'CORRECTION',
                previousStatus: packet.currentStatus,
                newStatus: StockStatus.AVAILABLE,
                carats: Number(item.carats),
                pieces: item.pieces,
                remarks: `Reverted due to Challan ${challan.voucherNumber} update`,
                userId: userId ?? null,
              },
            });
          }
        }
      }

      // Delete existing items
      await tx.challanItem.deleteMany({
        where: { challanVoucherId: id },
      });

      // Insert new items and update stock statuses
      const itemsList = Array.isArray(data.items) ? data.items : [];
      let totalCarats = 0;
      let totalPieces = 0;
      let totalAmount = 0;

      const createdItems: any[] = [];

      for (let i = 0; i < itemsList.length; i++) {
        const item = itemsList[i];
        const qualityId = Number(item.qualityId);
        const carats = Number(item.carats) || 0;
        const pieces = Number(item.pieces) || 1;
        const rate = Number(item.rate) || 0;
        const amount = carats * rate;

        totalCarats += carats;
        totalPieces += pieces;
        totalAmount += amount;

        const stockPacketId = item.stockPacketId ? Number(item.stockPacketId) : null;

        if (stockPacketId) {
          const packet = await tx.stockPacket.findFirst({
            where: { id: stockPacketId },
          });
          if (!packet) throw new BadRequestException(`Stock packet ID ${stockPacketId} not found`);
          // This challan's own packets were reverted to AVAILABLE above; anything else is in use elsewhere.
          if (packet.currentStatus !== StockStatus.AVAILABLE) {
            throw new BadRequestException(`Stock packet ${packet.stockIdNumber} is not AVAILABLE (Current status: ${packet.currentStatus})`);
          }
          assertWithinPacket(packet, carats, pieces);

          let newStatus: StockStatus = StockStatus.AVAILABLE;
          if (challan.purpose === 'TRADING_JHANGHAD') {
            newStatus = StockStatus.HOLD;
          } else if (challan.purpose === 'JOB_WORK') {
            newStatus = StockStatus.JOB_WORK;
          }

          await tx.stockPacket.update({
            where: { id: stockPacketId },
            data: { currentStatus: newStatus },
          });

          await tx.stockMovement.create({
            data: {
              stockPacketId,
              movementDate: new Date(),
              movementType: 'CORRECTION',
              previousStatus: packet.currentStatus,
              newStatus,
              carats,
              pieces,
              remarks: `Updated Challan ${challan.voucherNumber}`,
              userId: userId ?? null,
            },
          });
        }

        createdItems.push({
          rowNumber: i + 1,
          qualityId,
          carats,
          pieces,
          rate,
          amount,
          stockPacketId,
          remarks: item.remarks || null,
        });
      }

      return tx.challanVoucher.update({
        where: { id },
        data: {
          challanDate: data.challanDate ? new Date(data.challanDate) : challan.challanDate,
          expectedReturnDate: data.expectedReturnDate ? new Date(data.expectedReturnDate) : null,
          totalCarats,
          totalPieces,
          totalAmount,
          transactionCurrency: updCurrency,
          exchangeRate: updRate || 1,
          totalAmountAlt: computeAltAmount(totalAmount, updCurrency, updRate),
          narration: data.narration || null,
          updatedBy: userId ?? null,
          items: {
            create: createdItems,
          },
        },
        include: {
          items: { include: { quality: true } },
        },
      });
    });
  }

  async delete(id: number, companyId: number, userId?: number) {
    await assertExistingVoucherOpen(this.prisma, companyId, 'challan', id); // FY-02
    const challan = await this.get(id, companyId);

    return this.prisma.$transaction(async (tx) => {
      // Revert status of all linked stock packets to AVAILABLE
      for (const item of challan.items) {
        if (item.stockPacketId) {
          const packet = await tx.stockPacket.findFirst({
            where: { id: item.stockPacketId },
          });
          if (packet && (packet.currentStatus === StockStatus.HOLD || packet.currentStatus === StockStatus.JOB_WORK)) {
            await tx.stockPacket.update({
              where: { id: item.stockPacketId },
              data: { currentStatus: StockStatus.AVAILABLE },
            });
            await tx.stockMovement.create({
              data: {
                stockPacketId: item.stockPacketId,
                movementDate: new Date(),
                movementType: 'ARCHIVE',
                previousStatus: packet.currentStatus,
                newStatus: StockStatus.AVAILABLE,
                carats: Number(item.carats),
                pieces: item.pieces,
                remarks: `Challan ${challan.voucherNumber} deleted/archived`,
                userId: userId ?? null,
              },
            });
          }
        }
      }

      return tx.challanVoucher.update({
        where: { id },
        data: {
          isDeleted: true,
          deletedBy: userId ?? null,
          deletedAt: new Date(),
        },
      });
    });
  }

  async updateStatus(
    id: number,
    companyId: number,
    rawStatus: ChallanStatus | string,
    payload: {
      actualReturnDate?: string;
      items?: { id: number; returnedCarats: number; returnedPieces: number }[];
    },
    userId?: number,
  ) {
    const status = normalizeStatus(rawStatus);
    const challan = await this.get(id, companyId);
    const isJobWork = challan.purpose === 'JOB_WORK';
    const isOrder = challan.purpose === 'SALE_ORDER' || challan.purpose === 'PURCHASE_ORDER';

    return this.prisma.$transaction(async (tx) => {
      let overallReturnedCarats: number | null = null;
      let overallReturnedPieces: number | null = null;

      /**
       * Put a packet back to AVAILABLE. For a job-work line, `receivedCarats` below the
       * issued weight is process loss: the packet weight drops by the loss and its cost
       * stays the same, so the cost per carat rises (CH-04).
       */
      const releasePacket = async (
        item: { stockPacketId: number | null; carats: unknown; pieces: number },
        receivedCarats: number | null,
        remarks: string,
      ) => {
        if (!item.stockPacketId) return;
        const packet = await tx.stockPacket.findFirst({ where: { id: item.stockPacketId } });
        if (!packet) return;

        const issued = Number(item.carats) || 0;
        const loss = isJobWork && receivedCarats !== null ? round3(issued - receivedCarats) : 0;
        const packetUpdate: Record<string, unknown> = {};
        if (packet.currentStatus === StockStatus.HOLD || packet.currentStatus === StockStatus.JOB_WORK) {
          packetUpdate.currentStatus = StockStatus.AVAILABLE;
        }
        if (loss > 0) {
          const newWeight = round3(Number(packet.caratWeight) - loss);
          if (newWeight <= 0) {
            throw new BadRequestException(`Process loss of ${loss.toFixed(3)} ct exceeds the weight of packet ${packet.stockIdNumber}`);
          }
          packetUpdate.caratWeight = newWeight;
          packetUpdate.costPerCarat = round2(Number(packet.totalCost) / newWeight);
          if (packet.totalCostInr !== null && packet.totalCostInr !== undefined) {
            packetUpdate.costPerCaratInr = round2(Number(packet.totalCostInr) / newWeight);
          }
        }
        if (Object.keys(packetUpdate).length === 0) return;

        await tx.stockPacket.update({ where: { id: packet.id }, data: packetUpdate });
        await tx.stockMovement.create({
          data: {
            stockPacketId: packet.id,
            movementDate: new Date(),
            movementType: isJobWork ? 'JOB_WORK_RECEIVE' : 'CORRECTION',
            previousStatus: packet.currentStatus,
            newStatus: (packetUpdate.currentStatus as StockStatus) || packet.currentStatus,
            carats: receivedCarats !== null ? receivedCarats : issued,
            pieces: item.pieces,
            remarks: loss > 0
              ? `${remarks} (issued ${issued.toFixed(3)} ct, received ${receivedCarats!.toFixed(3)} ct, process loss ${loss.toFixed(3)} ct)`
              : remarks,
            userId: userId ?? null,
          },
        });
      };

      // 1. Line-level returns (partial return, or job-work return with received weight)
      if (payload.items && payload.items.length > 0) {
        overallReturnedCarats = 0;
        overallReturnedPieces = 0;
        for (const returnItem of payload.items) {
          const existingItem = challan.items.find((it) => it.id === returnItem.id);
          if (!existingItem) continue;

          const issued = Number(existingItem.carats) || 0;
          const returnedCarats = round3(Number(returnItem.returnedCarats) || 0);
          const returnedPieces = Math.max(0, Math.floor(Number(returnItem.returnedPieces) || 0));
          if (returnedCarats < 0 || returnedCarats - issued > 0.0005) {
            throw new BadRequestException(`Returned carats on row ${existingItem.rowNumber} cannot exceed the issued ${issued.toFixed(3)} ct`);
          }
          if (returnedPieces > existingItem.pieces) {
            throw new BadRequestException(`Returned pieces on row ${existingItem.rowNumber} cannot exceed the issued ${existingItem.pieces} pcs`);
          }
          if (isJobWork && status === 'RETURNED' && existingItem.stockPacketId && returnedCarats <= 0) {
            throw new BadRequestException(`Enter the received carats for row ${existingItem.rowNumber}`);
          }

          overallReturnedCarats += returnedCarats;
          overallReturnedPieces += returnedPieces;

          await tx.challanItem.update({
            where: { id: returnItem.id },
            data: { returnedCarats, returnedPieces },
          });

          const lineDone = status === 'RETURNED' || returnedCarats >= issued - 0.0005;
          if (lineDone) {
            await releasePacket(existingItem, returnedCarats, `Returned on Challan ${challan.voucherNumber}`);
          }
        }
      } else if (!isOrder && (status === 'RETURNED' || status === 'CLOSED')) {
        // No line details: everything came back exactly as issued.
        overallReturnedCarats = 0;
        overallReturnedPieces = 0;
        for (const item of challan.items) {
          overallReturnedCarats += Number(item.carats);
          overallReturnedPieces += item.pieces;

          await tx.challanItem.update({
            where: { id: item.id },
            data: { returnedCarats: item.carats, returnedPieces: item.pieces },
          });
          await releasePacket(item, null, `Returned on Challan ${challan.voucherNumber}`);
        }
      }

      // 2. A cancelled memo / job-work challan must not keep its packets on hold.
      if (status === 'CANCELLED') {
        for (const item of challan.items) {
          await releasePacket(item, null, `Challan ${challan.voucherNumber} cancelled`);
        }
      }

      // 3. Update ChallanVoucher status and totals (keep earlier figures when nothing new was recorded)
      return tx.challanVoucher.update({
        where: { id },
        data: {
          status,
          actualReturnDate: payload.actualReturnDate
            ? new Date(payload.actualReturnDate)
            : (status === 'RETURNED' ? new Date() : challan.actualReturnDate),
          ...(overallReturnedCarats !== null ? { returnedCarats: round3(overallReturnedCarats) } : {}),
          ...(overallReturnedPieces !== null ? { returnedPieces: overallReturnedPieces } : {}),
          updatedBy: userId ?? null,
        },
        include: {
          items: { include: { quality: true } },
        },
      });
    });
  }
}
