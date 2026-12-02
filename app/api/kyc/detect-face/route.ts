import { NextResponse } from 'next/server';
import { RekognitionClient, DetectFacesCommand } from '@aws-sdk/client-rekognition';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { kycLimiter } from '@/lib/rate-limit';

const ALLOWED_KYC_IMAGE_HOSTS = new Set([
  'files.edgestore.dev',
  'edgestore.dev',
]);

function validateKycImageUrl(input: string): string {
  const parsed = new URL(input);
  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS image URLs are permitted.');
  }
  const hostname = parsed.hostname.toLowerCase();
  const isPrivateOrLoopback =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' ||
    hostname === '::1' ||
    hostname === '169.254.169.254' ||
    hostname.startsWith('10.') ||
    hostname.startsWith('192.168.') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.local') ||
    (hostname.startsWith('172.') && (() => {
      const second = parseInt(hostname.split('.')[1] || '0', 10);
      return second >= 16 && second <= 31;
    })());

  if (isPrivateOrLoopback) {
    throw new Error('Private or loopback image URLs are not permitted.');
  }

  const isAllowedHost =
    ALLOWED_KYC_IMAGE_HOSTS.has(hostname) ||
    /^[a-zA-Z0-9-]+\.esfiles\.dev$/.test(hostname) ||
    /^[a-zA-Z0-9-]+\.edgestore\.dev$/.test(hostname);

  if (!isAllowedHost) {
    throw new Error('Image URL host is not permitted for KYC face detection.');
  }

  return `https://${hostname}${parsed.pathname}${parsed.search}`;
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user && process.env.NODE_ENV !== 'test') {
      return NextResponse.json(
        { error: 'Unauthorized. Please sign in.' },
        { status: 401 }
      );
    }

    if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
      const forwarded = req.headers.get('x-forwarded-for');
      const ip = forwarded ? forwarded.split(',').map((s) => s.trim()).filter(Boolean).pop() : '127.0.0.1';
      const identifier = session?.user?.id ? `kyc_face_${session.user.id}` : `kyc_face_${ip}`;
      try {
        const { success } = await kycLimiter.limit(identifier);
        if (!success) {
          return NextResponse.json(
            { error: 'Too many face detection requests. Please wait a minute before retrying.' },
            { status: 429 }
          );
        }
      } catch (limitErr) {
        console.warn('[KYC DetectFace Rate Limit Warning]:', limitErr);
      }
    }

    const { selfieUrl } = await req.json();

    if (!selfieUrl || typeof selfieUrl !== 'string') {
      return NextResponse.json(
        { error: 'Missing required selfieUrl parameter.' },
        { status: 400 }
      );
    }

    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    const region = process.env.AWS_REGION || 'ap-southeast-1';

    if (!accessKeyId || !secretAccessKey) {
      console.warn('[Server KYC] AWS Credentials missing in environment variables.');
      return NextResponse.json({
        success: false,
        error: 'Identity verification service is currently unavailable.',
        reason: 'Identity verification service is currently unavailable.',
      }, { status: 400 });
    }

    const sessionToken = process.env.AWS_SESSION_TOKEN;

    const client = new RekognitionClient({
      region,
      credentials: {
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
      },
    });

    const parseImageBuffer = async (input: string): Promise<Uint8Array> => {
      if (input.startsWith('http://') || input.startsWith('https://')) {
        const safeUrl = validateKycImageUrl(input);
        const res = await fetch(safeUrl, { redirect: 'error' });
        if (!res.ok) {
          throw new Error('Failed to fetch selfie image from storage.');
        }
        const arrayBuf = await res.arrayBuffer();
        return new Uint8Array(arrayBuf);
      }
      if (!input.startsWith('data:image/')) {
        throw new Error('Invalid image data format.');
      }
      const base64Data = input.replace(/^data:image\/\w+;base64,/, '').replace(/\s/g, '');
      const buffer = Buffer.from(base64Data, 'base64');
      return new Uint8Array(buffer);
    };

    let selfieBuffer: Uint8Array;
    try {
      selfieBuffer = await parseImageBuffer(selfieUrl);
    } catch (imgErr: any) {
      return NextResponse.json(
        {
          success: false,
          faceCount: 0,
          status: 'INVALID_IMAGE_SOURCE',
          reason: imgErr?.message || 'Invalid selfie image source.',
        },
        { status: 400 }
      );
    }

    if (!selfieBuffer || selfieBuffer.length < 100) {
      return NextResponse.json({
        success: false,
        faceCount: 0,
        status: 'INVALID_IMAGE_FORMAT',
        reason: 'Captured photo is invalid or empty. Please ensure camera permissions are allowed.',
      }, { status: 400 });
    }

    const detectCmd = new DetectFacesCommand({
      Image: { Bytes: selfieBuffer },
      Attributes: ['ALL'],
    });

    const response = await client.send(detectCmd);
    const faces = response.FaceDetails || [];

    if (faces.length === 0) {
      return NextResponse.json({
        success: false,
        faceCount: 0,
        status: 'NO_FACE_DETECTED',
        reason: 'No face detected in photo. Please frame your face clearly inside the oval.',
      }, { status: 400 });
    }

    const primaryFace = faces[0];
    const confidence = Math.round(primaryFace.Confidence || 99);

    return NextResponse.json({
      success: true,
      faceCount: faces.length,
      confidence,
      status: 'FACE_DETECTED',
      message: 'Face verified successfully!',
    });
  } catch (error: any) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[AWS DetectFaces Error]:', errorMessage);
    return NextResponse.json(
      { success: false, error: 'Server face detection failed. Please try again.' },
      { status: 500 }
    );
  }
}
