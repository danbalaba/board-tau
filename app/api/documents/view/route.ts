import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { createEdgeStoreSdk, type ProjectEdgeStoreSdk, type ProjectCredentials } from '@edgestore/sdk';
import { db } from '@/lib/db';

let cachedSdk: ProjectEdgeStoreSdk | null = null;

function getEdgeStoreSdk(): ProjectEdgeStoreSdk | null {
  if (!cachedSdk) {
    const accessKey = process.env.EDGE_STORE_ACCESS_KEY || process.env.EDGESTORE_ACCESS_KEY;
    const secretKey = process.env.EDGE_STORE_SECRET_KEY || process.env.EDGESTORE_SECRET_KEY;
    if (accessKey && secretKey) {
      cachedSdk = createEdgeStoreSdk({
        credentials: { accessKey, secretKey } as ProjectCredentials,
      });
    }
  }
  return cachedSdk;
}

const ALLOWED_DOCUMENT_HOSTS = [
  'files.edgestore.dev',
  'edgestore.dev',
] as const;

const ALLOWED_RESPONSE_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

function sanitizeForLog(value: unknown): string {
  return String(value).replace(/[\r\n]/g, ' ').slice(0, 500);
}

function validateAndSanitizeUrl(
  inputUrl: string,
  allowSignedS3 = false
): { ok: true; safeUrl: string; hostname: string } | { ok: false; error: string; status: number } {
  try {
    const parsed = new URL(inputUrl);

    if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'Only HTTPS document URLs are permitted', status: 400 };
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
      (hostname.startsWith('172.') &&
        (() => {
          const secondOctet = parseInt(hostname.split('.')[1] || '0', 10);
          return secondOctet >= 16 && secondOctet <= 31;
        })());

    if (isPrivateOrLoopback) {
      return { ok: false, error: 'Access to local or private network addresses is restricted', status: 403 };
    }

    const exactMatchedHost = ALLOWED_DOCUMENT_HOSTS.find((h) => h === hostname);
    const isEdgeStoreSubdomain =
      /^[a-zA-Z0-9-]+\.esfiles\.dev$/.test(hostname) ||
      /^[a-zA-Z0-9-]+\.edgestore\.dev$/.test(hostname);

    // Only allow signed AWS S3 presigned URLs produced directly by our EdgeStore SDK, never raw user input
    const isSignedAwsS3 =
      allowSignedS3 &&
      /^[a-zA-Z0-9.-]+\.s3(\.[a-z0-9-]+)?\.amazonaws\.com$/.test(hostname);

    if (!exactMatchedHost && !isEdgeStoreSubdomain && !isSignedAwsS3) {
      return { ok: false, error: 'Target document host is not permitted', status: 403 };
    }

    const safeHost = exactMatchedHost || hostname;
    const safeUrl = `${parsed.protocol}//${safeHost}${parsed.pathname}${parsed.search}`;
    return { ok: true, safeUrl, hostname: safeHost };
  } catch {
    return { ok: false, error: 'Malformed document URL', status: 400 };
  }
}

/**
 * Verifies the authenticated caller is either an Admin/Super Admin or an authorized
 * party (owner, tenant, or landlord) associated with the requested document URL in Prisma.
 */
async function canUserAccessDocument(userId: string, role: string | undefined, targetUrl: string): Promise<boolean> {
  if (role === 'ADMIN' || role === 'SUPER_ADMIN') {
    return true;
  }

  // Strip query parameters when matching stored EdgeStore URLs
  const baseUrl = targetUrl.split('?')[0];
  const urlCandidates = Array.from(new Set([targetUrl, baseUrl]));

  // 1. User's own HostApplication compliance documents
  const hostApp = await db.hostApplication.findFirst({
    where: {
      userId,
      OR: [
        { selfieUrl: { in: urlCandidates } },
        { idCardUrl: { in: urlCandidates } },
        { businessPermitUrl: { in: urlCandidates } },
        { fireSafetyUrl: { in: urlCandidates } },
        { facadePhotoUrl: { in: urlCandidates } },
        { additionalDocsUrl: { in: urlCandidates } },
      ],
    },
    select: { id: true },
  });
  if (hostApp) return true;

  // 2. Inquiry ID/selfie attachments (accessible by the inquiring student OR the property's landlord)
  const inquiry = await db.inquiry.findFirst({
    where: {
      AND: [
        {
          OR: [
            { idAttachmentUrl: { in: urlCandidates } },
            { profilePhotoUrl: { in: urlCandidates } },
          ],
        },
        {
          OR: [
            { userId },
            { listing: { userId } },
          ],
        },
      ],
    },
    select: { id: true },
  });
  if (inquiry) return true;

  // 3. Walk-in / reservation guest ID or photo (accessible by tenant OR property landlord)
  const reservation = await db.reservation.findFirst({
    where: {
      AND: [
        {
          OR: [
            { guestIdUrl: { in: urlCandidates } },
            { guestPhotoUrl: { in: urlCandidates } },
          ],
        },
        {
          OR: [
            { userId },
            { listing: { userId } },
          ],
        },
      ],
    },
    select: { id: true },
  });
  if (reservation) return true;

  // 4. Lease contracts & contract signatures (accessible by landlord, tenant, or signer)
  const contract = await db.leaseContract.findFirst({
    where: {
      AND: [
        {
          OR: [
            { pdfUrl: { in: urlCandidates } },
            { signatures: { some: { signatureUrl: { in: urlCandidates } } } },
          ],
        },
        {
          OR: [
            { landlordId: userId },
            { tenantId: userId },
            { signatures: { some: { signerId: userId } } },
          ],
        },
      ],
    },
    select: { id: true },
  });
  if (contract) return true;

  // 5. Publicly listed property images or user's own listing businessInfo documents
  if (baseUrl.includes('/publicFiles/')) {
    return true;
  }

  return false;
}

/**
 * Secure Same-Origin Document Streaming Proxy
 * Enforces authentication, DB ownership/admin authorization, strict EdgeStore host allowlist,
 * safe MIME allowlist (blocking SVG/HTML XSS), and sandboxed CSP headers.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    const user = session?.user as { id?: string; role?: string } | undefined;

    if (!user?.id) {
      return new NextResponse('Unauthorized: Please log in to view compliance documents.', { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const rawUrl = searchParams.get('url');

    if (!rawUrl) {
      return new NextResponse('Missing "url" parameter', { status: 400 });
    }

    const validation = validateAndSanitizeUrl(rawUrl, false);
    if (!validation.ok) {
      return new NextResponse(validation.error, { status: validation.status });
    }

    // Strict IDOR prevention: verify caller is authorized to view this specific document
    const authorized = await canUserAccessDocument(
      user.id,
      user.role,
      validation.safeUrl
    );
    if (!authorized) {
      return new NextResponse('Forbidden: You do not have permission to view this document.', { status: 403 });
    }

    let fetchUrl = validation.safeUrl;

    if (
      validation.hostname.includes('esfiles.dev') ||
      validation.hostname.includes('edgestore.dev') ||
      rawUrl.includes('identityDocs') ||
      rawUrl.includes('digitalContracts')
    ) {
      try {
        const sdk = getEdgeStoreSdk();
        if (sdk) {
          let bucketName = 'identityDocs';
          if (rawUrl.includes('/digitalContracts/')) {
            bucketName = 'digitalContracts';
          } else if (rawUrl.includes('/publicFiles/')) {
            bucketName = 'publicFiles';
          } else if (rawUrl.includes('/reportAudits/')) {
            bucketName = 'reportAudits';
          }

          const res = await sdk.runtime.files.generateSignedReadUrls({
            bucket: bucketName,
            urls: [validation.safeUrl],
            expiresIn: 300, // 5 minutes
          });

          const signedUrl = res.signedUrls?.[0]?.signedUrl;
          if (signedUrl) {
            const signedValidation = validateAndSanitizeUrl(signedUrl, true);
            if (signedValidation.ok) {
              fetchUrl = signedValidation.safeUrl;
            }
          }
        }
      } catch (signErr: any) {
        console.error('[Doc View Proxy] generateSignedReadUrls failed:', sanitizeForLog(signErr?.message || signErr));
      }
    }

    const finalValidation = validateAndSanitizeUrl(fetchUrl, true);
    if (!finalValidation.ok) {
      return new NextResponse(finalValidation.error, { status: finalValidation.status });
    }

    const upstreamRes = await fetch(finalValidation.safeUrl, { redirect: 'error' });
    if (!upstreamRes.ok) {
      console.error('[Doc View Proxy] Upstream fetch failed:', upstreamRes.status);
      return new NextResponse('Failed to fetch document', {
        status: upstreamRes.status === 404 ? 404 : 502,
      });
    }

    // Enforce strict MIME allowlist to eliminate stored SVG/HTML XSS
    const rawContentType = (upstreamRes.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_RESPONSE_MIME_TYPES.has(rawContentType)) {
      return new NextResponse('Unsupported or unsafe document media type.', { status: 415 });
    }

    const fileBuffer = await upstreamRes.arrayBuffer();

    return new NextResponse(fileBuffer, {
      status: 200,
      headers: {
        'Content-Type': rawContentType,
        'Content-Disposition': 'inline',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'self'",
      },
    });
  } catch (error: any) {
    console.error('[Doc View Proxy Server Error]:', sanitizeForLog(error?.message || error));
    return new NextResponse('Internal Server Error', { status: 500 });
  }
}
