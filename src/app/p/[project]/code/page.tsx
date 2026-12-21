import { Suspense } from "react";
import CodePage from "@/components/pages/CodePage";
import { ts } from "../../../../../server/i18n/server.mjs";

export const dynamic = "force-dynamic";
export function generateMetadata() {
  return { title: ts("code.title") };
}

export default function Page() {
  return (
    <Suspense>
      <CodePage />
    </Suspense>
  );
}
