/**
 * @jest-environment node
 */
import crypto from "crypto";
import { verifyPayMongoSignature } from "@/services/payments/paymongo";
import { createRestrictionToken, verifyRestrictionToken } from "@/lib/security-tokens";
import { encryptEntityId, decryptEntityIdStrict } from "@/lib/encryption";
import { sanitizeCallbackUrl } from "@/lib/security/sanitize";

const mockFindFirst = jest.fn();
const mockCreate = jest.fn();
const mockCount = jest.fn();
const mockFindUnique = jest.fn();
const mockUpdateMany = jest.fn();

jest.mock("@/lib/db", () => ({
  db: {
    userStrike: {
      findFirst: (...args: any[]) => mockFindFirst(...args),
      create: (...args: any[]) => mockCreate(...args),
      count: (...args: any[]) => mockCount(...args),
    },
    user: {
      findUnique: (...args: any[]) => mockFindUnique(...args),
      updateMany: (...args: any[]) => mockUpdateMany(...args),
    },
    reservation: {
      findFirst: (...args: any[]) => mockFindFirst(...args),
      updateMany: (...args: any[]) => mockUpdateMany(...args),
      findUnique: (...args: any[]) => mockFindUnique(...args),
    },
    inquiry: {
      update: jest.fn(),
    },
    room: {
      updateMany: jest.fn(),
      update: jest.fn(),
    },
    attribute: {
      update: jest.fn(),
      delete: jest.fn(),
    },
    attributeSubGroup: {
      findMany: jest.fn(),
      create: jest.fn(),
    },
  },
}));

const mockAcquireLock = jest.fn();
const mockReleaseLock = jest.fn();
const mockClaimWebhookEvent = jest.fn();
const mockReleaseWebhookEvent = jest.fn();

jest.mock("@/lib/payments/idempotency", () => ({
  acquireSingleFlightLock: (...args: any[]) => mockAcquireLock(...args),
  releaseSingleFlightLock: (...args: any[]) => mockReleaseLock(...args),
  claimWebhookEvent: (...args: any[]) => mockClaimWebhookEvent(...args),
  releaseWebhookEvent: (...args: any[]) => mockReleaseWebhookEvent(...args),
}));

jest.mock("@/lib/auth", () => ({
  authOptions: {},
  invalidateUserAuthCache: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/lib/rbac", () => ({
  hasPermission: jest.fn().mockResolvedValue(false),
  invalidateUserRbacCache: jest.fn().mockResolvedValue(undefined),
  PERMISSIONS: {
    CONFIGURE_SYSTEM: "CONFIGURE_SYSTEM",
  },
}));

jest.mock("@/services/email/notifications", () => ({
  sendStrikeWarningEmail: jest.fn().mockResolvedValue(undefined),
  sendBanNoticeEmail: jest.fn().mockResolvedValue(undefined),
  sendSuspensionNoticeEmail: jest.fn().mockResolvedValue(undefined),
  sendReservationNotificationEmail: jest.fn().mockResolvedValue(undefined),
  sendReservationFeeEmail: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/services/cascade-cancellation", () => ({
  executeCascadeCancellation: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/services/notification", () => ({
  createNotification: jest.fn().mockResolvedValue(undefined),
  broadcastStatusChange: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("next-auth", () => ({
  getServerSession: jest.fn().mockResolvedValue(null),
}));

import { POST as paymongoWebhookPOST } from "@/app/api/webhooks/paymongo/route";
import { PUT as adminAttrPUT, DELETE as adminAttrDELETE } from "@/app/api/admin/attributes/[id]/route";
import { POST as adminSubGroupPOST } from "@/app/api/admin/sub-groups/route";
import { recordCancellationStrike } from "@/lib/strikes";

describe("Security & Idempotency Regression Suite (Phases 3–4)", () => {
  const originalWebhookSecret = process.env.PAYMONGO_WEBHOOK_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PAYMONGO_WEBHOOK_SECRET = "whsk_test_secret_1234567890";
    mockAcquireLock.mockResolvedValue(true);
    mockReleaseLock.mockResolvedValue(undefined);
    mockClaimWebhookEvent.mockResolvedValue(true);
    mockReleaseWebhookEvent.mockResolvedValue(undefined);
  });

  afterAll(() => {
    process.env.PAYMONGO_WEBHOOK_SECRET = originalWebhookSecret;
  });

  describe("PayMongo HMAC-SHA256 webhook verification", () => {
    it("accepts a valid live or test HMAC-SHA256 signature within tolerance", () => {
      const secret = "whsk_test_secret_1234567890";
      const rawBody = JSON.stringify({ data: { id: "evt_1" } });
      const ts = Math.floor(Date.now() / 1000);
      const sig = crypto
        .createHmac("sha256", secret)
        .update(`${ts}.${rawBody}`)
        .digest("hex");

      expect(verifyPayMongoSignature(rawBody, `t=${ts},te=${sig},li=`, secret)).toBe(true);
      expect(verifyPayMongoSignature(rawBody, `t=${ts},te=,li=${sig}`, secret)).toBe(true);
    });

    it("rejects tampered payloads, invalid signatures, missing headers, and expired timestamps", () => {
      const secret = "whsk_test_secret_1234567890";
      const rawBody = JSON.stringify({ data: { id: "evt_1" } });
      const ts = Math.floor(Date.now() / 1000);
      const validSig = crypto
        .createHmac("sha256", secret)
        .update(`${ts}.${rawBody}`)
        .digest("hex");

      expect(verifyPayMongoSignature(rawBody + " ", `t=${ts},te=${validSig}`, secret)).toBe(false);
      expect(verifyPayMongoSignature(rawBody, `t=${ts},te=${"a".repeat(64)}`, secret)).toBe(false);
      expect(verifyPayMongoSignature(rawBody, null, secret)).toBe(false);
      expect(verifyPayMongoSignature(rawBody, `t=${ts - 600},te=${validSig}`, secret)).toBe(false);
    });

    it("POST /api/webhooks/paymongo returns 401 when signature is forged", async () => {
      const rawBody = JSON.stringify({
        data: {
          id: "evt_forged_1",
          attributes: { type: "checkout_session.payment.paid", resource: {} },
        },
      });
      const req = new Request("http://localhost/api/webhooks/paymongo", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Paymongo-Signature": `t=${Math.floor(Date.now() / 1000)},te=${"0".repeat(64)}`,
        },
        body: rawBody,
      });

      const res = await paymongoWebhookPOST(req);
      expect(res.status).toBe(401);
      expect(mockUpdateMany).not.toHaveBeenCalled();
    });

    it("checkout_session.expired only expires PENDING_PAYMENT + non-PAID reservations so paid stays are never clobbered", async () => {
      const secret = process.env.PAYMONGO_WEBHOOK_SECRET!;
      const rawBody = JSON.stringify({
        data: {
          id: "evt_expired_1",
          attributes: {
            type: "checkout_session.expired",
            resource: {
              id: "cs_paymongo_123",
              type: "checkout_session",
              attributes: {
                metadata: { inquiryId: "inq_123" },
              },
            },
          },
        },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = crypto
        .createHmac("sha256", secret)
        .update(`${ts}.${rawBody}`)
        .digest("hex");

      mockUpdateMany.mockResolvedValue({ count: 0 });

      const req = new Request("http://localhost/api/webhooks/paymongo", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Paymongo-Signature": `t=${ts},te=${sig}`,
        },
        body: rawBody,
      });

      const res = await paymongoWebhookPOST(req);
      expect(res.status).toBe(200);
      expect(mockUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            inquiryId: "inq_123",
            status: "PENDING_PAYMENT",
            paymentStatus: { not: "PAID" },
          }),
          data: expect.objectContaining({ status: "EXPIRED" }),
        })
      );
    });
  });

  describe("Admin route authentication guards", () => {
    it("rejects unauthenticated PUT & DELETE /api/admin/attributes/[id] with 401", async () => {
      const putReq = new Request("http://localhost/api/admin/attributes/attr-1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Hacked" }),
      });
      const putRes = await adminAttrPUT(putReq, { params: Promise.resolve({ id: "attr-1" }) });
      expect(putRes.status).toBe(401);

      const delReq = new Request("http://localhost/api/admin/attributes/attr-1", {
        method: "DELETE",
      });
      const delRes = await adminAttrDELETE(delReq, { params: Promise.resolve({ id: "attr-1" }) });
      expect(delRes.status).toBe(401);
    });

    it("rejects unauthenticated POST /api/admin/sub-groups with 401", async () => {
      const req = new Request("http://localhost/api/admin/sub-groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Injected Group", key: "INJECTED", type: "AMENITY" }),
      });
      const res = await adminSubGroupPOST(req);
      expect(res.status).toBe(401);
    });
  });

  describe("Cryptographic security tokens & strict entity ID decryption", () => {
    it("signs and verifies restriction tokens with HMAC-SHA256 and rejects tampered tokens", async () => {
      const token = await createRestrictionToken("tenant@example.com", "suspended");
      expect(token).toBeTruthy();

      const verified = await verifyRestrictionToken(token, "suspended");
      expect(verified).toEqual(
        expect.objectContaining({
          email: "tenant@example.com",
          reason: "suspended",
        })
      );

      // Wrong type rejected
      expect(await verifyRestrictionToken(token, "banned")).toBeNull();

      // Tampered payload rejected
      const [payloadB64, sigB64] = token.split(".");
      const tampered = `${payloadB64.slice(0, -2)}AA.${sigB64}`;
      expect(await verifyRestrictionToken(tampered, "suspended")).toBeNull();
    });

    it("decryptEntityIdStrict rejects raw 24-hex ObjectIds and decrypts encrypted IDs", () => {
      const rawMongoId = "507f1f77bcf86cd799439011";
      expect(decryptEntityIdStrict(rawMongoId)).toEqual({ id: null, isTampered: true });

      const encrypted = encryptEntityId(rawMongoId);
      expect(encrypted).not.toBe(rawMongoId);
      expect(decryptEntityIdStrict(encrypted)).toEqual({ id: rawMongoId, isTampered: false });
    });
  });

  describe("Cancellation strike deduplication", () => {
    it("does not create a duplicate strike when one already exists for (userId, entityId)", async () => {
      mockFindFirst.mockResolvedValueOnce({ id: "existing-strike-1" });

      await recordCancellationStrike("user-1", "res-1", "Cancelled booking");

      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockReleaseLock).toHaveBeenCalledWith("lock:strike:user-1:res-1");
    });

    it("skips when another worker already holds the single-flight lock", async () => {
      mockAcquireLock.mockResolvedValueOnce(false);

      await recordCancellationStrike("user-1", "res-1", "Cancelled booking");

      expect(mockFindFirst).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    });
  });

  describe("Open-redirect callbackUrl sanitization (Phase 6)", () => {
    it("allows safe relative same-origin paths", () => {
      expect(sanitizeCallbackUrl("/dashboard")).toBe("/dashboard");
      expect(sanitizeCallbackUrl("/listings/abc?tab=rooms#top")).toBe("/listings/abc?tab=rooms#top");
    });

    it("rejects external origins, protocol-relative URLs, backslashes, and javascript URIs", () => {
      expect(sanitizeCallbackUrl("https://evil.com/phish", "/")).toBe("/");
      expect(sanitizeCallbackUrl("//evil.com/phish", "/")).toBe("/");
      expect(sanitizeCallbackUrl("/\\evil.com", "/")).toBe("/");
      expect(sanitizeCallbackUrl("javascript:alert(1)", "/")).toBe("/");
      expect(sanitizeCallbackUrl("/ok\r\nSet-Cookie: a=1", "/")).toBe("/");
      expect(sanitizeCallbackUrl(null, "/")).toBe("/");
    });
  });
});
