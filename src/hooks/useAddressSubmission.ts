import { useLayoutEffect, useMemo } from "react";
import { AddressSubmission } from "@/lib/addressSubmission";

/** Retire pending reads on process change, close or unmount, before a late
 * promise can publish a result to the replacement view. */
export function useAddressSubmission(scope?: string, active = true, shared?: AddressSubmission) {
  const submission = useMemo(() => shared ?? new AddressSubmission(), [shared]);
  useLayoutEffect(() => () => submission.invalidate(), [submission, scope, active]);
  return submission;
}
