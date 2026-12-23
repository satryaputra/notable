import { RecentFilesTab } from "@/features/library/ItemTabs";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { QuickCreatePage } from "./QuickCreatePage";

export function RecentsPage() {
  // On short screens let the cards scroll away so the list remains usable.
  const fixed = useMediaQuery("(min-width: 768px) and (min-height: 640px)");
  return (
    <QuickCreatePage title="Recents" subtitle="Recently edited across projects" fixed={fixed}>
      <RecentFilesTab scroll={fixed} />
    </QuickCreatePage>
  );
}
