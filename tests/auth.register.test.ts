import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    user: { findUnique: vi.fn(), create: vi.fn() },
    refreshToken: { create: vi.fn() },
  },
}));

vi.mock("@/infrastructure/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/shared/utils/password", () => ({
  hashPassword: async () => "hashed",
  verifyPassword: vi.fn(),
}));
vi.mock("@/shared/serializers/user.serializer", () => ({
  serializeUser: (user: unknown) => user,
  userWithRelations: {},
}));

import { authService } from "@/modules/auth/auth.service";
import { registerSchema } from "@/modules/auth/auth.validators";

const body = {
  firstName: "Jane",
  lastName: "Doe",
  email: "jane@test.example",
  password: "Secret123!",
  confirmPassword: "Secret123!",
  profileType: "laboratory",
  acceptedTerms: true,
};

const storedPhone = async (extra: Record<string, unknown>) => {
  await authService.register(registerSchema.parse({ ...body, ...extra }));
  return prismaMock.user.create.mock.calls[0][0].data.profile.create.phone;
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.user.findUnique.mockResolvedValue(null);
  prismaMock.user.create.mockImplementation(async ({ data }) => ({ id: "u1", ...data }));
});

describe("registration phone number", () => {
  it.each([
    ["omitted", {}],
    ["null", { phone: null }],
    ["empty", { phone: "" }],
    ["blank", { phone: "   " }],
  ])("registers without a phone when it is %s", async (_label, extra) => {
    expect(await storedPhone(extra)).toBeNull();
  });

  it("stores a provided phone number", async () => {
    expect(await storedPhone({ phone: " +32471228804 " })).toBe("+32471228804");
  });

  it("still rejects an overlong phone number", () => {
    expect(registerSchema.safeParse({ ...body, phone: "1".repeat(41) }).success).toBe(false);
  });
});
