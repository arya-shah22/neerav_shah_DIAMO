import { z } from 'zod';

const optionalNumber = z.preprocess((val) => {
  if (val === '' || val === null || val === undefined || (typeof val === 'number' && Number.isNaN(val))) {
    return undefined;
  }
  return Number(val);
}, z.number().optional().nullable());

export const invoiceItemSchema = z.object({
  qualityId: z.number({ required_error: 'Quality is required', invalid_type_error: 'Quality is required' }).min(1, 'Quality is required'),
  hsnNumber: z.string().max(8).optional().default('7113'),
  quantity: optionalNumber.default(0),
  carats: z.preprocess(
    (val) => (val === '' || val === null || val === undefined || (typeof val === 'number' && Number.isNaN(val)) ? 0 : Number(val)),
    z.number({ required_error: 'Carats is required' }).positive('Carats must be greater than 0')
  ),
  pieces: z.preprocess(
    (val) => (val === '' || val === null || val === undefined || (typeof val === 'number' && Number.isNaN(val)) ? null : Number(val)),
    z.number().min(0).optional().nullable().default(1)
  ),
  isPiecesUncounted: z.boolean().optional().default(false),
  rate: z.preprocess(
    (val) => (val === '' || val === null || val === undefined || (typeof val === 'number' && Number.isNaN(val)) ? 0 : Number(val)),
    z.number({ required_error: 'Rate is required' }).min(0, 'Rate cannot be negative')
  ),
  // Bounded: a discount above 100% produces a negative taxable value, which
  // then writes a negative tax leg into the ledger.
  discountPct: z.preprocess(
    (val) => (val === '' || val === null || val === undefined || (typeof val === 'number' && Number.isNaN(val)) ? 0 : Number(val)),
    z.number().min(0, 'Discount cannot be negative').max(100, 'Discount cannot exceed 100%')
  ).default(0),
  targetSaleRate: optionalNumber,
  stockPacketId: z.preprocess((val) => (val === '' || val === null || val === undefined || (typeof val === 'number' && Number.isNaN(val)) ? null : Number(val)), z.number().nullable().optional()),
  stockIdNumber: z.string().optional(),
  isManualStockId: z.boolean().optional().default(false),
  category: z.string().optional(),
  shape: z.string().optional(),
  color: z.string().optional(),
  clarity: z.string().optional(),
  cut: z.string().optional(),
  polish: z.string().optional(),
  symmetry: z.string().optional(),
  certificateType: z.string().optional(),
  certificateNumber: z.string().optional(),
  lengthMm: optionalNumber,
  widthMm: optionalNumber,
  depthMm: optionalNumber,
  totalDepthPct: optionalNumber,
  tablePct: optionalNumber,
  imageLink: z.string().optional(),
  videoLink: z.string().optional(),

  // Extended Diamond Details
  fluorescenceIntensity: z.string().optional(),
  fluorescenceColor: z.string().optional(),
  rapPricePerCarat: optionalNumber,
  rapDiscountPct: optionalNumber,
  crownAngle: optionalNumber,
  crownHeight: optionalNumber,
  pavilionAngle: optionalNumber,
  pavilionDepth: optionalNumber,
  girdleMin: z.string().optional(),
  girdleMax: z.string().optional(),
  girdleCondition: z.string().optional(),
  culetSize: z.string().optional(),
  culetCondition: z.string().optional(),
  heartsAndArrows: z.string().optional(),
  eyeClean: z.string().optional(),
  shade: z.string().optional(),
  milky: z.string().optional(),
  treatment: z.string().optional(),
  tinge: z.string().optional(),
  lustre: z.string().optional(),
  tableInclusion: z.string().optional(),
  sideInclusion: z.string().optional(),
  tableOpen: z.string().optional(),
  crownOpen: z.string().optional(),
  girdleOpen: z.string().optional(),
  origin: z.string().optional(),
  certificateUrl: z.string().optional(),
  webUrl: z.string().optional(),
  inscription: z.string().optional(),
  keyToSymbols: z.string().optional(),
  diamondComment: z.string().optional(),
  fancyColor: z.string().optional(),
  fancyColorIntensity: z.string().optional(),
  fancyColorOvertone: z.string().optional(),
  availability: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  tradeShow: z.string().optional(),
  brand: z.string().optional(),
  sellerSpec: z.string().optional(),
  pairStockNumber: z.string().optional(),
  isPairSeparable: z.string().optional(),
  parcelStones: z.string().optional(),
  reportFilename: z.string().optional(),
  reportIssueDate: z.string().optional(),
  labLocation: z.string().optional(),
  blackInclusion: z.string().optional(),
  whiteInclusion: z.string().optional(),
  openInclusion: z.string().optional(),
  starLength: z.number().optional(),
  growthType: z.string().optional(),
  bgm: z.string().optional(),
});

export const extraChargeSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, 'Charge name is required'),
  hsn: z.string().optional().default('9968'),
  currency: z.enum(['USD', 'INR']).optional().default('USD'),
  amount: z.preprocess(
    (val) => (val === '' || val === null || val === undefined || (typeof val === 'number' && Number.isNaN(val)) ? 0 : Number(val)),
    z.number().min(0)
  ),
});

export const invoiceSchema = z.object({
  financialYearId: z.number({ required_error: 'Financial year is required' }),
  invoiceType: z.enum([
    'SALE_INVOICE',
    'SALE_RETURN',
    'SALE_DEBIT_NOTE',
    'PURCHASE_INVOICE',
    'PURCHASE_RETURN',
    'PURCHASE_DEBIT_NOTE',
  ]),
  referenceInvoiceId: z.number().nullable().optional(),
  referenceBillNumber: z.string().nullable().optional(),
  isManualBillNumber: z.boolean().default(false),
  billNumber: z.string().optional().or(z.literal('')),
  invoiceDate: z.string().min(1, 'Invoice date is required'),
  customerId: z.number({ required_error: 'Party / Client is required' }),
  brokerId: z.number().nullable().optional(),
  brokeragePct: z.number().min(0).max(100).default(0),
  creditDays: z.number().min(0).default(0),
  addPct: z.number().min(0).max(100).default(0),
  lessPct: z.number().min(0).max(100).default(0),
  totalCgst: z.number().min(0).default(0),
  totalSgst: z.number().min(0).default(0),
  totalIgst: z.number().min(0).default(0),
  narration: z.string().optional().or(z.literal('')),
  transactionCurrency: z.enum(['USD', 'INR']).default('INR'),
  exchangeRate: z.number().positive().default(1),
  tdsApplicable: z.boolean().optional().default(false),
  tdsSection: z.string().optional().default('194Q'),
  tdsRate: z.preprocess((val) => (val === '' || val === null || val === undefined || (typeof val === 'number' && Number.isNaN(val)) ? 0 : Number(val)), z.number().min(0).max(100).optional().default(0)),
  tcsApplicable: z.boolean().optional().default(false),
  tcsSection: z.string().optional().default('206C(1H)'),
  tcsRate: z.preprocess((val) => (val === '' || val === null || val === undefined || (typeof val === 'number' && Number.isNaN(val)) ? 0 : Number(val)), z.number().min(0).max(100).optional().default(0)),
  items: z.array(invoiceItemSchema).min(1, 'At least one item must be added'),
  extraCharges: z.array(extraChargeSchema).optional().default([]),
});

export type InvoiceFormData = z.infer<typeof invoiceSchema>;
export type InvoiceItemFormData = z.infer<typeof invoiceItemSchema>;
export type ExtraChargeFormData = z.infer<typeof extraChargeSchema>;
