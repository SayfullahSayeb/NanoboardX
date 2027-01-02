import { Code2, Globe, Heart, MessageCircle, Scale } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { BackgroundLogo } from "@/components/common/logo";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { SettingsHeading } from "../../../heading";

const MIT_LICENSE = `MIT License

Copyright (c) 2027 Sayfullah Sayeb

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const GITHUB_URL = "https://github.com/SayfullahSayeb/NanoboardX";
const ISSUES_URL = "https://github.com/SayfullahSayeb/NanoboardX/issues";
const WEBSITE_URL = "https://nanoboardx.pages.dev/";

function ExternalLinkButton({
  href,
  icon: Icon,
  label,
}: {
  href: string;
  icon: typeof Code2;
  label: string;
}) {
  return (
    <Button
      nativeButton={false}
      render={<a href={href} target="_blank" rel="noreferrer" />}
      size="sm"
      variant="outline"
    >
      <Icon aria-hidden="true" />
      {label}
    </Button>
  );
}

export const AboutSettings = () => {
  const { t } = useTranslation("settings");
  const [licensesOpen, setLicensesOpen] = useState(false);

  return (
    <div className="flex flex-col gap-7">
      <SettingsHeading title={t("about.title")} />

      <section className="flex items-center gap-4 border-t border-border pt-7">
        <BackgroundLogo className="size-14 shrink-0 rounded-xl" />
        <div className="flex flex-col gap-0.5">
          <h3 className="font-heading text-lg font-semibold text-primary">
            NanoboardX
          </h3>
          <p className="text-xs text-muted-foreground">
            {t("about.versionLine", {
              version: __APP_VERSION__,
            })}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("about.stackLine")}
          </p>
        </div>
      </section>

      <section className="flex flex-wrap gap-2">
        <ExternalLinkButton
          href={GITHUB_URL}
          icon={Code2}
          label={t("about.sourceCode")}
        />
        <ExternalLinkButton
          href={ISSUES_URL}
          icon={MessageCircle}
          label={t("about.reportIssue")}
        />
        <ExternalLinkButton
          href={WEBSITE_URL}
          icon={Globe}
          label={t("about.website")}
        />
        <Button
          size="sm"
          variant="outline"
          onClick={() => setLicensesOpen(true)}
        >
          <Scale aria-hidden="true" />
          {t("about.licenses")}
        </Button>
      </section>

      <section className="flex flex-col gap-3 rounded-lg border border-border p-5">
        <div className="flex items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-secondary text-primary">
            <Heart aria-hidden="true" className="size-4" />
          </span>
          <div className="flex flex-col gap-1">
            <h4 className="text-sm font-medium text-primary">
              {t("about.supportTitle")}
            </h4>
            <p className="max-w-prose text-xs text-muted-foreground">
              {t("about.supportDescription")}
            </p>
          </div>
        </div>
        <div>
          <ExternalLinkButton
            href={GITHUB_URL}
            icon={Heart}
            label={t("about.supportButton")}
          />
        </div>
      </section>

      <p className="text-xs text-muted-foreground">{t("about.footnote")}</p>

      <nav
        aria-label={t("legal.label")}
        className="flex flex-wrap gap-x-4 gap-y-2 border-t border-border pt-5 text-sm text-muted-foreground"
      >
        <Link
          to="/privacy"
          className="underline underline-offset-4 hover:text-foreground"
        >
          {t("legal.privacy")}
        </Link>
        <Link
          to="/terms"
          className="underline underline-offset-4 hover:text-foreground"
        >
          {t("legal.terms")}
        </Link>
      </nav>

      <Dialog open={licensesOpen} onOpenChange={setLicensesOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("about.licensesDialogTitle")}</DialogTitle>
            <DialogDescription>
              {t("about.licensesDialogDescription")}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <pre className="rounded border border-border bg-muted/40 p-4 font-sans text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
              {MIT_LICENSE}
            </pre>
          </DialogPanel>
        </DialogContent>
      </Dialog>
    </div>
  );
};
