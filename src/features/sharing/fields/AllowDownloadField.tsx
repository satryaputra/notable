// Allow-downloads switch for a share link. Every visitor link is read-only,
// so downloads are always an independent owner choice.

import { Toggle } from "@/components/ui/toggle";

export function AllowDownloadField({
  value,
  onChange,
  id,
}: {
  value: boolean;
  onChange: (next: boolean) => void;
  id?: string;
}) {
  return <Toggle id={id} label="Allow downloads" checked={value} onChange={onChange} />;
}
