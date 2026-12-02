import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined };

export const db = globalForPrisma.prisma ?? new PrismaClient();

// Persist singleton across warm serverless invocations in all environments
globalForPrisma.prisma = db;
