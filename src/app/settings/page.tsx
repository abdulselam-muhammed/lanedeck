import { Suspense } from "react";
import SettingsPage from "@/components/pages/SettingsPage";
import { ts } from "../../../server/i18n/server.mjs";

export const dynamic = "force-dynamic";
export const generateMetadata = () => ({ title: ts("pages.settings.title") });

export default function Page() {
  return (
    <Suspense fallback={null}>
      <SettingsPage />
    </Suspense>
  );
}
