import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getViewer, mustConfirmEmail } from "@/lib/auth/session";
import { ButtonLink, Notice } from "@/components/ui";
import { ResendVerificationButton } from "../../(app)/welcome/resend-button";
import { logOutAction } from "../actions";

export const metadata: Metadata = { title: "Confirm your email address", robots: { index: false } };

/*
 * Where a new account waits. Signing up proves nothing about who owns the address, so
 * nothing in the product opens until the emailed link has been used. Every signed-in page
 * and action sends an unconfirmed person back here.
 */
export default async function ConfirmEmailPage() {
  const viewer = await getViewer();
  if (!viewer) redirect("/login");
  if (!mustConfirmEmail(viewer)) redirect("/welcome");

  return (
    <>
      <h1 className="font-serif text-2xl font-semibold">Confirm your email address</h1>
      <div className="mt-6 space-y-5">
        <Notice tone="info" title="Check your inbox">
          We sent a confirmation link to <span className="font-semibold break-all text-ink">{viewer.user.email}</span>. Open it to
          finish creating the account for {viewer.org.name}. The link works for 48 hours.
        </Notice>
        <p className="text-sm text-ink-soft">
          Nothing arrived? Look in your spam or junk folder, then send yourself a new link. Only the newest link works.
        </p>
        <ResendVerificationButton email={viewer.user.email} />
        <ButtonLink href="/welcome" className="w-full">
          I have confirmed it, continue
        </ButtonLink>
        <form action={logOutAction} className="border-t border-rule pt-4 text-sm text-ink-soft">
          Wrong address?{" "}
          <button type="submit" className="underline hover:text-ink">
            Sign out
          </button>{" "}
          and create the account again with the right one.
        </form>
      </div>
    </>
  );
}
