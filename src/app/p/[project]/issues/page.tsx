import IssuesPage from "@/components/pages/IssuesPage";
import { ts } from "../../../../../server/i18n/server.mjs";

export const dynamic = "force-dynamic";
export function generateMetadata() {
  return { title: ts("issues.title") };
}

export default function Page() {
  return <IssuesPage />;
}
