// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Invoice Service Backend
// Properly separates SaleInvoice and PurchaseInvoice tables
// ═══════════════════════════════════════════════════════════════

import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { InvoiceStatus, PaymentStatus, InvoiceType, DebitCreditType, MovementType, StockStatus } from '@prisma/client';
import { generateStockIdNumber } from '../../utils/stock-id-generator';
import { formatVoucherNumber, nextVoucherSequenceNumber } from '../../utils/voucher-number-formatter';
import { getOrCreateDefaultAccount } from '../../utils/default-account-helper';
import { assertDateOpenForPosting, assertExistingVoucherOpen } from '../../utils/fy-guard';
import { resolveBrokerageLedgerId, resolveTradingLedgerId } from './invoice-ledgers';

import {
  altAmount,
  computeInvoiceTotals,
  convertAmount,
  effectiveGstPct,
  extraChargesTotal,
  FOREIGN_STATE_CODE,
  parseExtraCharges,
  resolveTaxRegime,
  round2,
  roundNet,
  type CalcCurrency,
  type TaxRegimeResult,
} from '../../../shared/utils/invoice-calc';

/**
 * Export flags from the form's supply-type choice. When the client does not
 * send one (older screens), an invoice that was saved as an export keeps it.
 */
function supplyTypeFlags(
  supplyType: unknown,
  existing?: { placeOfSupply?: string | null; totalIgst?: unknown } | null,
): { forceExport: boolean; exportWithIgst: boolean } {
  if (supplyType === 'EXPORT_LUT') return { forceExport: true, exportWithIgst: false };
  if (supplyType === 'EXPORT_IGST') return { forceExport: true, exportWithIgst: true };
  if (supplyType === 'AUTO') return { forceExport: false, exportWithIgst: false };
  if (existing && existing.placeOfSupply === FOREIGN_STATE_CODE) {
    return { forceExport: true, exportWithIgst: Number(existing.totalIgst) > 0 };
  }
  return { forceExport: false, exportWithIgst: false };
}

/**
 * Every figure of a document from the one shared calculation the form uses,
 * with each line's GST rate read from its quality's GST history on the
 * invoice date (zero when the tax regime charges no GST).
 */
function computeDocumentTotals(
  itemsData: any[],
  qualities: any[],
  invoiceDate: Date,
  regime: TaxRegimeResult,
  ctx: { addPct: number; lessPct: number; currency: CalcCurrency; exchangeRate: number; extraChargesTotal: number },
) {
  const gstRates = itemsData.map((it) =>
    regime.chargeGst ? effectiveGstPct(qualities.find((q) => q.id === Number(it.qualityId)), invoiceDate) : 0,
  );
  const totals = computeInvoiceTotals(
    itemsData.map((it, i) => ({
      carats: it.carats,
      pieces: it.pieces,
      isPiecesUncounted: it.isPiecesUncounted,
      rate: it.rate,
      discountPct: it.discountPct,
      gstPct: gstRates[i],
    })),
    { ...ctx, isSameState: regime.isSameState },
  );
  return { totals, gstRates };
}

/** Returns and notes that reduce the parent bill's balance (INV-16). */
function isReducingNote(type: string): boolean {
  return type === 'SALE_RETURN' || type === 'PURCHASE_RETURN' || type === 'PURCHASE_DEBIT_NOTE';
}

/** A return / note whose amount has been knocked off against its parent bill. */
function noteIsApplied(note: { jamaAmount?: unknown; netAmount?: unknown }): boolean {
  const net = Number(note.netAmount) || 0;
  return net > 0 && Number(note.jamaAmount) >= net - 0.005;
}

function paymentStatusFor(net: number, settled: number): PaymentStatus {
  if (settled <= 0.005) return PaymentStatus.UNPAID;
  return net - settled <= 0.005 ? PaymentStatus.PAID : PaymentStatus.PARTIAL;
}

function cleanUpper(val: unknown): string | null {
  if (val == null) return null;
  const str = String(val).trim();
  return str.length > 0 ? str.toUpperCase() : null;
}

/**
 * Determines if a given InvoiceType should go into the purchase_invoices table.
 */
function isPurchaseType(type: InvoiceType): boolean {
  return type === 'PURCHASE_INVOICE' || type === 'PURCHASE_RETURN' || type === 'PURCHASE_DEBIT_NOTE';
}

@Injectable()
export class InvoiceService {
  @Inject(PrismaService)
  private readonly prisma!: PrismaService;



  /**
   * Previews the next sequential voucher number without incrementing the DB sequence
   */
  async previewVoucherNumber(companyId: number, financialYearId: number, type: InvoiceType, date: Date = new Date()): Promise<string> {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const fy = await this.prisma.financialYear.findUnique({ where: { id: financialYearId } });

    if (!company || !fy) {
      throw new BadRequestException('Company or Financial Year not found');
    }

    const config = await this.prisma.voucherNumberConfig.findFirst({
      where: { companyId, financialYearId, voucherType: type as any },
    });

    const sequence = await this.prisma.voucherNumberSequence.findFirst({
      where: { companyId, financialYearId, voucherType: type as any },
    });

    const nextNum = (sequence?.currentNumber || 0) + 1;


    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;

    let typeAbbr = 'INV';
    if (type === 'SALE_INVOICE') typeAbbr = 'SI';
    else if (type === 'SALE_RETURN') typeAbbr = 'SR';
    else if (type === 'SALE_DEBIT_NOTE') typeAbbr = 'SDN';
    else if (type === 'PURCHASE_INVOICE') typeAbbr = 'PI';
    else if (type === 'PURCHASE_RETURN') typeAbbr = 'PR';
    else if (type === 'PURCHASE_DEBIT_NOTE') typeAbbr = 'PDN';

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

  /**
   * Generates a running sequence number and voucher string for invoice types
   */
  async generateVoucherNumber(companyId: number, financialYearId: number, type: InvoiceType, date: Date = new Date()): Promise<string> {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const fy = await this.prisma.financialYear.findUnique({ where: { id: financialYearId } });

    if (!company || !fy) {
      throw new BadRequestException('Company or Financial Year not found');
    }

    const config = await this.prisma.voucherNumberConfig.upsert({
      where: {
        companyId_financialYearId_voucherType: {
          companyId,
          financialYearId,
          voucherType: type as any,
        },
      },
      update: {},
      create: {
        companyId,
        financialYearId,
        voucherType: type as any,
        method: 'AUTOMATIC',
        digitLength: 6,
        includeYear: true,
        includeMonth: false,
        resetAnnually: true,
      },
    });

    if (!config) {
      throw new BadRequestException('Voucher configuration not found');
    }

    // 2. Increment running sequence atomically (race-safe via LAST_INSERT_ID)
    const nextNum = await nextVoucherSequenceNumber(this.prisma, companyId, financialYearId, type as any);

    // 3. Format the final string
    const startYear = fy.fromDate.getFullYear();
    const endYear = fy.toDate.getFullYear();
    const yearSuffix = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`;

    let typeAbbr = 'INV';
    if (type === 'SALE_INVOICE') typeAbbr = 'SI';
    else if (type === 'SALE_RETURN') typeAbbr = 'SR';
    else if (type === 'SALE_DEBIT_NOTE') typeAbbr = 'SDN';
    else if (type === 'PURCHASE_INVOICE') typeAbbr = 'PI';
    else if (type === 'PURCHASE_RETURN') typeAbbr = 'PR';
    else if (type === 'PURCHASE_DEBIT_NOTE') typeAbbr = 'PDN';

    return formatVoucherNumber(nextNum, config, yearSuffix, typeAbbr, company.companyCode, date);
  }

  // ─── Helper: Enrich items with stock packet data ──────────────────────────
  private async enrichItemsWithPackets(items: any[]): Promise<any[]> {
    const packetIds: number[] = [];
    for (const item of items) {
      if (item.stockPacketId) packetIds.push(item.stockPacketId);
    }
    if (packetIds.length === 0) return items;

    const packets = await this.prisma.stockPacket.findMany({
      where: { id: { in: packetIds } },
      select: {
        id: true, stockIdNumber: true, shape: true, color: true,
        clarity: true, cut: true, polish: true, symmetry: true,
        certificateNumber: true, certificateType: true,
      },
    });
    const packetMap = new Map(packets.map(p => [p.id, p]));

    return items.map(item => {
      if (item.stockPacketId && packetMap.has(item.stockPacketId)) {
        return { ...item, stockPacket: packetMap.get(item.stockPacketId) };
      }
      return item;
    });
  }

  /**
   * List all Sale or Purchase Invoices
   */
  async list(companyId: number, type: InvoiceType) {
    if (isPurchaseType(type)) {
      // ─── Purchase table ────────────────────────────────
      const invoices = await this.prisma.purchaseInvoice.findMany({
        where: { companyId, invoiceType: type, isDeleted: false },
        orderBy: [{ invoiceDate: 'desc' }, { id: 'desc' }],
        include: {
          supplier: { select: { id: true, accountName: true, gstinNumber: true, panNumber: true, addressLine1: true, addressLine2: true, city: true, stateCode: true, mobile: true, country: true } },
          broker: { select: { id: true, accountName: true } },
          items: { include: { quality: true } },
        },
      });

      // Normalize: map supplier → customer for frontend compatibility
      const result = invoices.map((inv: any) => ({
        ...inv,
        customerId: inv.supplierId,
        customer: inv.supplier,
        items: inv.items,
      }));

      for (const inv of result) {
        inv.items = await this.enrichItemsWithPackets(inv.items);
      }

      return result;
    } else {
      // ─── Sale table ─────────────────────────────────────
      const invoices = await this.prisma.saleInvoice.findMany({
        where: { companyId, invoiceType: type, isDeleted: false },
        orderBy: [{ invoiceDate: 'desc' }, { id: 'desc' }],
        include: {
          customer: { select: { id: true, accountName: true, gstinNumber: true, panNumber: true, addressLine1: true, addressLine2: true, city: true, stateCode: true, mobile: true, country: true } },
          broker: { select: { id: true, accountName: true } },
          items: { include: { quality: true } },
        },
      });

      for (const inv of invoices) {
        (inv as any).items = await this.enrichItemsWithPackets(inv.items);
      }

      return invoices;
    }
  }

  /**
   * Get unique invoice details
   */
  async get(id: number, companyId: number, type?: InvoiceType) {
    // With a type, only a document of exactly that type is returned: the sales
    // page used to open a Sale Return that happened to share the id (INV-17).
    if (type && isPurchaseType(type)) {
      return this.getPurchaseInvoice(id, companyId, type);
    }

    // Try sale table
    const saleInvoice = await this.prisma.saleInvoice.findFirst({
      where: { id, companyId, isDeleted: false, ...(type ? { invoiceType: type } : {}) },
      include: {
        customer: true,
        broker: true,
        items: { include: { quality: true } },
      },
    });

    if (saleInvoice) {
      (saleInvoice as any).items = await this.enrichItemsWithPackets(saleInvoice.items);
      return saleInvoice;
    }

    // A sale-side type that did not match is "not found", not a purchase.
    if (type) throw new BadRequestException('Invoice not found');

    // Fallback: try purchase table
    return this.getPurchaseInvoice(id, companyId);
  }

  private async getPurchaseInvoice(id: number, companyId: number, type?: InvoiceType) {
    const invoice = await this.prisma.purchaseInvoice.findFirst({
      where: { id, companyId, isDeleted: false, ...(type ? { invoiceType: type } : {}) },
      include: {
        supplier: true,
        broker: true,
        items: { include: { quality: true } },
      },
    });
    if (!invoice) throw new BadRequestException('Invoice not found');

    const enrichedItems = await this.enrichItemsWithPackets(invoice.items);

    // Normalize for frontend compatibility
    return {
      ...invoice,
      customerId: invoice.supplierId,
      customer: invoice.supplier,
      customerGstin: invoice.supplierGstin,
      customerStateCode: invoice.supplierStateCode,
      items: enrichedItems,
    };
  }

  /**
   * Creates an invoice (Sale/Purchase) along with ledger postings and stock changes
   */
  async create(companyId: number, data: Record<string, any>) {
    data.financialYearId = (await assertDateOpenForPosting(this.prisma, companyId, data.invoiceDate)).id; // FY-01/FY-02: FY from the invoice date, open + unlocked
    const financialYearId = Number(data.financialYearId);
    const invoiceType = data.invoiceType as InvoiceType;
    const partyId = Number(data.customerId || data.supplierId);
    const brokerId = (data.brokerId !== undefined && data.brokerId !== null && data.brokerId !== '' && data.brokerId !== 'null' && data.brokerId !== 'undefined')
      ? Number(data.brokerId)
      : null;
    const brokeragePct = (data.brokeragePct !== undefined && data.brokeragePct !== null && data.brokeragePct !== '' && data.brokeragePct !== 'null' && data.brokeragePct !== 'undefined')
      ? Number(data.brokeragePct)
      : 0;
    const invoiceDate = new Date(data.invoiceDate);
    const creditDays = Number(data.creditDays) || 0;
    const dueDate = new Date(invoiceDate.getTime() + creditDays * 24 * 60 * 60 * 1000);

    const transactionCurrency: 'USD' | 'INR' = (data.transactionCurrency === 'USD' || data.transactionCurrency === 'INR') ? data.transactionCurrency : 'INR';
    const exchangeRate = Number(data.exchangeRate) > 0 ? Number(data.exchangeRate) : 1;

    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const party = await this.prisma.account.findUnique({ where: { id: partyId } });
    if (!company || !party) throw new BadRequestException('Company or Party account not found');
    // Intra/inter-state from the GSTIN, exports, unregistered suppliers -- the
    // same decision the form makes (INV-04, PUR-01).
    const taxRegime = resolveTaxRegime({
      company,
      party,
      isPurchaseSide: isPurchaseType(invoiceType),
      placeOfSupply: data.placeOfSupply,
      ...supplyTypeFlags(data.supplyType),
    });

    const voucherNumber = await this.generateVoucherNumber(companyId, financialYearId, invoiceType, invoiceDate);
    const billNumber = data.isManualBillNumber && data.billNumber ? data.billNumber : voucherNumber;

    const addPct = Number(data.addPct) || 0;
    const lessPct = Number(data.lessPct) || 0;

    // Every sale-side document -- including returns and debit notes -- belongs
    // to Sales A/c. create() used to route SALE_RETURN and SALE_DEBIT_NOTE to
    // Purchase A/c while update() routed them to Sales A/c, so merely editing a
    // return shifted money between two P&L heads.
    const isSaleSideDocument =
      invoiceType === InvoiceType.SALE_INVOICE ||
      invoiceType === InvoiceType.SALE_RETURN ||
      invoiceType === InvoiceType.SALE_DEBIT_NOTE;
    // The company's own Sales / Purchase ledger, not a generic auto-created one.
    const salesOrPurchaseLedgerId = await resolveTradingLedgerId(this.prisma, companyId, isSaleSideDocument ? 'SALES' : 'PURCHASE');

    const cgstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'CGST Input/Output', 'Duties & Taxes');
    const sgstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'SGST Input/Output', 'Duties & Taxes');
    const igstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'IGST Input/Output', 'Duties & Taxes');

    const isPurchase = isPurchaseType(invoiceType);

    return this.prisma.$transaction(async (tx) => {
      const companyQualities = await tx.quality.findMany({
        where: { companyId, isDeleted: false },
        include: { gstHistory: { orderBy: { applyDate: 'desc' } } },
      });

      const itemsData = Array.isArray(data.items) ? data.items : [];
      const calcCurrency = transactionCurrency as CalcCurrency;
      // Extra charges arrive as a list; older clients only embedded them in the narration.
      const extraChargesList =
        Array.isArray(data.extraCharges) && data.extraCharges.length > 0 ? data.extraCharges : parseExtraCharges(data.narration);
      const totalExtraCharges = extraChargesTotal(extraChargesList, calcCurrency, exchangeRate);
      // Every figure comes from the same function the form uses, so what was
      // shown while typing is what gets saved (INV-01).
      const { totals, gstRates } = computeDocumentTotals(itemsData, companyQualities, invoiceDate, taxRegime, {
        addPct,
        lessPct,
        currency: calcCurrency,
        exchangeRate,
        extraChargesTotal: totalExtraCharges,
      });

      const toBaseCurrency = (v: number) => (calcCurrency === 'USD' ? round2(v * exchangeRate) : round2(v));
      // Landed cost (STK-08): a purchase line's packet cost is its taxable value
      // (after line discount, Add % and Less %) plus its pro-rata share of the
      // extra charges, not the bare rate. GST is excluded (input credit).
      const landedExtras = round2(totals.taxableTotal - totals.lines.reduce((a, l) => a + l.taxable, 0));
      const landedFor = (index: number) => {
        const l = totals.lines[index];
        const share = totals.goodsGross > 0 ? (landedExtras * l.gross) / totals.goodsGross : 0;
        const total = round2(l.taxable + share);
        return { total, perCarat: l.carats > 0 ? total / l.carats : l.rate };
      };
      const landedByRow = new Map<number, number>(totals.lines.map((_l, i) => [i + 1, landedFor(i).perCarat]));
      // Stock cost is persisted three ways: as entered, the currency it was
      // entered in, and the base-currency equivalent. Previously only the raw
      // number was stored, so a USD purchase and an INR purchase were
      // indistinguishable and valuation reports added dollars to rupees.
      const stockCostFields = (perCarat: number, total: number) => ({
        costCurrency: transactionCurrency as any,
        costExchangeRate: exchangeRate,
        costPerCarat: perCarat,
        totalCost: total,
        costPerCaratInr: toBaseCurrency(perCarat),
        totalCostInr: toBaseCurrency(total),
      });

      // Buying more of a packet that already holds stock must ADD to its cost.
      // Carats were incremented while totalCost was overwritten, so 5 ct at 100
      // followed by 3 ct at 120 left an 8 ct packet valued at 360, not 860.
      // Packets created by this very invoice start at zero carats and already
      // carry their full cost, so they keep the plain assignment.
      const mergedPurchaseCost = (packet: any, addCarats: number, rate: number) => {
        const existingCarats = Number(packet.caratWeight || 0);
        if (existingCarats <= 0.0001) return stockCostFields(rate, addCarats * rate);

        const existingInr =
          packet.totalCostInr != null
            ? Number(packet.totalCostInr)
            : Number(packet.totalCost || 0) *
              (packet.costCurrency === 'USD' ? Number(packet.costExchangeRate) || 1 : 1);
        const totalInr = round2(existingInr + toBaseCurrency(addCarats * rate));
        const totalCarats = existingCarats + addCarats;
        const perCaratInr = totalCarats > 0 ? round2(totalInr / totalCarats) : 0;
        // A merged packet can hold stock bought in two currencies, so the
        // blended figure is only meaningful in the base currency.
        return {
          costCurrency: 'INR' as any,
          costExchangeRate: 1,
          costPerCarat: perCaratInr,
          totalCost: totalInr,
          costPerCaratInr: perCaratInr,
          totalCostInr: totalInr,
        };
      };

      const parsedItems = [];

      for (const [index, it] of itemsData.entries()) {
        const line = totals.lines[index];
        const gstPct = gstRates[index];
        const discountPct = Math.min(100, Math.max(0, Number(it.discountPct) || 0));
        const { carats, pieces, rate, gross, cgst, sgst, igst } = line;
        const netVal = line.net;
        const rateAlt = altAmount(rate, calcCurrency, exchangeRate);
        const netAmountAltItem = altAmount(netVal, calcCurrency, exchangeRate);

        let stockPacketId: number | null = null;
        const quality = companyQualities.find((q) => q.id === Number(it.qualityId));
        if (quality && !quality.isService) {
          if (invoiceType === 'PURCHASE_INVOICE') {
            const stockId = it.stockIdNumber?.trim() || (await generateStockIdNumber(tx, companyId));
            let pkt = await tx.stockPacket.findFirst({
              where: { companyId, stockIdNumber: stockId, isDeleted: false }
            });
            if (!pkt) {
              pkt = await tx.stockPacket.create({
                data: {
                  companyId,
                  qualityId: quality.id,
                  stockIdNumber: stockId,
                  category: (it.category as any) || 'NON_CERTIFIED',
                  shape: it.shape || null,
                  color: it.color || null,
                  clarity: cleanUpper(it.clarity),
                  cut: cleanUpper(it.cut),
                  polish: cleanUpper(it.polish),
                  symmetry: cleanUpper(it.symmetry),
                  lengthMm: it.lengthMm != null ? Number(it.lengthMm) : null,
                  widthMm: it.widthMm != null ? Number(it.widthMm) : null,
                  depthMm: it.depthMm != null ? Number(it.depthMm) : null,
                  totalDepthPct: it.totalDepthPct != null ? Number(it.totalDepthPct) : null,
                  tablePct: it.tablePct != null ? Number(it.tablePct) : null,
                  // Extended Diamond Details
                  fluorescenceIntensity: cleanUpper(it.fluorescenceIntensity),
                  fluorescenceColor: cleanUpper(it.fluorescenceColor),
                  rapPricePerCarat: it.rapPricePerCarat != null ? Number(it.rapPricePerCarat) : null,
                  rapDiscountPct: it.rapDiscountPct != null ? Number(it.rapDiscountPct) : null,
                  crownAngle: it.crownAngle != null ? Number(it.crownAngle) : null,
                  crownHeight: it.crownHeight != null ? Number(it.crownHeight) : null,
                  pavilionAngle: it.pavilionAngle != null ? Number(it.pavilionAngle) : null,
                  pavilionDepth: it.pavilionDepth != null ? Number(it.pavilionDepth) : null,
                  girdleMin: cleanUpper(it.girdleMin),
                  girdleMax: cleanUpper(it.girdleMax),
                  girdleCondition: cleanUpper(it.girdleCondition),
                  culetSize: cleanUpper(it.culetSize),
                  culetCondition: cleanUpper(it.culetCondition),
                  heartsAndArrows: cleanUpper(it.heartsAndArrows),
                  eyeClean: cleanUpper(it.eyeClean),
                  shade: cleanUpper(it.shade),
                  milky: cleanUpper(it.milky),
                  treatment: cleanUpper(it.treatment),
                  tinge: cleanUpper(it.tinge),
                  lustre: cleanUpper(it.lustre),
                  tableInclusion: cleanUpper(it.tableInclusion),
                  sideInclusion: cleanUpper(it.sideInclusion),
                  tableOpen: cleanUpper(it.tableOpen),
                  crownOpen: cleanUpper(it.crownOpen),
                  girdleOpen: cleanUpper(it.girdleOpen),
                  origin: cleanUpper(it.origin),
                  certificateUrl: it.certificateUrl || null,
                  webUrl: it.webUrl || null,
                  inscription: it.inscription || null,
                  keyToSymbols: it.keyToSymbols || null,
                  diamondComment: it.diamondComment || null,
                  fancyColor: cleanUpper(it.fancyColor),
                  fancyColorIntensity: cleanUpper(it.fancyColorIntensity),
                  fancyColorOvertone: cleanUpper(it.fancyColorOvertone),
                  availability: cleanUpper(it.availability),
                  city: cleanUpper(it.city),
                  state: cleanUpper(it.state),
                  tradeShow: cleanUpper(it.tradeShow),
                  brand: cleanUpper(it.brand),
                  sellerSpec: it.sellerSpec || null,
                  pairStockNumber: it.pairStockNumber || null,
                  isPairSeparable: cleanUpper(it.isPairSeparable),
                  parcelStones: it.parcelStones || null,
                  reportFilename: it.reportFilename || null,
                  reportIssueDate: it.reportIssueDate || null,
                  labLocation: cleanUpper(it.labLocation),
                  blackInclusion: cleanUpper(it.blackInclusion),
                  whiteInclusion: cleanUpper(it.whiteInclusion),
                  openInclusion: cleanUpper(it.openInclusion),
                  starLength: it.starLength != null ? Number(it.starLength) : null,
                  growthType: cleanUpper(it.growthType),
                  bgm: cleanUpper(it.bgm),
                  certificateType: it.certificateType || null,
                  certificateNumber: it.certificateNumber || null,
                  ...stockCostFields(landedFor(index).perCarat, landedFor(index).total),
                  targetSaleRate: it.targetSaleRate != null && !isNaN(Number(it.targetSaleRate)) ? Number(it.targetSaleRate) : null,
                  caratWeight: 0,
                  pieceCount: 0,
                  currentStatus: StockStatus.AVAILABLE,
                  registrationDate: invoiceDate,
                }
              });

              if (it.imageLink?.trim()) {
                await tx.stockMedia.create({
                  data: {
                    stockPacketId: pkt.id,
                    mediaType: 'PHOTO',
                    filePath: it.imageLink.trim(),
                    fileName: 'photo',
                    sortOrder: 0,
                  }
                });
              }
              if (it.videoLink?.trim()) {
                await tx.stockMedia.create({
                  data: {
                    stockPacketId: pkt.id,
                    mediaType: 'VIDEO',
                    filePath: it.videoLink.trim(),
                    fileName: 'video',
                    sortOrder: 1,
                  }
                });
              }
            } else {
              pkt = await tx.stockPacket.update({
                where: { id: pkt.id },
                data: {
                  qualityId: quality.id,
                  category: (it.category as any) || pkt.category,
                  shape: it.shape !== undefined ? it.shape : pkt.shape,
                  color: it.color !== undefined ? it.color : pkt.color,
                  clarity: it.clarity !== undefined ? cleanUpper(it.clarity) : pkt.clarity,
                  cut: it.cut !== undefined ? cleanUpper(it.cut) : pkt.cut,
                  polish: it.polish !== undefined ? cleanUpper(it.polish) : pkt.polish,
                  symmetry: it.symmetry !== undefined ? cleanUpper(it.symmetry) : pkt.symmetry,
                  lengthMm: it.lengthMm != null ? Number(it.lengthMm) : pkt.lengthMm,
                  widthMm: it.widthMm != null ? Number(it.widthMm) : pkt.widthMm,
                  depthMm: it.depthMm != null ? Number(it.depthMm) : pkt.depthMm,
                  totalDepthPct: it.totalDepthPct != null ? Number(it.totalDepthPct) : pkt.totalDepthPct,
                  tablePct: it.tablePct != null ? Number(it.tablePct) : pkt.tablePct,
                  // Extended Diamond Details
                  fluorescenceIntensity: it.fluorescenceIntensity !== undefined ? cleanUpper(it.fluorescenceIntensity) : pkt.fluorescenceIntensity,
                  fluorescenceColor: it.fluorescenceColor !== undefined ? cleanUpper(it.fluorescenceColor) : pkt.fluorescenceColor,
                  rapPricePerCarat: it.rapPricePerCarat != null ? Number(it.rapPricePerCarat) : pkt.rapPricePerCarat,
                  rapDiscountPct: it.rapDiscountPct != null ? Number(it.rapDiscountPct) : pkt.rapDiscountPct,
                  crownAngle: it.crownAngle != null ? Number(it.crownAngle) : pkt.crownAngle,
                  crownHeight: it.crownHeight != null ? Number(it.crownHeight) : pkt.crownHeight,
                  pavilionAngle: it.pavilionAngle != null ? Number(it.pavilionAngle) : pkt.pavilionAngle,
                  pavilionDepth: it.pavilionDepth != null ? Number(it.pavilionDepth) : pkt.pavilionDepth,
                  girdleMin: it.girdleMin !== undefined ? cleanUpper(it.girdleMin) : pkt.girdleMin,
                  girdleMax: it.girdleMax !== undefined ? cleanUpper(it.girdleMax) : pkt.girdleMax,
                  girdleCondition: it.girdleCondition !== undefined ? cleanUpper(it.girdleCondition) : pkt.girdleCondition,
                  culetSize: it.culetSize !== undefined ? cleanUpper(it.culetSize) : pkt.culetSize,
                  culetCondition: it.culetCondition !== undefined ? cleanUpper(it.culetCondition) : pkt.culetCondition,
                  heartsAndArrows: it.heartsAndArrows !== undefined ? cleanUpper(it.heartsAndArrows) : pkt.heartsAndArrows,
                  eyeClean: it.eyeClean !== undefined ? cleanUpper(it.eyeClean) : pkt.eyeClean,
                  shade: it.shade !== undefined ? cleanUpper(it.shade) : pkt.shade,
                  milky: it.milky !== undefined ? cleanUpper(it.milky) : pkt.milky,
                  treatment: it.treatment !== undefined ? cleanUpper(it.treatment) : pkt.treatment,
                  tinge: it.tinge !== undefined ? cleanUpper(it.tinge) : pkt.tinge,
                  lustre: it.lustre !== undefined ? cleanUpper(it.lustre) : pkt.lustre,
                  tableInclusion: it.tableInclusion !== undefined ? cleanUpper(it.tableInclusion) : pkt.tableInclusion,
                  sideInclusion: it.sideInclusion !== undefined ? cleanUpper(it.sideInclusion) : pkt.sideInclusion,
                  tableOpen: it.tableOpen !== undefined ? cleanUpper(it.tableOpen) : pkt.tableOpen,
                  crownOpen: it.crownOpen !== undefined ? cleanUpper(it.crownOpen) : pkt.crownOpen,
                  girdleOpen: it.girdleOpen !== undefined ? cleanUpper(it.girdleOpen) : pkt.girdleOpen,
                  origin: it.origin !== undefined ? cleanUpper(it.origin) : pkt.origin,
                  certificateUrl: it.certificateUrl !== undefined ? (it.certificateUrl || null) : pkt.certificateUrl,
                  webUrl: it.webUrl !== undefined ? (it.webUrl || null) : pkt.webUrl,
                  inscription: it.inscription !== undefined ? (it.inscription || null) : pkt.inscription,
                  keyToSymbols: it.keyToSymbols !== undefined ? (it.keyToSymbols || null) : pkt.keyToSymbols,
                  diamondComment: it.diamondComment !== undefined ? (it.diamondComment || null) : pkt.diamondComment,
                  fancyColor: it.fancyColor !== undefined ? cleanUpper(it.fancyColor) : pkt.fancyColor,
                  fancyColorIntensity: it.fancyColorIntensity !== undefined ? cleanUpper(it.fancyColorIntensity) : pkt.fancyColorIntensity,
                  fancyColorOvertone: it.fancyColorOvertone !== undefined ? cleanUpper(it.fancyColorOvertone) : pkt.fancyColorOvertone,
                  availability: it.availability !== undefined ? cleanUpper(it.availability) : pkt.availability,
                  city: it.city !== undefined ? cleanUpper(it.city) : pkt.city,
                  state: it.state !== undefined ? cleanUpper(it.state) : pkt.state,
                  tradeShow: it.tradeShow !== undefined ? cleanUpper(it.tradeShow) : pkt.tradeShow,
                  brand: it.brand !== undefined ? cleanUpper(it.brand) : pkt.brand,
                  sellerSpec: it.sellerSpec !== undefined ? (it.sellerSpec || null) : pkt.sellerSpec,
                  pairStockNumber: it.pairStockNumber !== undefined ? (it.pairStockNumber || null) : pkt.pairStockNumber,
                  isPairSeparable: it.isPairSeparable !== undefined ? cleanUpper(it.isPairSeparable) : pkt.isPairSeparable,
                  parcelStones: it.parcelStones !== undefined ? (it.parcelStones || null) : pkt.parcelStones,
                  reportFilename: it.reportFilename !== undefined ? (it.reportFilename || null) : pkt.reportFilename,
                  reportIssueDate: it.reportIssueDate !== undefined ? (it.reportIssueDate || null) : pkt.reportIssueDate,
                  labLocation: it.labLocation !== undefined ? cleanUpper(it.labLocation) : pkt.labLocation,
                  blackInclusion: it.blackInclusion !== undefined ? cleanUpper(it.blackInclusion) : pkt.blackInclusion,
                  whiteInclusion: it.whiteInclusion !== undefined ? cleanUpper(it.whiteInclusion) : pkt.whiteInclusion,
                  openInclusion: it.openInclusion !== undefined ? cleanUpper(it.openInclusion) : pkt.openInclusion,
                  starLength: it.starLength !== undefined ? (it.starLength != null ? Number(it.starLength) : null) : pkt.starLength,
                  growthType: it.growthType !== undefined ? cleanUpper(it.growthType) : pkt.growthType,
                  bgm: it.bgm !== undefined ? cleanUpper(it.bgm) : pkt.bgm,
                  certificateType: it.certificateType !== undefined ? it.certificateType : pkt.certificateType,
                  certificateNumber: it.certificateNumber !== undefined ? it.certificateNumber : pkt.certificateNumber,
                  ...stockCostFields(landedFor(index).perCarat, landedFor(index).total),
                  targetSaleRate: it.targetSaleRate !== undefined ? (it.targetSaleRate != null && !isNaN(Number(it.targetSaleRate)) ? Number(it.targetSaleRate) : null) : pkt.targetSaleRate,
                }
              });
            }
            stockPacketId = pkt.id;
          } else if (it.stockPacketId) {
            stockPacketId = Number(it.stockPacketId);
          } else {
            let pkt = await tx.stockPacket.findFirst({
              where: { companyId, qualityId: quality.id, isDeleted: false }
            });
            if (!pkt) {
              pkt = await tx.stockPacket.create({
                data: {
                  companyId,
                  qualityId: quality.id,
                  stockIdNumber: `PKT-QLY-${quality.id}`,
                  caratWeight: 0,
                  pieceCount: 0,
                  currentStatus: StockStatus.AVAILABLE,
                  registrationDate: invoiceDate,
                }
              });
            }
            stockPacketId = pkt.id;
          }
        }

        parsedItems.push({
          rowNumber: index + 1,
          qualityId: Number(it.qualityId),
          // The quality master's HSN, not whatever the row carried (INV-05).
          hsnNumber: String(quality?.hsnNumber || it.hsnNumber || '7113'),
          carats,
          pieces,
          rate,
          rateAlt,
          targetSaleRate: it.targetSaleRate != null && !isNaN(Number(it.targetSaleRate)) ? Number(it.targetSaleRate) : null,
          // Stored in its own column as well as folded into lessPct: read
          // back from lessPct alone it was indistinguishable from the header
          // less%, so reopening an invoice lost the line discount.
          discountPct,
          lessPct: discountPct + lessPct,
          termsRate: rate,
          grossAmount: gross,
          gstPct,
          cgstAmount: cgst,
          sgstAmount: sgst,
          igstAmount: igst,
          netAmount: netVal,
          netAmountAlt: netAmountAltItem,
          stockPacketId,
        });
      }

      const totalCarats = totals.totalCarats;
      const totalPieces = totals.totalPieces;
      const totalGrossAmount = totals.totalGrossAmount;
      const totalDiscount = totals.totalDiscount;
      const totalCgst = totals.totalCgst;
      const totalSgst = totals.totalSgst;
      const totalIgst = totals.totalIgst;
      const taxableTotal = totals.taxableTotal;
      const taxTotal = totals.taxTotal;

      // ─── TDS & TCS Calculations ─────────────────────────
      let totalTds = 0;
      let tdsSection: string | null = null;
      let tdsRate = 0;

      let totalTcs = 0;
      let tcsSection: string | null = null;
      let tcsRate = 0;

      if (isPurchase) {
        // The invoice form sends its own tick as `tdsApplicable`; it wins over the party default.
        const tdsChoice = data.applyTds ?? data.tdsApplicable;
        const applyTds = tdsChoice === true || (tdsChoice === undefined && (party.tdsApplicable || Number(data.totalTds) > 0));
        if (applyTds) {
          tdsSection = data.tdsSection || party.tdsSection || '194Q';
          tdsRate = data.tdsRate !== undefined && data.tdsRate !== '' ? Number(data.tdsRate) : (Number(party.tdsPct) || (party.panNumber && party.panNumber.trim().length === 10 ? 0.10 : 5.00));
          if (data.totalTds !== undefined && Number(data.totalTds) > 0) {
            totalTds = round2(Number(data.totalTds));
          } else if (tdsRate > 0) {
            totalTds = round2((taxableTotal * tdsRate) / 100);
          }
        }
      } else {
        // The invoice form sends its own tick as `tcsApplicable`; it wins over the party default.
        const tcsChoice = data.applyTcs ?? data.tcsApplicable;
        const applyTcs = tcsChoice === true || (tcsChoice === undefined && (party.tcsApplicable || Number(data.totalTcs) > 0));
        if (applyTcs) {
          tcsSection = data.tcsSection || party.tcsSection || '206C(1H)';
          tcsRate = data.tcsRate !== undefined && data.tcsRate !== '' ? Number(data.tcsRate) : (Number(party.tcsPct) || (party.panNumber && party.panNumber.trim().length === 10 ? 0.10 : 1.00));
          if (data.totalTcs !== undefined && Number(data.totalTcs) > 0) {
            totalTcs = round2(Number(data.totalTcs));
          } else if (tcsRate > 0) {
            const grossForTcs = taxableTotal + taxTotal;
            totalTcs = round2((grossForTcs * tcsRate) / 100);
          }
        }
      }

      const rawNet = isPurchase
        ? round2(taxableTotal + taxTotal - totalTds)
        : round2(taxableTotal + taxTotal + totalTcs);

      // Whole rupees for INR (the GST convention); a USD invoice keeps its cents
      // instead of dumping up to half a dollar into Round-off.
      const netAmount = roundNet(rawNet, calcCurrency);
      const roundOff = round2(netAmount - rawNet);
      const netAmountAlt = altAmount(netAmount, calcCurrency, exchangeRate);

      // 1. Create Invoice Record — branch by type
      let createdInvoice: any;

      if (isPurchase) {
        // ─── Purchase Invoice Table ──────────────────────
        createdInvoice = await tx.purchaseInvoice.create({
          data: {
            companyId,
            financialYearId,
            invoiceType,
            voucherNumber,
            billNumber,
            invoiceDate,
            dueDate,
            status: InvoiceStatus.SAVED,
            paymentStatus: PaymentStatus.UNPAID,
            supplierId: partyId,
            totalTds,
            tdsSection,
            tdsRate,
            supplierGstin: party.gstinNumber,
            supplierStateCode: party.stateCode,
            placeOfSupply: taxRegime.placeOfSupply,
            creditDays,
            brokerId,
            brokeragePct,
            brokerageAmount: brokerId ? round2((taxableTotal * brokeragePct) / 100) : 0,
            totalCarats,
            totalPieces,
            totalGrossAmount,
            totalDiscount,
            totalCgst,
            totalSgst,
            totalIgst,
            roundOff,
            netAmount,
            netAmountAlt,
            outstandingAmount: netAmount,
            transactionCurrency,
            exchangeRate,
            referenceInvoiceId: data.referenceInvoiceId || null,
            referenceBillNumber: data.referenceBillNumber || null,
            narration: data.narration || '',
            items: {
              create: parsedItems,
            },
          },
          include: {
            items: true,
          },
        });
        // Normalize for frontend compatibility
        createdInvoice.customerId = createdInvoice.supplierId;
      } else {
        // ─── Sale Invoice Table ──────────────────────────
        createdInvoice = await tx.saleInvoice.create({
          data: {
            companyId,
            financialYearId,
            invoiceType,
            voucherNumber,
            billNumber,
            invoiceDate,
            dueDate,
            status: InvoiceStatus.SAVED,
            paymentStatus: PaymentStatus.UNPAID,
            customerId: partyId,
            customerGstin: party.gstinNumber,
            customerStateCode: party.stateCode,
            placeOfSupply: taxRegime.placeOfSupply,
            creditDays,
            brokerId,
            brokeragePct,
            brokerageAmount: brokerId ? round2((taxableTotal * brokeragePct) / 100) : 0,
            totalCarats,
            totalPieces,
            totalGrossAmount,
            totalDiscount,
            totalCgst,
            totalSgst,
            totalIgst,
            roundOff,
            netAmount,
            netAmountAlt,
            outstandingAmount: netAmount,
            totalTcs,
            tcsSection,
            tcsRate,
            transactionCurrency,
            exchangeRate,
            referenceInvoiceId: data.referenceInvoiceId || null,
            referenceBillNumber: data.referenceBillNumber || null,
            narration: data.narration || '',
            items: {
              create: parsedItems,
            },
          },
          include: {
            items: true,
          },
        });
      }

      // 2. Create Double-Entry General Ledger Postings
      const isSalesBook = invoiceType === 'SALE_INVOICE' || invoiceType === 'SALE_DEBIT_NOTE';
      const isSalesReturn = invoiceType === 'SALE_RETURN';
      const isPurchaseInvoice = invoiceType === 'PURCHASE_INVOICE';
      const isPurchaseReduction = invoiceType === 'PURCHASE_RETURN' || invoiceType === 'PURCHASE_DEBIT_NOTE';

      let partyDebitCredit: DebitCreditType = DebitCreditType.DEBIT;
      if (isSalesBook) partyDebitCredit = DebitCreditType.DEBIT;
      else if (isSalesReturn) partyDebitCredit = DebitCreditType.CREDIT;
      else if (isPurchaseInvoice) partyDebitCredit = DebitCreditType.CREDIT;
      else if (isPurchaseReduction) partyDebitCredit = DebitCreditType.DEBIT;

      // Compute INR normalized amounts for General Ledger entries (GL is always in INR)
      const toGl = (v: number) => transactionCurrency === 'USD' ? Math.round(v * exchangeRate * 100) / 100 : v;
      const glNetAmount = toGl(netAmount);
      // Tax lines must be converted too — leaving them in transaction currency while
      // the party/revenue lines are in INR unbalances the GL by tax × (rate − 1).
      const glCgst = toGl(totalCgst);
      const glSgst = toGl(totalSgst);
      const glIgst = toGl(totalIgst);
      const glRoundOff = toGl(roundOff);
      const glTds = toGl(totalTds);
      const glTcs = toGl(totalTcs);
      // The revenue leg is derived as the plug figure rather than converted on
      // its own: rounding every leg independently left USD vouchers up to 0.02
      // out of balance, so a trial balance would never tie exactly.
      const glTaxableTotal = isPurchase
        ? round2(glNetAmount + glTds - glCgst - glSgst - glIgst - glRoundOff)
        : round2(glNetAmount - glTcs - glCgst - glSgst - glIgst - glRoundOff);

      // Party Posting
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: partyId,
          voucherDate: invoiceDate,
          debitCreditType: partyDebitCredit,
          amount: glNetAmount,
          originalCurrency: transactionCurrency,
          originalAmount: netAmount,
          exchangeRate: exchangeRate,
          sourceVoucherType: invoiceType as any,
          sourceVoucherId: createdInvoice.id,
          sourceBillNumber: billNumber,
          narration: `Bill No: ${billNumber}`,
        },
      });

      let revenueDebitCredit: DebitCreditType = DebitCreditType.CREDIT;
      if (isSalesBook) revenueDebitCredit = DebitCreditType.CREDIT;
      else if (isSalesReturn) revenueDebitCredit = DebitCreditType.DEBIT;
      else if (isPurchaseInvoice) revenueDebitCredit = DebitCreditType.DEBIT;
      else if (isPurchaseReduction) revenueDebitCredit = DebitCreditType.CREDIT;

      // Revenue / Purchase Expense Posting
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: salesOrPurchaseLedgerId,
          voucherDate: invoiceDate,
          debitCreditType: revenueDebitCredit,
          amount: glTaxableTotal,
          originalCurrency: transactionCurrency,
          originalAmount: taxableTotal,
          exchangeRate: exchangeRate,
          sourceVoucherType: invoiceType as any,
          sourceVoucherId: createdInvoice.id,
          sourceBillNumber: billNumber,
          narration: `${invoiceType} revenue/expense posting`,
        },
      });

      let taxDebitCredit: DebitCreditType = DebitCreditType.CREDIT;
      if (isSalesBook) taxDebitCredit = DebitCreditType.CREDIT;
      else if (isSalesReturn) taxDebitCredit = DebitCreditType.DEBIT;
      else if (isPurchaseInvoice) taxDebitCredit = DebitCreditType.DEBIT;
      else if (isPurchaseReduction) taxDebitCredit = DebitCreditType.CREDIT;

      // A ledger amount is always positive and carries its side separately, so
      // a negative tax total is the same leg on the opposite side. The old
      // `> 0` guard skipped it altogether and left the voucher unbalanced.
      const taxLegSide = (value: number): DebitCreditType =>
        value < 0
          ? (taxDebitCredit === DebitCreditType.DEBIT ? DebitCreditType.CREDIT : DebitCreditType.DEBIT)
          : taxDebitCredit;

      // CGST Posting
      if (Math.abs(totalCgst) > 0.001) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: cgstLedgerId,
            voucherDate: invoiceDate,
            debitCreditType: taxLegSide(totalCgst),
            amount: Math.abs(glCgst),
            originalCurrency: transactionCurrency,
            originalAmount: Math.abs(totalCgst),
            exchangeRate: exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: createdInvoice.id,
            sourceBillNumber: billNumber,
            narration: 'CGST tax entry',
          },
        });
      }

      // SGST Posting
      if (Math.abs(totalSgst) > 0.001) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: sgstLedgerId,
            voucherDate: invoiceDate,
            debitCreditType: taxLegSide(totalSgst),
            amount: Math.abs(glSgst),
            originalCurrency: transactionCurrency,
            originalAmount: Math.abs(totalSgst),
            exchangeRate: exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: createdInvoice.id,
            sourceBillNumber: billNumber,
            narration: 'SGST tax entry',
          },
        });
      }

      // IGST Posting
      if (Math.abs(totalIgst) > 0.001) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: igstLedgerId,
            voucherDate: invoiceDate,
            debitCreditType: taxLegSide(totalIgst),
            amount: Math.abs(glIgst),
            originalCurrency: transactionCurrency,
            originalAmount: Math.abs(totalIgst),
            exchangeRate: exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: createdInvoice.id,
            sourceBillNumber: billNumber,
            narration: 'IGST tax entry',
          },
        });
      }

      // Round Off Posting
      if (Math.abs(roundOff) > 0.001) {
        // Created on the transaction: on this.prisma it survived a rollback,
        // leaving an orphan account behind every failed save.
        const roundOffLedgerId = await getOrCreateDefaultAccount(
          tx as any,
          companyId,
          'Round-off A/c',
          'Indirect Expenses',
          'Expense',
        );
        // Round-off balances the (rounded) party line against the (unrounded)
        // revenue + tax. When the party is debited (sales) a positive round-off is
        // a credit; when the party is credited (purchase) the side flips — the old
        // sales-only rule left every purchase round-off doubling the imbalance.
        const partySignedRoundOff = (partyDebitCredit === DebitCreditType.DEBIT ? 1 : -1) * roundOff;
        const roundOffDc: DebitCreditType = partySignedRoundOff < 0 ? DebitCreditType.DEBIT : DebitCreditType.CREDIT;
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: roundOffLedgerId,
            voucherDate: invoiceDate,
            debitCreditType: roundOffDc,
            amount: Math.abs(glRoundOff),
            originalCurrency: transactionCurrency,
            originalAmount: Math.abs(roundOff),
            exchangeRate: exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: createdInvoice.id,
            sourceBillNumber: billNumber,
            narration: 'Round off adjustment',
          },
        });
      }

      // Brokerage: expense against the broker's account (INV-10).
      await this.postBrokerage(tx, companyId, {
        invoiceType,
        brokerId,
        amount: Number(createdInvoice.brokerageAmount) || 0,
        currency: transactionCurrency,
        exchangeRate,
        invoiceDate,
        sourceVoucherId: createdInvoice.id,
        billNumber,
      });

      // A supplier's price-reduction note lowers the cost of its packets (STK-09).
      if (invoiceType === 'PURCHASE_DEBIT_NOTE') {
        await this.adjustPacketCostForNote(tx, companyId, { ...createdInvoice, invoiceType, items: parsedItems }, 1);
      }

      // A return / note reduces its parent bill's balance (INV-16).
      if (isReducingNote(invoiceType) && createdInvoice.referenceInvoiceId) {
        const applied = await this.applyNoteToParent(tx, companyId, createdInvoice, 1);
        if (applied) {
          const settledNote = isPurchase
            ? await tx.purchaseInvoice.update({
                where: { id: createdInvoice.id },
                data: { jamaAmount: netAmount, outstandingAmount: 0, paymentStatus: PaymentStatus.PAID },
              })
            : await tx.saleInvoice.update({
                where: { id: createdInvoice.id },
                data: { jamaAmount: netAmount, outstandingAmount: 0, paymentStatus: PaymentStatus.PAID },
              });
          createdInvoice.jamaAmount = settledNote.jamaAmount;
          createdInvoice.outstandingAmount = settledNote.outstandingAmount;
          createdInvoice.paymentStatus = settledNote.paymentStatus;
        }
      }

      // TDS Posting for Purchase
      if (isPurchaseInvoice && totalTds > 0) {
        const tdsLedgerName = `TDS Payable - Sec ${tdsSection || '194Q'}`;
        const tdsLedgerId = await getOrCreateDefaultAccount(tx as any, companyId, tdsLedgerName, 'Duties & Taxes', 'LIABILITY');
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: tdsLedgerId,
            voucherDate: invoiceDate,
            debitCreditType: DebitCreditType.CREDIT,
            amount: glTds,
            originalCurrency: transactionCurrency,
            originalAmount: totalTds,
            exchangeRate: exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: createdInvoice.id,
            sourceBillNumber: billNumber,
            narration: `TDS under Sec ${tdsSection || '194Q'} @ ${tdsRate}% for ${billNumber}`,
          },
        });
      }

      // TCS Posting for Sale
      if (isSalesBook && totalTcs > 0) {
        const tcsLedgerName = `TCS Payable - Sec ${tcsSection || '206C(1H)'}`;
        const tcsLedgerId = await getOrCreateDefaultAccount(tx as any, companyId, tcsLedgerName, 'Duties & Taxes', 'LIABILITY');
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: tcsLedgerId,
            voucherDate: invoiceDate,
            debitCreditType: DebitCreditType.CREDIT,
            amount: glTcs,
            originalCurrency: transactionCurrency,
            originalAmount: totalTcs,
            exchangeRate: exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: createdInvoice.id,
            sourceBillNumber: billNumber,
            narration: `TCS under Sec ${tcsSection || '206C(1H)'} @ ${tcsRate}% for ${billNumber}`,
          },
        });
      }

      // 3. Stock Movements (Carat Adjustments)
      const hasStockInward = (invoiceType === 'PURCHASE_INVOICE' || invoiceType === 'SALE_RETURN');
      const isFinancialOnly = (invoiceType === 'SALE_DEBIT_NOTE' || invoiceType === 'PURCHASE_DEBIT_NOTE');

      const itemsToProcess = (createdInvoice.items && createdInvoice.items.length > 0) ? createdInvoice.items : parsedItems;

      if (!isFinancialOnly && itemsToProcess.length > 0) {
        for (const item of itemsToProcess) {
          if (!item.stockPacketId) continue;

          const packet = await tx.stockPacket.findUnique({
            where: { id: item.stockPacketId },
          });

          if (packet) {
            const isSale = invoiceType === 'SALE_INVOICE';
            // A purchase return ships stock back to the supplier, so it reduces the
            // packet just like a sale. Previously only SALE_INVOICE was treated as
            // outward, so PURCHASE_RETURN wrongly *increased* the carat weight.
            const isStockOutward = invoiceType === 'SALE_INVOICE' || invoiceType === 'PURCHASE_RETURN';
            const itemCarats = Number(item.carats);
            const currentCarats = Number(packet.caratWeight || 0);

            // Validate against removing more than is on hand
            if (isStockOutward && itemCarats > currentCarats + 0.0001) {
              throw new BadRequestException(
                `Cannot remove ${itemCarats.toFixed(3)} Cts from packet ${packet.stockIdNumber} — only ${currentCarats.toFixed(3)} Cts available`
              );
            }

            const remainingCarats = isStockOutward ? Math.max(0, currentCarats - itemCarats) : currentCarats + itemCarats;
            const newStatus = isSale
              ? (remainingCarats <= 0.0001 ? StockStatus.SOLD : StockStatus.AVAILABLE)
              : (invoiceType === 'SALE_RETURN'
                ? StockStatus.AVAILABLE
                : (invoiceType === 'PURCHASE_RETURN'
                  // Only a full return closes the packet; a partial one leaves
                  // the balance in stock at its reduced carats / cost (STK-07).
                  ? (remainingCarats <= 0.0001 ? StockStatus.RETURNED : StockStatus.AVAILABLE)
                  : packet.currentStatus));

            // Bug #13 fix: Use consistent pieces value (0 when uncounted, not defaulting to 1)
            const itemPieces = Number(item.pieces) || 0;

            // Record movement history for audit trail
            await tx.stockMovement.create({
              data: {
                stockPacketId: packet.id,
                movementDate: invoiceDate,
                movementType: invoiceType === 'SALE_RETURN'
                  ? MovementType.SALES_RETURN
                  : (invoiceType === 'PURCHASE_RETURN'
                    ? MovementType.PURCHASE_RETURN
                    : (hasStockInward ? MovementType.PURCHASE : MovementType.SALES)),
                previousStatus: packet.currentStatus,
                newStatus: newStatus,
                carats: itemCarats,
                pieces: itemPieces,
                sourceVoucherType: invoiceType as any,
                sourceVoucherId: createdInvoice.id,
                remarks: isSale
                  ? (remainingCarats > 0.0001
                    ? `Sold ${itemCarats.toFixed(3)} Cts out of ${currentCarats.toFixed(3)} Total Cts (${remainingCarats.toFixed(3)} Cts remaining in vault) — Ref: ${billNumber}`
                    : `Full sale of ${itemCarats.toFixed(3)} Cts — Ref: ${billNumber}`)
                  : `Invoice ref: ${billNumber}`,
              },
            });

            // Update single packet carats & status
            await tx.stockPacket.update({
              where: { id: packet.id },
              data: {
                caratWeight: hasStockInward
                  ? { increment: itemCarats }
                  : remainingCarats,
                pieceCount: hasStockInward
                  ? { increment: itemPieces }
                  : Math.max(0, (packet.pieceCount || 0) - itemPieces),
                ...(invoiceType === 'PURCHASE_INVOICE'
                  ? mergedPurchaseCost(packet, itemCarats, landedByRow.get(Number(item.rowNumber)) ?? Number(item.rate))
                  : {
                    totalCost: remainingCarats * Number(packet.costPerCarat || 0),
                    // Keep the base-currency mirror in step with the residual.
                    totalCostInr: round2(
                      remainingCarats * Number(packet.costPerCaratInr ?? packet.costPerCarat ?? 0),
                    ),
                  }),
                currentStatus: newStatus,
              },
            });
          }
        }
      }

      // Log exchange rate if non-default rate or transaction in USD
      if (transactionCurrency === 'USD') {
        await tx.exchangeRateLog.create({
          data: {
            companyId,
            rateDate: invoiceDate,
            fromCurrency: 'USD',
            toCurrency: 'INR',
            exchangeRate,
            source: 'TRANSACTION',
            sourceVoucherType: invoiceType,
            sourceVoucherId: createdInvoice.id,
            remarks: `Auto-logged from ${invoiceType} #${billNumber}`,
          },
        });
      }

      return createdInvoice;
    });
  }

  /**
   * Knock a return / note off its parent bill (direction 1) or give it back
   * (direction −1). The note's full amount, converted into the parent's
   * currency, is moved through the parent's jama so outstanding stays
   * net − jama -- the same rule cash/bank settlement uses. Returns false when
   * the parent bill no longer exists.
   */
  /**
   * STK-09: a supplier credit (purchase debit note) is a price reduction, so the
   * cost of the packets it refers to falls by the note's taxable value. Lines
   * naming a packet reduce that packet; a note with no packet lines is spread
   * over its parent bill's packets pro rata by line value. direction -1 undoes
   * an earlier application (edit / delete). Cost is kept in INR from then on.
   */
  private async adjustPacketCostForNote(tx: any, companyId: number, note: any, direction: 1 | -1): Promise<void> {
    const rate = note.transactionCurrency === 'USD' ? Number(note.exchangeRate) || 1 : 1;
    const taxableInr = (it: any) =>
      round2(
        (Number(it.netAmount || 0) - Number(it.cgstAmount || 0) - Number(it.sgstAmount || 0) - Number(it.igstAmount || 0)) * rate,
      );
    const items: any[] = Array.isArray(note.items) ? note.items : [];
    const shares = new Map<number, number>();
    const add = (packetId: number, amount: number) => shares.set(packetId, round2((shares.get(packetId) || 0) + amount));

    for (const it of items) {
      if (it.stockPacketId) add(Number(it.stockPacketId), taxableInr(it));
    }
    if (shares.size === 0 && note.referenceInvoiceId) {
      const parent = await tx.purchaseInvoice.findFirst({
        where: { id: Number(note.referenceInvoiceId), companyId },
        include: { items: true },
      });
      const parentLines: any[] = (parent?.items || []).filter((p: any) => p.stockPacketId);
      const basis = parentLines.reduce((a, p) => a + Number(p.grossAmount || 0), 0);
      const total = round2(items.reduce((a, it) => a + taxableInr(it), 0));
      if (basis > 0) {
        for (const p of parentLines) add(Number(p.stockPacketId), round2((total * Number(p.grossAmount || 0)) / basis));
      }
    }

    for (const [packetId, amount] of shares) {
      const packet = await tx.stockPacket.findFirst({ where: { id: packetId, companyId, isDeleted: false } });
      if (!packet) continue;
      const currentInr =
        packet.totalCostInr != null
          ? Number(packet.totalCostInr)
          : Number(packet.totalCost || 0) * (packet.costCurrency === 'USD' ? Number(packet.costExchangeRate) || 1 : 1);
      const nextInr = Math.max(0, round2(currentInr - direction * amount));
      const carats = Number(packet.caratWeight || 0);
      const perCarat = carats > 0 ? round2(nextInr / carats) : Number(packet.costPerCaratInr ?? 0);
      await tx.stockPacket.update({
        where: { id: packetId },
        data: {
          costCurrency: 'INR' as any,
          costExchangeRate: 1,
          costPerCarat: perCarat,
          totalCost: nextInr,
          costPerCaratInr: perCarat,
          totalCostInr: nextInr,
        },
      });
    }
  }

  private async applyNoteToParent(tx: any, companyId: number, note: any, direction: 1 | -1): Promise<boolean> {
    const parentId = Number(note.referenceInvoiceId);
    if (!parentId) return false;
    const purchaseSide = isPurchaseType(note.invoiceType as InvoiceType);
    const table = purchaseSide ? tx.purchaseInvoice : tx.saleInvoice;
    const parent = await table.findFirst({
      where: {
        id: parentId,
        companyId,
        isDeleted: false,
        invoiceType: purchaseSide ? InvoiceType.PURCHASE_INVOICE : InvoiceType.SALE_INVOICE,
      },
    });
    if (!parent) return false;

    const noteCurrency: CalcCurrency = note.transactionCurrency === 'USD' ? 'USD' : 'INR';
    const parentCurrency: CalcCurrency = parent.transactionCurrency === 'USD' ? 'USD' : 'INR';
    // A dollar note converts at its own rate; a rupee note against a dollar
    // bill has no meaningful rate of its own, so the bill's rate is used.
    const rate = noteCurrency === 'USD' ? Number(note.exchangeRate) || 1 : Number(parent.exchangeRate) || 1;
    const amount = convertAmount(Number(note.netAmount) || 0, noteCurrency, parentCurrency, rate);

    const parentNet = Number(parent.netAmount) || 0;
    const nextJama = Math.max(0, round2((Number(parent.jamaAmount) || 0) + direction * amount));
    const nextOutstanding = Math.max(0, round2(parentNet - nextJama));
    await table.update({
      where: { id: parent.id },
      data: { jamaAmount: nextJama, outstandingAmount: nextOutstanding, paymentStatus: paymentStatusFor(parentNet, nextJama) },
    });
    return true;
  }

  /**
   * Post brokerage (INV-10): Dr Brokerage expense / Cr broker for a bill or
   * debit note, the reverse for a return or reducing note. Entries carry the
   * invoice as their source so edit and delete clear them with the rest.
   */
  private async postBrokerage(
    tx: any,
    companyId: number,
    args: {
      invoiceType: InvoiceType;
      brokerId: number | null;
      amount: number;
      currency: 'USD' | 'INR';
      exchangeRate: number;
      invoiceDate: Date;
      sourceVoucherId: number;
      billNumber: string;
    },
  ): Promise<void> {
    if (!args.brokerId || !(args.amount > 0.005)) return;
    const expenseLedgerId = await resolveBrokerageLedgerId(tx, companyId);
    const glAmount = args.currency === 'USD' ? round2(args.amount * args.exchangeRate) : round2(args.amount);
    const reduces = isReducingNote(args.invoiceType);
    const legs: Array<{ accountId: number; side: DebitCreditType }> = [
      { accountId: expenseLedgerId, side: reduces ? DebitCreditType.CREDIT : DebitCreditType.DEBIT },
      { accountId: args.brokerId, side: reduces ? DebitCreditType.DEBIT : DebitCreditType.CREDIT },
    ];
    for (const leg of legs) {
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: leg.accountId,
          voucherDate: args.invoiceDate,
          debitCreditType: leg.side,
          amount: glAmount,
          originalCurrency: args.currency,
          originalAmount: round2(args.amount),
          exchangeRate: args.exchangeRate,
          sourceVoucherType: args.invoiceType as any,
          sourceVoucherId: args.sourceVoucherId,
          sourceBillNumber: args.billNumber,
          narration: `Brokerage on ${args.billNumber}`,
        },
      });
    }
  }

  /**
   * Stones out on an open memo (Jhanghad), with the memo party, so a sale
   * invoice to that party can pick them (INV-21).
   */
  async listMemoHolds(companyId: number) {
    const memos = await this.prisma.challanVoucher.findMany({
      where: {
        companyId,
        isDeleted: false,
        purpose: 'TRADING_JHANGHAD',
        status: { notIn: ['RETURNED', 'CLOSED', 'CANCELLED', 'CONVERTED'] },
      },
      select: {
        partyId: true,
        voucherNumber: true,
        items: { select: { stockPacketId: true } },
      },
    });
    const holds: Array<{ stockPacketId: number; partyId: number; memoNumber: string }> = [];
    for (const memo of memos) {
      for (const item of memo.items) {
        if (item.stockPacketId) {
          holds.push({ stockPacketId: item.stockPacketId, partyId: memo.partyId, memoNumber: memo.voucherNumber });
        }
      }
    }
    return holds;
  }

  /**
   * Delete an Invoice (Soft delete with ledger & stock reversal)
   * Bug #1 fix: Uses stockPacketId instead of qualityId for stock reversal
   * Bug #5 fix: Uses invoiceType to determine table, avoiding ID collision
   */
  async delete(id: number, companyId: number, invoiceTypeHint?: string) {
    await assertExistingVoucherOpen(this.prisma, companyId, 'invoice', id, undefined, invoiceTypeHint); // FY-02
    // Determine which table to search based on type hint, or try both
    let invoice: any = null;
    let isPurchase = false;

    if (invoiceTypeHint && isPurchaseType(invoiceTypeHint as InvoiceType)) {
      invoice = await this.prisma.purchaseInvoice.findFirst({
        where: { id, companyId, isDeleted: false, invoiceType: invoiceTypeHint as InvoiceType },
        include: { items: true },
      });
      isPurchase = true;
    } else if (invoiceTypeHint) {
      invoice = await this.prisma.saleInvoice.findFirst({
        where: { id, companyId, isDeleted: false, invoiceType: invoiceTypeHint as InvoiceType },
        include: { items: true },
      });
    }

    // Fallback: try both tables only when no type was given (a typed request
    // must not delete a different document that shares the id).
    if (!invoice && !invoiceTypeHint) {
      invoice = await this.prisma.saleInvoice.findFirst({
        where: { id, companyId, isDeleted: false },
        include: { items: true },
      });
      isPurchase = false;
      if (!invoice) {
        invoice = await this.prisma.purchaseInvoice.findFirst({
          where: { id, companyId, isDeleted: false },
          include: { items: true },
        });
        isPurchase = true;
      }
    }

    if (!invoice) throw new BadRequestException('Invoice not found');

    const hasStockOutward = (invoice.invoiceType === 'SALE_INVOICE' || invoice.invoiceType === 'PURCHASE_RETURN');
    const isFinancialOnly = (invoice.invoiceType === 'SALE_DEBIT_NOTE' || invoice.invoiceType === 'PURCHASE_DEBIT_NOTE');

    // A bill with live returns / notes against it cannot go: their knock-off
    // would be left pointing at a deleted bill.
    if (invoice.invoiceType === 'SALE_INVOICE' || invoice.invoiceType === 'PURCHASE_INVOICE') {
      const linkedWhere = { companyId, referenceInvoiceId: id, isDeleted: false };
      const linked: Array<{ voucherNumber: string }> = isPurchase
        ? await this.prisma.purchaseInvoice.findMany({ where: linkedWhere, select: { voucherNumber: true } })
        : await this.prisma.saleInvoice.findMany({ where: linkedWhere, select: { voucherNumber: true } });
      if (linked.length > 0) {
        throw new BadRequestException(
          `Cannot delete ${invoice.voucherNumber}: delete its linked returns/notes first (${linked.map((l) => l.voucherNumber).join(', ')})`,
        );
      }
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Soft-delete the invoice header. The row and its number are kept and
      // marked CANCELLED so the series has no unexplained gap and GSTR-1 can
      // report it as a cancelled document (INV-18).
      if (isPurchase) {
        await tx.purchaseInvoice.update({
          where: { id },
          data: { isDeleted: true, deletedAt: new Date(), status: InvoiceStatus.CANCELLED },
        });
      } else {
        await tx.saleInvoice.update({
          where: { id },
          data: { isDeleted: true, deletedAt: new Date(), status: InvoiceStatus.CANCELLED },
        });
      }

      if (invoice.invoiceType === 'PURCHASE_DEBIT_NOTE') {
        await this.adjustPacketCostForNote(tx, companyId, invoice, -1);
      }

      // A return / note gives its amount back to the parent bill (INV-16).
      if (isReducingNote(invoice.invoiceType) && invoice.referenceInvoiceId && noteIsApplied(invoice)) {
        await this.applyNoteToParent(tx, companyId, invoice, -1);
      }

      // 2. Remove all related general ledger entries
      await tx.generalLedgerEntry.deleteMany({
        where: {
          companyId,
          sourceVoucherType: invoice.invoiceType as any,
          sourceVoucherId: id,
        },
      });

      // 3. Reverse stock counts and remove movements
      if (!isFinancialOnly) {
        for (const item of invoice.items) {
          const quality = await tx.quality.findUnique({ where: { id: item.qualityId } });
          if (quality?.isService) continue;

          // Bug #1 fix: Use stockPacketId (exact) instead of qualityId (ambiguous)
          if (!item.stockPacketId) continue;
          const packet = await tx.stockPacket.findUnique({
            where: { id: item.stockPacketId },
          });

          if (packet && !packet.isDeleted) {
            const currentCarats = Number(packet.caratWeight || 0);
            const itemCarats = Number(item.carats || 0);
            const restoredCarats = hasStockOutward
              ? currentCarats + itemCarats
              : Math.max(0, currentCarats - itemCarats);

            const shouldDeletePacket = !hasStockOutward && restoredCarats <= 0.0001;

            await tx.stockPacket.update({
              where: { id: packet.id },
              data: {
                caratWeight: restoredCarats,
                pieceCount: hasStockOutward
                  ? { increment: item.pieces || 0 }
                  : { decrement: item.pieces || 0 },
                // Restore to AVAILABLE when reversing a sale/purchase-return
                currentStatus: hasStockOutward ? StockStatus.AVAILABLE : undefined,
                isDeleted: shouldDeletePacket ? true : undefined,
                deletedAt: shouldDeletePacket ? new Date() : undefined,
              },
            });
          }
        }

        // Delete stock movement records
        await tx.stockMovement.deleteMany({
          where: {
            sourceVoucherType: invoice.invoiceType as any,
            sourceVoucherId: id,
          },
        });
      }

      return { success: true };
    });
  }

  /**
   * Update an Invoice — deletes old postings & stock movements, re-creates with new data
   * Bug #2 fix: Uses stockPacketId instead of qualityId for stock reversal
   * Bug #3 fix: Checks remaining carats for partial vs full sale status
   * Bug #4 fix: Removes unreliable skipWeight heuristic, uses explicit carat math
   * Bug #6 fix: Uses invoiceType to determine correct table, avoiding ID collision
   */
  async update(id: number, companyId: number, data: Record<string, any>) {
    await assertExistingVoucherOpen(this.prisma, companyId, 'invoice', id, data.invoiceDate, data.invoiceType); // FY-02
    // Bug #6 fix: Determine which table using invoiceType from data
    const hintType = data.invoiceType as string | undefined;
    let existing: any = null;
    let existingIsPurchase = false;

    if (hintType && isPurchaseType(hintType as InvoiceType)) {
      existing = await this.prisma.purchaseInvoice.findFirst({
        where: { id, companyId, isDeleted: false },
        include: { items: true },
      });
      existingIsPurchase = true;
    } else if (hintType) {
      existing = await this.prisma.saleInvoice.findFirst({
        where: { id, companyId, isDeleted: false },
        include: { items: true },
      });
    }

    // Fallback: try both tables
    if (!existing) {
      existing = await this.prisma.saleInvoice.findFirst({
        where: { id, companyId, isDeleted: false },
        include: { items: true },
      });
      existingIsPurchase = false;
      if (!existing) {
        existing = await this.prisma.purchaseInvoice.findFirst({
          where: { id, companyId, isDeleted: false },
          include: { items: true },
        });
        existingIsPurchase = true;
      }
    }

    if (!existing) throw new BadRequestException('Invoice not found');

    const invoiceType = existing.invoiceType as InvoiceType;
    const partyId = Number(data.customerId);
    const brokerId = data.brokerId ? Number(data.brokerId) : null;
    const invoiceDate = new Date(data.invoiceDate);
    const creditDays = Number(data.creditDays) || 0;
    const dueDate = new Date(invoiceDate.getTime() + creditDays * 24 * 60 * 60 * 1000);
    // GL must be posted in INR. Editing a USD invoice previously rewrote every GL
    // line with raw USD magnitudes; carry the currency/rate through, defaulting to
    // whatever the invoice was originally saved with.
    const transactionCurrency: 'USD' | 'INR' =
      (data.transactionCurrency === 'USD' || data.transactionCurrency === 'INR')
        ? data.transactionCurrency
        : (((existing as any).transactionCurrency === 'USD') ? 'USD' : 'INR');
    const exchangeRate = Number(data.exchangeRate) > 0
      ? Number(data.exchangeRate)
      : (Number((existing as any).exchangeRate) > 0 ? Number((existing as any).exchangeRate) : 1);
    const toGl = (v: number) => transactionCurrency === 'USD' ? Math.round(v * exchangeRate * 100) / 100 : v;
    const addPct = Number(data.addPct) || 0;
    const lessPct = Number(data.lessPct) || 0;

    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    const party = await this.prisma.account.findUnique({ where: { id: partyId } });
    if (!company || !party) throw new BadRequestException('Company or Party account not found');
    const taxRegime = resolveTaxRegime({
      company,
      party,
      isPurchaseSide: isPurchaseType(invoiceType),
      placeOfSupply: data.placeOfSupply,
      ...supplyTypeFlags(data.supplyType, existing),
    });

    const billNumber = data.isManualBillNumber && data.billNumber ? data.billNumber : existing.voucherNumber;

    const salesOrPurchaseLedgerId = await resolveTradingLedgerId(
      this.prisma,
      companyId,
      invoiceType === 'SALE_INVOICE' || invoiceType === 'SALE_DEBIT_NOTE' || invoiceType === 'SALE_RETURN' ? 'SALES' : 'PURCHASE',
    );

    const cgstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'CGST Input/Output', 'Duties & Taxes');
    const sgstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'SGST Input/Output', 'Duties & Taxes');
    const igstLedgerId = await getOrCreateDefaultAccount(this.prisma, companyId, 'IGST Input/Output', 'Duties & Taxes');

    return this.prisma.$transaction(async (tx) => {
      const companyQualities = await tx.quality.findMany({
        where: { companyId, isDeleted: false },
        include: { gstHistory: { orderBy: { applyDate: 'desc' } } },
      });

      const itemsData = Array.isArray(data.items) ? data.items : [];
      const calcCurrency = transactionCurrency as CalcCurrency;
      // Extra charges arrive as a list; older clients only embedded them in the narration.
      const extraChargesList =
        Array.isArray(data.extraCharges) && data.extraCharges.length > 0 ? data.extraCharges : parseExtraCharges(data.narration);
      const totalExtraCharges = extraChargesTotal(extraChargesList, calcCurrency, exchangeRate);
      // Every figure comes from the same function the form uses, so what was
      // shown while typing is what gets saved (INV-01).
      const { totals, gstRates } = computeDocumentTotals(itemsData, companyQualities, invoiceDate, taxRegime, {
        addPct,
        lessPct,
        currency: calcCurrency,
        exchangeRate,
        extraChargesTotal: totalExtraCharges,
      });

      const toBaseCurrency = (v: number) => (calcCurrency === 'USD' ? round2(v * exchangeRate) : round2(v));
      // Landed cost (STK-08): a purchase line's packet cost is its taxable value
      // (after line discount, Add % and Less %) plus its pro-rata share of the
      // extra charges, not the bare rate. GST is excluded (input credit).
      const landedExtras = round2(totals.taxableTotal - totals.lines.reduce((a, l) => a + l.taxable, 0));
      const landedFor = (index: number) => {
        const l = totals.lines[index];
        const share = totals.goodsGross > 0 ? (landedExtras * l.gross) / totals.goodsGross : 0;
        const total = round2(l.taxable + share);
        return { total, perCarat: l.carats > 0 ? total / l.carats : l.rate };
      };
      const landedByRow = new Map<number, number>(totals.lines.map((_l, i) => [i + 1, landedFor(i).perCarat]));
      // Stock cost is persisted three ways: as entered, the currency it was
      // entered in, and the base-currency equivalent. Previously only the raw
      // number was stored, so a USD purchase and an INR purchase were
      // indistinguishable and valuation reports added dollars to rupees.
      const stockCostFields = (perCarat: number, total: number) => ({
        costCurrency: transactionCurrency as any,
        costExchangeRate: exchangeRate,
        costPerCarat: perCarat,
        totalCost: total,
        costPerCaratInr: toBaseCurrency(perCarat),
        totalCostInr: toBaseCurrency(total),
      });

      // Buying more of a packet that already holds stock must ADD to its cost.
      // Carats were incremented while totalCost was overwritten, so 5 ct at 100
      // followed by 3 ct at 120 left an 8 ct packet valued at 360, not 860.
      // Packets created by this very invoice start at zero carats and already
      // carry their full cost, so they keep the plain assignment.
      const mergedPurchaseCost = (packet: any, addCarats: number, rate: number) => {
        const existingCarats = Number(packet.caratWeight || 0);
        if (existingCarats <= 0.0001) return stockCostFields(rate, addCarats * rate);

        const existingInr =
          packet.totalCostInr != null
            ? Number(packet.totalCostInr)
            : Number(packet.totalCost || 0) *
              (packet.costCurrency === 'USD' ? Number(packet.costExchangeRate) || 1 : 1);
        const totalInr = round2(existingInr + toBaseCurrency(addCarats * rate));
        const totalCarats = existingCarats + addCarats;
        const perCaratInr = totalCarats > 0 ? round2(totalInr / totalCarats) : 0;
        // A merged packet can hold stock bought in two currencies, so the
        // blended figure is only meaningful in the base currency.
        return {
          costCurrency: 'INR' as any,
          costExchangeRate: 1,
          costPerCarat: perCaratInr,
          totalCost: totalInr,
          costPerCaratInr: perCaratInr,
          totalCostInr: totalInr,
        };
      };

      const parsedItems = [];

      for (const [index, it] of itemsData.entries()) {
        const line = totals.lines[index];
        const gstPct = gstRates[index];
        const discountPct = Math.min(100, Math.max(0, Number(it.discountPct) || 0));
        const { carats, pieces, rate, gross, cgst, sgst, igst } = line;
        const netVal = line.net;
        const rateAlt = altAmount(rate, calcCurrency, exchangeRate);
        const netAmountAltItem = altAmount(netVal, calcCurrency, exchangeRate);

        let stockPacketId: number | null = null;
        const quality = companyQualities.find((q) => q.id === Number(it.qualityId));
        if (quality && !quality.isService) {
          if (invoiceType === 'PURCHASE_INVOICE') {
            const stockId = it.stockIdNumber?.trim() || (await generateStockIdNumber(tx, companyId));
            let pkt = await tx.stockPacket.findFirst({
              where: { companyId, stockIdNumber: stockId, isDeleted: false }
            });
            if (!pkt) {
              pkt = await tx.stockPacket.create({
                data: {
                  companyId,
                  qualityId: quality.id,
                  stockIdNumber: stockId,
                  category: (it.category as any) || 'NON_CERTIFIED',
                  shape: it.shape || null,
                  color: it.color || null,
                  clarity: cleanUpper(it.clarity),
                  cut: cleanUpper(it.cut),
                  polish: cleanUpper(it.polish),
                  symmetry: cleanUpper(it.symmetry),
                  lengthMm: it.lengthMm != null ? Number(it.lengthMm) : null,
                  widthMm: it.widthMm != null ? Number(it.widthMm) : null,
                  depthMm: it.depthMm != null ? Number(it.depthMm) : null,
                  totalDepthPct: it.totalDepthPct != null ? Number(it.totalDepthPct) : null,
                  tablePct: it.tablePct != null ? Number(it.tablePct) : null,
                  // Extended Diamond Details
                  fluorescenceIntensity: cleanUpper(it.fluorescenceIntensity),
                  fluorescenceColor: cleanUpper(it.fluorescenceColor),
                  rapPricePerCarat: it.rapPricePerCarat != null ? Number(it.rapPricePerCarat) : null,
                  rapDiscountPct: it.rapDiscountPct != null ? Number(it.rapDiscountPct) : null,
                  crownAngle: it.crownAngle != null ? Number(it.crownAngle) : null,
                  crownHeight: it.crownHeight != null ? Number(it.crownHeight) : null,
                  pavilionAngle: it.pavilionAngle != null ? Number(it.pavilionAngle) : null,
                  pavilionDepth: it.pavilionDepth != null ? Number(it.pavilionDepth) : null,
                  girdleMin: cleanUpper(it.girdleMin),
                  girdleMax: cleanUpper(it.girdleMax),
                  girdleCondition: cleanUpper(it.girdleCondition),
                  culetSize: cleanUpper(it.culetSize),
                  culetCondition: cleanUpper(it.culetCondition),
                  heartsAndArrows: cleanUpper(it.heartsAndArrows),
                  eyeClean: cleanUpper(it.eyeClean),
                  shade: cleanUpper(it.shade),
                  milky: cleanUpper(it.milky),
                  treatment: cleanUpper(it.treatment),
                  tinge: cleanUpper(it.tinge),
                  lustre: cleanUpper(it.lustre),
                  tableInclusion: cleanUpper(it.tableInclusion),
                  sideInclusion: cleanUpper(it.sideInclusion),
                  tableOpen: cleanUpper(it.tableOpen),
                  crownOpen: cleanUpper(it.crownOpen),
                  girdleOpen: cleanUpper(it.girdleOpen),
                  origin: cleanUpper(it.origin),
                  certificateUrl: it.certificateUrl || null,
                  webUrl: it.webUrl || null,
                  inscription: it.inscription || null,
                  keyToSymbols: it.keyToSymbols || null,
                  diamondComment: it.diamondComment || null,
                  fancyColor: cleanUpper(it.fancyColor),
                  fancyColorIntensity: cleanUpper(it.fancyColorIntensity),
                  fancyColorOvertone: cleanUpper(it.fancyColorOvertone),
                  availability: cleanUpper(it.availability),
                  city: cleanUpper(it.city),
                  state: cleanUpper(it.state),
                  tradeShow: cleanUpper(it.tradeShow),
                  brand: cleanUpper(it.brand),
                  sellerSpec: it.sellerSpec || null,
                  pairStockNumber: it.pairStockNumber || null,
                  isPairSeparable: cleanUpper(it.isPairSeparable),
                  parcelStones: it.parcelStones || null,
                  reportFilename: it.reportFilename || null,
                  reportIssueDate: it.reportIssueDate || null,
                  labLocation: cleanUpper(it.labLocation),
                  blackInclusion: cleanUpper(it.blackInclusion),
                  whiteInclusion: cleanUpper(it.whiteInclusion),
                  openInclusion: cleanUpper(it.openInclusion),
                  starLength: it.starLength != null ? Number(it.starLength) : null,
                  growthType: cleanUpper(it.growthType),
                  bgm: cleanUpper(it.bgm),
                  certificateType: it.certificateType || null,
                  certificateNumber: it.certificateNumber || null,
                  ...stockCostFields(landedFor(index).perCarat, landedFor(index).total),
                  caratWeight: 0,
                  pieceCount: 0,
                  currentStatus: StockStatus.AVAILABLE,
                  registrationDate: invoiceDate,
                }
              });

              if (it.imageLink?.trim()) {
                await tx.stockMedia.create({
                  data: {
                    stockPacketId: pkt.id,
                    mediaType: 'PHOTO',
                    filePath: it.imageLink.trim(),
                    fileName: 'photo',
                    sortOrder: 0,
                  }
                });
              }
              if (it.videoLink?.trim()) {
                await tx.stockMedia.create({
                  data: {
                    stockPacketId: pkt.id,
                    mediaType: 'VIDEO',
                    filePath: it.videoLink.trim(),
                    fileName: 'video',
                    sortOrder: 1,
                  }
                });
              }
            } else {
              pkt = await tx.stockPacket.update({
                where: { id: pkt.id },
                data: {
                  qualityId: quality.id,
                  category: (it.category as any) || pkt.category,
                  shape: it.shape !== undefined ? it.shape : pkt.shape,
                  color: it.color !== undefined ? it.color : pkt.color,
                  clarity: it.clarity !== undefined ? cleanUpper(it.clarity) : pkt.clarity,
                  cut: it.cut !== undefined ? cleanUpper(it.cut) : pkt.cut,
                  polish: it.polish !== undefined ? cleanUpper(it.polish) : pkt.polish,
                  symmetry: it.symmetry !== undefined ? cleanUpper(it.symmetry) : pkt.symmetry,
                  lengthMm: it.lengthMm != null ? Number(it.lengthMm) : pkt.lengthMm,
                  widthMm: it.widthMm != null ? Number(it.widthMm) : pkt.widthMm,
                  depthMm: it.depthMm != null ? Number(it.depthMm) : pkt.depthMm,
                  totalDepthPct: it.totalDepthPct != null ? Number(it.totalDepthPct) : pkt.totalDepthPct,
                  tablePct: it.tablePct != null ? Number(it.tablePct) : pkt.tablePct,
                  // Extended Diamond Details
                  fluorescenceIntensity: it.fluorescenceIntensity !== undefined ? cleanUpper(it.fluorescenceIntensity) : pkt.fluorescenceIntensity,
                  fluorescenceColor: it.fluorescenceColor !== undefined ? cleanUpper(it.fluorescenceColor) : pkt.fluorescenceColor,
                  rapPricePerCarat: it.rapPricePerCarat != null ? Number(it.rapPricePerCarat) : pkt.rapPricePerCarat,
                  rapDiscountPct: it.rapDiscountPct != null ? Number(it.rapDiscountPct) : pkt.rapDiscountPct,
                  crownAngle: it.crownAngle != null ? Number(it.crownAngle) : pkt.crownAngle,
                  crownHeight: it.crownHeight != null ? Number(it.crownHeight) : pkt.crownHeight,
                  pavilionAngle: it.pavilionAngle != null ? Number(it.pavilionAngle) : pkt.pavilionAngle,
                  pavilionDepth: it.pavilionDepth != null ? Number(it.pavilionDepth) : pkt.pavilionDepth,
                  girdleMin: it.girdleMin !== undefined ? cleanUpper(it.girdleMin) : pkt.girdleMin,
                  girdleMax: it.girdleMax !== undefined ? cleanUpper(it.girdleMax) : pkt.girdleMax,
                  girdleCondition: it.girdleCondition !== undefined ? cleanUpper(it.girdleCondition) : pkt.girdleCondition,
                  culetSize: it.culetSize !== undefined ? cleanUpper(it.culetSize) : pkt.culetSize,
                  culetCondition: it.culetCondition !== undefined ? cleanUpper(it.culetCondition) : pkt.culetCondition,
                  heartsAndArrows: it.heartsAndArrows !== undefined ? cleanUpper(it.heartsAndArrows) : pkt.heartsAndArrows,
                  eyeClean: it.eyeClean !== undefined ? cleanUpper(it.eyeClean) : pkt.eyeClean,
                  shade: it.shade !== undefined ? cleanUpper(it.shade) : pkt.shade,
                  milky: it.milky !== undefined ? cleanUpper(it.milky) : pkt.milky,
                  treatment: it.treatment !== undefined ? cleanUpper(it.treatment) : pkt.treatment,
                  tinge: it.tinge !== undefined ? cleanUpper(it.tinge) : pkt.tinge,
                  lustre: it.lustre !== undefined ? cleanUpper(it.lustre) : pkt.lustre,
                  tableInclusion: it.tableInclusion !== undefined ? cleanUpper(it.tableInclusion) : pkt.tableInclusion,
                  sideInclusion: it.sideInclusion !== undefined ? cleanUpper(it.sideInclusion) : pkt.sideInclusion,
                  tableOpen: it.tableOpen !== undefined ? cleanUpper(it.tableOpen) : pkt.tableOpen,
                  crownOpen: it.crownOpen !== undefined ? cleanUpper(it.crownOpen) : pkt.crownOpen,
                  girdleOpen: it.girdleOpen !== undefined ? cleanUpper(it.girdleOpen) : pkt.girdleOpen,
                  origin: it.origin !== undefined ? cleanUpper(it.origin) : pkt.origin,
                  certificateUrl: it.certificateUrl !== undefined ? (it.certificateUrl || null) : pkt.certificateUrl,
                  webUrl: it.webUrl !== undefined ? (it.webUrl || null) : pkt.webUrl,
                  inscription: it.inscription !== undefined ? (it.inscription || null) : pkt.inscription,
                  keyToSymbols: it.keyToSymbols !== undefined ? (it.keyToSymbols || null) : pkt.keyToSymbols,
                  diamondComment: it.diamondComment !== undefined ? (it.diamondComment || null) : pkt.diamondComment,
                  fancyColor: it.fancyColor !== undefined ? cleanUpper(it.fancyColor) : pkt.fancyColor,
                  fancyColorIntensity: it.fancyColorIntensity !== undefined ? cleanUpper(it.fancyColorIntensity) : pkt.fancyColorIntensity,
                  fancyColorOvertone: it.fancyColorOvertone !== undefined ? cleanUpper(it.fancyColorOvertone) : pkt.fancyColorOvertone,
                  availability: it.availability !== undefined ? cleanUpper(it.availability) : pkt.availability,
                  city: it.city !== undefined ? cleanUpper(it.city) : pkt.city,
                  state: it.state !== undefined ? cleanUpper(it.state) : pkt.state,
                  tradeShow: it.tradeShow !== undefined ? cleanUpper(it.tradeShow) : pkt.tradeShow,
                  brand: it.brand !== undefined ? cleanUpper(it.brand) : pkt.brand,
                  sellerSpec: it.sellerSpec !== undefined ? (it.sellerSpec || null) : pkt.sellerSpec,
                  pairStockNumber: it.pairStockNumber !== undefined ? (it.pairStockNumber || null) : pkt.pairStockNumber,
                  isPairSeparable: it.isPairSeparable !== undefined ? cleanUpper(it.isPairSeparable) : pkt.isPairSeparable,
                  parcelStones: it.parcelStones !== undefined ? (it.parcelStones || null) : pkt.parcelStones,
                  reportFilename: it.reportFilename !== undefined ? (it.reportFilename || null) : pkt.reportFilename,
                  reportIssueDate: it.reportIssueDate !== undefined ? (it.reportIssueDate || null) : pkt.reportIssueDate,
                  labLocation: it.labLocation !== undefined ? cleanUpper(it.labLocation) : pkt.labLocation,
                  blackInclusion: it.blackInclusion !== undefined ? cleanUpper(it.blackInclusion) : pkt.blackInclusion,
                  whiteInclusion: it.whiteInclusion !== undefined ? cleanUpper(it.whiteInclusion) : pkt.whiteInclusion,
                  openInclusion: it.openInclusion !== undefined ? cleanUpper(it.openInclusion) : pkt.openInclusion,
                  starLength: it.starLength !== undefined ? (it.starLength != null ? Number(it.starLength) : null) : pkt.starLength,
                  growthType: it.growthType !== undefined ? cleanUpper(it.growthType) : pkt.growthType,
                  bgm: it.bgm !== undefined ? cleanUpper(it.bgm) : pkt.bgm,
                  certificateType: it.certificateType !== undefined ? it.certificateType : pkt.certificateType,
                  certificateNumber: it.certificateNumber !== undefined ? it.certificateNumber : pkt.certificateNumber,
                  ...stockCostFields(landedFor(index).perCarat, landedFor(index).total),
                }
              });
            }
            stockPacketId = pkt.id;
          } else if (it.stockPacketId) {
            stockPacketId = Number(it.stockPacketId);
          } else {
            let pkt = await tx.stockPacket.findFirst({
              where: { companyId, qualityId: quality.id, isDeleted: false }
            });
            if (!pkt) {
              pkt = await tx.stockPacket.create({
                data: {
                  companyId,
                  qualityId: quality.id,
                  stockIdNumber: `PKT-QLY-${quality.id}`,
                  caratWeight: 0,
                  pieceCount: 0,
                  currentStatus: StockStatus.AVAILABLE,
                  registrationDate: invoiceDate,
                }
              });
            }
            stockPacketId = pkt.id;
          }
        }

        parsedItems.push({
          rowNumber: index + 1,
          qualityId: Number(it.qualityId),
          // The quality master's HSN, not whatever the row carried (INV-05).
          hsnNumber: String(quality?.hsnNumber || it.hsnNumber || '7113'),
          carats,
          pieces,
          rate,
          rateAlt,
          targetSaleRate: it.targetSaleRate != null && !isNaN(Number(it.targetSaleRate)) ? Number(it.targetSaleRate) : null,
          // Stored in its own column as well as folded into lessPct: read
          // back from lessPct alone it was indistinguishable from the header
          // less%, so reopening an invoice lost the line discount.
          discountPct,
          lessPct: discountPct + lessPct,
          termsRate: rate,
          grossAmount: gross,
          gstPct,
          cgstAmount: cgst,
          sgstAmount: sgst,
          igstAmount: igst,
          netAmount: netVal,
          netAmountAlt: netAmountAltItem,
          stockPacketId,
        });
      }

      // No client-supplied tax override: GST is derived from the Quality master
      // above, so create() and update() can never disagree about one invoice.

      const totalCarats = totals.totalCarats;
      const totalPieces = totals.totalPieces;
      const totalGrossAmount = totals.totalGrossAmount;
      const totalDiscount = totals.totalDiscount;
      const totalCgst = totals.totalCgst;
      const totalSgst = totals.totalSgst;
      const totalIgst = totals.totalIgst;
      const taxableTotal = totals.taxableTotal;
      const taxTotal = totals.taxTotal;

      // ─── TDS & TCS Calculations (Update) ───────────────────
      let totalTds = 0;
      let tdsSection: string | null = null;
      let tdsRate = 0;

      let totalTcs = 0;
      let tcsSection: string | null = null;
      let tcsRate = 0;

      if (existingIsPurchase) {
        // The invoice form sends its own tick as `tdsApplicable`; it wins over the party default.
        const tdsChoice = data.applyTds ?? data.tdsApplicable;
        const applyTds = tdsChoice === true || (tdsChoice === undefined && (party.tdsApplicable || Number(data.totalTds) > 0 || Number(existing.totalTds) > 0));
        if (applyTds) {
          tdsSection = data.tdsSection || (existing as any).tdsSection || party.tdsSection || '194Q';
          tdsRate = data.tdsRate !== undefined && data.tdsRate !== '' ? Number(data.tdsRate) : (Number((existing as any).tdsRate) || Number(party.tdsPct) || (party.panNumber && party.panNumber.trim().length === 10 ? 0.10 : 5.00));
          if (data.totalTds !== undefined && Number(data.totalTds) > 0) {
            totalTds = round2(Number(data.totalTds));
          } else if (tdsRate > 0) {
            totalTds = round2((taxableTotal * tdsRate) / 100);
          }
        }
      } else {
        // The invoice form sends its own tick as `tcsApplicable`; it wins over the party default.
        const tcsChoice = data.applyTcs ?? data.tcsApplicable;
        const applyTcs = tcsChoice === true || (tcsChoice === undefined && (party.tcsApplicable || Number(data.totalTcs) > 0 || Number(existing.totalTcs) > 0));
        if (applyTcs) {
          tcsSection = data.tcsSection || (existing as any).tcsSection || party.tcsSection || '206C(1H)';
          tcsRate = data.tcsRate !== undefined && data.tcsRate !== '' ? Number(data.tcsRate) : (Number((existing as any).tcsRate) || Number(party.tcsPct) || (party.panNumber && party.panNumber.trim().length === 10 ? 0.10 : 1.00));
          if (data.totalTcs !== undefined && Number(data.totalTcs) > 0) {
            totalTcs = round2(Number(data.totalTcs));
          } else if (tcsRate > 0) {
            const grossForTcs = taxableTotal + taxTotal;
            totalTcs = round2((grossForTcs * tcsRate) / 100);
          }
        }
      }

      const rawNet = existingIsPurchase
        ? round2(taxableTotal + taxTotal - totalTds)
        : round2(taxableTotal + taxTotal + totalTcs);

      // Whole rupees for INR (the GST convention); a USD invoice keeps its cents
      // instead of dumping up to half a dollar into Round-off.
      const netAmount = roundNet(rawNet, calcCurrency);
      const roundOff = round2(netAmount - rawNet);
      const netAmountAlt = altAmount(netAmount, calcCurrency, exchangeRate);

      const brokeragePct = Number(data.brokeragePct) || 0;
      const brokerageAmount = brokerId ? round2((taxableTotal * brokeragePct) / 100) : 0;

      // 1. Reverse old stock movements (Bug #2, #4 fix)
      const oldHasStockOutward = (existing.invoiceType === 'SALE_INVOICE' || existing.invoiceType === 'PURCHASE_RETURN');
      const oldIsFinancialOnly = (existing.invoiceType === 'SALE_DEBIT_NOTE' || existing.invoiceType === 'PURCHASE_DEBIT_NOTE');

      if (!oldIsFinancialOnly) {
        for (const item of existing.items) {
          const quality = await tx.quality.findUnique({ where: { id: item.qualityId } });
          if (quality?.isService) continue;

          // Bug #2 fix: Use stockPacketId (exact) instead of qualityId (ambiguous)
          if (!item.stockPacketId) continue;
          const packet = await tx.stockPacket.findUnique({
            where: { id: item.stockPacketId },
          });
          if (packet && !packet.isDeleted) {
            // Bug #4 fix: Use explicit carat math instead of unreliable skipWeight heuristic
            const currentCarats = Number(packet.caratWeight || 0);
            const itemCarats = Number(item.carats || 0);
            const restoredCarats = oldHasStockOutward
              ? currentCarats + itemCarats
              : Math.max(0, currentCarats - itemCarats);

            await tx.stockPacket.update({
              where: { id: packet.id },
              data: {
                caratWeight: restoredCarats,
                pieceCount: oldHasStockOutward
                  ? { increment: item.pieces || 0 }
                  : { decrement: item.pieces || 0 },
                currentStatus: oldHasStockOutward ? StockStatus.AVAILABLE : undefined,
              },
            });
          }
        }
      }

      // 2. Delete old ledger entries, stock movements, and items
      await tx.generalLedgerEntry.deleteMany({
        where: { companyId, sourceVoucherType: existing.invoiceType as any, sourceVoucherId: id },
      });
      await tx.stockMovement.deleteMany({
        where: { sourceVoucherType: existing.invoiceType as any, sourceVoucherId: id },
      });

      // Delete old items from the correct table
      if (existingIsPurchase) {
        await tx.purchaseInvoiceItem.deleteMany({ where: { purchaseInvoiceId: id } });
      } else {
        await tx.saleInvoiceItem.deleteMany({ where: { saleInvoiceId: id } });
      }

      // 3. Update invoice header in the correct table
      let updatedInvoice: any;

      // What is already settled against this document: payments and, for a
      // bill, the returns/notes knocked off against it. Read from both jama
      // and net − outstanding so a settlement recorded in only one of them
      // still counts; the edited amount is then re-balanced against it
      // (INV-19: a paid bill whose amount rises becomes PARTIAL again).
      let settled = Math.max(
        Number(existing.jamaAmount) || 0,
        round2((Number(existing.netAmount) || 0) - (Number(existing.outstandingAmount) || 0)),
      );
      if (existing.invoiceType === 'PURCHASE_DEBIT_NOTE') {
        await this.adjustPacketCostForNote(tx, companyId, existing, -1);
      }
      // A return / note is first taken back off its parent bill and re-applied
      // with its new amount after the header is saved.
      if (isReducingNote(existing.invoiceType) && existing.referenceInvoiceId && noteIsApplied(existing)) {
        await this.applyNoteToParent(tx, companyId, existing, -1);
        settled = Math.max(0, round2(settled - Number(existing.netAmount)));
      }
      const newOutstanding = Math.max(0, round2(netAmount - settled));
      const newPaymentStatus = paymentStatusFor(netAmount, settled);

      if (existingIsPurchase) {
        updatedInvoice = await tx.purchaseInvoice.update({
          where: { id },
          data: {
            billNumber,
            invoiceDate,
            dueDate,
            supplierId: partyId,
            supplierGstin: party.gstinNumber,
            supplierStateCode: party.stateCode,
            placeOfSupply: taxRegime.placeOfSupply,
            creditDays,
            brokerId,
            brokeragePct,
            brokerageAmount,
            totalCarats,
            totalPieces,
            totalGrossAmount,
            totalDiscount,
            totalCgst,
            totalSgst,
            totalIgst,
            roundOff,
            netAmount,
            netAmountAlt,
            totalTds,
            tdsSection,
            tdsRate,
            transactionCurrency,
            exchangeRate,
            jamaAmount: settled,
            outstandingAmount: newOutstanding,
            paymentStatus: newPaymentStatus as any,
            narration: data.narration || '',
            updatedAt: new Date(),
            items: { create: parsedItems },
          },
          include: {
            items: true,
            supplier: { select: { id: true, accountName: true } },
            broker: { select: { id: true, accountName: true } },
          },
        });
        // Normalize for frontend
        updatedInvoice.customerId = updatedInvoice.supplierId;
        updatedInvoice.customer = updatedInvoice.supplier;
      } else {
        updatedInvoice = await tx.saleInvoice.update({
          where: { id },
          data: {
            billNumber,
            invoiceDate,
            dueDate,
            customerId: partyId,
            customerGstin: party.gstinNumber,
            customerStateCode: party.stateCode,
            placeOfSupply: taxRegime.placeOfSupply,
            creditDays,
            brokerId,
            brokeragePct,
            brokerageAmount,
            totalCarats,
            totalPieces,
            totalGrossAmount,
            totalDiscount,
            totalCgst,
            totalSgst,
            totalIgst,
            roundOff,
            netAmount,
            netAmountAlt,
            totalTcs,
            tcsSection,
            tcsRate,
            transactionCurrency,
            exchangeRate,
            jamaAmount: settled,
            outstandingAmount: newOutstanding,
            paymentStatus: newPaymentStatus as any,
            narration: data.narration || '',
            updatedAt: new Date(),
            items: { create: parsedItems },
          },
          include: {
            items: true,
            customer: { select: { id: true, accountName: true } },
            broker: { select: { id: true, accountName: true } },
          },
        });
      }

      // 4. Re-create ledger entries
      const isSalesBook = invoiceType === 'SALE_INVOICE' || invoiceType === 'SALE_DEBIT_NOTE';
      const isSalesReturn = invoiceType === 'SALE_RETURN';
      const isPurchaseInvoice = invoiceType === 'PURCHASE_INVOICE';
      const isPurchaseReduction = invoiceType === 'PURCHASE_RETURN' || invoiceType === 'PURCHASE_DEBIT_NOTE';

      let partyDebitCredit: DebitCreditType = DebitCreditType.DEBIT;
      if (isSalesBook) partyDebitCredit = DebitCreditType.DEBIT;
      else if (isSalesReturn) partyDebitCredit = DebitCreditType.CREDIT;
      else if (isPurchaseInvoice) partyDebitCredit = DebitCreditType.CREDIT;
      else if (isPurchaseReduction) partyDebitCredit = DebitCreditType.DEBIT;

      // GL is always in INR. Same plug-figure rule as create(): convert the
      // party, tax and round-off legs, then derive revenue so the voucher ties.
      const glNetAmount = toGl(netAmount);
      const glCgst = toGl(totalCgst);
      const glSgst = toGl(totalSgst);
      const glIgst = toGl(totalIgst);
      const glRoundOff = toGl(roundOff);
      const glTds = toGl(totalTds);
      const glTcs = toGl(totalTcs);
      // The revenue leg is derived as the plug figure rather than converted on
      // its own: rounding every leg independently left USD vouchers up to 0.02
      // out of balance, so a trial balance would never tie exactly.
      const glTaxableTotal = existingIsPurchase
        ? round2(glNetAmount + glTds - glCgst - glSgst - glIgst - glRoundOff)
        : round2(glNetAmount - glTcs - glCgst - glSgst - glIgst - glRoundOff);

      // Party Posting
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: partyId,
          voucherDate: invoiceDate,
          debitCreditType: partyDebitCredit,
          amount: glNetAmount,
          originalCurrency: transactionCurrency,
          originalAmount: netAmount,
          exchangeRate: exchangeRate,
          sourceVoucherType: invoiceType as any,
          sourceVoucherId: id,
          sourceBillNumber: billNumber,
          narration: `Bill No: ${billNumber}`,
        },
      });

      let revenueDebitCredit: DebitCreditType = DebitCreditType.CREDIT;
      if (isSalesBook) revenueDebitCredit = DebitCreditType.CREDIT;
      else if (isSalesReturn) revenueDebitCredit = DebitCreditType.DEBIT;
      else if (isPurchaseInvoice) revenueDebitCredit = DebitCreditType.DEBIT;
      else if (isPurchaseReduction) revenueDebitCredit = DebitCreditType.CREDIT;

      // Revenue / Purchase Expense Posting
      await tx.generalLedgerEntry.create({
        data: {
          companyId,
          accountId: salesOrPurchaseLedgerId,
          voucherDate: invoiceDate,
          debitCreditType: revenueDebitCredit,
          amount: glTaxableTotal,
          originalCurrency: transactionCurrency,
          originalAmount: taxableTotal,
          exchangeRate: exchangeRate,
          sourceVoucherType: invoiceType as any,
          sourceVoucherId: id,
          sourceBillNumber: billNumber,
          narration: `${invoiceType} revenue/expense posting`,
        },
      });

      let taxDebitCredit: DebitCreditType = DebitCreditType.CREDIT;
      if (isSalesBook) taxDebitCredit = DebitCreditType.CREDIT;
      else if (isSalesReturn) taxDebitCredit = DebitCreditType.DEBIT;
      else if (isPurchaseInvoice) taxDebitCredit = DebitCreditType.DEBIT;
      else if (isPurchaseReduction) taxDebitCredit = DebitCreditType.CREDIT;

      // A ledger amount is always positive and carries its side separately, so
      // a negative tax total is the same leg on the opposite side. The old
      // `> 0` guard skipped it altogether and left the voucher unbalanced.
      const taxLegSide = (value: number): DebitCreditType =>
        value < 0
          ? (taxDebitCredit === DebitCreditType.DEBIT ? DebitCreditType.CREDIT : DebitCreditType.DEBIT)
          : taxDebitCredit;

      if (Math.abs(totalCgst) > 0.001) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId, accountId: cgstLedgerId, voucherDate: invoiceDate,
            debitCreditType: taxLegSide(totalCgst),
            amount: Math.abs(glCgst), originalCurrency: transactionCurrency, originalAmount: Math.abs(totalCgst), exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: id, sourceBillNumber: billNumber, narration: 'CGST tax entry',
          },
        });
      }
      if (Math.abs(totalSgst) > 0.001) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId, accountId: sgstLedgerId, voucherDate: invoiceDate,
            debitCreditType: taxLegSide(totalSgst),
            amount: Math.abs(glSgst), originalCurrency: transactionCurrency, originalAmount: Math.abs(totalSgst), exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: id, sourceBillNumber: billNumber, narration: 'SGST tax entry',
          },
        });
      }
      if (Math.abs(totalIgst) > 0.001) {
        await tx.generalLedgerEntry.create({
          data: {
            companyId, accountId: igstLedgerId, voucherDate: invoiceDate,
            debitCreditType: taxLegSide(totalIgst),
            amount: Math.abs(glIgst), originalCurrency: transactionCurrency, originalAmount: Math.abs(totalIgst), exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: id, sourceBillNumber: billNumber, narration: 'IGST tax entry',
          },
        });
      }

      // Round Off Posting
      if (Math.abs(roundOff) > 0.001) {
        // Created on the transaction: on this.prisma it survived a rollback,
        // leaving an orphan account behind every failed save.
        const roundOffLedgerId = await getOrCreateDefaultAccount(
          tx as any,
          companyId,
          'Round-off A/c',
          'Indirect Expenses',
          'Expense',
        );
        // See create(): round-off side depends on whether the party is debited or
        // credited; convert the amount to INR like every other GL line.
        const partySignedRoundOff = (partyDebitCredit === DebitCreditType.DEBIT ? 1 : -1) * roundOff;
        const roundOffDc: DebitCreditType = partySignedRoundOff < 0 ? DebitCreditType.DEBIT : DebitCreditType.CREDIT;
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: roundOffLedgerId,
            voucherDate: invoiceDate,
            debitCreditType: roundOffDc,
            amount: Math.abs(glRoundOff),
            originalCurrency: transactionCurrency,
            originalAmount: Math.abs(roundOff),
            exchangeRate: exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: id,
            sourceBillNumber: billNumber,
            narration: 'Round off adjustment',
          },
        });
      }

      await this.postBrokerage(tx, companyId, {
        invoiceType,
        brokerId,
        amount: brokerageAmount,
        currency: transactionCurrency,
        exchangeRate,
        invoiceDate,
        sourceVoucherId: id,
        billNumber,
      });

      if (invoiceType === 'PURCHASE_DEBIT_NOTE') {
        await this.adjustPacketCostForNote(
          tx,
          companyId,
          { ...updatedInvoice, invoiceType, referenceInvoiceId: existing.referenceInvoiceId, items: parsedItems },
          1,
        );
      }

      if (isReducingNote(invoiceType) && existing.referenceInvoiceId) {
        const applied = await this.applyNoteToParent(
          tx,
          companyId,
          { ...updatedInvoice, invoiceType, referenceInvoiceId: existing.referenceInvoiceId },
          1,
        );
        if (applied) {
          const noteData = { jamaAmount: netAmount, outstandingAmount: 0, paymentStatus: PaymentStatus.PAID };
          if (existingIsPurchase) await tx.purchaseInvoice.update({ where: { id }, data: noteData });
          else await tx.saleInvoice.update({ where: { id }, data: noteData });
          Object.assign(updatedInvoice, noteData);
        }
      }

      // TDS Posting for Purchase (Update)
      if (existingIsPurchase && totalTds > 0) {
        const tdsLedgerName = `TDS Payable - Sec ${tdsSection || '194Q'}`;
        const tdsLedgerId = await getOrCreateDefaultAccount(tx as any, companyId, tdsLedgerName, 'Duties & Taxes', 'LIABILITY');
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: tdsLedgerId,
            voucherDate: invoiceDate,
            debitCreditType: DebitCreditType.CREDIT,
            amount: glTds,
            originalCurrency: transactionCurrency,
            originalAmount: totalTds,
            exchangeRate: exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: id,
            sourceBillNumber: billNumber,
            narration: `TDS under Sec ${tdsSection || '194Q'} @ ${tdsRate}% for ${billNumber}`,
          },
        });
      }

      // TCS Posting for Sale (Update)
      if (!existingIsPurchase && totalTcs > 0) {
        const tcsLedgerName = `TCS Payable - Sec ${tcsSection || '206C(1H)'}`;
        const tcsLedgerId = await getOrCreateDefaultAccount(tx as any, companyId, tcsLedgerName, 'Duties & Taxes', 'LIABILITY');
        await tx.generalLedgerEntry.create({
          data: {
            companyId,
            accountId: tcsLedgerId,
            voucherDate: invoiceDate,
            debitCreditType: DebitCreditType.CREDIT,
            amount: glTcs,
            originalCurrency: transactionCurrency,
            originalAmount: totalTcs,
            exchangeRate: exchangeRate,
            sourceVoucherType: invoiceType as any,
            sourceVoucherId: id,
            sourceBillNumber: billNumber,
            narration: `TCS under Sec ${tcsSection || '206C(1H)'} @ ${tcsRate}% for ${billNumber}`,
          },
        });
      }

      // 5. Re-create stock movements & update stock packets
      const hasStockInward = (invoiceType === 'PURCHASE_INVOICE' || invoiceType === 'SALE_RETURN');
      const hasStockOutward = (invoiceType === 'SALE_INVOICE' || invoiceType === 'PURCHASE_RETURN');
      const isFinancialOnly = (invoiceType === 'SALE_DEBIT_NOTE' || invoiceType === 'PURCHASE_DEBIT_NOTE');

      // Bug #3, #4, #14 fixes: Proper partial sale status, explicit carat math, clean totalCost
      if (!isFinancialOnly) {
        for (const item of parsedItems) {
          if (!item.stockPacketId) continue;

          const packet = await tx.stockPacket.findUnique({
            where: { id: item.stockPacketId },
          });

          if (packet) {
            const isSale = invoiceType === 'SALE_INVOICE';
            const currentCarats = Number(packet.caratWeight || 0);
            const itemCarats = Number(item.carats || 0);
            // Reject removing more than the packet holds. create() has always
            // checked this; update() did not, so an edit could clamp the packet to
            // zero and silently destroy the difference.
            if (hasStockOutward && itemCarats > currentCarats + 0.0001) {
              throw new BadRequestException(
                `Cannot remove ${itemCarats.toFixed(3)} Cts from packet ${packet.stockIdNumber} — only ${currentCarats.toFixed(3)} Cts available`
              );
            }

            // Purchase returns are outward too — decrement, don't add (see create()).
            const remainingCarats = hasStockOutward
              ? Math.max(0, currentCarats - itemCarats)
              : currentCarats + itemCarats;

            // Bug #3 fix: Check remaining carats for partial vs full sale
            const newStatus = isSale
              ? (remainingCarats <= 0.0001 ? StockStatus.SOLD : StockStatus.AVAILABLE)
              : (invoiceType === 'SALE_RETURN'
                ? StockStatus.AVAILABLE
                : (invoiceType === 'PURCHASE_RETURN'
                  // Only a full return closes the packet; a partial one leaves
                  // the balance in stock at its reduced carats / cost (STK-07).
                  ? (remainingCarats <= 0.0001 ? StockStatus.RETURNED : StockStatus.AVAILABLE)
                  : packet.currentStatus));

            await tx.stockMovement.create({
              data: {
                stockPacketId: packet.id,
                movementDate: invoiceDate,
                movementType: invoiceType === 'SALE_RETURN'
                  ? MovementType.SALES_RETURN
                  : (invoiceType === 'PURCHASE_RETURN'
                    ? MovementType.PURCHASE_RETURN
                    : (hasStockInward ? MovementType.PURCHASE : MovementType.SALES)),
                previousStatus: packet.currentStatus,
                newStatus: newStatus,
                carats: itemCarats,
                pieces: item.pieces || 0,
                sourceVoucherType: invoiceType as any,
                sourceVoucherId: id,
                remarks: isSale
                  ? (remainingCarats > 0.0001
                    ? `Sold ${itemCarats.toFixed(3)} Cts out of ${currentCarats.toFixed(3)} Total Cts (${remainingCarats.toFixed(3)} Cts remaining) — Updated ref: ${billNumber}`
                    : `Full sale of ${itemCarats.toFixed(3)} Cts — Updated ref: ${billNumber}`)
                  : `Updated Invoice ref: ${billNumber}`,
              },
            });

            // Bug #4 fix: Explicit carat math instead of skipWeight heuristic
            // Bug #14 fix: Single totalCost assignment
            await tx.stockPacket.update({
              where: { id: packet.id },
              data: {
                caratWeight: hasStockOutward ? remainingCarats : remainingCarats,
                pieceCount: hasStockOutward
                  ? Math.max(0, (packet.pieceCount || 0) - (item.pieces || 0))
                  : (packet.pieceCount || 0) + (item.pieces || 0),
                ...(invoiceType === 'PURCHASE_INVOICE'
                  ? mergedPurchaseCost(packet, itemCarats, landedByRow.get(Number(item.rowNumber)) ?? Number(item.rate))
                  : {
                    totalCost: remainingCarats * Number(packet.costPerCarat || 0),
                    // Keep the base-currency mirror in step with the residual.
                    totalCostInr: round2(
                      remainingCarats * Number(packet.costPerCaratInr ?? packet.costPerCarat ?? 0),
                    ),
                  }),
                currentStatus: newStatus,
              },
            });
          }
        }
      }

      return updatedInvoice;
    });
  }
}
