import { useMutation, useQueryClient } from "@tanstack/react-query";
import { knowledge } from "../../api/knowledge.js";
import { ConfirmButton } from "../ConfirmButton.js";

export function ForgetSession({ sessionRef, onDone }: { sessionRef: string; onDone: () => void }) {
  const qc = useQueryClient();
  const forget = useMutation({
    mutationFn: () => knowledge.forgetSession(sessionRef),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["sessions"] });
      void qc.invalidateQueries({ queryKey: ["knowledge"] });
      onDone();
    },
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ConfirmButton
        question="Take this session out of the memory? Its file on this computer stays."
        confirmLabel="Take out"
        onConfirm={() => forget.mutate()}
        disabled={forget.isPending}
      >
        Take out of the memory
      </ConfirmButton>
      {forget.error && <span role="alert" className="text-error text-xs">{forget.error.message}</span>}
    </div>
  );
}
