/**
 * What NOWPayments says about one payment. Callbacks and the payment status
 * endpoint describe a payment with the same fields.
 */
import { z } from 'zod';

/** Ids arrive as numbers in some payloads and strings in others. */
const idSchema = z.union([z.number().int(), z.string().min(1)]).transform(String);
const optionalIdSchema = z
  .union([z.number().int(), z.string()])
  .nullish()
  .transform((value) => (value === null || value === undefined || value === '' ? null : String(value)));

/**
 * An amount as decimal text. A malformed one becomes `null`, not a refusal: the
 * status change still has to be recorded, and an unknown amount is never credited.
 */
const amountSchema = z
  .union([z.number(), z.string()])
  .nullish()
  .catch(null)
  .transform((value) => (value === null || value === undefined ? null : String(value)));

// Only the fields this service uses; NOWPayments sends many more.
export const paymentReportSchema = z.object({
  payment_id: idSchema,
  parent_payment_id: optionalIdSchema,
  payment_status: z.string(),
  order_id: z.string().nullish(),
  invoice_id: optionalIdSchema,
  pay_currency: z.string().nullish(),
  price_amount: amountSchema,
  price_currency: z.string().nullish().catch(null),
  pay_amount: amountSchema,
  actually_paid: amountSchema,
});

export type PaymentReport = z.infer<typeof paymentReportSchema>;

/** @throws {z.ZodError} If it does not describe a payment. */
export function parsePaymentReport(body: unknown): PaymentReport {
  return paymentReportSchema.parse(body);
}
