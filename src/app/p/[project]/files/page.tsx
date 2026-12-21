import FilesPage from "@/components/pages/FilesPage";
import { ts } from "../../../../../server/i18n/server.mjs";

export const dynamic = "force-dynamic";
export function generateMetadata() {
  return { title: ts("fmap.title") };
}

export default function Page() {
  return <FilesPage />;
}
