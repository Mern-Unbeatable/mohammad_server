import { z } from "zod";

const planCode = z.string().trim().min(1).max(64);

/** Either the legacy billing interval or a catalogue plan code; never a price. */
export const subscribeSchema = z
  .object({
    plan: z.enum(["MONTHLY", "YEARLY"]).optional(),
    planCode: planCode.optional(),
  })
  .refine((body) => Boolean(body.plan || body.planCode), {
    message: "plan or planCode is required",
    path: ["planCode"],
  });

export const changePlanSchema = z.object({ planCode });

export const confirmCheckoutSchema = z.object({
  sessionId: z.string().trim().min(1).max(200),
});

export type SubscribeInput = z.infer<typeof subscribeSchema>;
