import ProjectsPage from "@/components/pages/ProjectsPage";
import { ts } from "../../../../../server/i18n/server.mjs";

export const dynamic = "force-dynamic";
export function generateMetadata() {
  return { title: ts("gp.title") };
}

export default function Page() {
  return <ProjectsPage />;
}
