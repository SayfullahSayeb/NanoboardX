import { Link } from "@tanstack/react-router";
import { LandingShell } from "./landing-chrome";

export function PrivacyPage() {
  return (
    <LandingShell>
      <article className="lp-legal">
        <Link to="/" className="lp-legal-back">
          ← Back to NanoboardX
        </Link>
        <h1>Privacy Policy</h1>
        <p className="lp-legal-date">Effective date: January 1, 2027</p>

        <p>
          NanoboardX is a local-first app for tasks, pages, whiteboards, and
          sticky notes. You do not need an account to use it, and your workspace
          stays in your browser unless you choose to export it or connect the
          optional Google Drive sync.
        </p>

        <h2>Data stored on your device</h2>
        <p>
          Your projects, tasks, pages, images, whiteboards, and sticky notes are
          stored in your browser's IndexedDB database. The app also uses local
          and session storage for preferences such as theme, language, and
          backup reminders, and for the optional screen lock. A screen lock
          stores a salted hash of your PIN, not the PIN itself. A service worker
          caches the app's files so it can work offline.
        </p>
        <p>
          This data belongs to a specific browser and device. You can delete
          individual items in the app, or delete all local data by clearing this
          site's data in your browser settings. Your browser may also remove
          local data, for example in private browsing or when storage is low.
        </p>

        <h2>Backups and exports</h2>
        <p>
          You can download backups and export tasks, pages, or whiteboards under
          your own control. In <strong>Settings → Data</strong>, you can export
          a backup protected by a passphrase or save an unencrypted one. These
          files are created on your device and are not uploaded to us. Protect
          any unencrypted file and any copy you share or store elsewhere. If you
          lose the passphrase for an encrypted backup, we cannot recover it.
        </p>

        <h2>Hosting and analytics</h2>
        <p>
          NanoboardX is hosted on Cloudflare Pages. When you load the site,
          Cloudflare may process technical information such as your IP address,
          browser details, requested pages, and request logs to deliver and
          secure the site. See{" "}
          <a href="https://www.cloudflare.com/privacypolicy/">
            Cloudflare's privacy policy
          </a>
          .
        </p>
        <p>
          NanoboardX's own code does not include analytics or telemetry. The
          site's security policy allows Cloudflare Web Analytics, which
          Cloudflare Pages may add to pages. Cloudflare Web Analytics measures
          page visits without using your workspace content. If enabled, it sends
          visit and performance information to Cloudflare.
        </p>

        <h2>Third-party content and links</h2>
        <p>
          NanoboardX serves its fonts, including the whiteboard's Excalidraw
          fonts, from its own site. If a whiteboard font cannot be loaded from
          NanoboardX, Excalidraw may try to load it from the external content
          delivery service esm.sh. If you add an image from another website to
          your content, your browser may load that image from that website.
          These services receive your IP address and basic request information.
        </p>
        <p>
          Some whiteboard menus link to help pages or other websites. When you
          follow an external link, that website's own privacy policy applies.
        </p>

        <h2>Google Drive sync — optional feature (coming soon/when enabled)</h2>
        <p>
          This section applies only when optional Google Drive sync is available
          and you choose to connect your Google account. Otherwise, NanoboardX
          does not access your Google account.
        </p>
        <ul>
          <li>
            <strong>Limited access.</strong> NanoboardX requests the{" "}
            <code>https://www.googleapis.com/auth/drive.file</code> permission.
            It uses this permission to create, read, and manage the sync files
            it creates in a visible <strong>NanoboardX</strong> folder in your
            Google Drive. It does not read the rest of your Drive.
          </li>
          <li>
            <strong>Encryption.</strong> Your workspace data and attachments are
            encrypted on your device before they are uploaded to your Google
            Drive. Your devices receive the encryption key through pairing or
            your recovery method. The developer does not receive this key. If
            you lose access to every device and your recovery method, the synced
            data cannot be recovered. Google can still see file metadata, such
            as file names, sizes, and timestamps, and the files count toward
            your Google storage.
          </li>
          <li>
            <strong>Sign-in.</strong> A Cloudflare Pages Function handles
            signing in to Google and renewing access. It stores your Google
            refresh token as an encrypted, secure cookie on your device. The
            function decrypts and uses this token to obtain short-lived access
            tokens, and your browser uses those tokens to sync with Google.
            There is no server database for tokens or workspace data, and the
            developer does not store your data on a server.
          </li>
          <li>
            <strong>Disconnecting.</strong> You can disconnect Google Drive in
            NanoboardX, which removes the sign-in cookie and revokes access with
            Google. You can also revoke access at any time from{" "}
            <a href="https://myaccount.google.com/permissions">
              your Google Account permissions
            </a>
            . Revoking access applies to NanoboardX on all your devices.
            Disconnecting does not delete your workspace. To remove synced
            copies, delete the NanoboardX folder in Google Drive and empty the
            Drive trash.
          </li>
        </ul>
        <p>
          NanoboardX's use and transfer of information received from Google APIs
          to any other app will adhere to the{" "}
          <a href="https://developers.google.com/terms/api-services-user-data-policy">
            Google API Services User Data Policy
          </a>
          , including the Limited Use requirements. Your use of Google Drive is
          also covered by{" "}
          <a href="https://policies.google.com/privacy">
            Google's privacy policy
          </a>
          .
        </p>

        <h2>Sharing, advertising, and AI</h2>
        <p>
          We do not sell or rent your personal data, and we do not share it for
          advertising. NanoboardX shows no ads and does not use advertising
          cookies. We do not use Google user data, or your workspace content, to
          train artificial intelligence or machine learning models.
        </p>

        <h2>Children</h2>
        <p>
          NanoboardX is not directed specifically at children under 13. We do
          not knowingly collect personal information from children under 13. If
          you believe a child has sent us personal information, please contact
          us.
        </p>

        <h2>Changes to this policy</h2>
        <p>
          We may update this policy when the app or its practices change. We
          will post the updated version on this page and change the effective
          date above.
        </p>

        <h2>Contact</h2>
        <p>
          For privacy questions, open an issue on{" "}
          <a href="https://github.com/SayfullahSayeb/NanoboardX/issues">
            GitHub Issues
          </a>
          . GitHub issues are public, so do not post personal information,
          passwords, or backup files there.
        </p>
      </article>
    </LandingShell>
  );
}

export function TermsPage() {
  return (
    <LandingShell>
      <article className="lp-legal">
        <Link to="/" className="lp-legal-back">
          ← Back to NanoboardX
        </Link>
        <h1>Terms of Service</h1>
        <p className="lp-legal-date">Effective date: January 1, 2027</p>

        <p>
          By using NanoboardX at{" "}
          <a href="https://nanoboardx.pages.dev/">nanoboardx.pages.dev</a>, you
          agree to these terms. If you do not agree, please do not use the app.
        </p>

        <h2>Open-source software</h2>
        <p>
          NanoboardX is open-source software released under the{" "}
          <a href="https://github.com/SayfullahSayeb/NanoboardX/blob/main/LICENSE">
            MIT License
          </a>
          . You may use, copy, modify, and distribute the source code under that
          license. These terms do not limit your rights under the MIT License.
        </p>

        <h2>Your content and backups</h2>
        <p>
          You own the content you create in NanoboardX. Your content is stored
          in your browser, and optionally in your own Google Drive if you enable
          sync. You are responsible for keeping backups of anything important.
          Clearing browser data, using private browsing, losing a device, or
          losing an encryption passphrase can cause permanent data loss. We
          cannot restore data that you have lost. Export backups regularly from{" "}
          <strong>Settings → Data</strong>.
        </p>

        <h2>Acceptable use</h2>
        <p>
          You agree not to use the hosted app to break the law, interfere with
          or disrupt the service, attempt to access other people's data without
          permission, or abuse the app's sign-in or hosting services.
        </p>

        <h2>Third-party services</h2>
        <p>
          The app is hosted by Cloudflare, and optional sync uses Google Drive.
          Your use of those services is also subject to their own terms. See our{" "}
          <Link to="/privacy">Privacy Policy</Link> for how information is
          handled.
        </p>

        <h2>No warranty</h2>
        <p>
          NanoboardX is provided <strong>as is</strong> and as available,
          without warranties of any kind, to the fullest extent permitted by
          law. We may change, suspend, or stop providing the hosted app.
        </p>

        <h2>Limitation of liability</h2>
        <p>
          To the fullest extent permitted by law, the developer and contributors
          are not liable for any loss or damage arising from your use of, or
          inability to use, NanoboardX, including loss of data. Nothing in these
          terms excludes liability that cannot be excluded by law.
        </p>

        <h2>Changes to these terms</h2>
        <p>
          We may update these terms by posting a new version on this page and
          changing the effective date above. If you continue to use NanoboardX
          after a change, the updated terms apply.
        </p>

        <h2>Contact</h2>
        <p>
          Questions about these terms can be posted on{" "}
          <a href="https://github.com/SayfullahSayeb/NanoboardX/issues">
            GitHub Issues
          </a>
          .
        </p>
      </article>
    </LandingShell>
  );
}
