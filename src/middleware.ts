import { NextResponse, type NextRequest } from "next/server";
import {
  CLOUD_INTERFACE_CONTEXT_COOKIE,
  verifyCloudInterfaceCookie,
} from "@/lib/cloud-interface-cookie";

const CLOUD_PARENT = "https://panelavo.cloud";

export async function middleware(request: NextRequest) {
  const response = NextResponse.next();
  const developmentEval =
    process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  response.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  response.headers.set("X-Permitted-Cross-Domain-Policies", "none");
  response.headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );
  let frameAncestors = "'none'";
  const cloudContextToken = request.cookies.get(
    CLOUD_INTERFACE_CONTEXT_COOKIE,
  )?.value;
  const secret = process.env.SESSION_SECRET;
  const cloudFrameAllowed =
    request.nextUrl.pathname === "/cloud-interface/start" ||
    (request.method === "GET" &&
      request.nextUrl.pathname === "/cloud-interface/approve") ||
    Boolean(
      secret &&
        (await verifyCloudInterfaceCookie(cloudContextToken, secret)),
    );
  if (cloudFrameAllowed) {
    response.headers.delete("X-Frame-Options");
    response.headers.set("Cross-Origin-Resource-Policy", "cross-origin");
    response.headers.set("Cache-Control", "no-store");
    frameAncestors = CLOUD_PARENT;
  }
  response.headers.set(
    "Content-Security-Policy",
    `default-src 'self'; script-src 'self' 'unsafe-inline'${developmentEval}; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors ${frameAncestors}; base-uri 'self'; form-action 'self'`,
  );
  if (
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https"
  ) {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }
  if (
    request.nextUrl.pathname.startsWith("/api/") ||
    request.nextUrl.pathname === "/login"
  )
    response.headers.set("Cache-Control", "no-store");
  return response;
}

export const config = {
  matcher: "/((?!_next/static|_next/image|favicon.ico).*)",
};
