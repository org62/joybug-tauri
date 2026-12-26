// Corrections and additions to the XML vector titles. Only share descriptions
// across encodings when they do not assume a register length or masking mode.
const descriptions = {
  PADDSIW: 'Add signed words with saturation into the implicit vector destination.',
  PAVEB: 'Average corresponding bytes of two packed values on Cyrix.',
  PDISTIB: 'Accumulate absolute byte differences in the implicit destination with unsigned saturation.',
  PMACHRIW: 'Accumulate rounded high parts of signed word products in the implicit destination.',
  PMAGW: 'Choose the signed word of greater magnitude in each pair.',
  PMULHRIW: 'Multiply signed words and put the rounded high results in the implicit destination.',
  PMVGEZB: 'Copy bytes from memory where the corresponding implicit signed byte is nonnegative.',
  PMVLZB: 'Copy bytes from memory where the corresponding implicit signed byte is negative.',
  PMVNZB: 'Copy bytes from memory where the corresponding implicit byte is nonzero.',
  PMVZB: 'Copy bytes from memory where the corresponding implicit byte is zero.',
  PSUBSIW: 'Subtract signed words with saturation into the implicit vector destination.',
  PF2ID: 'Convert packed floating-point values to signed doubleword integers.',
  PF2IW: 'Convert packed floating-point values to signed word integers.',
  PFACC: 'Sum each pair of packed floating-point values and collect the sums in the destination.',
  PFNACC: 'Subtract adjacent floating-point values in each operand and collect the differences.',
  PFPNACC: 'Subtract adjacent floating-point values in the first operand and add those in the second.',
  PFRCP: 'Approximate the reciprocal of the low floating-point value and duplicate it in both lanes.',
  PFRSQRT: 'Approximate the reciprocal square root of the low floating-point value and duplicate it in both lanes.',
  PSWAPD: 'Exchange the two 32-bit halves of the packed source.',
  EXTRQ: 'Extract a run of bits from the low quadword of the XMM register.',
  INSERTQ: 'Replace a run of bits in the low destination quadword with bits from the source.',
  MOVNTI: 'Write the integer register to memory with a non-temporal hint.',
  PMULHRW: 'Multiply corresponding signed words and retain the rounded high halves.',
  LDTILECFG: 'Load tile dimensions and configuration from memory and initialize tile data.',
  STTILECFG: 'Save the current tile configuration to memory.',
  TILELOADD: 'Load a tile from memory one row at a time using the specified stride.',
  TILELOADDT1: 'Load a tile from strided memory rows with a hint to avoid some cache levels.',
  TILESTORED: 'Store the tile to memory one row at a time using the specified stride.',
  TILEZERO: 'Clear all data in the selected tile register.',
  TILERELEASE: 'Release tile state by resetting the configuration and tile registers.',
  TCMMIMFP16PS: 'Accumulate imaginary parts of complex half-precision tile products into single-precision elements.',
  TCMMRLFP16PS: 'Accumulate real parts of complex half-precision tile products into single-precision elements.',
  VBCSTNEBF162PS: 'Convert a bfloat16 value to single precision and broadcast it across the vector.',
  VBCSTNESH2PS: 'Convert a half-precision value to single precision and broadcast it across the vector.',
  VCVTPH2QQ: 'Convert packed half-precision values to signed 64-bit integers.',
  VCVTTPH2QQ: 'Truncate packed half-precision values toward zero to form signed 64-bit integers.',
  VCVTPS2PH: 'Round packed single-precision values to half precision.',
  VCVTPS2PHX: 'Round packed single-precision values to half precision.',
  VFMULCPH: 'Multiply corresponding packed complex half-precision numbers.',
  VMULSH: 'Multiply the low scalar half-precision floating-point values.',
  VMOVW: 'Transfer a 16-bit value to or from the low word of an XMM register.',
  VP4DPWSSD: 'Accumulate four groups of signed word dot products into packed signed doublewords.',
  VP4DPWSSDS: 'Accumulate four groups of signed word dot products into signed doublewords with saturation.',
  VPCMOV: 'Choose each result bit from one of two packed sources using the corresponding mask bit.',
  VPMADD52HUQ: 'Multiply unsigned 52-bit values and add the high 52 bits of each product to a 64-bit accumulator.',
  VPMADD52LUQ: 'Multiply unsigned 52-bit values and add the low 52 bits of each product to a 64-bit accumulator.',
  VPPERM: 'Select and transform bytes from two vectors according to a control vector.',
  VZEROALL: 'Clear the vector registers addressable by VEX in the current execution mode.',
  VZEROUPPER: 'Clear bits above the low 128 in vector registers addressable by VEX, preserving the XMM values.',
  KUNPCKBW: 'Concatenate two byte masks into a 16-bit mask.',
  KUNPCKWD: 'Concatenate two word masks into a 32-bit mask.',
  KUNPCKDQ: 'Concatenate two doubleword masks into a 64-bit mask.',
  UNDOC: 'This is an undocumented, processor-specific encoding with no defined portable operation.',
};

for (const prefix of ['', 'V']) {
  for (const [key, description] of Object.entries({
    LDMXCSR: 'Load SIMD exception masks, status and rounding controls from memory into MXCSR.',
    STMXCSR: 'Store the SIMD control and status register MXCSR to memory.',
    MOVD: 'Transfer a 32-bit value to or from the low doubleword of a multimedia or vector register.',
    MOVQ: 'Transfer a 64-bit value to or from the low quadword of a multimedia or vector register.',
    MOVDQA: 'Copy a packed integer vector, requiring any memory operand to be aligned to the vector width.',
    MOVDQU: 'Copy a packed integer vector without requiring vector alignment in memory.',
    MOVNTDQ: 'Store a packed integer vector to memory with a non-temporal hint.',
    MOVNTDQA: 'Load a packed integer vector from aligned memory with a non-temporal hint.',
    LDDQU: 'Load an unaligned packed integer vector from memory.',
    PALIGNR: 'Concatenate two blocks, shift right by the immediate byte count and retain the low block.',
    PAND: 'Compute the bitwise AND of the packed operands.',
    PANDN: 'Invert the first packed input and AND the result with the second.',
    POR: 'Compute the bitwise OR of the packed operands.',
    PXOR: 'Set each result bit where the two packed inputs differ.',
    PBLENDVB: 'Choose each byte from one of the inputs according to the sign bit of the corresponding mask byte.',
    PCLMULQDQ: 'Multiply selected 64-bit halves as binary polynomials without propagating carries.',
    PCMPGTQ: 'Compare signed 64-bit elements for greater-than and return a mask of the results.',
    PHMINPOSUW: 'Find the lowest unsigned word and the index of its first occurrence.',
    PMADDUBSW: 'Multiply unsigned bytes by signed bytes and add adjacent products with signed word saturation.',
    PMADDWD: 'Multiply corresponding signed words and sum adjacent products into doublewords.',
    PMOVMSKB: 'Collect the high bit of each vector byte into a general-purpose register.',
    PSHUFB: 'Select bytes within each block using byte indices, zeroing results whose control byte has its high bit set.',
    PTEST: 'Set ZF if the inputs have no set bits in common and CF if the second has no set bit missing from the first.',
    GF2P8MULB: 'Multiply corresponding bytes in the eight-bit binary field used by AES.',
  })) descriptions[prefix + key] = description;

  for (const [kind, end, length] of [['E', '', 'explicit lengths'], ['E', '64', 'explicit 64-bit lengths'], ['I', '', 'implicit zero-terminated lengths']]) {
    for (const [result, output] of [['I', 'an index'], ['M', 'a mask']]) {
      descriptions[`${prefix}PCMP${kind}STR${result}${end}`] = `Compare packed strings with ${length} using the immediate control byte and return ${output}.`;
    }
  }
}

const precision = { S: 'single', D: 'double', H: 'half' };
const element = { B: 'byte', W: 'word', D: 'doubleword', Q: 'quadword' };

export function vectorSummary(name) {
  if (descriptions[name]) return descriptions[name];
  let match;
  if ((match = /^V?(MOV|CMP)(S|P)(S|D|H)$/.exec(name))) {
    const [, op, kind, size] = match;
    const type = `${precision[size]}-precision`;
    if (op === 'MOV') return `Copy a scalar ${type} floating-point value to or from the low element of an XMM register.`;
    return `Compare ${kind === 'S' ? 'scalar' : 'packed'} ${type} values using the immediate predicate and return a mask.`;
  }
  if ((match = /^V?(ADDSUB|HADD|HSUB|DP|BLENDV?|RSQRT|ANDN)(P|S)(S|D|H)$/.exec(name))) {
    const [, op, kind, size] = match;
    const type = `${precision[size]}-precision`;
    switch (op) {
      case 'ADDSUB': return `Subtract even-numbered ${type} elements and add odd-numbered ones.`;
      case 'HADD': return `Sum adjacent pairs of ${type} elements within each input.`;
      case 'HSUB': return `Subtract adjacent pairs of ${type} elements within each input.`;
      case 'DP': return `Multiply selected ${type} pairs, sum the products and distribute the sum as directed by the immediate.`;
      case 'BLEND': return `Select each ${type} element from one of two inputs according to the immediate mask.`;
      case 'BLENDV': return `Select each ${type} element using the sign bit of the corresponding mask element.`;
      case 'RSQRT': return `Approximate reciprocal square roots of ${kind === 'P' ? 'packed' : 'scalar'} ${type} values.`;
      case 'ANDN': return `Invert the first vector of ${type} values and AND its bits with the second vector.`;
    }
  }
  if ((match = /^V?CVT(T?)S([SDH])2(U?)SI$/.exec(name))) {
    const [, truncate, size, unsigned] = match;
    return `Convert a scalar ${precision[size]}-precision value to ${unsigned ? 'an unsigned' : 'a signed'} integer${truncate ? ' by truncating toward zero' : ''}.`;
  }
  if ((match = /^V?CVT(U?)SI2S([SDH])$/.exec(name))) {
    return `Convert ${match[1] ? 'an unsigned' : 'a signed'} integer to a scalar ${precision[match[2]]}-precision value.`;
  }
  if ((match = /^VF(N?)M(ADD|SUB)(132|213|231)([SP])([SDH])$/.exec(name))) {
    const [, negate, operation, [a, b, c], kind, size] = match;
    return `Compute ${negate ? '−' : ''}(operand ${a} × operand ${b}) ${operation === 'ADD' ? '+' : '−'} operand ${c} on ${kind === 'P' ? 'packed' : 'scalar'} ${precision[size]}-precision values with a single rounding.`;
  }
  if ((match = /^V4F(N?)MADD([PS])S$/.exec(name))) {
    return `${match[1] ? 'Subtract' : 'Add'} four successive ${match[2] === 'P' ? 'packed' : 'scalar'} single-precision products ${match[1] ? 'from' : 'to'} the accumulator using fused operations.`;
  }
  if ((match = /^V?P(ADD|SUB|AVG|EXTR|INSR|SIGN|BLEND|SHUF)([BWDQ])$/.exec(name))) {
    const [, op, size] = match;
    const unit = element[size];
    switch (op) {
      case 'ADD': return `Add corresponding packed ${unit}s, discarding carries between elements.`;
      case 'SUB': return `Subtract corresponding packed ${unit}s, discarding borrows between elements.`;
      case 'AVG': return `Average corresponding unsigned ${unit}s, rounding up.`;
      case 'EXTR': return `Extract the ${unit} selected by the immediate index from the packed source.`;
      case 'INSR': return `Insert a ${unit} into the packed destination at the immediate index.`;
      case 'SIGN': return `Negate, zero or keep each ${unit} according to the sign of the corresponding control element.`;
      case 'BLEND': return `Choose each ${unit} from one of two packed inputs according to the immediate mask.`;
      case 'SHUF': return `Reorder packed ${unit}s within each block according to the immediate control byte.`;
    }
  }
  if ((match = /^VPDP([BW])([SU])([SU])D(S?)$/.exec(name))) {
    const [, size, first, second, saturate] = match;
    const signed = { S: 'signed', U: 'unsigned' };
    return `Accumulate dot products of ${signed[first]} and ${signed[second]} ${element[size]} groups into doublewords${saturate ? ' with signed saturation' : ''}.`;
  }
  if ((match = /^VP(2INTERSECT|CONFLICT|TERNLOG|TESTNM|TESTM|BROADCAST)([BWDQ])$/.exec(name))) {
    const unit = element[match[2]];
    switch (match[1]) {
      case '2INTERSECT': return `Compare every ${unit} of one input with every ${unit} of the other and mark matches in two mask registers.`;
      case 'CONFLICT': return `For each ${unit}, build a mask of earlier elements with the same value.`;
      case 'TERNLOG': return `Apply the immediate truth table to each triple of corresponding bits in three ${unit} vectors.`;
      case 'TESTNM': return `Set each mask bit when the AND of the corresponding ${unit}s is zero.`;
      case 'TESTM': return `Set each mask bit when the AND of the corresponding ${unit}s is nonzero.`;
      case 'BROADCAST': return `Replicate the source ${unit} across the destination vector.`;
    }
  }
}
