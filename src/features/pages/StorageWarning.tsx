import { Link } from "react-router-dom";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useMe } from "@/data/auth";
import { fmtBytes } from "@/lib/format";
import { hostedStorageWarning } from "@/lib/usage";

export function StorageWarning() {
  const me = useMe();
  const usage = me.data?.usage;
  if (!hostedStorageWarning(usage) || !usage?.limits) return null;

  const percent = Math.min(
    100,
    Math.round((usage.storageBytes / usage.limits.maxStorageBytes) * 100),
  );

  return (
    <Alert className="mt-6">
      <AlertTitle>Storage is {percent}% full</AlertTitle>
      <AlertDescription>
        You are using {fmtBytes(usage.storageBytes)} of {fmtBytes(usage.limits.maxStorageBytes)}.
        Trash uses space until items are purged. Open{" "}
        <Link to="/files/trash" className="font-medium text-foreground">
          Trash
        </Link>{" "}
        or{" "}
        <Link to="/settings#usage" className="font-medium text-foreground">
          Usage
        </Link>{" "}
        to reclaim space.
      </AlertDescription>
    </Alert>
  );
}
