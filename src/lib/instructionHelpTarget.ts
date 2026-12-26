import type { Instruction } from '@/hooks/useAssemblyView';
import type { Architecture } from './instructionHelp';

export type HelpRow = Pick<Instruction, 'address' | 'bytes' | 'mnemonic' | 'op_str' | 'is_invalid'> & { arch: Architecture };

/** One host and process/image generation. Only explicit reveal opens the tab. */
export class InstructionHelpTarget {
  private listeners = new Set<() => void>();
  private snapshot: { row: HelpRow | null; reveal: number } = { row: null, reveal: 0 };

  constructor(private readonly show: () => void) {}

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  publish(arch: Architecture | null, instruction?: Instruction, reveal = false) {
    const old = this.snapshot.row;
    let row: HelpRow | null = null;
    if (arch && instruction) {
      const { address, bytes, mnemonic, op_str, is_invalid } = instruction;
      if (!reveal && old?.arch === arch && old.address === address && old.bytes === bytes &&
        old.mnemonic === mnemonic && old.op_str === op_str && old.is_invalid === is_invalid) return;
      row = { arch, address, bytes, mnemonic, op_str, is_invalid };
    } else if (!old) return;
    this.snapshot = { row, reveal: this.snapshot.reveal + Number(reveal) };
    this.listeners.forEach(listener => listener());
    if (reveal) this.show();
  }
}
