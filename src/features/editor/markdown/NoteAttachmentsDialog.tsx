import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useHostedMemberFileRestrictions } from "@/data/fileCapabilities";
import { invalidations } from "@/data/invalidations";
import { formatBytes } from "@/features/collection/model";
import { type NoteAttachment, noteAttachments } from "@/lib/api/client";
import { keys } from "@/lib/api/query-keys";
import { errorMessage } from "@/lib/errors";

function AttachmentRow({ noteId, image }: { noteId: string; image: NoteAttachment }) {
  const qc = useQueryClient();
  const restricted = useHostedMemberFileRestrictions();
  const save = useMutation({
    mutationFn: () => noteAttachments.saveToFiles(noteId, image.id),
    onSuccess: () => {
      invalidations.fileMutated(qc);
      toast.success("Saved a copy to Files");
    },
    onError: (error) => toast.error(errorMessage(error, "Could not save this image.")),
  });
  return (
    <li className="flex items-center gap-3">
      <a
        href={noteAttachments.url(noteId, image.id)}
        target="_blank"
        rel="noreferrer"
        aria-label={`Open ${image.name}`}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-lg hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      >
        <img
          alt=""
          loading="lazy"
          src={noteAttachments.url(noteId, image.id)}
          className="size-11 shrink-0 rounded-lg bg-muted object-cover"
        />
        <span className="min-w-0">
          <span className="block truncate font-medium" title={image.name}>
            {image.name}
          </span>
          <span className="block text-xs text-muted-foreground">
            {formatBytes(image.sizeBytes)}
          </span>
        </span>
      </a>
      {restricted ? null : (
        <Button
          variant="secondary"
          size="sm"
          className="h-8 rounded-lg sm:h-7"
          disabled={save.isPending || save.isSuccess}
          onClick={() => save.mutate()}
        >
          {save.isPending ? "Saving…" : save.isSuccess ? "Saved" : "Save to Files"}
        </Button>
      )}
    </li>
  );
}

export function NoteAttachmentsDialog({
  noteId,
  onClose,
}: {
  noteId: string;
  onClose: () => void;
}) {
  const query = useQuery({
    queryKey: keys.files.attachments(noteId),
    queryFn: () => noteAttachments.list(noteId),
    staleTime: 0,
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] min-w-0 flex-col sm:max-w-lg">
        <DialogTitle className="pr-6">Attachments</DialogTitle>
        {query.isPending ? (
          <p role="status" className="text-muted-foreground">
            Loading attachments…
          </p>
        ) : query.isError ? (
          <div role="alert" className="flex items-center justify-between gap-3">
            Could not load attachments.
            <Button size="sm" variant="secondary" onClick={() => void query.refetch()}>
              Retry
            </Button>
          </div>
        ) : query.data.length ? (
          <ul className="-m-1 grid gap-4 overflow-y-auto p-1">
            {query.data.map((image) => (
              <AttachmentRow key={image.id} noteId={noteId} image={image} />
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">No images attached to this note yet.</p>
        )}
      </DialogContent>
    </Dialog>
  );
}
