/** A failure as an alert, in the words `friendlyErrorMessage` chooses. */
import { friendlyErrorMessage } from "../shared/error-copy";
import { Alert } from "../ui/Alert";

interface ErrorAlertProps {
  error: unknown;
}

export function ErrorAlert({ error }: ErrorAlertProps) {
  if (!error) return null;
  return (
    <div class="pk">
      <Alert tone="danger">{friendlyErrorMessage(error)}</Alert>
    </div>
  );
}
