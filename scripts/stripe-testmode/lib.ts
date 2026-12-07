/**
 * Shared helpers for the Stripe TEST-mode verification scripts in this folder.
 * Refuses to run with a non-test key and never prints secrets.
 * Requires the dev backend on http://localhost:4000 and seeded demo accounts.
 */
import "dotenv/config";
import Stripe from "stripe";
import { PrismaClient } from "@prisma/client";

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_test_")) throw new Error("Refusing to run: STRIPE_SECRET_KEY is not a test key");

export const stripe = new Stripe(key);
export const prisma = new PrismaClient();

const API = process.env.VERIFY_API_URL ?? "http://localhost:4000/api/v1";
const PASSWORD = process.env.SEED_ADMIN_PASSWORD ?? "Demo123!";

export type ApiResult = {
  status: number;
  code?: string;
  data?: { payment: { sessionId: string; checkoutUrl: string } };
};

export async function login(email: string): Promise<string> {
  const res = await fetch(`${API}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const body = (await res.json()) as { data?: { accessToken?: string; tokens?: { accessToken?: string } } };
  const token = body.data?.accessToken ?? body.data?.tokens?.accessToken;
  if (!token) throw new Error(`login failed for ${email}: ${res.status}`);
  return token;
}

export async function call(token: string, method: string, route: string, body?: unknown): Promise<ApiResult> {
  const res = await fetch(`${API}${route}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => null)) as {
    details?: { code?: string };
    error?: { details?: { code?: string } };
    data?: ApiResult["data"];
  } | null;
  return { status: res.status, code: json?.details?.code ?? json?.error?.details?.code, data: json?.data };
}

export async function row(email: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { email }, include: { subscription: true } });
  if (!user.subscription) throw new Error(`${email} has no subscription row`);
  return user.subscription;
}

export const short = (id?: string | null) => (id ? `…${id.slice(-10)}` : String(id));
export const iso = (seconds?: number | null) => (seconds ? new Date(seconds * 1000).toISOString() : null);

export function runScript(main: () => Promise<void>) {
  main()
    .then(() => prisma.$disconnect())
    .catch(async (err) => {
      console.error("ERR", err instanceof Error ? err.message : err);
      await prisma.$disconnect();
      process.exit(1);
    });
}
