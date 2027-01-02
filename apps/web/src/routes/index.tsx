import { createFileRoute } from "@tanstack/react-router";
import { LandingPage } from "@/components/landing/landing-page";
import { i18n } from "@/lib/i18n";
import { pageMeta } from "@/lib/seo";

export const Route = createFileRoute("/")({
  component: LandingPage,
  head: () => {
    const title = i18n.t("landing:head.title");
    const description = i18n.t("landing:head.description");
    return pageMeta(title, description);
  },
});
