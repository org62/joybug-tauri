export interface GraphInstruction {
  address: string;
  mnemonic: string;
  op_str: string;
  is_flow: boolean;
}

export interface GraphBlock {
  start: string;
  instructions: GraphInstruction[];
  exits: string[];
}

export interface GraphEdge {
  source: string;
  target: string;
  kind: "taken" | "fallthrough" | "jump" | "resume";
}

export interface FunctionGraph {
  status: "ok";
  start: string;
  name: string | null;
  symbol_modules: string[];
  end: string | null;
  partial: string | null;
  blocks: GraphBlock[];
  edges: GraphEdge[];
}

export type FunctionGraphResult = FunctionGraph | { status: "unavailable"; reason: string };

export type GraphLoader = (address: string) => Promise<FunctionGraphResult>;
export type AddressFormatter = (address: string) => string;

/** Host navigation can supply padded or uppercase hex. Never round a VA through Number. */
export function graphAddress(address: string | null): string | null {
  return address == null ? null : `0x${BigInt(address).toString(16)}`;
}

export interface GraphRowLocation { block: string; index: number }

export function indexGraphRows(graph: FunctionGraph): Map<string, GraphRowLocation> {
  const rows = new Map<string, GraphRowLocation>();
  for (const block of graph.blocks) {
    block.instructions.forEach(({ address }, index) => rows.set(address, { block: block.start, index }));
  }
  return rows;
}
