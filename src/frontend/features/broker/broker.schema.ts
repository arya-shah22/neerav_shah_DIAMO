import { z } from 'zod';

export const brokerSchema = z.object({
  accountName: z.string().min(1, 'Broker name is required').max(200),
  printName: z.string().max(200).optional().or(z.literal('')),
  status: z.enum(['ACTIVE', 'INACTIVE', 'BLOCKED']).default('ACTIVE'),
  gstinNumber: z.string().max(15).optional().or(z.literal('')),
  panNumber: z.string().max(10).optional().or(z.literal('')),
  creditDays: z.number().min(0, 'Due days cannot be negative').default(0),
  creditLimit: z.number().min(0, 'Credit limit cannot be negative').default(0),
  addressLine1: z.string().max(200).optional().or(z.literal('')),
  city: z.string().max(100).optional().or(z.literal('')),
  stateCode: z.string().max(100).optional().or(z.literal('')),
  pincode: z.string().max(10).optional().or(z.literal('')),
  // BRK-02: 10-digit Indian mobile (optional +91 / 0 prefix)
  mobile: z.string().trim().regex(/^(\+91[- ]?|0)?[6-9][0-9]{9}$/, 'Enter a valid 10-digit mobile number').optional().or(z.literal('')),
  email: z.string().email('Invalid email').optional().or(z.literal('')).nullable().transform(val => val === '' ? null : val),
  bankAccountNumber: z.string().max(30).optional().or(z.literal('')),
  bankName: z.string().max(100).optional().or(z.literal('')),
  bankIfsc: z.string().max(11).optional().or(z.literal('')),
  brokeragePct: z.number({ invalid_type_error: 'Enter brokerage %' }).min(0, 'Brokerage % cannot be negative').max(100, 'Brokerage % cannot exceed 100').default(0),
  addLess: z.enum(['ADD', 'LESS']).default('LESS'),
  tdsPct: z.number({ invalid_type_error: 'Enter TDS %' }).min(0, 'TDS % cannot be negative').max(100, 'TDS % cannot exceed 100').default(5),
  addAllFirms: z.boolean().default(true),
  targetCompanyIds: z.array(z.number()).optional().default([]),
});

export type BrokerFormData = z.infer<typeof brokerSchema>;
