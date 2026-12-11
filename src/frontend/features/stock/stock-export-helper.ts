// ═══════════════════════════════════════════════════════════════
// DIAMO ERP — Stock Export Helper
// Generates CSV and XLSX stock export files for DIAMO Standard,
// RapNet, VDB, and Nivoda formats with exact column headers.
// ═══════════════════════════════════════════════════════════════

import * as XLSX from 'xlsx';
import { IStockPacket } from './stock.types';

export type ExportPreset = 'DIAMO' | 'RAPNET' | 'VDB' | 'NIVODA';
export type FileType = 'CSV' | 'XLSX';
export type ExportCurrency = 'USD' | 'INR';

/**
 * Format helper for numbers / decimals. Returns a real number (rounded) so the
 * XLSX cells are numeric and Excel can sum/sort them (EXP-09).
 */
function fmtNum(val: unknown, decimals: number = 2): number | '' {
  if (val === null || val === undefined || val === '') return '';
  const num = Number(val);
  return isNaN(num) ? '' : Number(num.toFixed(decimals));
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** YYYY-MM-DD from a stored calendar date (no time part, EXP-07). */
function fmtDate(val: unknown): string {
  if (!val) return '';
  const str = String(val);
  return /^\d{4}-\d{2}-\d{2}/.test(str) ? str.slice(0, 10) : str;
}

/** Local (not UTC) date stamp for file names (EXP-02). */
function localDateStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function costCurrencyOf(p: IStockPacket): 'USD' | 'INR' {
  return ((p.costCurrency || (p as any).originalCurrency) === 'USD' ? 'USD' : 'INR');
}

/**
 * Cost/ct and total that agree with each other (EXP-05): a packet saved with
 * only a total gets its cost/ct derived, one saved with only cost/ct gets its
 * total, so the export never shows "33,548.39 /ct, total 0.00".
 */
function consistentCost(p: IStockPacket): { perCarat: number; total: number; perCaratInr: number; totalInr: number } {
  const carats = Number(p.caratWeight) || 0;
  let perCarat = Number(p.costPerCarat) || 0;
  let total = Number(p.totalCost) || 0;
  if (perCarat > 0 && carats > 0) total = round2(perCarat * carats);
  else if (perCarat === 0 && total > 0 && carats > 0) perCarat = round2(total / carats);
  const rate = costCurrencyOf(p) === 'USD' ? (Number(p.costExchangeRate) || 0) : 1;
  const perCaratInr = p.costPerCaratInr != null && Number(p.costPerCaratInr) > 0
    ? Number(p.costPerCaratInr)
    : round2(perCarat * rate);
  return { perCarat, total, perCaratInr, totalInr: carats > 0 ? round2(perCaratInr * carats) : round2(total * rate) };
}

/**
 * Marketplace asking price per carat in the chosen export currency. A target in
 * the other currency is converted at the packet's rate (or the fallback rate),
 * never relabelled; no target -> blank (cost is never published as a price).
 */
function targetPerCarat(p: IStockPacket, currency: ExportCurrency, fallbackRate?: number): number | '' {
  if (p.targetSaleRate == null || p.targetSaleRate === ('' as any)) return '';
  const rate = Number(p.targetSaleRate);
  if (!Number.isFinite(rate)) return '';
  const src: ExportCurrency = p.targetSaleRateCurrency === 'INR' ? 'INR' : 'USD';
  if (src === currency) return round2(rate);
  const fx = Number(p.costExchangeRate) > 1 ? Number(p.costExchangeRate) : (fallbackRate && fallbackRate > 1 ? fallbackRate : 0);
  if (fx <= 0) return '';
  return round2(src === 'INR' ? rate / fx : rate * fx);
}

/** Marketplace availability text: HOLD stays HOLD, everything listed is otherwise available. */
function marketplaceAvailability(p: IStockPacket): string {
  if (p.currentStatus === 'HOLD') return 'HOLD';
  return fmtStr(p.availability) || 'AVAILABLE';
}

/** Only stock that can actually be sold goes to RapNet / VDB / Nivoda (EXP-03 / EXP-06). */
const MARKETPLACE_STATUSES = ['AVAILABLE', 'HOLD'];

export function isMarketplaceListable(p: IStockPacket): boolean {
  return MARKETPLACE_STATUSES.includes(p.currentStatus) && Number(p.caratWeight) > 0;
}

export interface ExportPreview {
  /** Packets that will be written. */
  packets: IStockPacket[];
  /** Packets left out because they are sold / processed / returned / etc. */
  excludedCount: number;
  /** Stock IDs without a Shape (a mandatory marketplace field, EXP-10). */
  missingShape: string[];
}

export function prepareStockExport(packets: IStockPacket[], preset: ExportPreset): ExportPreview {
  if (preset === 'DIAMO') {
    return { packets, excludedCount: 0, missingShape: [] };
  }
  const listable = packets.filter(isMarketplaceListable);
  return {
    packets: listable,
    excludedCount: packets.length - listable.length,
    missingShape: listable.filter((p) => !fmtStr(p.shape)).map((p) => p.stockIdNumber),
  };
}

/**
 * Format helper for strings
 */
function fmtStr(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

// ── DIAMO STANDARD HEADERS & MAPPINGS ─────────────────────────────
const DIAMO_HEADERS = [
  'Stock ID', 'Quality', 'Category', 'Shape', 'Carat Weight', 'Piece Count', 'Color', 'Clarity',
  'Cut', 'Polish', 'Symmetry',
  // Cost columns are in the packet's own Currency; the INR columns are the
  // same cost converted at the packet's Exchange Rate (EXP-04).
  'Currency', 'Exchange Rate', 'Cost (/ct)', 'Total Cost', 'Cost INR (₹/ct)', 'Total Cost INR (₹)',
  'Target Currency', 'Target Sale Rate (/ct)',
  'Measurements', 'Length (mm)', 'Width (mm)', 'Depth (mm)', 'Total Depth %', 'Table %',
  'Fluorescence Intensity', 'Fluorescence Color', 'Rap Price ($/ct)', 'Rap Discount %',
  'Crown Angle', 'Crown Height', 'Pavilion Angle', 'Pavilion Depth', 'Girdle %',
  'Girdle Thin', 'Girdle Thick', 'Girdle Condition', 'Culet Size', 'Culet Condition',
  'Hearts & Arrows', 'Eye Clean', 'Shade', 'Milky', 'Treatment', 'Tinge', 'Lustre',
  'Table Inclusion', 'Side Inclusion', 'Black Inclusion', 'White Inclusion', 'Open Inclusion',
  'Table Open', 'Crown Open', 'Girdle Open', 'BGM', 'Growth Type', 'Type', 'Star Length',
  'Origin', 'Availability', 'City', 'State', 'Trade Show', 'Brand', 'Seller Spec',
  'Pair Stock #', 'Pair Separable', 'Parcel Stones', 'Report Filename', 'Report Issue Date',
  'Report Type', 'Lab Location', 'Allow RapLink Feed', 'Sarine Loupe',
  'Cert Type', 'Cert Number', 'Certificate URL', 'Web URL', 'Image Link', 'Video Link',
  'Laser Inscription', 'Key to Symbols', 'Cert Comment', 'Member Comment', 'Comment',
  'Fancy Color', 'Fancy Color Intensity', 'Fancy Color Overtone', 'Current Status', 'Registration Date'
];

function mapDiamoRow(p: IStockPacket): Record<string, unknown> {
  const cost = consistentCost(p);
  const currency = costCurrencyOf(p);
  return {
    'Stock ID': fmtStr(p.stockIdNumber),
    'Quality': fmtStr(p.quality?.qualityName),
    'Category': fmtStr(p.category),
    'Shape': fmtStr(p.shape),
    'Carat Weight': fmtNum(p.caratWeight, 3),
    'Piece Count': p.pieceCount ?? 1,
    'Color': fmtStr(p.color),
    'Clarity': fmtStr(p.clarity),
    'Cut': fmtStr(p.cut),
    'Polish': fmtStr(p.polish),
    'Symmetry': fmtStr(p.symmetry),
    'Currency': currency,
    'Exchange Rate': currency === 'USD' ? fmtNum(p.costExchangeRate, 4) : '',
    'Cost (/ct)': fmtNum(cost.perCarat, 2),
    'Total Cost': fmtNum(cost.total, 2),
    'Cost INR (₹/ct)': fmtNum(cost.perCaratInr, 2),
    'Total Cost INR (₹)': fmtNum(cost.totalInr, 2),
    'Target Currency': p.targetSaleRate != null ? (p.targetSaleRateCurrency || currency) : '',
    'Target Sale Rate (/ct)': fmtNum(p.targetSaleRate, 2),
    'Measurements': fmtStr(p.measurements),
    'Length (mm)': fmtNum(p.lengthMm, 2),
    'Width (mm)': fmtNum(p.widthMm, 2),
    'Depth (mm)': fmtNum(p.depthMm, 2),
    'Total Depth %': fmtNum(p.totalDepthPct, 2),
    'Table %': fmtNum(p.tablePct, 2),
    'Fluorescence Intensity': fmtStr(p.fluorescenceIntensity),
    'Fluorescence Color': fmtStr(p.fluorescenceColor),
    'Rap Price ($/ct)': fmtNum(p.rapPricePerCarat, 2),
    'Rap Discount %': fmtNum(p.rapDiscountPct, 2),
    'Crown Angle': fmtNum(p.crownAngle, 2),
    'Crown Height': fmtNum(p.crownHeight, 2),
    'Pavilion Angle': fmtNum(p.pavilionAngle, 2),
    'Pavilion Depth': fmtNum(p.pavilionDepth, 2),
    'Girdle %': fmtNum(p.girdlePct, 2),
    'Girdle Thin': fmtStr(p.girdleMin),
    'Girdle Thick': fmtStr(p.girdleMax),
    'Girdle Condition': fmtStr(p.girdleCondition),
    'Culet Size': fmtStr(p.culetSize),
    'Culet Condition': fmtStr(p.culetCondition),
    'Hearts & Arrows': fmtStr(p.heartsAndArrows),
    'Eye Clean': fmtStr(p.eyeClean),
    'Shade': fmtStr(p.shade),
    'Milky': fmtStr(p.milky),
    'Treatment': fmtStr(p.treatment),
    'Tinge': fmtStr(p.tinge),
    'Lustre': fmtStr(p.lustre),
    'Table Inclusion': fmtStr(p.tableInclusion),
    'Side Inclusion': fmtStr(p.sideInclusion),
    'Black Inclusion': fmtStr(p.blackInclusion),
    'White Inclusion': fmtStr(p.whiteInclusion),
    'Open Inclusion': fmtStr(p.openInclusion),
    'Table Open': fmtStr(p.tableOpen),
    'Crown Open': fmtStr(p.crownOpen),
    'Girdle Open': fmtStr(p.girdleOpen),
    'BGM': fmtStr(p.bgm),
    'Growth Type': fmtStr(p.growthType),
    'Type': fmtStr(p.diamondType),
    'Star Length': fmtNum(p.starLength, 2),
    'Origin': fmtStr(p.origin),
    'Availability': isMarketplaceListable(p) ? marketplaceAvailability(p) : fmtStr(p.currentStatus),
    'City': fmtStr(p.city),
    'State': fmtStr(p.state),
    'Trade Show': fmtStr(p.tradeShow),
    'Brand': fmtStr(p.brand),
    'Seller Spec': fmtStr(p.sellerSpec),
    'Pair Stock #': fmtStr(p.pairStockNumber),
    'Pair Separable': fmtStr(p.isPairSeparable),
    'Parcel Stones': fmtStr(p.parcelStones),
    'Report Filename': fmtStr(p.reportFilename),
    'Report Issue Date': fmtStr(p.reportIssueDate),
    'Report Type': fmtStr(p.reportType),
    'Lab Location': fmtStr(p.labLocation),
    'Allow RapLink Feed': fmtStr(p.allowRaplinkFeed),
    'Sarine Loupe': fmtStr(p.sarineLoupe),
    'Cert Type': fmtStr(p.certificateType),
    'Cert Number': fmtStr(p.certificateNumber),
    'Certificate URL': fmtStr(p.certificateUrl),
    'Web URL': fmtStr(p.webUrl),
    'Image Link': fmtStr(p.imageLink),
    'Video Link': fmtStr(p.videoLink),
    'Laser Inscription': fmtStr(p.inscription),
    'Key to Symbols': fmtStr(p.keyToSymbols),
    'Cert Comment': fmtStr(p.certComment),
    'Member Comment': fmtStr(p.memberComment),
    'Comment': fmtStr(p.diamondComment),
    'Fancy Color': fmtStr(p.fancyColor),
    'Fancy Color Intensity': fmtStr(p.fancyColorIntensity),
    'Fancy Color Overtone': fmtStr(p.fancyColorOvertone),
    'Current Status': fmtStr(p.currentStatus),
    'Registration Date': fmtDate(p.registrationDate),
  };
}

// ── RAPNET HEADERS & MAPPINGS ─────────────────────────────────────
function getRapnetHeaders(currency: ExportCurrency): string[] {
  const sym = currency === 'INR' ? '₹' : '$';
  return [
    'Stock #', 'Availability', 'Shape', 'Weight', 'Color', 'Clarity', `Price/ct ${sym}`, `Total ${sym}`,
    'Cut Grade', 'Polish', 'Symmetry', 'Fluorescence Intensity', 'Fluorescence Color', 'Measurements',
    'Lab', 'Certificate #', 'Treatment', 'Depth %', 'Table %', 'Girdle Thin', 'Girdle Thick',
    'Girdle %', 'Girdle Condition', 'Culet Size', 'Culet Condition', 'Crown Height', 'Crown Angle',
    'Pavilion Depth', 'Pavilion Angle', 'Laser Inscription', 'Cert comment', 'Key to symbols',
    'Member Comment', 'Star Length', 'Shade', 'White Inclusion', 'Black Inclusion', 'Open Inclusion',
    'Milky', 'Fancy Color', 'Fancy Color Intensity', 'Fancy Color Overtone', 'Country', 'State', 'City',
    'Brand', 'Seller Spec', 'Report Filename', 'Diamond Image', 'Video Link', 'Sarine Loupe',
    'Trade Show', 'Report Issue Date', 'Report Type', 'Lab Location', 'Pair Stock #',
    'Is Matched Pair Separable', 'Allow RapLink Feed', 'Parcel Stones', 'BGM', 'Type'
  ];
}

function mapRapnetRow(p: IStockPacket, currency: ExportCurrency, fallbackRate: number): Record<string, unknown> {
  const sym = currency === 'INR' ? '₹' : '$';
  const priceT = targetPerCarat(p, currency, fallbackRate);
  return {
    'Stock #': fmtStr(p.stockIdNumber),
    'Availability': marketplaceAvailability(p),
    'Shape': fmtStr(p.shape),
    'Weight': fmtNum(p.caratWeight, 3),
    'Color': fmtStr(p.color),
    'Clarity': fmtStr(p.clarity),
    [`Price/ct ${sym}`]: priceT,
    [`Total ${sym}`]: priceT !== '' && p.caratWeight ? fmtNum(priceT * Number(p.caratWeight), 2) : '',
    'Cut Grade': fmtStr(p.cut),
    'Polish': fmtStr(p.polish),
    'Symmetry': fmtStr(p.symmetry),
    'Fluorescence Intensity': fmtStr(p.fluorescenceIntensity),
    'Fluorescence Color': fmtStr(p.fluorescenceColor),
    'Measurements': fmtStr(p.measurements),
    'Lab': fmtStr(p.certificateType),
    'Certificate #': fmtStr(p.certificateNumber),
    'Treatment': fmtStr(p.treatment),
    'Depth %': fmtNum(p.totalDepthPct, 2),
    'Table %': fmtNum(p.tablePct, 2),
    'Girdle Thin': fmtStr(p.girdleMin),
    'Girdle Thick': fmtStr(p.girdleMax),
    'Girdle %': fmtNum(p.girdlePct, 2),
    'Girdle Condition': fmtStr(p.girdleCondition),
    'Culet Size': fmtStr(p.culetSize),
    'Culet Condition': fmtStr(p.culetCondition),
    'Crown Height': fmtNum(p.crownHeight, 2),
    'Crown Angle': fmtNum(p.crownAngle, 2),
    'Pavilion Depth': fmtNum(p.pavilionDepth, 2),
    'Pavilion Angle': fmtNum(p.pavilionAngle, 2),
    'Laser Inscription': fmtStr(p.inscription),
    'Cert comment': fmtStr(p.certComment),
    'Key to symbols': fmtStr(p.keyToSymbols),
    'Member Comment': fmtStr(p.memberComment),
    'Star Length': fmtNum(p.starLength, 2),
    'Shade': fmtStr(p.shade),
    'White Inclusion': fmtStr(p.whiteInclusion),
    'Black Inclusion': fmtStr(p.blackInclusion),
    'Open Inclusion': fmtStr(p.openInclusion),
    'Milky': fmtStr(p.milky),
    'Fancy Color': fmtStr(p.fancyColor),
    'Fancy Color Intensity': fmtStr(p.fancyColorIntensity),
    'Fancy Color Overtone': fmtStr(p.fancyColorOvertone),
    'Country': fmtStr(p.origin),
    'State': fmtStr(p.state),
    'City': fmtStr(p.city),
    'Brand': fmtStr(p.brand),
    'Seller Spec': fmtStr(p.sellerSpec),
    'Report Filename': fmtStr(p.reportFilename),
    'Diamond Image': fmtStr(p.imageLink),
    'Video Link': fmtStr(p.videoLink),
    'Sarine Loupe': fmtStr(p.sarineLoupe),
    'Trade Show': fmtStr(p.tradeShow),
    'Report Issue Date': fmtStr(p.reportIssueDate),
    'Report Type': fmtStr(p.reportType),
    'Lab Location': fmtStr(p.labLocation),
    'Pair Stock #': fmtStr(p.pairStockNumber),
    'Is Matched Pair Separable': fmtStr(p.isPairSeparable),
    'Allow RapLink Feed': fmtStr(p.allowRaplinkFeed),
    'Parcel Stones': fmtStr(p.parcelStones),
    'BGM': fmtStr(p.bgm),
    'Type': fmtStr(p.diamondType),
  };
}

// ── VDB HEADERS & MAPPINGS ────────────────────────────────────────
function getVdbHeaders(currency: ExportCurrency): string[] {
  const rateHeader = currency === 'INR' ? '₹/ct' : '$/ct';
  return [
    'Stock Id', 'Availability', 'Shape', 'Carat', 'Color', 'Clarity', rateHeader, 'Total price',
    'Cut', 'Pol', 'Sym', 'Certificate #', 'Measurements Length', 'Measurements Width',
    'Measurements Depth', 'Depth%', 'Table%', 'Girdle%', 'Culet Size', 'Girdle Condition',
    'Pavilion Depth', 'Crown Height', 'Crown Angle', 'Pavilion Angle', 'Certificate Url',
    'Image Link', 'Video Link', 'Fluorescence Intensity', 'Fluorescence Color', 'Milky',
    'BGM', 'Lab', 'Cert Comment', 'Laser Inscription', 'Member Comments', 'H&A', 'Country',
    'Eye Clean', 'Table Open', 'Crown Open', 'Girdle Open', 'Type', 'Tinge', 'Luster',
    'Black Inclusion', 'Table Inclusion', 'Growth Type', 'Treatment'
  ];
}

function mapVdbRow(p: IStockPacket, currency: ExportCurrency, fallbackRate: number): Record<string, unknown> {
  const rateHeader = currency === 'INR' ? '₹/ct' : '$/ct';
  const priceT = targetPerCarat(p, currency, fallbackRate);
  return {
    'Stock Id': fmtStr(p.stockIdNumber),
    'Availability': marketplaceAvailability(p),
    'Shape': fmtStr(p.shape),
    'Carat': fmtNum(p.caratWeight, 3),
    'Color': fmtStr(p.color),
    'Clarity': fmtStr(p.clarity),
    [rateHeader]: priceT,
    'Total price': priceT !== '' && p.caratWeight ? fmtNum(priceT * Number(p.caratWeight), 2) : '',
    'Cut': fmtStr(p.cut),
    'Pol': fmtStr(p.polish),
    'Sym': fmtStr(p.symmetry),
    'Certificate #': fmtStr(p.certificateNumber),
    'Measurements Length': fmtNum(p.lengthMm, 2),
    'Measurements Width': fmtNum(p.widthMm, 2),
    'Measurements Depth': fmtNum(p.depthMm, 2),
    'Depth%': fmtNum(p.totalDepthPct, 2),
    'Table%': fmtNum(p.tablePct, 2),
    'Girdle%': fmtNum(p.girdlePct, 2),
    'Culet Size': fmtStr(p.culetSize),
    'Girdle Condition': fmtStr(p.girdleCondition),
    'Pavilion Depth': fmtNum(p.pavilionDepth, 2),
    'Crown Height': fmtNum(p.crownHeight, 2),
    'Crown Angle': fmtNum(p.crownAngle, 2),
    'Pavilion Angle': fmtNum(p.pavilionAngle, 2),
    'Certificate Url': fmtStr(p.certificateUrl),
    'Image Link': fmtStr(p.imageLink),
    'Video Link': fmtStr(p.videoLink),
    'Fluorescence Intensity': fmtStr(p.fluorescenceIntensity),
    'Fluorescence Color': fmtStr(p.fluorescenceColor),
    'Milky': fmtStr(p.milky),
    'BGM': fmtStr(p.bgm),
    'Lab': fmtStr(p.certificateType),
    'Cert Comment': fmtStr(p.certComment),
    'Laser Inscription': fmtStr(p.inscription),
    'Member Comments': fmtStr(p.memberComment),
    'H&A': fmtStr(p.heartsAndArrows),
    'Country': fmtStr(p.origin),
    'Eye Clean': fmtStr(p.eyeClean),
    'Table Open': fmtStr(p.tableOpen),
    'Crown Open': fmtStr(p.crownOpen),
    'Girdle Open': fmtStr(p.girdleOpen),
    'Type': fmtStr(p.diamondType),
    'Tinge': fmtStr(p.tinge),
    'Luster': fmtStr(p.lustre),
    'Black Inclusion': fmtStr(p.blackInclusion),
    'Table Inclusion': fmtStr(p.tableInclusion),
    'Growth Type': fmtStr(p.growthType),
    'Treatment': fmtStr(p.treatment),
  };
}

// ── NIVODA HEADERS & MAPPINGS ─────────────────────────────────────
function getNivodaHeaders(currency: ExportCurrency): string[] {
  const rateHeader = currency === 'INR' ? '₹/ct' : '$/ct';
  return [
    'Stock Id', 'Availability', 'Shape', 'Carat', 'Color', 'Clarity', rateHeader, 'Total price',
    'Cut', 'Pol', 'Sym', 'Certificate #', 'Measurements Length', 'Measurements Width',
    'Measurements Depth', 'Depth%', 'Table%', 'Girdle%', 'Culet Size', 'Girdle Condition',
    'Pavilion Depth', 'Crown Height', 'Crown Angle', 'Pavilion Angle', 'Certificate Url',
    'Image', 'Weburl', 'VIDEO', 'Fluorescence Intensity', 'Fluorescence Color', 'Type',
    'Milky', 'Eye Clean', 'Inscription', 'Lab', 'Treatment', 'Location', 'State', 'City',
    'Cert comment', 'COP'
  ];
}

function mapNivodaRow(p: IStockPacket, currency: ExportCurrency, fallbackRate: number): Record<string, unknown> {
  const rateHeader = currency === 'INR' ? '₹/ct' : '$/ct';
  const priceT = targetPerCarat(p, currency, fallbackRate);
  return {
    'Stock Id': fmtStr(p.stockIdNumber),
    'Availability': marketplaceAvailability(p),
    'Shape': fmtStr(p.shape),
    'Carat': fmtNum(p.caratWeight, 3),
    'Color': fmtStr(p.color),
    'Clarity': fmtStr(p.clarity),
    [rateHeader]: priceT,
    'Total price': priceT !== '' && p.caratWeight ? fmtNum(priceT * Number(p.caratWeight), 2) : '',
    'Cut': fmtStr(p.cut),
    'Pol': fmtStr(p.polish),
    'Sym': fmtStr(p.symmetry),
    'Certificate #': fmtStr(p.certificateNumber),
    'Measurements Length': fmtNum(p.lengthMm, 2),
    'Measurements Width': fmtNum(p.widthMm, 2),
    'Measurements Depth': fmtNum(p.depthMm, 2),
    'Depth%': fmtNum(p.totalDepthPct, 2),
    'Table%': fmtNum(p.tablePct, 2),
    'Girdle%': fmtNum(p.girdlePct, 2),
    'Culet Size': fmtStr(p.culetSize),
    'Girdle Condition': fmtStr(p.girdleCondition),
    'Pavilion Depth': fmtNum(p.pavilionDepth, 2),
    'Crown Height': fmtNum(p.crownHeight, 2),
    'Crown Angle': fmtNum(p.crownAngle, 2),
    'Pavilion Angle': fmtNum(p.pavilionAngle, 2),
    'Certificate Url': fmtStr(p.certificateUrl),
    'Image': fmtStr(p.imageLink),
    'Weburl': fmtStr(p.webUrl),
    'VIDEO': fmtStr(p.videoLink),
    'Fluorescence Intensity': fmtStr(p.fluorescenceIntensity),
    'Fluorescence Color': fmtStr(p.fluorescenceColor),
    'Type': fmtStr(p.diamondType),
    'Milky': fmtStr(p.milky),
    'Eye Clean': fmtStr(p.eyeClean),
    'Inscription': fmtStr(p.inscription),
    'Lab': fmtStr(p.certificateType),
    'Treatment': fmtStr(p.treatment),
    'Location': fmtStr(p.labLocation),
    'State': fmtStr(p.state),
    'City': fmtStr(p.city),
    'Cert comment': fmtStr(p.certComment),
    'COP': fmtStr(p.origin),
  };
}

/**
 * Write the export through the main process so the user gets a proper
 * "Save Stock Export" dialog with the real file name (not a blob: URL), and so
 * the caller knows whether the file was actually saved (EXP-01).
 * Resolves to true when saved, false when the user cancelled.
 */
async function saveExportFile(
  fileName: string,
  content: string,
  encoding: 'utf8' | 'base64',
  fileType: FileType,
): Promise<boolean> {
  const api = (window as any).api;
  if (api?.invoke) {
    const res = (await api.invoke('stock:save-export-file', {
      fileName,
      content,
      encoding,
      fileType,
    })) as { success: boolean; error?: string } | undefined;
    if (res?.success) return true;
    if (res?.error === 'Cancelled') return false;
    throw new Error(res?.error || 'Could not save the export file');
  }
  // Browser fallback (no Electron bridge).
  const blob = encoding === 'base64'
    ? new Blob([Uint8Array.from(atob(content), (c) => c.charCodeAt(0))], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    : new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', fileName);
  link.style.visibility = 'hidden';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  return true;
}

/**
 * Main export function to generate CSV or XLSX files.
 * Marketplace presets only include AVAILABLE / HOLD stock (see prepareStockExport).
 * Resolves to the number of packets written, or null if the user cancelled.
 */
export async function exportStockPackets(
  packets: IStockPacket[],
  preset: ExportPreset,
  fileType: FileType,
  currency: ExportCurrency = 'USD',
  fallbackRate: number = 0,
  companyName?: string,
): Promise<number | null> {
  let headers: string[] = [];
  let rowMapper: (p: IStockPacket) => Record<string, unknown>;
  let presetName = 'DIAMO';

  switch (preset) {
    case 'RAPNET':
      headers = getRapnetHeaders(currency);
      rowMapper = (p) => mapRapnetRow(p, currency, fallbackRate);
      presetName = 'RapNet';
      break;
    case 'VDB':
      headers = getVdbHeaders(currency);
      rowMapper = (p) => mapVdbRow(p, currency, fallbackRate);
      presetName = 'VDB';
      break;
    case 'NIVODA':
      headers = getNivodaHeaders(currency);
      rowMapper = (p) => mapNivodaRow(p, currency, fallbackRate);
      presetName = 'Nivoda';
      break;
    case 'DIAMO':
    default:
      // DIAMO Standard keeps both the packet's own currency and INR columns.
      headers = DIAMO_HEADERS;
      rowMapper = (p) => mapDiamoRow(p);
      presetName = 'DIAMO_Standard';
      break;
  }

  const { packets: toExport } = prepareStockExport(packets, preset);
  const mappedRows = toExport.map(rowMapper);
  const fileName = `${companyName ? companyName.replace(/[^a-zA-Z0-9]/g, '_') + '_' : ''}Stock_${presetName}_${currency}_${localDateStamp()}`;

  if (fileType === 'XLSX') {
    const worksheet = XLSX.utils.json_to_sheet(mappedRows, { header: headers });
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Stock Inventory');
    const base64 = XLSX.write(workbook, { type: 'base64', bookType: 'xlsx' }) as string;
    const saved = await saveExportFile(`${fileName}.xlsx`, base64, 'base64', fileType);
    return saved ? toExport.length : null;
  }

  // Generate CSV
  const csvLines: string[] = [];
  // Header line
  csvLines.push(headers.map(h => `"${h.replace(/"/g, '""')}"`).join(','));

  // Data lines
  mappedRows.forEach(row => {
    const line = headers.map(h => {
      const val = row[h] ?? '';
      const strVal = String(val);
      // Escape quotes
      return `"${strVal.replace(/"/g, '""')}"`;
    }).join(',');
    csvLines.push(line);
  });

  // UTF-8 BOM so Excel shows ₹ correctly instead of "â‚¹" (EXP-08).
  const csvContent = '\uFEFF' + csvLines.join('\r\n');
  const saved = await saveExportFile(`${fileName}.csv`, csvContent, 'utf8', fileType);
  return saved ? toExport.length : null;
}
