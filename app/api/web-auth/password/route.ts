import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { requestProtocol } from "@/lib/request-security";
import {
  createWebSession,
  isTrustedProxyRequest,
  isValidWebPassword,
  isValidWebSession,
  isWebPasswordEnabled,
  OMP_WEB_SESSION_COOKIE,
  OMP_WEB_SESSION_MAX_AGE_SECONDS,
  OMP_WEB_TRUSTED_HEADER,
} from "@/lib/web-auth";
import { hashPassword } from "@/lib/web-password-hash";
import { writePersistentWebPasswordHash } from "@/lib/web-password-store";
import { revokeWebSessionsExcept } from "@/lib/event-stream-hub";

const MAX_PASSWORD_REQUEST_BYTES = 8 * 1024;

export async function POST(request: Request) {
  if (!isWebPasswordEnabled()) {
    return Response.json({ error: "Password protection is disabled" }, { status: 404 });
  }
  const session = new Bun.CookieMap(request.headers.get("cookie") ?? "").get(OMP_WEB_SESSION_COOKIE) ?? undefined;
  if (!isValidWebSession(session) && !isTrustedProxyRequest(request.headers.get(OMP_WEB_TRUSTED_HEADER))) {
    return Response.json({ error: "Password required" }, { status: 401 });
  }

  let body: { currentPassword?: unknown; newPassword?: unknown; confirmPassword?: unknown };
  try {
    body = await parseJsonWithinLimit(request, MAX_PASSWORD_REQUEST_BYTES);
  } catch (error) {
    const status = error instanceof RequestBodyTooLargeError ? 413 : 400;
    return Response.json({ error: "Invalid password request" }, { status });
  }
  if (typeof body.currentPassword !== "string" || !isValidWebPassword(body.currentPassword)) {
    return Response.json({ error: "Incorrect current password" }, { status: 401 });
  }
  if (
    typeof body.newPassword !== "string"
    || body.newPassword.length === 0
    || body.newPassword !== body.confirmPassword
    || body.newPassword === body.currentPassword
  ) {
    return Response.json({ error: "New password must be non-empty, different, and match its confirmation" }, { status: 400 });
  }

  try {
    writePersistentWebPasswordHash(hashPassword(body.newPassword));
  } catch {
    return Response.json({ error: "Could not save the new password" }, { status: 500 });
  }

  revokeWebSessionsExcept(session);

  const cookie = new Bun.Cookie(OMP_WEB_SESSION_COOKIE, createWebSession(), {
    httpOnly: true,
    secure: requestProtocol(request) === "https:",
    sameSite: "lax",
    maxAge: OMP_WEB_SESSION_MAX_AGE_SECONDS,
    path: "/",
  });
  return Response.json({ ok: true }, { headers: { "set-cookie": cookie.serialize() } });
}
