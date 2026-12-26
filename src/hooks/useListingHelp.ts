import { useLayoutEffect, useRef } from 'react';
import type { Instruction } from './useAssemblyView';
import type { Architecture } from '@/lib/instructionHelp';
import type { InstructionHelpTarget } from '@/lib/instructionHelpTarget';

/** Resolve every source of a pick against the accepted listing, never a captured row. */
export function useListingHelp(
  target: InstructionHelpTarget, arch: Architecture | null, instructions: Instruction[],
  addrIndex: Map<string, number>, selection: { anchor: string | null }, anchor: bigint | null,
  followSeq: number, loaded: boolean,
) {
  // An explicit reveal inside a range can differ from its selection anchor.
  // Keep the address even if a patch temporarily removes that instruction.
  const picked = useRef<string | undefined>(undefined);
  const previous = useRef({ target, selection, anchor, followSeq });
  useLayoutEffect(() => {
    const prev = previous.current;
    previous.current = { target, selection, anchor, followSeq };
    // Resuming clears the PC marker, but isn't navigation.
    if (target !== prev.target || selection !== prev.selection || followSeq !== prev.followSeq ||
        (anchor !== null && anchor !== prev.anchor)) {
      picked.current = undefined;
    }
    picked.current ??= selection.anchor ?? (anchor !== null ? `0x${anchor.toString(16)}` : undefined);
    if (!instructions.length && !loaded) return;
    const index = picked.current === undefined ? undefined : addrIndex.get(picked.current.toUpperCase());
    target.publish(arch, index === undefined ? undefined : instructions[index]);
  }, [target, arch, instructions, addrIndex, selection, anchor, followSeq, loaded]);

  return (address: string) => {
    const index = addrIndex.get(address.toUpperCase());
    if (index === undefined || !arch) return;
    picked.current = address;
    target.publish(arch, instructions[index], true);
  };
}
