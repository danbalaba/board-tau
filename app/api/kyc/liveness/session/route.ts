import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { RekognitionClient, CreateFaceLivenessSessionCommand } from '@aws-sdk/client-rekognition';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { kycLimiter } from '@/lib/rate-limit';
import { cache } from '@/lib/redis';
import { getIdempotencyKeyFromRequest } from '@/lib/payments/idempotency';

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id && process.env.NODE_ENV !== 'test') {
      return NextResponse.json(
        { error: 'Unauthorized. Please sign in to perform biometric check.' },
        { status: 401 }
      );
    }

    const userId = session?.user?.id || 'test-user';

    if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
      try {
        const { success } = await kycLimiter.limit(`kyc_liveness_${userId}`);
        if (!success) {
          return NextResponse.json(
            { error: 'Too many biometric liveness requests. Please wait a minute before retrying.' },
            { status: 429 }
          );
        }
      } catch (limitErr) {
        console.warn('[KYC Liveness Rate Limit Warning]:', limitErr);
      }
    }

    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    const region = process.env.AWS_REGION || 'ap-southeast-1';

    if (!accessKeyId || !secretAccessKey) {
      return NextResponse.json(
        {
          error: 'Identity verification service is currently unavailable.',
          reason: 'Biometric liveness service is not configured.',
        },
        { status: 400 }
      );
    }

    const sessionToken = process.env.AWS_SESSION_TOKEN;
    const livenessClient = new RekognitionClient({
      region,
      credentials: {
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
      },
    });

    // Pass idempotent ClientRequestToken so rapid duplicate clicks return the same AWS session
    const rawIdemKey = getIdempotencyKeyFromRequest(req);
    const clientRequestToken = rawIdemKey
      ? crypto.createHash('sha256').update(`${userId}:${rawIdemKey}`).digest('hex').slice(0, 64)
      : undefined;

    const createCmd = new CreateFaceLivenessSessionCommand({
      ...(clientRequestToken ? { ClientRequestToken: clientRequestToken } : {}),
      Settings: {
        AuditImagesLimit: 1,
      },
    });

    const response = await livenessClient.send(createCmd);
    const sessionId = response.SessionId;

    if (!sessionId) {
      return NextResponse.json(
        { error: 'Failed to generate biometric liveness session.' },
        { status: 500 }
      );
    }

    // Bind liveness session ID to authenticated owner for 15 minutes to prevent cross-user IDOR
    try {
      await cache.set(`kyc:liveness:owner:${sessionId}`, userId, 900);
    } catch {
      // Non-fatal
    }

    return NextResponse.json({
      success: true,
      sessionId,
      region,
    });
  } catch (error: any) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[AWS Liveness Session Error]:', msg);
    return NextResponse.json(
      { error: 'Failed to initialize liveness session.' },
      { status: 500 }
    );
  }
}
