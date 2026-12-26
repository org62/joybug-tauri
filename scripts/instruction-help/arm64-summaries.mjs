// Reviewed supplements to the VIXL declaration comments. Keep form-specific
// choices here: e.g. scalar ADR uses the PC, SVE ADR computes vector addresses.
const scalar = {
  rev32: 'Reverse the byte order within each 32-bit word.',
  adc: 'Add both operands and the incoming carry bit.',
  adcs: 'Add both operands and the incoming carry bit, then update NZCV.',
  add: 'Add the two operands and write the sum without changing the flags.',
  adds: 'Add the two operands and update the negative, zero, carry and overflow flags.',
  adr: 'Add a signed byte offset to the current instruction address.',
  adrp: 'Add a signed page offset to the current instruction’s 4 KiB page base.',
  ands: 'Compute the bitwise AND, set N and Z from the result and clear C and V.',
  asr: 'Shift right, filling the vacated bits with the sign bit.',
  asrv: 'Shift right by a register count and replicate the sign bit.',
  at: 'Request address translation for the specified translation regime and report the result in PAR_EL1.',
  b: 'Branch unconditionally to the PC-relative target.',
  'b.cond': 'Branch to the PC-relative target if the condition selected by the suffix holds in NZCV.',
  'bc.cond': 'Branch if the condition holds in NZCV, hinting that the outcome is consistent.',
  bfc: 'Clear a field of bits in the destination without disturbing the other bits.',
  bfi: 'Replace a destination field with the low bits of the source.',
  bfm: 'Rotate the source and merge the selected bits into the destination.',
  bfxil: 'Copy a field from the source into the low bits of the destination, preserving higher bits.',
  bl: 'Save the next instruction address in X30 and branch to the PC-relative target.',
  blr: 'Save the next instruction address in X30 and branch to the address held in a register.',
  br: 'Branch to the address held in a register without saving a return address.',
  brk: 'Raise a software breakpoint exception carrying the immediate value.',
  cbnz: 'Branch if the register is nonzero, leaving NZCV unchanged.',
  cbz: 'Branch if the register is zero, leaving NZCV unchanged.',
  ccmn: 'Set flags from an addition if the condition holds, otherwise load the supplied NZCV bits.',
  ccmp: 'Set flags from a subtraction if the condition holds, otherwise load the supplied NZCV bits.',
  clrex: 'Clear the local exclusive reservation so a following store-exclusive cannot use it.',
  cmn: 'Set NZCV as for addition and discard the sum.',
  cmp: 'Compare by subtracting the second operand from the first, updating NZCV without storing the difference.',
  csdb: 'Constrain speculative use of data values produced by earlier instructions.',
  dc: 'Perform the selected data-cache maintenance operation.',
  dmb: 'Order memory accesses before and after the barrier within the specified domain.',
  drps: 'Leave debug state and resume execution with the saved processor state.',
  dsb: 'Wait for the selected earlier memory operations to complete before continuing.',
  eret: 'Return from an exception, restoring the saved processor state and program counter.',
  extr: 'Extract a register-width slice from the concatenation of the two source registers.',
  hint: 'Supply the processor with an implementation hint, acting as a no-op if unrecognized.',
  hlt: 'Request a halt for debugging, or raise an exception if halting is not enabled.',
  hvc: 'Issue a hypervisor call carrying the immediate value.',
  ic: 'Perform the selected instruction-cache maintenance operation.',
  isb: 'Refetch subsequent instructions so they observe completed changes to the execution context.',
  lsl: 'Shift bits left and fill vacated low bits with zeros.',
  lslv: 'Shift left by a register count, filling vacated bits with zeros.',
  lsr: 'Shift bits right and fill vacated high bits with zeros.',
  lsrv: 'Shift right by a register count, filling vacated bits with zeros.',
  madd: 'Multiply the first two sources and add the third source to the product.',
  mneg: 'Multiply the source operands and negate the product.',
  mov: 'Copy a register value or materialize an immediate in the destination register.',
  movk: 'Replace one 16-bit chunk of the destination and keep all other bits.',
  movn: 'Write the bitwise complement of a shifted 16-bit immediate.',
  movz: 'Place a 16-bit immediate at the selected position and zero the remaining bits.',
  msr: 'Write a system register or selected processor-state field.',
  msub: 'Subtract the product of the first two sources from the third source.',
  mul: 'Multiply the operands and keep the low register-width bits of the product.',
  neg: 'Subtract the operand from zero.',
  negs: 'Subtract the operand from zero and update NZCV.',
  ngc: 'Subtract the operand and the incoming borrow (1 − C) from zero.',
  ngcs: 'Subtract the operand and the incoming borrow (1 − C) from zero and update NZCV.',
  nop: 'Continue with the next instruction without changing registers, memory or flags.',
  pssbb: 'Block speculative loads from bypassing earlier stores to the same physical address.',
  rbit: 'Reverse the order of all bits in the register.',
  ret: 'Return to the address held in the specified register (X30 by default).',
  rev: 'Reverse the byte order of the register.',
  ror: 'Rotate bits right, wrapping displaced low bits around to the high end.',
  rorv: 'Rotate bits right by the count in a register, wrapping across the register boundary.',
  sbc: 'Subtract the second operand and the incoming borrow (1 − C) from the first.',
  sbcs: 'Subtract the second operand and the incoming borrow (1 − C) from the first and update NZCV.',
  sbfiz: 'Shift the selected low source bits left, sign-extending above and filling with zeros below.',
  sbfm: 'Rotate and mask a source bitfield, sign-extending its top bit.',
  sbfx: 'Extract the specified bitfield and sign-extend it to the register width.',
  sdiv: 'Divide signed integers, truncating toward zero and returning zero for a zero divisor.',
  sev: 'Send an event to wake processors waiting for an event.',
  sevl: 'Signal an event only to the current processor.',
  smc: 'Issue a secure monitor call carrying the immediate value.',
  smnegl: 'Negate the full 64-bit product of two signed 32-bit integers.',
  ssbb: 'Block speculative loads from bypassing earlier stores to the same virtual address.',
  sub: 'Subtract the second operand from the first without changing the flags.',
  subs: 'Subtract the second operand from the first and update NZCV.',
  svc: 'Issue a supervisor call, passing the immediate value in the exception syndrome.',
  sys: 'Perform the system operation selected by the opcode and control fields.',
  sysl: 'Perform a system operation and return its result in a general-purpose register.',
  tlbi: 'Invalidate cached address translations selected by the operation and operand.',
  tst: 'Set the flags from a bitwise AND without retaining the result.',
  ubfiz: 'Shift the selected low source bits left and clear all other bits.',
  ubfm: 'Rotate and mask the selected source bitfield, clearing all other bits.',
  ubfx: 'Extract the specified bitfield and zero-extend it to the register width.',
  udiv: 'Divide unsigned integers and return the quotient, or zero for a zero divisor.',
  umnegl: 'Negate the full 64-bit product of two unsigned 32-bit integers.',
  wfe: 'Allow the processor to wait until an event occurs.',
  wfi: 'Allow the processor to wait until an interrupt or other wake-up condition occurs.',
  yield: 'Hint that the current thread can yield execution resources to another thread.',
  abs: 'Take the absolute value of a signed integer.',
  cnt: 'Count the one bits in the source register.',
  ctz: 'Count consecutive zeros starting at the least significant bit.',
  brb: 'Perform the selected maintenance operation on the branch record buffer.',
  bti: 'Mark a valid landing point for compatible indirect branches in guarded code.',
  chkfeat: 'Check whether the requested processor feature is enabled.',
  clrbhb: 'Request that the processor clear branch history information.',
  addpt: 'Add a shifted offset to a pointer and check for address overflow.',
  maddpt: 'Add the product of two registers to a pointer and check for address overflow.',
  msubpt: 'Subtract the product of two registers from a pointer and check for address overflow.',
  subpt: 'Subtract a shifted offset from a pointer and check for address overflow.',
  tlbip: 'Invalidate selected cached translations using a pair of operand registers.',
  dgh: 'Hint that memory accesses on opposite sides of this instruction should not be combined.',
  setf8: 'Set condition flags from an 8-bit result and its extra overflow bit.',
  setf16: 'Set condition flags from a 16-bit result and its extra overflow bit.',
  gcsb: 'Synchronize accesses to the guarded control stack.',
  gcspopcx: 'Pop a guarded control stack exception record and check it against the expected value.',
  gcspopm: 'Pop a record from the guarded control stack.',
  gcspopx: 'Pop an exception record from the guarded control stack.',
  gcspushm: 'Push a register value onto the guarded control stack.',
  gcspushx: 'Push an exception record onto the guarded control stack.',
  gcsss1: 'Begin a guarded control stack switch using the supplied stack address.',
  gcsss2: 'Complete a guarded control stack switch and return the previous stack pointer.',
  gcsstr: 'Store a register into guarded control stack memory.',
  gcssttr: 'Store a register into guarded control stack memory using unprivileged access.',
  trcit: 'Pass the operand to the trace unit for instrumentation tracing.',
  ldiapp: 'Load a pair of registers with RCpc acquire ordering.',
  stilp: 'Store a pair of registers with release ordering.',
  ld64b: 'Load a 64-byte block atomically into eight consecutive registers.',
  st64b: 'Store eight consecutive registers as an atomic 64-byte block.',
  st64bv0: 'Attempt an atomic 64-byte store using ACCDATA_EL1 and report the status.',
  st64bv: 'Attempt an atomic 64-byte store and report the status.',
  addg: 'Add a scaled offset to a pointer and advance its logical memory tag.',
  cmpp: 'Compare pointer addresses without their top bytes and set NZCV.',
  gmi: 'Set the bit in a tag mask corresponding to the pointer’s logical tag.',
  irg: 'Insert a random logical allocation tag into a pointer, respecting the exclusion mask.',
  ldg: 'Load the memory allocation tag into the tag field of the destination pointer.',
  st2g: 'Write an allocation tag for two adjacent memory granules.',
  stg: 'Write the pointer’s logical tag as a memory allocation tag.',
  stz2g: 'Set allocation tags for two granules and clear their data to zero.',
  stzg: 'Set a granule’s allocation tag and clear its data to zero.',
  subg: 'Subtract a scaled offset from a pointer and adjust its logical tag.',
  subp: 'Subtract pointer addresses after discarding their top bytes.',
  subps: 'Subtract pointer addresses after discarding their top bytes and update NZCV.',
  ldgm: 'Load allocation tags for a block of memory granules into a register.',
  stgm: 'Store allocation tags from a register to a block of memory granules.',
  stzgm: 'Set allocation tags for a block of granules and zero the associated data.',
  eretaa: 'Authenticate the exception return address with key A and return from the exception.',
  eretab: 'Authenticate the exception return address with key B and return from the exception.',
  esb: 'Synchronize pending asynchronous errors before subsequent instructions execute.',
  rprfm: 'Hint that the processor should prefetch a specified range of memory.',
  sb: 'Prevent later instructions from executing speculatively across the barrier.',
  psb: 'Synchronize statistical profiling operations with the instruction stream.',
  cfp: 'Restrict speculative control-flow predictions for the selected context.',
  cpp: 'Restrict speculative cache-prefetch predictions for the selected context.',
  dvp: 'Restrict speculative data-value predictions for the selected context.',
  cosp: 'Restrict speculative execution based on other predictions for the selected context.',
  sysp: 'Perform a system operation using a register pair as its operand.',
  mrrs: 'Read a 128-bit system register into a pair of general-purpose registers.',
  msrr: 'Write a pair of general-purpose registers to a 128-bit system register.',
  tcancel: 'Cancel the current transaction and supply an immediate cancellation code.',
  tcommit: 'Complete the current transaction level and commit changes at the outermost level.',
  tstart: 'Begin a transaction and report success or the reason for failure in the destination.',
  ttest: 'Return the current transaction nesting depth.',
  tsb: 'Synchronize trace generation with execution of the instruction stream.',
  wfet: 'Wait for an event or until the supplied timer deadline.',
  wfit: 'Wait for an interrupt or until the supplied timer deadline.',
};

const vector = {
  rev32: 'Reverse the order of vector elements within each 32-bit block.',
  rev64: 'Reverse the order of vector elements within each 64-bit block.',
  abs: 'Take the absolute value of each signed integer element.',
  add: 'Add corresponding integer elements and write their sums.',
  addp: 'Add adjacent pairs of integer elements.',
  adr: 'Compute vector addresses by adding scaled offsets to base addresses.',
  asrd: 'Shift signed elements right, rounding negative values toward zero as for division.',
  bif: 'Insert source bits where the corresponding mask bit is clear.',
  bit: 'Insert source bits where the corresponding mask bit is set.',
  bsl: 'Select each bit from one of two sources using the destination as the mask.',
  clasta: 'If any lane is active, extract the element immediately after the last active lane.',
  clastb: 'If any lane is active, extract the last active element.',
  cnt: 'Count the one bits in each source element.',
  cpy: 'Copy the supplied value to active vector elements under predicate control.',
  ctermeq: 'Update loop-termination flags based on whether the two register values are equal.',
  ctermne: 'Update loop-termination flags based on whether the two register values differ.',
  dup: 'Replicate the selected value into the destination element or elements.',
  fadd: 'Add floating-point operands at the indicated precision.',
  fabs: 'Clear the sign bit to produce the floating-point absolute value.',
  fabd: 'Return the absolute difference between floating-point values.',
  famax: 'Return the larger absolute magnitude of the floating-point operands.',
  famin: 'Return the smaller absolute magnitude of the floating-point operands.',
  fccmp: 'Compare floating-point values if the condition holds, otherwise load the supplied NZCV bits.',
  fccmpe: 'Conditionally compare floating-point values, signaling on any NaN, or load the supplied NZCV bits.',
  fcmp: 'Compare floating-point values and set NZCV, including an unordered result for NaNs.',
  fcmpe: 'Compare floating-point values and set NZCV, signaling invalid operation for any NaN.',
  fcmuo: 'Mark lanes unordered when either floating-point operand is NaN.',
  fcsel: 'Select one of two floating-point registers according to the condition flags.',
  fcpy: 'Copy the floating-point immediate to selected vector elements.',
  fcvtn2: 'Narrow floating-point elements into the upper half of the destination.',
  fcvtx: 'Convert to a narrower floating-point format using round-to-odd.',
  fcvtx2: 'Narrow floating-point values with round-to-odd into the upper half of the destination.',
  fdiv: 'Divide the first floating-point operand by the second.',
  fdivr: 'Divide the second floating-point operand by the first in active lanes.',
  fdot: 'Accumulate dot products of FP8 elements into wider floating-point lanes.',
  fexpa: 'Construct floating-point estimates of powers of two from exponent and table-index fields.',
  fcmla: 'Accumulate a rotated complex floating-point partial product.',
  fmla: 'Accumulate floating-point products into the destination with a single rounding per result.',
  fmls: 'Subtract floating-point products from the destination with a single rounding per result.',
  fmadd: 'Compute the floating-point product plus the addend with one rounding.',
  fmov: 'Copy a floating-point value or transfer its bit pattern without numeric conversion.',
  fmsub: 'Subtract a floating-point product from the addend with one rounding.',
  fmul: 'Multiply floating-point operands at the indicated precision.',
  fmulx: 'Multiply floating-point operands, producing signed two for zero times infinity.',
  fneg: 'Invert the sign bit of each floating-point value.',
  fnmadd: 'Negate the sum of the floating-point product and addend with one rounding.',
  fnmsub: 'Subtract the addend from the floating-point product with one rounding.',
  fnmul: 'Negate the floating-point product.',
  frecps: 'Compute a reciprocal refinement step by subtracting the product from two.',
  frsqrts: 'Compute a reciprocal-square-root refinement step as half of three minus the product.',
  fscale: 'Scale floating-point values by powers of two using integer exponents.',
  fsqrt: 'Calculate the floating-point square root of each input value.',
  fsub: 'Subtract the second floating-point operand from the first.',
  fsubr: 'Subtract the first floating-point operand from the second in active lanes.',
  bfcvt: 'Convert single-precision values to bfloat16.',
  bfcvtn: 'Narrow single-precision elements to bfloat16 in the low half of the destination.',
  bfcvtn2: 'Narrow single-precision elements to bfloat16 in the upper half of the destination.',
  bfcvtnt: 'Convert active single-precision elements to bfloat16 in the top half of each element pair.',
  bfdot: 'Accumulate pairwise bfloat16 dot products into single-precision lanes.',
  bfmlalb: 'Accumulate products of bottom bfloat16 elements into single-precision lanes.',
  bfmlalt: 'Accumulate products of top bfloat16 elements into single-precision lanes.',
  bfmmla: 'Accumulate a bfloat16 matrix product into single-precision elements.',
  cdot: 'Accumulate complex integer dot products with the specified rotation.',
  cmla: 'Accumulate a rotated complex integer partial product.',
  fmlslb: 'Subtract products of bottom half-precision elements from single-precision accumulators.',
  fmlslt: 'Subtract products of top half-precision elements from single-precision accumulators.',
  index: 'Build a vector of successive indices from a starting value and step.',
  ins: 'Replace one vector element with the supplied register or selected lane.',
  insr: 'Shift the vector by one element and insert a scalar at its low end.',
  lasta: 'Extract the element following the last active lane, wrapping back to the first lane.',
  lastb: 'Extract the last active element, or the final element when none is active.',
  ldap1: 'Load a single vector element with RCpc acquire ordering.',
  luti2: 'Look up vector elements in a table using packed 2-bit indices.',
  luti4: 'Look up vector elements in a table using packed 4-bit indices.',
  mov: 'Copy the specified register, lane or immediate into the selected destination elements.',
  movi: 'Generate vector elements from the encoded immediate.',
  movprfx: 'Copy source elements to prepare the destination of a following destructive vector operation.',
  mul: 'Multiply integer elements and retain the low part of each product.',
  mvni: 'Generate vector elements by inverting the expanded immediate.',
  neg: 'Negate each signed integer element.',
  not: 'Invert the bits of the source in each selected element.',
  pmul: 'Multiply each pair of binary polynomials without carries, retaining the low part.',
  pmull: 'Multiply binary polynomials without carries, retaining the full products.',
  pmull2: 'Multiply binary polynomials from the upper halves without carries, retaining the full products.',
  ptest: 'Set NZCV by testing the source predicate under the governing predicate.',
  punpkhi: 'Widen predicate elements from the upper half.',
  punpklo: 'Widen predicate elements from the lower half.',
  ptrues: 'Initialize a predicate from the pattern and update condition flags.',
  rbit: 'Reverse the order of bits within each element.',
  rdffrs: 'Read the first-fault register under a predicate and update condition flags.',
  rev: 'Reverse the order of elements in the vector or predicate.',
  revb: 'Reverse the bytes within each active element.',
  revh: 'Reverse the halfwords within each active element.',
  revw: 'Reverse the words within each active element.',
  sel: 'Choose each element from one of two sources according to the predicate.',
  smstart: 'Enable streaming mode, ZA matrix storage, or both as selected.',
  smstop: 'Disable streaming mode, ZA matrix storage, or both as selected.',
  stl1: 'Store a single vector element with release ordering.',
  sub: 'Subtract corresponding integer elements of the second operand from the first.',
  tbl: 'Look up elements in a register table, returning zero for an out-of-range index.',
  tbx: 'Look up elements in a register table, keeping the destination for an out-of-range index.',
  sm3ss1: 'Calculate the SS1 intermediate value for an SM3 round.',
  sm4e: 'Update the SM4 state through four rounds using the supplied round keys.',
  sm4ekey: 'Generate four new SM4 round keys from the previous keys and constants.',
};

const common = {
  bics: 'Clear the bits selected by the second operand and update the condition flags.',
  ldr: 'Load the value at the effective address into the destination register.',
  ldp: 'Load two consecutive memory values into a pair of registers.',
  ldur: 'Load a register from memory using an unscaled signed byte offset.',
  orn: 'Compute the bitwise OR of the first operand with the complement of the second.',
  stp: 'Store a pair of registers at consecutive memory addresses.',
  str: 'Store the source register value at the effective address.',
  stur: 'Store a register to memory using an unscaled signed byte offset.',
  ldapur: 'Load a register with RCpc acquire ordering using an unscaled signed byte offset.',
  stlur: 'Store a register with release ordering using an unscaled signed byte offset.',
};

const relation = {
  eq: 'equal to', ne: 'not equal to', gt: 'greater than', ge: 'greater than or equal to',
  lt: 'less than', le: 'less than or equal to', hi: 'higher than', hs: 'higher than or equal to',
  lo: 'lower than', ls: 'lower than or equal to',
};

function vectorFamily(name, ext) {
  let m = /^(f?)(ac|cmp?)(eq|ne|gt|ge|lt|le|hi|hs|lo|ls)$/.exec(name);
  if (m) {
    const kind = m[2] === 'ac' ? 'absolute floating-point' : m[1] ? 'floating-point'
      : /^(hi|hs|lo|ls)$/.test(m[3]) ? 'unsigned' : /^(eq|ne)$/.test(m[3]) ? 'integer' : 'signed';
    return `Mark lanes where the first ${kind} value is ${relation[m[3]]} the second.`;
  }
  m = /^(ld|st)([1-4])(r?)$/.exec(name);
  if (m) {
    const count = `${m[2]}-element`;
    if (m[3]) return `Load one ${count} structure and replicate each field across its vector.`;
    return m[1] === 'ld' ? `Load ${count} structures into vector registers, separating their fields.`
      : `Store vector elements as ${count} structures, interleaving their fields.`;
  }
  m = /^([su])q?(?:d)?m(ull|lal|lsl)(2|b|t|bt)?$/.exec(name);
  if (m) {
    const kind = m[1] === 's' ? 'signed' : 'unsigned';
    const half = { 2: ' from the upper half', b: ' from bottom lanes', t: ' from top lanes', bt: ' from bottom and top lanes' }[m[3]] ?? '';
    const action = { ull: '', lal: ' and add to the accumulator', lsl: ' and subtract from the accumulator' }[m[2]];
    const doubling = name.includes('qd');
    return `Multiply ${kind} inputs${half}, ${doubling ? 'double and ' : ''}widen the product${action}${doubling ? ' with saturation' : ''}.`;
  }
  m = /^([su])mulh$/.exec(name);
  if (m) return `Keep the high half of each ${m[1] === 's' ? 'signed' : 'unsigned'} integer product.`;
  m = /^(s|u)?(q)?(inc|dec|cnt)(b|h|w|d|p)$/.exec(name);
  if (m) {
    const verb = { inc: 'Increment by', dec: 'Decrement by', cnt: 'Return' }[m[3]];
    const size = { b: 8, h: 16, w: 32, d: 64 }[m[4]];
    const count = size ? `the scaled count of ${size}-bit lanes selected by the pattern` : 'the count of active predicate elements';
    return `${verb} ${count}${m[2] ? ` with ${m[1] === 's' ? 'signed' : 'unsigned'} saturation` : ''}.`;
  }
  m = /^(trn|zip|uzp)([12])$/.exec(name);
  if (m) {
    const first = m[2] === '1';
    if (m[1] === 'zip') return `Interleave the ${first ? 'lower' : 'upper'} halves of the two sources.`;
    return `${m[1] === 'trn' ? 'Interleave' : 'Concatenate'} the ${first ? 'even' : 'odd'} elements from both sources.`;
  }
  m = /^(b?)f([12])cvtl(2?)$/.exec(name);
  if (m) return `Convert ${m[3] ? 'upper' : 'lower'} FP8 elements to ${m[1] ? 'bfloat16' : 'half precision'} using source format ${m[2]}.`;
  if (ext.FP8FMA) return `Accumulate selected FP8 products in ${name.startsWith('fmlall') ? 'single' : 'half'} precision.`;
  m = /^sm3partw([12])$/.exec(name);
  if (m) return `Perform step ${m[1]} of SM3 message schedule expansion.`;
  m = /^sm3tt([12])([ab])$/.exec(name);
  if (m) return `Update the SM3 state using the TT${m[1]} function for ${m[2] === 'a' ? 'rounds 0–15' : 'rounds 16–63'}.`;
}

const atomicOp = {
  add: 'add the source to', clr: 'clear selected bits in', eor: 'XOR the source into', set: 'set selected bits in',
  smax: 'store the larger signed value in', smin: 'store the smaller signed value in',
  umax: 'store the larger unsigned value in', umin: 'store the smaller unsigned value in',
  cas: 'compare and conditionally replace', swp: 'exchange the source with',
};

function atomic(name) {
  const [, prefix, op, pair, order, width] = /^(rcws?|ld|st)?(cas|swp|add|clr|eor|set|[su]m(?:ax|in))(p?)(a?l?)([bh]?)$/.exec(name);
  const size = pair ? 'a pair of values' : width === 'b' ? 'a byte' : width === 'h' ? 'a halfword' : 'a value';
  const memory = prefix?.startsWith('rcw') ? 'in a translation table under read-check-write controls' : 'in memory';
  const result = prefix === 'st' ? '' : ', returning the original contents';
  const ordering = { a: 'acquire', l: 'release', al: 'acquire-release' }[order];
  return `Atomically ${atomicOp[op]} ${size} ${memory}${result}${ordering ? ` (${ordering} ordering)` : ''}.`;
}

function memoryOperation(name) {
  const [, op, stage, hints] = /^(cpyf?|setg?)([pme])(.*)$/.exec(name);
  const phase = { p: 'Start', m: 'Continue', e: 'Finish' }[stage];
  const operation = { cpy: 'a block copy', cpyf: 'a forward block copy', set: 'a byte fill', setg: 'a byte fill with allocation tags' }[op];
  const qualifiers = [];
  for (const [, side, hint] of hints.matchAll(/([rw]?)([tn])/g)) {
    const access = { r: 'reads', w: 'writes', '': 'accesses' }[side];
    qualifiers.push(`${hint === 't' ? 'unprivileged' : 'non-temporal'} ${access}`);
  }
  return `${phase} ${operation}${qualifiers.length ? ` with ${qualifiers.join(' and ')}` : ''}.`;
}

function scalarFamily(name, ext) {
  if (ext.LSE || ext.THE) return atomic(name);
  if (ext.MOPS) return memoryOperation(name);
  if (ext.CRC32) {
    const size = { b: 8, h: 16, w: 32, x: 64 }[name.at(-1)];
    return `Update a ${name.startsWith('crc32c') ? 'CRC-32C' : 'CRC-32'} checksum with ${size} bits of input.`;
  }
  if (name.startsWith('dcps')) return `Change debug state to exception level ${name.at(-1)}.`;
  let m = /^(ld|st)(a|l)?x([rp])([bh]?)$/.exec(name);
  if (m) {
    const size = m[3] === 'p' ? 'a register pair' : { b: 'a byte', h: 'a halfword', '': 'a register' }[m[4]];
    if (m[1] === 'ld') return `Load ${size}${m[2] ? ' with acquire ordering' : ''} and establish an exclusive reservation.`;
    return `Store ${size}${m[2] ? ' with release ordering' : ''} if the exclusive reservation holds, reporting zero on success.`;
  }
  m = /^(ld|st)(tr|lar|llr)(s?)([bhw]?)$/.exec(name);
  if (m) {
    const size = { b: 'a byte', h: 'a halfword', w: 'a word', '': 'a register' }[m[4]];
    const mode = { tr: 'using unprivileged access', lar: 'with limited-order acquire semantics', llr: 'with limited-order release semantics' }[m[2]];
    return `${m[1] === 'ld' ? 'Load' : 'Store'} ${size} ${mode}${m[3] ? ' and sign-extend the result' : ''}.`;
  }
}

export function explanation(name, { category, ext }, seed) {
  if (common[name]) return common[name];
  const override = category.GP ? scalar[name] ?? scalarFamily(name, ext) : vector[name] ?? vectorFamily(name, ext);
  if (override) return override;
  // The first VIXL overload may mention optional indexing or a scalar source.
  return seed?.replace(' (by element)', '').replace(' (indexed)', '').replace('. Using key', ', using key');
}
