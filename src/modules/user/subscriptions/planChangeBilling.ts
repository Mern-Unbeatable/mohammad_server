import type Stripe from "stripe";
import { annualisedPrice, type PlanDefinition } from "./planCatalogue";

/**
 * How Stripe bills an in-place plan change.
 *
 * - `interval_change`: the billing interval differs (monthly ↔ yearly). Stripe
 *   documents that this credits the unused time on the old price, charges the
 *   new price immediately and resets the billing date, whatever the proration
 *   setting. Catalogue prices cannot tell this apart from an upgrade or a
 *   downgrade: a monthly and a yearly plan can cost the same per year.
 * - `upgrade` / `downgrade`: same interval, so the billing date is kept and the
 *   prorated difference is invoiced now (upgrade) or credited to the next
 *   invoice (downgrade).
 */
export type PlanChangeKind = "upgrade" | "downgrade" | "interval_change";

export function classifyPlanChange(
  current: PlanDefinition | undefined,
  target: PlanDefinition,
): PlanChangeKind {
  if (!current) return "upgrade";
  if (current.period !== target.period) return "interval_change";
  return annualisedPrice(target) > annualisedPrice(current) ? "upgrade" : "downgrade";
}

/**
 * Proration mode sent to Stripe. Anything that is billed now (upgrade or
 * interval change) is invoiced immediately, so the charge and the credit for
 * unused time land on one invoice that `pending_if_incomplete` can gate.
 */
export const prorationBehaviorFor = (kind: PlanChangeKind) =>
  kind === "downgrade" ? ("create_prorations" as const) : ("always_invoice" as const);

export type PlanChangeProration = "invoiced_now" | "credited_next_invoice" | "interval_change";

export type PlanChangeInvoice = {
  /** Amount due on the invoice the change created, in major units (tax included when Stripe Tax applies). */
  amountDue: number;
  currency: string;
  /** Credit left on the customer's balance after the invoice, in major units. */
  creditBalance: number | null;
};

export const invoiceIdOf = (
  invoice: Stripe.Subscription["latest_invoice"] | undefined,
): string | null => (!invoice ? null : typeof invoice === "string" ? invoice : invoice.id ?? null);

/**
 * What Stripe actually did, read from the updated subscription rather than
 * predicted. A change that raised a new invoice was billed now; one that did
 * not (same interval, downgrade) left its credit for the next invoice. Any
 * other outcome is reported neutrally (`proration: null`) instead of guessed.
 */
export function describePlanChangeBilling(
  kind: PlanChangeKind,
  previousInvoiceId: string | null,
  updated: Stripe.Subscription,
): { proration: PlanChangeProration | null; invoice: PlanChangeInvoice | null } {
  const latest = updated.latest_invoice;
  const raisedInvoice =
    latest && typeof latest === "object" && invoiceIdOf(latest) !== previousInvoiceId
      ? latest
      : null;

  if (raisedInvoice) {
    const balance = raisedInvoice.ending_balance;
    return {
      proration: kind === "interval_change" ? "interval_change" : "invoiced_now",
      invoice: {
        amountDue: raisedInvoice.amount_due / 100,
        currency: raisedInvoice.currency.toUpperCase(),
        creditBalance: typeof balance === "number" ? Math.max(0, -balance) / 100 : null,
      },
    };
  }
  return {
    proration: kind === "downgrade" ? "credited_next_invoice" : null,
    invoice: null,
  };
}
