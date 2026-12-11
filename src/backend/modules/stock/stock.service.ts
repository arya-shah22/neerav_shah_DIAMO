// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Stock Service (Stage 3 Inventory)
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import {
  MovementType,
  StockCategory,
  StockOwnership,
  StockStatus,
  VoucherType,
  ChallanPurpose,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { assertValidVoucherNumberConfig } from '../../utils/voucher-number-formatter';
import { generateStockIdNumber, previewNextStockIdNumber } from '../../utils/stock-id-generator';
import { DEFAULT_DIAMOND_SHAPES, mergeDiamondShapes } from '../../../shared/constants/diamond-shapes';

import { syncStockMeasurements } from '../../../shared/utils/diamond-measurement';
import { resolveHeaderAlias } from '../../../shared/constants/csv-header-map';

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

export interface StockListFilters {
  search?: string;
  status?: StockStatus;
  category?: StockCategory;
  qualityId?: number;
}

const STOCK_INCLUDE = {
  quality: { select: { id: true, qualityName: true } },
  media: {
    where: { mediaType: { in: ['PHOTO', 'VIDEO'] as string[] } },
    orderBy: { sortOrder: 'asc' as const },
  },
};

const EDITABLE_STATUSES: StockStatus[] = [
  StockStatus.CREATED,
  StockStatus.AVAILABLE,
  StockStatus.HOLD,
  StockStatus.PURCHASED,
  StockStatus.RETURNED,
  StockStatus.DAMAGED,
];

@Injectable()
export class StockService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;

  async list(companyId: number, filters?: StockListFilters) {
    const packets = await this.prisma.stockPacket.findMany({
      where: {
        companyId,
        isDeleted: false,
        ...(filters?.status ? { currentStatus: filters.status } : {}),
        ...(filters?.category ? { category: filters.category } : {}),
        ...(filters?.qualityId ? { qualityId: filters.qualityId } : {}),
        ...(filters?.search
          ? {
              OR: [
                { stockIdNumber: { contains: filters.search } },
                { certificateNumber: { contains: filters.search } },
                { shape: { contains: filters.search } },
                { color: { contains: filters.search } },
                { clarity: { contains: filters.search } },
                { quality: { qualityName: { contains: filters.search } } },
              ],
            }
          : {}),
      },
      orderBy: [{ registrationDate: 'desc' }, { id: 'desc' }],
      include: STOCK_INCLUDE,
    });

    const packetIds = packets.map((p) => p.id);
    if (packetIds.length === 0) return packets.map((p) => mapPacketWithMediaLinks(p));

    const purchaseItems = await this.prisma.purchaseInvoiceItem.findMany({
      where: { stockPacketId: { in: packetIds } },
      select: {
        stockPacketId: true,
        purchaseInvoice: {
          select: { transactionCurrency: true },
        },
      },
    });

    const originCurrencyMap = new Map<number, 'USD' | 'INR'>();
    for (const item of purchaseItems) {
      if (item.stockPacketId && item.purchaseInvoice?.transactionCurrency) {
        originCurrencyMap.set(item.stockPacketId, item.purchaseInvoice.transactionCurrency as 'USD' | 'INR');
      }
    }

    // Sold / consumed packets have 0 ct left; expose the weight they were
    // registered with so the list does not lose it (STK-06).
    const zeroCaratIds = packets.filter((p) => Number(p.caratWeight) === 0).map((p) => p.id);
    const originalCaratMap = new Map<number, number>();
    if (zeroCaratIds.length > 0) {
      const firstMovements = await this.prisma.stockMovement.findMany({
        where: { stockPacketId: { in: zeroCaratIds }, carats: { gt: 0 } },
        orderBy: [{ movementDate: 'asc' }, { createdAt: 'asc' }],
        select: { stockPacketId: true, carats: true },
      });
      for (const m of firstMovements) {
        if (!originalCaratMap.has(m.stockPacketId)) originalCaratMap.set(m.stockPacketId, Number(m.carats));
      }
    }

    // The packet's own costCurrency is authoritative. The purchase-invoice
    // join is only a fallback for rows written before that column existed --
    // and it breaks entirely once stock is deleted, because delete() nulls
    // stockPacketId on the invoice items. targetSaleRateCurrency is NOT a
    // valid fallback: it describes the asking price, not the cost.
    return packets.map((pkt) => {
      const currency = ((pkt as any).costCurrency as 'USD' | 'INR')
        || originCurrencyMap.get(pkt.id)
        || 'INR';
      const withMedia = mapPacketWithMediaLinks(pkt);
      return {
        ...withMedia,
        originalCurrency: currency,
        transactionCurrency: currency,
        originalCaratWeight: originalCaratMap.get(pkt.id) ?? null,
      };
    });
  }

  async search(companyId: number, query: string, limit = 20) {
    const trimmed = query.trim();
    if (!trimmed) return [];

    return this.prisma.stockPacket.findMany({
      where: {
        companyId,
        isDeleted: false,
        currentStatus: { in: [StockStatus.AVAILABLE, StockStatus.HOLD, StockStatus.JOB_WORK] },
        OR: [
          { stockIdNumber: { contains: trimmed } },
          { certificateNumber: { contains: trimmed } },
        ],
      },
      take: limit,
      orderBy: { stockIdNumber: 'asc' },
      select: {
        id: true,
        stockIdNumber: true,
        caratWeight: true,
        pieceCount: true,
        shape: true,
        color: true,
        clarity: true,
        currentStatus: true,
        qualityId: true,
        quality: { select: { qualityName: true } },
      },
    });
  }

  async get(id: number, companyId: number) {
    const packet = await this.prisma.stockPacket.findFirst({
      where: { id, companyId, isDeleted: false },
      include: {
        ...STOCK_INCLUDE,
        sourcePacket: {
          select: {
            id: true,
            stockIdNumber: true,
            caratWeight: true,
            qualityId: true,
            quality: { select: { id: true, qualityName: true } },
            currentStatus: true,
          },
        },
        movements: { orderBy: { createdAt: 'desc' }, take: 1 },
        _count: { select: { movements: true, reservations: true, media: true } },
      },
    });
    if (!packet) throw new BadRequestException('Stock packet not found');

    const purchaseItem = await this.prisma.purchaseInvoiceItem.findFirst({
      where: { stockPacketId: id },
      select: {
        purchaseInvoice: { select: { transactionCurrency: true } },
      },
    });

    // costCurrency is authoritative; the purchase-invoice join only covers rows
    // written before that column existed. targetSaleRateCurrency describes the
    // asking price, not the cost, so it must not be used here.
    const origCurr = ((packet as any).costCurrency as any)
      || purchaseItem?.purchaseInvoice?.transactionCurrency
      || 'INR';

    const mapped = mapPacketWithMediaLinks(packet);
    return {
      ...mapped,
      originalCurrency: origCurr,
      transactionCurrency: origCurr,
    };
  }

  async previewStockId(companyId: number, financialYearId?: number) {
    return previewNextStockIdNumber(this.prisma, companyId, {}, financialYearId);
  }

  async getStockIdConfig(companyId: number) {
    const config = await this.prisma.voucherNumberConfig.findFirst({
      where: { companyId, voucherType: 'STOCK_ENTRY' },
    });
    if (!config) {
      return {
        prefix: 'DM',
        separator: '-',
        includeYear: true,
        sequenceLength: 6,
      };
    }
    return {
      prefix: config.prefix || 'DM',
      separator: config.separator || '-',
      includeYear: config.includeYear,
      sequenceLength: config.digitLength,
    };
  }

  async saveStockIdConfig(companyId: number, financialYearId: number, data: { prefix: string; separator: string; includeYear: boolean; sequenceLength: number }) {
    return this.prisma.voucherNumberConfig.upsert({
      where: {
        companyId_financialYearId_voucherType: {
          companyId,
          financialYearId,
          voucherType: 'STOCK_ENTRY' as any,
        },
      },
      update: {
        prefix: data.prefix,
        separator: data.separator,
        includeYear: data.includeYear,
        digitLength: data.sequenceLength,
      },
      create: {
        companyId,
        financialYearId,
        voucherType: 'STOCK_ENTRY' as any,
        prefix: data.prefix,
        separator: data.separator,
        includeYear: data.includeYear,
        digitLength: data.sequenceLength,
      },
    });
  }

  async getAllVoucherConfigs(companyId: number, financialYearId: number) {
    const configs = await this.prisma.voucherNumberConfig.findMany({
      where: { companyId, financialYearId },
    });
    return configs;
  }

  private async scanMaxVoucherSequence(
    companyId: number,
    financialYearId: number,
    voucherType: VoucherType,
    pattern: string,
  ): Promise<number> {
    let list: string[] = [];

    if (voucherType === 'SALE_INVOICE' || voucherType === 'SALE_RETURN' || voucherType === 'SALE_DEBIT_NOTE') {
      const rows = await this.prisma.saleInvoice.findMany({
        where: { companyId, financialYearId, invoiceType: voucherType, voucherNumber: { startsWith: pattern } },
        select: { voucherNumber: true },
      });
      list = rows.map((r) => r.voucherNumber);
    } else if (voucherType === 'PURCHASE_INVOICE' || voucherType === 'PURCHASE_RETURN' || voucherType === 'PURCHASE_DEBIT_NOTE') {
      const rows = await this.prisma.purchaseInvoice.findMany({
        where: { companyId, financialYearId, invoiceType: voucherType, voucherNumber: { startsWith: pattern } },
        select: { voucherNumber: true },
      });
      list = rows.map((r) => r.voucherNumber);
    } else if (
      voucherType === 'MEMO_TRADING' ||
      voucherType === 'MEMO_JOB_WORK' ||
      voucherType === 'MEMO_SALE_ORDER' ||
      voucherType === 'MEMO_PURCHASE_ORDER' ||
      voucherType === 'MEMO_CERTIFICATION' ||
      voucherType === 'MEMO_INTERNAL'
    ) {
      let purpose = 'TRADING_JHANGHAD';
      if (voucherType === 'MEMO_JOB_WORK') purpose = 'JOB_WORK';
      else if (voucherType === 'MEMO_SALE_ORDER') purpose = 'SALE_ORDER';
      else if (voucherType === 'MEMO_PURCHASE_ORDER') purpose = 'PURCHASE_ORDER';
      else if (voucherType === 'MEMO_CERTIFICATION') purpose = 'CERTIFICATION';
      else if (voucherType === 'MEMO_INTERNAL') purpose = 'INTERNAL';

      const rows = await this.prisma.challanVoucher.findMany({
        where: { companyId, financialYearId, purpose: purpose as ChallanPurpose, voucherNumber: { startsWith: pattern } },
        select: { voucherNumber: true },
      });
      list = rows.map((r) => r.voucherNumber);
    } else if (voucherType === 'JOB_INCOME' || voucherType === 'JOB_EXPENSE') {
      const rows = await this.prisma.jobVoucher.findMany({
        where: { companyId, financialYearId, jobType: voucherType, voucherNumber: { startsWith: pattern } },
        select: { voucherNumber: true },
      });
      list = rows.map((r) => r.voucherNumber);
    } else if (voucherType === 'JOURNAL_VOUCHER') {
      const rows = await this.prisma.journalVoucher.findMany({
        where: { companyId, financialYearId, voucherNumber: { startsWith: pattern } },
        select: { voucherNumber: true },
      });
      list = rows.map((r) => r.voucherNumber);
    } else if (
      voucherType === 'CASH_PAYMENT' ||
      voucherType === 'CASH_RECEIPT' ||
      voucherType === 'BANK_PAYMENT' ||
      voucherType === 'BANK_RECEIPT'
    ) {
      const rows = await this.prisma.cashBankVoucher.findMany({
        where: { companyId, financialYearId, transactionType: voucherType, voucherNumber: { startsWith: pattern } },
        select: { voucherNumber: true },
      });
      list = rows.map((r) => r.voucherNumber);
    } else if (voucherType === 'LOAN_VOUCHER') {
      const rows = await this.prisma.loan.findMany({
        where: { companyId, financialYearId, voucherNumber: { startsWith: pattern } },
        select: { voucherNumber: true },
      });
      list = rows.map((r) => r.voucherNumber);
    } else if (voucherType === 'STOCK_ENTRY') {
      const rows = await this.prisma.stockPacket.findMany({
        where: { companyId, stockIdNumber: { startsWith: pattern } },
        select: { stockIdNumber: true },
      });
      list = rows.map((r) => r.stockIdNumber);
    }

    let maxSeq = 0;
    for (const val of list) {
      const segment = val.slice(pattern.length);
      const match = segment.match(/^(\d+)/);
      if (match) {
        const parsed = parseInt(match[1], 10);
        if (parsed > maxSeq) {
          maxSeq = parsed;
        }
      }
    }
    return maxSeq;
  }

  async saveVoucherConfig(
    companyId: number,
    financialYearId: number,
    voucherType: VoucherType,
    data: { prefix: string; separator: string; suffix: string; digitLength: number; includeYear: boolean; includeMonth?: boolean }
  ) {
    // SET-02: reject over-long numbering rules with a readable message.
    try {
      assertValidVoucherNumberConfig(data as any);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Invalid numbering rule');
    }
    const existing = await this.prisma.voucherNumberConfig.findFirst({
      where: { companyId, financialYearId, voucherType },
    });

    let formatChanged = false;
    if (existing) {
      if (
        existing.prefix !== data.prefix ||
        existing.separator !== data.separator ||
        existing.suffix !== data.suffix ||
        existing.digitLength !== data.digitLength ||
        existing.includeYear !== data.includeYear ||
        existing.includeMonth !== data.includeMonth
      ) {
        formatChanged = true;
      }

      await this.prisma.voucherNumberConfig.update({
        where: { id: existing.id },
        data: {
          prefix: data.prefix,
          separator: data.separator,
          suffix: data.suffix,
          digitLength: data.digitLength,
          includeYear: data.includeYear,
          includeMonth: data.includeMonth ?? false,
        },
      });
    } else {
      formatChanged = true;
      try {
        await this.prisma.voucherNumberConfig.create({
          data: {
            companyId,
            financialYearId,
            voucherType,
            method: 'AUTOMATIC',
            prefix: data.prefix,
            separator: data.separator,
            suffix: data.suffix,
            digitLength: data.digitLength,
            includeYear: data.includeYear,
            includeMonth: data.includeMonth ?? false,
          },
        });
      } catch {
        await this.prisma.voucherNumberConfig.findFirst({
          where: { companyId, financialYearId, voucherType },
        });
      }
    }

    let message: string | null = null;

    if (formatChanged) {
      let yearSuffix = '';
      if (voucherType === 'STOCK_ENTRY') {
        const year = new Date().getFullYear();
        yearSuffix = String(year);
      } else {
        const fy = await this.prisma.financialYear.findUnique({ where: { id: financialYearId } });
        if (fy) {
          const startYear = fy.fromDate.getFullYear();
          const endYear = fy.toDate.getFullYear();
          yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;
        }
      }

      const separator = data.separator || '-';
      const pattern = data.includeYear !== false
        ? `${data.prefix}${separator}${yearSuffix}${separator}`
        : `${data.prefix}${separator}`;

      const maxSeq = await this.scanMaxVoucherSequence(companyId, financialYearId, voucherType, pattern);

      if (maxSeq > 0) {
        message = `This prefix format was already used so entry will start from number ${maxSeq + 1}`;
        
        const sequence = await this.prisma.voucherNumberSequence.findFirst({
          where: { companyId, financialYearId, voucherType },
        });
        if (sequence) {
          await this.prisma.voucherNumberSequence.update({
            where: { id: sequence.id },
            data: { currentNumber: maxSeq },
          });
        } else {
          await this.prisma.voucherNumberSequence.create({
            data: {
              companyId,
              financialYearId,
              voucherType,
              currentNumber: maxSeq,
              lastGeneratedAt: new Date(),
            },
          });
        }
      } else {
        const sequence = await this.prisma.voucherNumberSequence.findFirst({
          where: { companyId, financialYearId, voucherType },
        });
        if (sequence) {
          await this.prisma.voucherNumberSequence.update({
            where: { id: sequence.id },
            data: { currentNumber: 0 },
          });
        }
      }
    }

    return { success: true, message };
  }

  /** Built-in shapes plus shapes previously used on stock packets for this company. */
  async listShapes(companyId: number): Promise<string[]> {
    const rows = await this.prisma.stockPacket.findMany({
      where: {
        companyId,
        isDeleted: false,
        shape: { not: null },
      },
      select: { shape: true },
      distinct: ['shape'],
      orderBy: { shape: 'asc' },
    });

    const customShapes = rows
      .map((row) => row.shape)
      .filter((shape): shape is string => Boolean(shape?.trim()));

    return mergeDiamondShapes(DEFAULT_DIAMOND_SHAPES, customShapes);
  }

  async timeline(id: number, companyId: number) {
    await this.get(id, companyId);
    return this.prisma.stockMovement.findMany({
      where: { stockPacketId: id },
      orderBy: [{ movementDate: 'desc' }, { createdAt: 'desc' }],
    });
  }

  async create(companyId: number, data: Record<string, unknown>, userId?: number) {
    const qualityId = Number(data.qualityId);
    if (!qualityId) throw new BadRequestException('Quality is required');

    await this.validateQuality(companyId, qualityId);

    const category = (data.category as StockCategory) || StockCategory.NON_CERTIFIED;
    this.validateCertifiedCategory(category, data.certificateNumber as string | undefined);

    const caratWeight = Number(data.caratWeight);
    if (!caratWeight || caratWeight <= 0) {
      throw new BadRequestException('Carat weight must be greater than zero');
    }

    const pieceCount = Number(data.pieceCount) || 1;
    if (pieceCount < 1) throw new BadRequestException('Piece count must be at least 1');

    const stockIdNumber = await this.resolveStockIdNumber(
      companyId,
      data.stockIdNumber as string | undefined,
      data.financialYearId ? Number(data.financialYearId) : undefined
    );
    await this.validateUniqueStockId(companyId, stockIdNumber);
    await this.validateCertificateNumber(companyId, data.certificateNumber as string | undefined);

    // Cost/ct and total cost are kept consistent: entering only the total
    // derives cost/ct (STK-03), entering only cost/ct derives the total.
    const { costPerCarat, totalCost } = resolvePacketCost(caratWeight, data.costPerCarat, data.totalCost);
    const costCurrency = (data as any).costCurrency === 'USD' ? 'USD' : 'INR';
    const costExchangeRate = resolveCostExchangeRate(costCurrency, (data as any).costExchangeRate);
    const targetSaleRate = data.targetSaleRate != null && !isNaN(Number(data.targetSaleRate)) ? Number(data.targetSaleRate) : null;

    const registrationDate = data.registrationDate
      ? new Date(data.registrationDate as string)
      : localToday();

    const targetStatus =
      (data.currentStatus as StockStatus) || StockStatus.AVAILABLE;

    const measurementsData = syncStockMeasurements(data);

    return this.prisma.$transaction(async (tx) => {
      const packet = await tx.stockPacket.create({
        data: {
          companyId,
          qualityId,
          stockIdNumber,
          category: ((data.category as StockCategory) || StockCategory.NON_CERTIFIED).toUpperCase() as StockCategory,
          registrationDate,
          shape: toUpperOrNull(data.shape),
          caratWeight,
          pieceCount,
          color: toUpperOrNull(data.color),
          clarity: toUpperOrNull(data.clarity),
          cut: toUpperOrNull(data.cut),
          polish: toUpperOrNull(data.polish),
          symmetry: toUpperOrNull(data.symmetry),
          lengthMm: toDecimalOrNull(measurementsData.lengthMm),
          widthMm: toDecimalOrNull(measurementsData.widthMm),
          depthMm: toDecimalOrNull(measurementsData.depthMm),
          measurements: measurementsData.measurements,
          totalDepthPct: toDecimalOrNull(data.totalDepthPct),
          tablePct: toDecimalOrNull(data.tablePct),
          girdlePct: toDecimalOrNull(data.girdlePct),
          // Extended Diamond Details
          fluorescenceIntensity: toUpperOrNull(data.fluorescenceIntensity),
          fluorescenceColor: toUpperOrNull(data.fluorescenceColor),
          rapPricePerCarat: toDecimalOrNull(data.rapPricePerCarat),
          rapDiscountPct: toDecimalOrNull(data.rapDiscountPct),
          crownAngle: toDecimalOrNull(data.crownAngle),
          crownHeight: toDecimalOrNull(data.crownHeight),
          pavilionAngle: toDecimalOrNull(data.pavilionAngle),
          pavilionDepth: toDecimalOrNull(data.pavilionDepth),
          girdleMin: toUpperOrNull(data.girdleMin),
          girdleMax: toUpperOrNull(data.girdleMax),
          girdleCondition: toUpperOrNull(data.girdleCondition),
          culetSize: toUpperOrNull(data.culetSize),
          culetCondition: toUpperOrNull(data.culetCondition),
          heartsAndArrows: toUpperOrNull(data.heartsAndArrows),
          eyeClean: toUpperOrNull(data.eyeClean),
          shade: toUpperOrNull(data.shade),
          milky: toUpperOrNull(data.milky),
          treatment: toUpperOrNull(data.treatment),
          tinge: toUpperOrNull(data.tinge),
          lustre: toUpperOrNull(data.lustre),
          tableInclusion: toUpperOrNull(data.tableInclusion),
          sideInclusion: toUpperOrNull(data.sideInclusion),
          tableOpen: toUpperOrNull(data.tableOpen),
          crownOpen: toUpperOrNull(data.crownOpen),
          girdleOpen: toUpperOrNull(data.girdleOpen),
          origin: toUpperOrNull(data.origin),
          certificateUrl: emptyToNull(data.certificateUrl),
          webUrl: emptyToNull(data.webUrl),
          inscription: emptyToNull(data.inscription),
          keyToSymbols: emptyToNull(data.keyToSymbols),
          diamondComment: emptyToNull(data.diamondComment),
          fancyColor: toUpperOrNull(data.fancyColor),
          fancyColorIntensity: toUpperOrNull(data.fancyColorIntensity),
          fancyColorOvertone: toUpperOrNull(data.fancyColorOvertone),
          availability: toUpperOrNull(data.availability),
          city: toUpperOrNull(data.city),
          state: toUpperOrNull(data.state),
          tradeShow: toUpperOrNull(data.tradeShow),
          brand: toUpperOrNull(data.brand),
          sellerSpec: emptyToNull(data.sellerSpec),
          pairStockNumber: emptyToNull(data.pairStockNumber),
          isPairSeparable: toUpperOrNull(data.isPairSeparable),
          parcelStones: emptyToNull(data.parcelStones),
          reportFilename: emptyToNull(data.reportFilename),
          reportIssueDate: emptyToNull(data.reportIssueDate),
          labLocation: toUpperOrNull(data.labLocation),
          certComment: emptyToNull(data.certComment),
          memberComment: emptyToNull(data.memberComment),
          allowRaplinkFeed: toUpperOrNull(data.allowRaplinkFeed),
          sarineLoupe: emptyToNull(data.sarineLoupe),
          reportType: toUpperOrNull(data.reportType),
          diamondType: toUpperOrNull(data.diamondType),
          blackInclusion: toUpperOrNull(data.blackInclusion),
          whiteInclusion: toUpperOrNull(data.whiteInclusion),
          openInclusion: toUpperOrNull(data.openInclusion),
          starLength: toDecimalOrNull(data.starLength),
          growthType: toUpperOrNull(data.growthType),
          bgm: toUpperOrNull(data.bgm),
          certificateType: toUpperOrNull(data.certificateType),
          certificateNumber: emptyToNull(data.certificateNumber),
          costPerCarat,
          totalCost,
          // Record the currency this cost was entered in and its base-currency
          // mirror; without it a USD-priced packet is indistinguishable from an
          // INR-priced one and valuation adds dollars to rupees.
          costCurrency: costCurrency as any,
          costExchangeRate: costExchangeRate,
          costPerCaratInr: costCurrency === 'USD' ? round2(costPerCarat * costExchangeRate) : costPerCarat,
          totalCostInr: costCurrency === 'USD' ? round2(totalCost * costExchangeRate) : totalCost,
          targetSaleRate,
          // The form labels the target rate in the cost currency; record it so
          // the sale picker does not read a $ target as rupees.
          targetSaleRateCurrency: targetSaleRate != null ? (costCurrency as any) : null,
          currentStatus: targetStatus,
          currentOwnership: StockOwnership.COMPANY,
          currentLocation: toUpperOrNull(data.currentLocation),
          createdBy: userId ?? null,
        },
        include: STOCK_INCLUDE,
      });

      await this.recordMovement(tx, {
        stockPacketId: packet.id,
        movementDate: registrationDate,
        movementType: MovementType.STOCK_CREATION,
        previousStatus: StockStatus.CREATED,
        newStatus: targetStatus,
        carats: caratWeight,
        pieces: pieceCount,
        remarks: 'Stock packet registered',
        userId,
      });

      await this.syncMediaLinks(
        tx,
        packet.id,
        data.imageLink as string | undefined,
        data.videoLink as string | undefined,
      );

      const withMedia = await tx.stockPacket.findUnique({
        where: { id: packet.id },
        include: STOCK_INCLUDE,
      });
      return mapPacketWithMediaLinks(withMedia!);
    });
  }

  async update(id: number, companyId: number, data: Record<string, unknown>, userId?: number) {
    const existing = await this.get(id, companyId);

    if (!EDITABLE_STATUSES.includes(existing.currentStatus)) {
      throw new BadRequestException(
        `Cannot edit stock in "${existing.currentStatus}" status`,
      );
    }

    if (data.stockIdNumber && data.stockIdNumber !== existing.stockIdNumber) {
      throw new BadRequestException('Stock ID cannot be changed after creation');
    }

    const qualityId = data.qualityId != null ? Number(data.qualityId) : existing.qualityId;
    await this.validateQuality(companyId, qualityId);

    const category = (data.category as StockCategory) ?? existing.category;
    const certificateNumber =
      data.certificateNumber !== undefined
        ? emptyToNull(data.certificateNumber)
        : existing.certificateNumber;
    this.validateCertifiedCategory(category, certificateNumber ?? undefined);

    const caratWeight = data.caratWeight != null ? Number(data.caratWeight) : Number(existing.caratWeight);
    if (caratWeight <= 0) throw new BadRequestException('Carat weight must be greater than zero');

    const pieceCount = data.pieceCount != null ? Number(data.pieceCount) : existing.pieceCount;
    if (pieceCount < 1) throw new BadRequestException('Piece count must be at least 1');

    if (
      data.certificateNumber &&
      data.certificateNumber !== existing.certificateNumber
    ) {
      await this.validateCertificateNumber(companyId, data.certificateNumber as string, id);
    }

    const existingCpc = Number(existing.costPerCarat) || 0;
    const existingTotal = Number(existing.totalCost) || 0;
    const caratsChanged = caratWeight !== Number(existing.caratWeight);
    let costPerCarat: number;
    let totalCost: number;
    if (data.costPerCarat != null || data.totalCost != null) {
      ({ costPerCarat, totalCost } = resolvePacketCost(caratWeight, data.costPerCarat, data.totalCost));
    } else if (caratsChanged || existingCpc === 0 || existingTotal === 0) {
      // Carats changed (or one side of the stored cost is missing): rebuild the
      // missing/stale side from the one that is set.
      ({ costPerCarat, totalCost } = existingCpc > 0
        ? resolvePacketCost(caratWeight, existingCpc, undefined)
        : resolvePacketCost(caratWeight, undefined, existingTotal));
    } else {
      costPerCarat = existingCpc;
      totalCost = existingTotal;
    }
    const costCurrency =
      (data as any).costCurrency === 'USD' ? 'USD' : ((data as any).costCurrency === 'INR' ? 'INR' : ((existing as any).costCurrency || 'INR'));
    const costRateProvided = (data as any).costCurrency !== undefined || (data as any).costExchangeRate !== undefined;
    const costExchangeRate = costRateProvided
      ? resolveCostExchangeRate(
          costCurrency,
          (data as any).costExchangeRate != null && (data as any).costExchangeRate !== ''
            ? (data as any).costExchangeRate
            : (existing as any).costExchangeRate,
        )
      : (Number((existing as any).costExchangeRate) > 0 ? Number((existing as any).costExchangeRate) : 1);
    const targetSaleRate =
      data.targetSaleRate !== undefined
        ? (data.targetSaleRate != null && !isNaN(Number(data.targetSaleRate)) ? Number(data.targetSaleRate) : null)
        : existing.targetSaleRate;

    const previousStatus = existing.currentStatus;
    const newStatus = (data.currentStatus as StockStatus) || previousStatus;

    const mergedMeasurements = syncStockMeasurements({
      lengthMm: data.lengthMm !== undefined ? data.lengthMm : existing.lengthMm,
      widthMm: data.widthMm !== undefined ? data.widthMm : existing.widthMm,
      depthMm: data.depthMm !== undefined ? data.depthMm : existing.depthMm,
      measurements: data.measurements !== undefined ? data.measurements : existing.measurements,
      shape: data.shape !== undefined ? data.shape : existing.shape,
    });

    return this.prisma.$transaction(async (tx) => {
      await tx.stockPacket.update({
        where: { id },
        data: {
          qualityId,
          category: data.category !== undefined ? (data.category as StockCategory)?.toUpperCase() as StockCategory : existing.category,
          registrationDate: data.registrationDate
            ? new Date(data.registrationDate as string)
            : existing.registrationDate,
          shape: data.shape !== undefined ? toUpperOrNull(data.shape) : existing.shape,
          caratWeight,
          pieceCount,
          color: data.color !== undefined ? toUpperOrNull(data.color) : existing.color,
          clarity: data.clarity !== undefined ? toUpperOrNull(data.clarity) : existing.clarity,
          cut: data.cut !== undefined ? toUpperOrNull(data.cut) : existing.cut,
          polish: data.polish !== undefined ? toUpperOrNull(data.polish) : existing.polish,
          symmetry: data.symmetry !== undefined ? toUpperOrNull(data.symmetry) : existing.symmetry,
          lengthMm: toDecimalOrNull(mergedMeasurements.lengthMm),
          widthMm: toDecimalOrNull(mergedMeasurements.widthMm),
          depthMm: toDecimalOrNull(mergedMeasurements.depthMm),
          measurements: mergedMeasurements.measurements,
          totalDepthPct:
            data.totalDepthPct !== undefined
              ? toDecimalOrNull(data.totalDepthPct)
              : existing.totalDepthPct,
          tablePct:
            data.tablePct !== undefined ? toDecimalOrNull(data.tablePct) : existing.tablePct,
          girdlePct:
            data.girdlePct !== undefined ? toDecimalOrNull(data.girdlePct) : existing.girdlePct,
          // Extended Diamond Details
          fluorescenceIntensity: data.fluorescenceIntensity !== undefined ? toUpperOrNull(data.fluorescenceIntensity) : existing.fluorescenceIntensity,
          fluorescenceColor: data.fluorescenceColor !== undefined ? toUpperOrNull(data.fluorescenceColor) : existing.fluorescenceColor,
          rapPricePerCarat: data.rapPricePerCarat !== undefined ? toDecimalOrNull(data.rapPricePerCarat) : existing.rapPricePerCarat,
          rapDiscountPct: data.rapDiscountPct !== undefined ? toDecimalOrNull(data.rapDiscountPct) : existing.rapDiscountPct,
          crownAngle: data.crownAngle !== undefined ? toDecimalOrNull(data.crownAngle) : existing.crownAngle,
          crownHeight: data.crownHeight !== undefined ? toDecimalOrNull(data.crownHeight) : existing.crownHeight,
          pavilionAngle: data.pavilionAngle !== undefined ? toDecimalOrNull(data.pavilionAngle) : existing.pavilionAngle,
          pavilionDepth: data.pavilionDepth !== undefined ? toDecimalOrNull(data.pavilionDepth) : existing.pavilionDepth,
          girdleMin: data.girdleMin !== undefined ? toUpperOrNull(data.girdleMin) : existing.girdleMin,
          girdleMax: data.girdleMax !== undefined ? toUpperOrNull(data.girdleMax) : existing.girdleMax,
          girdleCondition: data.girdleCondition !== undefined ? toUpperOrNull(data.girdleCondition) : existing.girdleCondition,
          culetSize: data.culetSize !== undefined ? toUpperOrNull(data.culetSize) : existing.culetSize,
          culetCondition: data.culetCondition !== undefined ? toUpperOrNull(data.culetCondition) : existing.culetCondition,
          heartsAndArrows: data.heartsAndArrows !== undefined ? toUpperOrNull(data.heartsAndArrows) : existing.heartsAndArrows,
          eyeClean: data.eyeClean !== undefined ? toUpperOrNull(data.eyeClean) : existing.eyeClean,
          shade: data.shade !== undefined ? toUpperOrNull(data.shade) : existing.shade,
          milky: data.milky !== undefined ? toUpperOrNull(data.milky) : existing.milky,
          treatment: data.treatment !== undefined ? toUpperOrNull(data.treatment) : existing.treatment,
          tinge: data.tinge !== undefined ? toUpperOrNull(data.tinge) : existing.tinge,
          lustre: data.lustre !== undefined ? toUpperOrNull(data.lustre) : existing.lustre,
          tableInclusion: data.tableInclusion !== undefined ? toUpperOrNull(data.tableInclusion) : existing.tableInclusion,
          sideInclusion: data.sideInclusion !== undefined ? toUpperOrNull(data.sideInclusion) : existing.sideInclusion,
          tableOpen: data.tableOpen !== undefined ? toUpperOrNull(data.tableOpen) : existing.tableOpen,
          crownOpen: data.crownOpen !== undefined ? toUpperOrNull(data.crownOpen) : existing.crownOpen,
          girdleOpen: data.girdleOpen !== undefined ? toUpperOrNull(data.girdleOpen) : existing.girdleOpen,
          origin: data.origin !== undefined ? toUpperOrNull(data.origin) : existing.origin,
          certificateUrl: data.certificateUrl !== undefined ? emptyToNull(data.certificateUrl) : existing.certificateUrl,
          webUrl: data.webUrl !== undefined ? emptyToNull(data.webUrl) : existing.webUrl,
          inscription: data.inscription !== undefined ? emptyToNull(data.inscription) : existing.inscription,
          keyToSymbols: data.keyToSymbols !== undefined ? emptyToNull(data.keyToSymbols) : existing.keyToSymbols,
          diamondComment: data.diamondComment !== undefined ? emptyToNull(data.diamondComment) : existing.diamondComment,
          fancyColor: data.fancyColor !== undefined ? toUpperOrNull(data.fancyColor) : existing.fancyColor,
          fancyColorIntensity: data.fancyColorIntensity !== undefined ? toUpperOrNull(data.fancyColorIntensity) : existing.fancyColorIntensity,
          fancyColorOvertone: data.fancyColorOvertone !== undefined ? toUpperOrNull(data.fancyColorOvertone) : existing.fancyColorOvertone,
          availability: data.availability !== undefined ? toUpperOrNull(data.availability) : existing.availability,
          city: data.city !== undefined ? toUpperOrNull(data.city) : existing.city,
          state: data.state !== undefined ? toUpperOrNull(data.state) : existing.state,
          tradeShow: data.tradeShow !== undefined ? toUpperOrNull(data.tradeShow) : existing.tradeShow,
          brand: data.brand !== undefined ? toUpperOrNull(data.brand) : existing.brand,
          sellerSpec: data.sellerSpec !== undefined ? emptyToNull(data.sellerSpec) : existing.sellerSpec,
          pairStockNumber: data.pairStockNumber !== undefined ? emptyToNull(data.pairStockNumber) : existing.pairStockNumber,
          isPairSeparable: data.isPairSeparable !== undefined ? toUpperOrNull(data.isPairSeparable) : existing.isPairSeparable,
          parcelStones: data.parcelStones !== undefined ? emptyToNull(data.parcelStones) : existing.parcelStones,
          reportFilename: data.reportFilename !== undefined ? emptyToNull(data.reportFilename) : existing.reportFilename,
          reportIssueDate: data.reportIssueDate !== undefined ? emptyToNull(data.reportIssueDate) : existing.reportIssueDate,
          labLocation: data.labLocation !== undefined ? toUpperOrNull(data.labLocation) : existing.labLocation,
          certComment: data.certComment !== undefined ? emptyToNull(data.certComment) : existing.certComment,
          memberComment: data.memberComment !== undefined ? emptyToNull(data.memberComment) : existing.memberComment,
          allowRaplinkFeed: data.allowRaplinkFeed !== undefined ? toUpperOrNull(data.allowRaplinkFeed) : existing.allowRaplinkFeed,
          sarineLoupe: data.sarineLoupe !== undefined ? emptyToNull(data.sarineLoupe) : existing.sarineLoupe,
          reportType: data.reportType !== undefined ? toUpperOrNull(data.reportType) : existing.reportType,
          diamondType: data.diamondType !== undefined ? toUpperOrNull(data.diamondType) : existing.diamondType,
          blackInclusion: data.blackInclusion !== undefined ? toUpperOrNull(data.blackInclusion) : existing.blackInclusion,
          whiteInclusion: data.whiteInclusion !== undefined ? toUpperOrNull(data.whiteInclusion) : existing.whiteInclusion,
          openInclusion: data.openInclusion !== undefined ? toUpperOrNull(data.openInclusion) : existing.openInclusion,
          starLength: data.starLength !== undefined ? toDecimalOrNull(data.starLength) : existing.starLength,
          growthType: data.growthType !== undefined ? toUpperOrNull(data.growthType) : existing.growthType,
          bgm: data.bgm !== undefined ? toUpperOrNull(data.bgm) : existing.bgm,
          certificateType:
            data.certificateType !== undefined
              ? toUpperOrNull(data.certificateType)
              : existing.certificateType,
          certificateNumber:
            data.certificateNumber !== undefined
              ? emptyToNull(data.certificateNumber)
              : existing.certificateNumber,
          costPerCarat,
          totalCost,
          // Record the currency this cost was entered in and its base-currency
          // mirror; without it a USD-priced packet is indistinguishable from an
          // INR-priced one and valuation adds dollars to rupees.
          costCurrency: costCurrency as any,
          costExchangeRate: costExchangeRate,
          costPerCaratInr: costCurrency === 'USD' ? round2(costPerCarat * costExchangeRate) : costPerCarat,
          totalCostInr: costCurrency === 'USD' ? round2(totalCost * costExchangeRate) : totalCost,
          targetSaleRate,
          ...(data.targetSaleRate !== undefined
            ? { targetSaleRateCurrency: targetSaleRate != null ? (costCurrency as any) : null }
            : {}),
          currentStatus: newStatus,
          currentLocation:
            data.currentLocation !== undefined
              ? toUpperOrNull(data.currentLocation)
              : existing.currentLocation,
          updatedBy: userId ?? null,
          version: { increment: 1 },
        },
        include: STOCK_INCLUDE,
      });

      if (newStatus !== previousStatus) {
        await this.recordMovement(tx, {
          stockPacketId: id,
          movementDate: new Date(),
          movementType: MovementType.MANUAL_ADJUSTMENT,
          previousStatus,
          newStatus,
          carats: caratWeight,
          pieces: pieceCount,
          remarks: (data.statusRemarks as string) || 'Status updated manually',
          userId,
        });
      }

      await this.syncMediaLinks(
        tx,
        id,
        data.imageLink as string | undefined,
        data.videoLink as string | undefined,
      );

      const withMedia = await tx.stockPacket.findUnique({
        where: { id },
        include: STOCK_INCLUDE,
      });
      return mapPacketWithMediaLinks(withMedia!);
    });
  }

  async delete(id: number, companyId: number, userId?: number) {
    await this.get(id, companyId);

    return this.prisma.$transaction(async (tx) => {
      // 1. Unlink stockPacketId references in transaction lines so vouchers remain valid
      await tx.saleInvoiceItem.updateMany({ where: { stockPacketId: id }, data: { stockPacketId: null } });
      await tx.purchaseInvoiceItem.updateMany({ where: { stockPacketId: id }, data: { stockPacketId: null } });
      await tx.challanItem.updateMany({ where: { stockPacketId: id }, data: { stockPacketId: null } });
      await tx.jobVoucherItem.updateMany({ where: { stockPacketId: id }, data: { stockPacketId: null } });
      await tx.stockConversionOutput.deleteMany({ where: { outputPacketId: id } });
      await tx.stockConversion.deleteMany({ where: { sourcePacketId: id } });

      // 2. Clean up movements, reservations, media
      await tx.stockMovement.deleteMany({ where: { stockPacketId: id } });
      await tx.stockReservation.deleteMany({ where: { stockPacketId: id } });
      await tx.stockMedia.deleteMany({ where: { stockPacketId: id } });

      // 3. Mark as deleted/archived
      return tx.stockPacket.update({
        where: { id },
        data: {
          isDeleted: true,
          deletedAt: new Date(),
          deletedBy: userId ?? null,
          currentStatus: StockStatus.ARCHIVED,
        },
      });
    });
  }

  private async resolveStockIdNumber(companyId: number, manual?: string, financialYearId?: number): Promise<string> {
    const trimmed = manual?.trim();
    if (trimmed) return trimmed;
    return generateStockIdNumber(this.prisma, companyId, {}, financialYearId);
  }

  private async validateQuality(companyId: number, qualityId: number) {
    const quality = await this.prisma.quality.findFirst({
      where: { id: qualityId, companyId, isDeleted: false },
    });
    if (!quality) throw new BadRequestException('Invalid quality selection');
  }

  private validateCertifiedCategory(category: StockCategory, certificateNumber?: string) {
    if (category === StockCategory.CERTIFIED && !certificateNumber?.trim()) {
      throw new BadRequestException('Certificate number is required for certified stones');
    }
  }

  private async validateUniqueStockId(companyId: number, stockIdNumber: string, excludeId?: number) {
    const dup = await this.prisma.stockPacket.findFirst({
      where: {
        companyId,
        stockIdNumber,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
    });
    if (dup && !dup.isDeleted) {
      throw new BadRequestException(`Stock ID "${stockIdNumber}" already exists`);
    }
    if (dup?.isDeleted) {
      // Never hard-delete an archived packet (and its history) just to reuse
      // its number (IMP-11).
      throw new BadRequestException(
        `Stock ID "${stockIdNumber}" belongs to an archived packet and cannot be reused`,
      );
    }
  }

  private async validateCertificateNumber(companyId: number, certNumber?: string, excludeId?: number) {
    const trimmed = certNumber?.trim();
    if (!trimmed) return;

    const dup = await this.prisma.stockPacket.findFirst({
      where: {
        companyId,
        certificateNumber: trimmed,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
    });
    if (dup && !dup.isDeleted) {
      throw new BadRequestException(`Certificate number "${trimmed}" is already in use`);
    }
    if (dup?.isDeleted) {
      throw new BadRequestException(
        `Certificate number "${trimmed}" belongs to archived packet ${dup.stockIdNumber}`,
      );
    }
  }



  private async syncMediaLinks(
    tx: Tx,
    stockPacketId: number,
    imageLink?: string,
    videoLink?: string,
  ): Promise<void> {
    await tx.stockMedia.deleteMany({
      where: { stockPacketId, mediaType: { in: ['PHOTO', 'VIDEO'] } },
    });

    const photoUrl = imageLink?.trim();
    if (photoUrl) {
      await tx.stockMedia.create({
        data: {
          stockPacketId,
          mediaType: 'PHOTO',
          filePath: photoUrl,
          fileName: fileNameFromUrl(photoUrl, 'image'),
          sortOrder: 0,
        },
      });
    }

    const videoUrl = videoLink?.trim();
    if (videoUrl) {
      await tx.stockMedia.create({
        data: {
          stockPacketId,
          mediaType: 'VIDEO',
          filePath: videoUrl,
          fileName: fileNameFromUrl(videoUrl, 'video'),
          sortOrder: 1,
        },
      });
    }
  }

  private async recordMovement(
    tx: Tx,
    input: {
      stockPacketId: number;
      movementDate: Date;
      movementType: MovementType;
      previousStatus: StockStatus;
      newStatus: StockStatus;
      carats?: number;
      pieces?: number;
      remarks?: string;
      userId?: number;
    },
  ) {
    await tx.stockMovement.create({
      data: {
        stockPacketId: input.stockPacketId,
        movementDate: input.movementDate,
        movementType: input.movementType,
        previousStatus: input.previousStatus,
        newStatus: input.newStatus,
        carats: input.carats ?? null,
        pieces: input.pieces ?? null,
        remarks: input.remarks ?? null,
        userId: input.userId ?? null,
      },
    });
  }

  async importCsv(
    companyId: number,
    qualityId: number,
    rows: any[],
    exchangeRate?: number,
    userId?: number,
    defaultExchangeRate?: number,
  ) {
    await this.validateQuality(companyId, qualityId);

    // Optional per-row Quality column (IMP-08): matched by name against this
    // company's stock qualities. Rows without it go to the quality picked in
    // the dialog.
    const companyQualities = await this.prisma.quality.findMany({
      where: { companyId, isDeleted: false, isService: false },
      select: { id: true, qualityName: true },
    });
    const qualityByName = new Map(companyQualities.map((q) => [q.qualityName.trim().toUpperCase(), q.id]));

    const imported: string[] = [];
    const skipped: Array<{ row: number; stockId: string; reason: string }> = [];
    const seenIds = new Set<string>();
    const seenCerts = new Set<string>();

    for (let index = 0; index < rows.length; index++) {
      const rawRow = rows[index];
      // Normalize row keys using universal header alias map
      const row: Record<string, any> = {};
      for (const [key, val] of Object.entries(rawRow || {})) {
        const alias = resolveHeaderAlias(key);
        row[alias || key] = val;
      }

      const rawStockId = row.stockIdNumber || rawRow?.['Stock ID'] || rawRow?.['stockIdNumber'] || rawRow?.['Stock #'];
      const stockIdNumber = rawStockId ? String(rawStockId).trim() : '';
      const rowNum = index + 2;
      const skip = (reason: string) => skipped.push({ row: rowNum, stockId: stockIdNumber, reason });

      if (!stockIdNumber) {
        skip('Missing Stock ID');
        continue;
      }
      if (seenIds.has(stockIdNumber.toUpperCase())) {
        skip(`Stock ID "${stockIdNumber}" appears more than once in the file`);
        continue;
      }

      // ── Validate every value before touching the database (IMP-04/05/06) ──
      let parsed: ReturnType<typeof parseImportRow>;
      try {
        parsed = parseImportRow(row, defaultExchangeRate);
      } catch (err: any) {
        skip(err instanceof ImportRowError ? err.message : 'Invalid values in this row');
        continue;
      }

      let rowQualityId = qualityId;
      const qualityName = emptyToNull(row.qualityName);
      if (qualityName) {
        const matched = qualityByName.get(qualityName.toUpperCase());
        if (!matched) {
          skip(`Quality "${qualityName}" not found in the Quality master`);
          continue;
        }
        rowQualityId = matched;
      }

      // Existing packets with the same ID / certificate -- active or archived --
      // are never deleted or overwritten by an import (IMP-11).
      const existing = await this.prisma.stockPacket.findFirst({
        where: { companyId, stockIdNumber },
        select: { isDeleted: true },
      });
      if (existing) {
        skip(existing.isDeleted
          ? `Stock ID "${stockIdNumber}" belongs to an archived packet; it was not changed`
          : `Duplicate Stock ID "${stockIdNumber}" already exists`);
        continue;
      }

      const certNumber = emptyToNull(row.certificateNumber);
      if (certNumber) {
        if (seenCerts.has(certNumber.toUpperCase())) {
          skip(`Certificate Number "${certNumber}" appears more than once in the file`);
          continue;
        }
        const certExists = await this.prisma.stockPacket.findFirst({
          where: { companyId, certificateNumber: certNumber },
          select: { isDeleted: true, stockIdNumber: true },
        });
        if (certExists) {
          skip(certExists.isDeleted
            ? `Certificate Number "${certNumber}" belongs to archived packet ${certExists.stockIdNumber}; it was not changed`
            : `Certificate Number "${certNumber}" already exists`);
          continue;
        }
      }

      try {
        const {
          caratWeight, pieceCount, costPerCarat, totalCost, costCurrency, costExchangeRate,
          targetSaleRate, targetSaleRateCurrency, initialStatus, category, registrationDate,
        } = parsed;

        const measurementsData = syncStockMeasurements(row);

        await this.prisma.$transaction(async (tx) => {
          const packet = await tx.stockPacket.create({
                data: {
                  companyId,
                  qualityId: rowQualityId,
                  stockIdNumber,
                  category,
                  registrationDate,
                  shape: toUpperOrNull(row.shape),
                  caratWeight,
                  pieceCount,
                  color: toUpperOrNull(row.color),
                  clarity: toUpperOrNull(row.clarity),
                  cut: toUpperOrNull(row.cut),
                  polish: toUpperOrNull(row.polish),
                  symmetry: toUpperOrNull(row.symmetry),
                  lengthMm: toDecimalOrNull(measurementsData.lengthMm),
                  widthMm: toDecimalOrNull(measurementsData.widthMm),
                  depthMm: toDecimalOrNull(measurementsData.depthMm),
                  measurements: measurementsData.measurements,
                  totalDepthPct: toDecimalOrNull(row.totalDepthPct),
                  tablePct: toDecimalOrNull(row.tablePct),
                  girdlePct: toDecimalOrNull(row.girdlePct),
                  // Extended Diamond Details
                  fluorescenceIntensity: toUpperOrNull(row.fluorescenceIntensity),
                  fluorescenceColor: toUpperOrNull(row.fluorescenceColor),
                  rapPricePerCarat: toDecimalOrNull(row.rapPricePerCarat),
                  rapDiscountPct: toDecimalOrNull(row.rapDiscountPct),
                  crownAngle: toDecimalOrNull(row.crownAngle),
                  crownHeight: toDecimalOrNull(row.crownHeight),
                  pavilionAngle: toDecimalOrNull(row.pavilionAngle),
                  pavilionDepth: toDecimalOrNull(row.pavilionDepth),
                  girdleMin: toUpperOrNull(row.girdleMin),
                  girdleMax: toUpperOrNull(row.girdleMax),
                  girdleCondition: toUpperOrNull(row.girdleCondition),
                  culetSize: toUpperOrNull(row.culetSize),
                  culetCondition: toUpperOrNull(row.culetCondition),
                  heartsAndArrows: toUpperOrNull(row.heartsAndArrows),
                  eyeClean: toUpperOrNull(row.eyeClean),
                  shade: toUpperOrNull(row.shade),
                  milky: toUpperOrNull(row.milky),
                  treatment: toUpperOrNull(row.treatment),
                  tinge: toUpperOrNull(row.tinge),
                  lustre: toUpperOrNull(row.lustre),
                  tableInclusion: toUpperOrNull(row.tableInclusion),
                  sideInclusion: toUpperOrNull(row.sideInclusion),
                  tableOpen: toUpperOrNull(row.tableOpen),
                  crownOpen: toUpperOrNull(row.crownOpen),
                  girdleOpen: toUpperOrNull(row.girdleOpen),
                  origin: toUpperOrNull(row.origin),
                  certificateUrl: emptyToNull(row.certificateUrl),
                  webUrl: emptyToNull(row.webUrl),
                  inscription: emptyToNull(row.inscription),
                  keyToSymbols: emptyToNull(row.keyToSymbols),
                  diamondComment: emptyToNull(row.diamondComment),
                  fancyColor: toUpperOrNull(row.fancyColor),
                  fancyColorIntensity: toUpperOrNull(row.fancyColorIntensity),
                  fancyColorOvertone: toUpperOrNull(row.fancyColorOvertone),
                  availability: toUpperOrNull(row.availability),
                  city: toUpperOrNull(row.city),
                  state: toUpperOrNull(row.state),
                  tradeShow: toUpperOrNull(row.tradeShow),
                  brand: toUpperOrNull(row.brand),
                  sellerSpec: emptyToNull(row.sellerSpec),
                  pairStockNumber: emptyToNull(row.pairStockNumber),
                  isPairSeparable: toUpperOrNull(row.isPairSeparable),
                  parcelStones: emptyToNull(row.parcelStones),
                  reportFilename: emptyToNull(row.reportFilename),
                  reportIssueDate: emptyToNull(row.reportIssueDate),
                  labLocation: toUpperOrNull(row.labLocation),
                  certComment: emptyToNull(row.certComment),
                  memberComment: emptyToNull(row.memberComment),
                  allowRaplinkFeed: toUpperOrNull(row.allowRaplinkFeed),
                  sarineLoupe: emptyToNull(row.sarineLoupe),
                  reportType: toUpperOrNull(row.reportType),
                  diamondType: toUpperOrNull(row.diamondType),
                  blackInclusion: toUpperOrNull(row.blackInclusion),
                  whiteInclusion: toUpperOrNull(row.whiteInclusion),
                  openInclusion: toUpperOrNull(row.openInclusion),
                  starLength: toDecimalOrNull(row.starLength),
                  growthType: toUpperOrNull(row.growthType),
                  bgm: toUpperOrNull(row.bgm),
                  certificateType: toUpperOrNull(row.certificateType),
                  certificateNumber: certNumber,
                  costPerCarat,
                  totalCost,
                  // Imported cost keeps its currency and rate (IMP-02 / PRN-25),
                  // so reports value a $ row in rupees exactly once.
                  costCurrency: costCurrency as any,
                  costExchangeRate,
                  costPerCaratInr: costCurrency === 'USD' ? round2(costPerCarat * costExchangeRate) : costPerCarat,
                  totalCostInr: costCurrency === 'USD' ? round2(totalCost * costExchangeRate) : totalCost,
                  targetSaleRate,
                  targetSaleRateCurrency: targetSaleRateCurrency as any,
                  currentStatus: initialStatus,
                  currentOwnership: 'COMPANY',
                  createdBy: userId ?? null,
                },
              });

              await tx.stockMovement.create({
                data: {
                  stockPacketId: packet.id,
                  movementDate: registrationDate,
                  movementType: MovementType.STOCK_CREATION,
                  previousStatus: StockStatus.CREATED,
                  newStatus: initialStatus,
                  carats: caratWeight,
                  pieces: pieceCount,
                  remarks: 'Imported via CSV',
                  userId: userId ?? null,
                },
              });

            await this.syncMediaLinks(
              tx,
              packet.id,
              row.imageLink as string | undefined,
              row.videoLink as string | undefined,
            );
          });

          imported.push(stockIdNumber);
          seenIds.add(stockIdNumber.toUpperCase());
          if (certNumber) seenCerts.add(certNumber.toUpperCase());
      } catch (err: any) {
        // Never surface raw Prisma/SQL text (paths, queries) to the user (IMP-06).
        const raw = String(err?.message || '');
        let reason = 'Could not save this row: a value was rejected by the database';
        if (raw.includes('UQ_stock_packets_id_number') || raw.includes('stock_id_number')) {
          reason = `Duplicate Stock ID "${stockIdNumber}" already exists`;
        } else if (raw.includes('UQ_stock_packets_company_cert_number') || raw.includes('certificate_number')) {
          reason = `Certificate Number "${certNumber || ''}" is already in use`;
        } else if (raw.includes('too long')) {
          reason = 'A text value in this row is too long';
        } else if (raw.includes('Out of range')) {
          reason = 'A numeric value in this row is out of range';
        }
        console.error('[stock.importCsv] row', rowNum, raw);
        skip(reason);
      }
    }

    if (Number(exchangeRate) > 0 && imported.length > 0) {
      await this.prisma.exchangeRateLog.create({
        data: {
          companyId,
          rateDate: new Date(),
          exchangeRate: Number(exchangeRate),
          fromCurrency: 'USD',
          toCurrency: 'INR',
          source: 'CSV_IMPORT',
          remarks: `Exchange rate applied during CSV Stock Import (${imported.length} packets)`,
          createdBy: userId,
        },
      }).catch(() => {});
    }

    return {
      success: true,
      importedCount: imported.length,
      skippedCount: skipped.length,
      skippedDetails: skipped,
    };
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Keep cost/ct x carats = total cost (STK-03, EXP-05, IMP-03).
 * - cost/ct only  -> total = cost/ct x carats
 * - total only    -> cost/ct = total / carats
 * - both          -> must agree (within rounding of a 2-decimal rate)
 * A value of 0 / blank counts as "not entered".
 */
function resolvePacketCost(
  caratWeight: number,
  costPerCaratIn: unknown,
  totalCostIn: unknown,
): { costPerCarat: number; totalCost: number } {
  const cpc = costPerCaratIn == null || costPerCaratIn === '' ? 0 : Number(costPerCaratIn);
  const total = totalCostIn == null || totalCostIn === '' ? 0 : Number(totalCostIn);
  if (!Number.isFinite(cpc) || !Number.isFinite(total)) {
    throw new BadRequestException('Cost must be a number');
  }
  if (cpc < 0 || total < 0) throw new BadRequestException('Cost cannot be negative');
  if (cpc > 0) {
    const computed = round2(cpc * caratWeight);
    if (total > 0 && Math.abs(total - computed) > costTolerance(caratWeight)) {
      throw new BadRequestException(
        `Cost per carat x carats (${computed.toFixed(2)}) does not match Total Cost (${total.toFixed(2)})`,
      );
    }
    return { costPerCarat: round2(cpc), totalCost: total > 0 ? round2(total) : computed };
  }
  if (total > 0 && caratWeight > 0) {
    return { costPerCarat: round2(total / caratWeight), totalCost: round2(total) };
  }
  return { costPerCarat: 0, totalCost: 0 };
}

/** Rounding slack: a 2-decimal rate can be off by 0.005/ct, plus paise rounding. */
function costTolerance(caratWeight: number): number {
  return Math.max(0.01, caratWeight * 0.005 + 0.01);
}

/**
 * A USD cost needs a real USD->INR rate; silently using 1 made the INR value
 * equal the dollar figure (STK-02).
 */
function resolveCostExchangeRate(costCurrency: string, rateIn: unknown): number {
  if (costCurrency !== 'USD') return 1;
  const rate = Number(rateIn);
  if (!Number.isFinite(rate) || rate <= 1) {
    throw new BadRequestException('Enter the USD to INR exchange rate for this USD cost');
  }
  return rate;
}

class ImportRowError extends Error {}

/**
 * Strict number parser for imported values. Accepts plain numbers and
 * thousands separators ("1,250.50" or Indian "1,25,000"); rejects anything
 * else -- including a comma used as a decimal point ("1,25"), which used to
 * become 125 (IMP-05) -- instead of turning it into 0 (IMP-04).
 */
function parseImportNumber(value: unknown, label: string): number | undefined {
  if (value == null) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ImportRowError(`${label} is not a valid number`);
    return value;
  }
  let str = String(value).trim().replace(/^(?:US\$|\$|₹|RS\.?|INR|USD)\s*/i, '').trim();
  if (str === '') return undefined;
  if (str.includes(',')) {
    const western = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/;
    const indian = /^-?\d{1,2}(,\d{2})*,\d{3}(\.\d+)?$/;
    if (!western.test(str) && !indian.test(str)) {
      throw new ImportRowError(`${label} "${String(value)}" is ambiguous -- use a dot for decimals (e.g. 1.25)`);
    }
    str = str.replace(/,/g, '');
  }
  if (!/^-?\d+(\.\d+)?$/.test(str) && !/^-?\.\d+$/.test(str)) {
    throw new ImportRowError(`${label} "${String(value)}" is not a valid number`);
  }
  return Number(str);
}

function parseImportCurrency(value: unknown): 'USD' | 'INR' | undefined {
  const str = emptyToNull(value);
  if (!str) return undefined;
  const v = str.toUpperCase().replace(/\s+/g, '');
  if (v === 'USD' || v === '$' || v === 'US$' || v === 'DOLLAR' || v === 'DOLLARS') return 'USD';
  if (v === 'INR' || v === '₹' || v === 'RS' || v === 'RS.' || v === 'RUPEE' || v === 'RUPEES') return 'INR';
  throw new ImportRowError(`Currency "${str}" is not recognised -- use USD or INR`);
}

/** Today's date in the machine's local time zone, stored as a calendar date. */
function localToday(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

function parseImportDate(value: unknown): Date | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Excel serial date (days since 1899-12-30)
    const serial = new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86400000);
    if (!Number.isNaN(serial.getTime())) return serial;
  }
  const str = String(value).trim();
  if (!str) return undefined;
  let y: number | undefined;
  let m: number | undefined;
  let d: number | undefined;
  let match = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/);
  if (match) {
    y = Number(match[1]); m = Number(match[2]); d = Number(match[3]);
  } else {
    match = str.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
    if (match) {
      // Indian convention: DD/MM/YYYY
      d = Number(match[1]); m = Number(match[2]); y = Number(match[3]);
    }
  }
  if (y == null || m == null || d == null) {
    throw new ImportRowError(`Date "${str}" is not valid -- use YYYY-MM-DD or DD/MM/YYYY`);
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw new ImportRowError(`Date "${str}" is not a real calendar date`);
  }
  return date;
}

const MAX_CARATS_PER_PIECE = 100;

/** Validate and normalise one import row. Throws ImportRowError with a user-facing reason. */
function parseImportRow(row: Record<string, any>, defaultExchangeRate?: number) {
  const caratWeight = parseImportNumber(row.caratWeight, 'Carats');
  if (caratWeight == null) throw new ImportRowError('Carats is missing');
  if (caratWeight <= 0) throw new ImportRowError('Carats must be greater than zero');

  const piecesRaw = parseImportNumber(row.pieceCount, 'Pieces');
  const pieceCount = piecesRaw == null ? 1 : piecesRaw;
  if (!Number.isInteger(pieceCount) || pieceCount < 1) {
    throw new ImportRowError('Pieces must be a whole number of at least 1');
  }
  if (caratWeight / pieceCount > MAX_CARATS_PER_PIECE) {
    throw new ImportRowError(
      `${caratWeight} ct for ${pieceCount} pc is over ${MAX_CARATS_PER_PIECE} ct per piece -- check the decimal separator`,
    );
  }

  const cpcIn = parseImportNumber(row.costPerCarat, 'Rate / Cost per carat');
  const totalIn = parseImportNumber(row.totalCost, 'Total Cost');
  if ((cpcIn ?? 0) < 0 || (totalIn ?? 0) < 0) throw new ImportRowError('Cost cannot be negative');
  let costPerCarat = 0;
  let totalCost = 0;
  try {
    ({ costPerCarat, totalCost } = resolvePacketCost(caratWeight, cpcIn, totalIn));
  } catch (err: any) {
    throw new ImportRowError(err?.message || 'Rate and Total Cost do not agree');
  }

  const costCurrency = parseImportCurrency(row.costCurrency);
  if (costPerCarat > 0 && !costCurrency) {
    throw new ImportRowError('Cost currency is unknown -- add a Currency column (USD or INR) or use a header like "Rate ($/ct)"');
  }
  const currency = costCurrency || 'INR';

  let costExchangeRate = 1;
  if (currency === 'USD') {
    const rowRate = parseImportNumber(row.costExchangeRate, 'Exchange Rate');
    const rate = rowRate ?? defaultExchangeRate;
    if (rate == null || !(rate > 1)) {
      throw new ImportRowError('USD cost needs an exchange rate -- fill the Exchange Rate column or the rate in the import dialog');
    }
    costExchangeRate = rate;
  }

  const targetSaleRate = parseImportNumber(row.targetSaleRate, 'Target Sale Rate');
  if (targetSaleRate != null && targetSaleRate < 0) throw new ImportRowError('Target Sale Rate cannot be negative');
  const targetSaleRateCurrency = targetSaleRate != null
    ? (parseImportCurrency(row.targetSaleRateCurrency) || currency)
    : null;

  // Category: only the two known values are accepted (IMP-09).
  const hasCert = !!(emptyToNull(row.certificateNumber) || emptyToNull(row.certificateType));
  let category: StockCategory = StockCategory.NON_CERTIFIED;
  const catRaw = emptyToNull(row.category);
  if (catRaw) {
    const cat = catRaw.toUpperCase().replace(/[\s-]+/g, '_');
    if (cat === 'CERTIFIED') category = StockCategory.CERTIFIED;
    else if (cat === 'NON_CERTIFIED' || cat === 'NONCERTIFIED') category = StockCategory.NON_CERTIFIED;
    else throw new ImportRowError(`Category "${catRaw}" is not valid -- use CERTIFIED or NON_CERTIFIED`);
  }
  if (hasCert) category = StockCategory.CERTIFIED;

  // Availability: a sale or a memo must go through its own voucher (IMP-07).
  const avail = String(row.availability || '').toUpperCase();
  let initialStatus: StockStatus = StockStatus.AVAILABLE;
  if (avail.includes('SOLD')) {
    throw new ImportRowError('Availability "SOLD": record the sale with a Sale Invoice instead of importing a sold stone');
  } else if (avail.includes('MEMO')) {
    throw new ImportRowError('Availability "On Memo": import as AVAILABLE and issue the memo from the Memo module');
  } else if (avail.includes('HOLD') || avail.includes('RESERVED') || avail.includes('PENDING')) {
    initialStatus = StockStatus.HOLD;
  }

  const registrationDate = parseImportDate(row.registrationDate) || localToday();

  return {
    caratWeight,
    pieceCount,
    costPerCarat,
    totalCost,
    costCurrency: currency,
    costExchangeRate,
    targetSaleRate: targetSaleRate ?? null,
    targetSaleRateCurrency,
    initialStatus,
    category,
    registrationDate,
  };
}

function emptyToNull(value: unknown): string | null {
  if (value == null) return null;
  const str = String(value).trim();
  return str.length > 0 ? str : null;
}

function toUpperOrNull(value: unknown): string | null {
  const str = emptyToNull(value);
  return str ? str.toUpperCase() : null;
}

function toDecimalOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isNaN(value) ? null : value;
  const cleanStr = String(value).replace(/%/g, '').replace(/,/g, '').trim();
  const num = Number(cleanStr);
  return Number.isNaN(num) ? null : num;
}

type PacketWithMedia = {
  media?: Array<{ mediaType: string; filePath: string }>;
  [key: string]: unknown;
};

function mapPacketWithMediaLinks<T extends PacketWithMedia>(packet: T) {
  const photo = packet.media?.find((m) => m.mediaType === 'PHOTO');
  const video = packet.media?.find((m) => m.mediaType === 'VIDEO');
  return {
    ...packet,
    imageLink: photo?.filePath ?? null,
    videoLink: video?.filePath ?? null,
  };
}

function fileNameFromUrl(url: string, fallback: string): string {
  try {
    const pathname = new URL(url).pathname;
    const segment = pathname.split('/').filter(Boolean).pop();
    return segment && segment.length > 0 ? segment.slice(0, 255) : fallback;
  } catch {
    return fallback;
  }
}
