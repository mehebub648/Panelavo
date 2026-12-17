import type { Metadata } from "next";
import { requireUserOrRedirect } from "@/server/auth/require-user";
import { headers } from "next/headers";
import { PasskeyManager } from "@/components/users/passkey-manager";
import {
  listPasskeys,
  passkeySite,
  passkeysWorkOnHost,
} from "@/server/auth/passkeys";
import { ProfileForm } from "@/components/users/profile-form";
import { MfaManager } from "@/components/users/mfa-manager";
import { SessionManager } from "@/components/users/session-manager";
import { listUserSessions } from "@/server/auth/session";
import { getSecuritySettings } from "@/server/settings/store";
import { ApiTokenManager } from "@/components/users/api-token-manager";
import { listApiTokens } from "@/server/auth/api-tokens";
import { listPanelavoSsoLinks } from "@/server/auth/panelavo-sso-store";
import { PanelavoSsoManager } from "@/components/users/panelavo-sso-manager";
import { PageHeader } from "@/components/ui/page-header";

export const metadata: Metadata = { title: "My profile" };
export const dynamic = "force-dynamic";

export default async function ProfilePage() {
  const session = await requireUserOrRedirect({ allowDuringUpdate: true });
  const [sessions, security, tokens, panelavoLinks, passkeys] = await Promise.all([
    listUserSessions(session.user.username, session.id),
    getSecuritySettings(),
    listApiTokens(String(session.user.id)),
    listPanelavoSsoLinks(String(session.user.id)),
    listPasskeys(session.user),
  ]);
  return (
    <div className="mx-auto w-full max-w-3xl space-y-5">
      <PageHeader
        title="My profile"
        description="Your account details, password, two-factor sign-in, passkeys, sessions and API tokens."
      />
      <ProfileForm
        user={session.user}
        passwordMinLength={security.passwordMinLength}
      />
      <MfaManager enabled={session.user.mfa === true} />
      <PasskeyManager
        initialPasskeys={passkeys}
        mfaEnabled={session.user.mfa === true}
        address={passkeySite()?.rpId}
        available={passkeysWorkOnHost((await headers()).get("host"))}
      />
      <PanelavoSsoManager initialLinks={panelavoLinks} />
      <SessionManager initialSessions={sessions} />
      <ApiTokenManager initialTokens={tokens} />
    </div>
  );
}
